import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type {
  WorkbenchActionRecord,
  WorkbenchArticleSession,
  WorkbenchObservation,
  WorkbenchView,
} from "@sciretriever/contracts";
import { Button, ErrorNotice } from "../../components/index.js";
import { pacedInterval } from "../../data/polling.js";
import { useApi } from "../../data/query.js";
import { errorMessage } from "../../strings.js";
import { actionWords, plain, shortAddress } from "./action-text.js";
import { BrowserTools } from "./BrowserTools.js";
import { PictureFrame } from "./PictureFrame.js";
import {
  ScreencastStage,
  type ScreencastStageHandle,
} from "./ScreencastStage.js";
import type { ScreencastState } from "./screencast-client.js";
import {
  flowEnded,
  useBrowserControl,
  type BrowserControl,
} from "./use-browser-control.js";
import "./browser.css";

/**
 * The page an Agent has open, as it is now (page specs “观看”): the picture
 * with the Agent's pointer on it, one line of who is in control, and the
 * rarely used controls folded under it. A press on the picture takes the page.
 */
export function LiveBrowser({
  session,
  view,
  tools,
}: {
  session: WorkbenchArticleSession;
  view: WorkbenchView;
  /** Beside the line under the picture: “放大”. */
  tools?: ReactNode;
}) {
  const api = useApi(),
    { session_id: sessionId, article_id: articleId } = session;
  const stage = useRef<ScreencastStageHandle>(null),
    [cast, setCast] = useState<ScreencastState | null>(null),
    [refused, setRefused] = useState("");
  const hand = useBrowserControl({ sessionId, articleId, view, stage, cast });
  const { active, human } = hand;
  // The service shows one session to each window: this one, from here on.
  // Asked for even where it is the one already shown, so that the page's
  // links and text are read at once and not at the Agent's next step.
  const [chosen, setChosen] = useState(false);
  const choose =
    view.mode === "production" && (!chosen || view.session_id !== sessionId);
  useEffect(() => {
    if (!choose) return;
    const abort = new AbortController();
    void api
      .request("/api/sessions/select", { session_id: sessionId }, abort.signal)
      .then((reply) => {
        api.accept(reply.view);
        setChosen(true);
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted) setRefused(errorMessage(error));
      });
    return () => abort.abort();
  }, [api, choose, sessionId]);
  const observed = active ? view.observation : null;
  const readOnly = (active && flowEnded(view)) || session.phase === "closed";
  // The screencast reports a takeover before the next view does.
  const otherController =
    cast?.control === "taken-over" ||
    (!human &&
      active &&
      !!view.control.controller_id &&
      !view.control.controller_id.startsWith("agent-"));
  if (refused) return <ErrorNotice message={refused} />;
  return (
    <div
      className="browser-live"
      data-observation-revision={observed?.observation_revision}
    >
      <PictureFrame
        address={observed ? shortAddress(observed.url) : null}
        title={observed ? plain(observed.title) : ""}
      >
        <PageTabs hand={hand} view={view} sessionId={sessionId} />
        {active ? (
          <ScreencastStage
            ref={stage}
            sessionId={sessionId}
            readOnly={readOnly}
            onActivity={hand.touch}
            onFeedback={hand.setFeedback}
            onState={setCast}
          >
            <AgentPointer
              actions={active ? (view.actions ?? []) : []}
              observed={observed}
            />
          </ScreencastStage>
        ) : (
          <p className="browser-frame-wrap browser-frame-status" role="status">
            正在连接画面…
          </p>
        )}
      </PictureFrame>
      <div className="browser-line">
        <ControlLine
          hand={hand}
          cast={cast}
          other={otherController}
          ended={readOnly}
        />
        {tools}
      </div>
      <p className="browser-feedback" role="status" aria-live="polite">
        {hand.feedback}
      </p>
      <BrowserTools
        hand={hand}
        view={view}
        session={session}
        cast={cast}
        observed={observed}
        otherController={otherController}
      />
    </div>
  );
}

