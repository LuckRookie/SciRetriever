import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import type {
  OperatorInput,
  WorkbenchObservation,
  WorkbenchView,
} from "@sciretriever/contracts";
import { randomId } from "../../../browser-platform.js";
import { useApi } from "../../data/query.js";
import { registerNavigationGuard } from "../../data/url.js";
import { errorMessage } from "../../strings.js";
import type { ScreencastState } from "./screencast-client.js";
import type { ScreencastStageHandle } from "./ScreencastStage.js";

/** A finished flow keeps its last frame; input would be refused. */
export const flowEnded = (view: WorkbenchView) =>
  ["finished", "failed", "cancelled"].includes(view.state);
/** Without an input for this long the page goes back to the Agent. */
const IDLE_RETURN_MS = 10_000;

/**
 * A person's hand on the Agent's page: taken by the first input, given back
 * after ten quiet seconds, by “立即继续”, or before leaving the page. One
 * command at a time; what was refused is said in `feedback`.
 */
export function useBrowserControl({
  sessionId,
  articleId,
  view,
  stage,
  cast,
}: {
  sessionId: string;
  articleId: string | null;
  view: WorkbenchView;
  stage: RefObject<ScreencastStageHandle | null>;
  cast: ScreencastState | null;
}) {
  const api = useApi();
  const [busy, setBusy] = useState(false),
    [feedback, setFeedback] = useState("");
  const lock = useRef(false),
    lastInput = useRef(0);
  const { bound, mine } = useBound(sessionId, articleId);
  const active = view.session_id === sessionId && view.article_id === articleId;
  // The screencast answers first: its control state changes before the next
  // view arrives.
  const human =
    cast?.control === "controlling" ||
    (active &&
      cast?.control !== "watching" &&
      view.control.controller_id === api.clientId);
  const control = async (kind: string) => {
    const current = bound();
    const reply = await api.request("/api/control", {
      kind,
      control_epoch: current.control.epoch,
      ...(current.mode === "production"
        ? { session_id: sessionId, article_id: articleId }
        : {}),
    });
    api.accept(reply.view);
  };
  const run = async (action: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const stillMine = () =>
    stage.current?.state.control === "controlling" ||
    (stage.current?.state.control !== "watching" && mine());
  /**
   * Hands the page back: through the screencast when this window controls it
   * there, otherwise through the control endpoint (the Agent was paused
   * without an input). Fails unless the service confirms it.
   */
  const release = async () => {
    if (stage.current?.state.control === "controlling")
      await stage.current.release();
    else if (mine()) await control("release");
    if (stillMine()) throw new Error("交还未确认");
  };
  const paused = active && view.state === "paused";
  useHandBackFirst({
    lock,
    setBusy,
    setFeedback,
    release,
    // Paused on purpose it stays so when the person leaves.
    holds: () => stillMine() && !paused,
  });
  /** An input through the page's elements, for the one that was seen. */
  const input = async (
    action: OperatorInput,
    observation: WorkbenchObservation,
  ) =>
    run(async () => {
      lastInput.current = Date.now();
      bound();
      if (
        observation.session_id !== sessionId ||
        observation.article_id !== articleId
      )
        throw new Error("画面已经过期");
      if (!mine()) await control("takeover");
      const current = bound(),
        live = current.observation;
      if (
        !mine() ||
        !live ||
        live.page_id !== observation.page_id ||
        live.document_generation !== observation.document_generation ||
        live.observation_revision !== observation.observation_revision ||
        live.viewport_revision !== observation.viewport_revision
      )
        throw new Error("接手期间页面发生变化，请查看新画面后再次操作");
      const reply = await api.request("/api/action", {
        session_id: sessionId,
        page_id: observation.page_id,
        document_generation: observation.document_generation,
        observation_revision: observation.observation_revision,
        viewport_revision: observation.viewport_revision,
        control_epoch: current.control.epoch,
        request_id: randomId(),
        input: action,
      });
      api.accept(reply.view);
      setFeedback("页面操作已受理");
    });
  const secondsLeft = useIdleReturn(human, paused, lastInput, () => {
    if (!lock.current) void run(release);
  });
  return {
    active,
    human,
    /** The session stands still, whoever stopped it. */
    paused,
    busy,
    feedback,
    setFeedback,
    secondsLeft,
    /** Holds the idle return: the person has just done something. */
    touch: () => {
      lastInput.current = Date.now();
    },
    bound,
    run,
    control,
    release,
    input,
    /** Takes the page without an input: the Agent stops where it is. */
    take: () =>
      run(async () => {
        lastInput.current = Date.now();
        if (!mine()) await control("takeover");
      }),
    /** Lets the Agent go on where the session stands still. */
    goOn: () =>
      run(async () => {
        if (!mine()) await control("takeover");
        await control("release");
      }),
    mine,
  };
}
export type BrowserControl = ReturnType<typeof useBrowserControl>;

/** The view while it is still of this session, and whether this window has the page. */
function useBound(sessionId: string, articleId: string | null) {
  const api = useApi();
  const bound = useCallback(() => {
    const current = api.view;
    if (
      !current ||
      current.session_id !== sessionId ||
      current.article_id !== articleId
    )
      throw new Error("当前文献或会话已变化，旧画面已停止接受输入。");
    return current;
  }, [api, articleId, sessionId]);
  const mine = () =>
    api.view?.session_id === sessionId &&
    api.view.article_id === articleId &&
    api.view.control.controller_id === api.clientId;
  return { bound, mine };
}

/** Leaving the page gives the Agent's page back first, and stays if it cannot. */
function useHandBackFirst({
  lock,
  setBusy,
  setFeedback,
  release,
  holds,
}: {
  lock: RefObject<boolean>;
  setBusy: (busy: boolean) => void;
  setFeedback: (text: string) => void;
  release: () => Promise<void>;
  /** Whether this window has a page to give back. */
  holds: () => boolean;
}) {
  // The guard is registered once; it reads the current hand-back functions.
  const handback = useRef({ release, holds });
  handback.current = { release, holds };
  useEffect(
    () =>
      registerNavigationGuard(async () => {
        if (lock.current) {
          setFeedback("页面操作正在确认，请稍后离开。");
          return false;
        }
        if (!handback.current.holds()) return true;
        lock.current = true;
        setBusy(true);
        setFeedback("正在交还控制权…");
        try {
          await handback.current.release();
          return true;
        } catch (error) {
          setFeedback(
            `交还未完成：${errorMessage(error)}。请重试，或保持当前页面打开。`,
          );
          return false;
        } finally {
          lock.current = false;
          setBusy(false);
        }
      }),
    [lock, setBusy, setFeedback],
  );
}

/** Seconds until the page goes back; `giveBack` once they are over. */
function useIdleReturn(
  human: boolean,
  paused: boolean,
  lastInput: RefObject<number>,
  giveBack: () => void,
): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!human) {
      lastInput.current = 0;
      return;
    }
    if (!lastInput.current) lastInput.current = Date.now();
    // The clock stood still while someone else had control; restart it now.
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [human, lastInput]);
  useEffect(() => {
    if (
      human &&
      !paused &&
      lastInput.current &&
      now - lastInput.current >= IDLE_RETURN_MS
    ) {
      lastInput.current = now;
      giveBack();
    }
  });
  return Math.max(
    0,
    Math.ceil((lastInput.current + IDLE_RETURN_MS - now) / 1000),
  );
}