/** Who has the page, and how it goes on. */
function ControlLine({
  hand,
  cast,
  other,
  ended,
}: {
  hand: BrowserControl;
  cast: ScreencastState | null;
  other: boolean;
  ended: boolean;
}) {
  if (hand.human)
    return (
      <p className="browser-control-note" data-human="" role="status">
        <span>
          {hand.paused
            ? "人工操作中 · 会话已暂停"
            : `人工操作中 · Agent 已暂停 · 停止操作 ${hand.secondsLeft} 秒后继续`}
        </span>
        <Button
          size="compact"
          onPress={() => hand.run(hand.release)}
          isDisabled={hand.busy}
        >
          {hand.paused ? "继续" : "立即继续"}
        </Button>
      </p>
    );
  const paused = hand.paused && !other && !ended;
  return (
    <p
      className="browser-control-note"
      data-paused={paused || undefined}
      role="status"
    >
      {cast?.control === "returning" ? (
        "正在交还 Agent…"
      ) : other ? (
        "另一个窗口正在操作"
      ) : ended ? (
        "流程已结束"
      ) : paused ? (
        <>
          <span>Agent 已暂停</span>
          <Button size="compact" onPress={hand.goOn} isDisabled={hand.busy}>
            继续
          </Button>
        </>
      ) : (
        <>
          <span className="browser-live-dot" aria-hidden="true" />
          实时画面 · 点击画面即可接管，停止操作 10 秒后 Agent 继续
        </>
      )}
    </p>
  );
}

/** The Agent's pointer: its latest located action on the page now shown. */
function AgentPointer({
  actions,
  observed,
}: {
  actions: readonly WorkbenchActionRecord[];
  observed: WorkbenchObservation | null;
}) {
  const last = observed
    ? [...actions]
        .reverse()
        .find(
          (action) =>
            action.actor === "agent" &&
            action.point &&
            action.viewport &&
            (action.page_id === undefined ||
              action.page_id === observed.page_id) &&
            (action.document_generation === undefined ||
              action.document_generation === observed.document_generation),
        )
    : undefined;
  if (!last?.point || !last.viewport) return null;
  return (
    <div
      className="browser-pointer"
      aria-hidden="true"
      style={{
        left: `${(last.point.x / last.viewport.width) * 100}%`,
        top: `${(last.point.y / last.viewport.height) * 100}%`,
      }}
    >
      <svg viewBox="0 0 16 20" width="16" height="20">
        <path d="M1 1v15l4-4 3 7 3-1.4-3-6.6h6z" />
      </svg>
      {last.kind.startsWith("click") ? (
        <span key={last.seq} className="browser-pointer-ripple" />
      ) : null}
      <span className="browser-pointer-label">{actionWords(last).text}</span>
    </div>
  );
}

/**
 * The browser's own tabs. Production sessions do not list their pages; only
 * the synthetic workbench serves /api/tabs.
 */
function PageTabs({
  hand,
  view,
  sessionId,
}: {
  hand: BrowserControl;
  view: WorkbenchView;
  sessionId: string;
}) {
  const api = useApi();
  const tabs = useQuery({
    queryKey: ["browser", "tabs", sessionId],
    queryFn: async ({ signal }) => {
      hand.bound();
      const value = await api.read("/api/tabs", signal);
      return (Array.isArray(value.tabs) ? value.tabs : []).filter(
        (
          tab,
        ): tab is { id: string; title: string; url: string; active: boolean } =>
          !!tab &&
          typeof tab === "object" &&
          typeof tab.id === "string" &&
          typeof tab.title === "string",
      );
    },
    enabled: hand.active && view.mode !== "production",
    refetchInterval: (query) => pacedInterval(query, 2000),
  });
  if (!tabs.data?.length) return null;
  return (
    <div className="browser-page-tabs" role="group" aria-label="浏览器页面">
      {tabs.data.map((tab) => (
        <Button
          key={tab.id}
          size="compact"
          isDisabled={!hand.human || hand.busy || tab.active}
          onPress={() =>
            hand.run(async () => {
              hand.bound();
              api.accept(
                (await api.request("/api/tabs/activate", { page_id: tab.id }))
                  .view,
              );
              await tabs.refetch();
            })
          }
        >
          {tab.title || tab.url}
        </Button>
      ))}
    </div>
  );
}
