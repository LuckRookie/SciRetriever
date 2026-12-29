import { useState } from "react";
import type {
  WorkbenchArticleSession,
  WorkbenchObservation,
  WorkbenchView,
} from "@sciretriever/contracts";
import {
  Button,
  CopyDiagnostics,
  Disclosure,
  ErrorNotice,
  TextArea,
} from "../../components/index.js";
import { randomId } from "../../../browser-platform.js";
import { candidateStatus } from "../../data/candidate-status.js";
import { useApi } from "../../data/query.js";
import { problemCodes } from "../sources/problem.js";
import { stopProblem } from "./action-text.js";
import type { ScreencastState } from "./screencast-client.js";
import { flowEnded, type BrowserControl } from "./use-browser-control.js";

interface ToolsProps {
  hand: BrowserControl;
  view: WorkbenchView;
  session: WorkbenchArticleSession;
  cast: ScreencastState | null;
  observed: WorkbenchObservation | null;
  otherController: boolean;
}
/** A guidance's state, as the person who wrote it asks “did it read it?”. */
const GUIDANCE_STATES: Readonly<
  Record<NonNullable<WorkbenchView["guidance"]>[number]["state"], string>
> = {
  accepted: "已提交，等待 Agent 读取",
  consumed: "Agent 已读取",
  rejected: "未被采用",
  expired: "已过期",
  cancelled: "已取消",
};

/**
 * What is seldom needed beside the live picture, folded: pausing, the page's
 * links as buttons (the picture is an image; with a keyboard they are the way
 * into the page), its text, words for the Agent, the files offered.
 */
export function BrowserTools(props: ToolsProps) {
  const { hand, view, session, observed } = props;
  const over = !hand.active || flowEnded(view);
  return (
    <Disclosure title="更多操作">
      {observed ? (
        <p className="ui-description">
          剩余 {observed.remaining.model_calls} 次模型调用 ·{" "}
          {Math.ceil(observed.remaining.deadline_ms / 1000)} 秒
        </p>
      ) : null}
      <div className="browser-controls">
        <Button
          isDisabled={hand.busy || hand.human || over}
          onPress={hand.take}
        >
          暂停 Agent
        </Button>
        <Button
          isDisabled={
            hand.busy ||
            over ||
            (!hand.human && (!hand.paused || props.otherController))
          }
          onPress={() => {
            hand.touch();
            return hand.human
              ? hand.run(() => hand.control(hand.paused ? "resume" : "pause"))
              : hand.goOn();
          }}
        >
          {hand.paused ? "继续会话" : "暂停会话"}
        </Button>
        <Button
          variant="danger"
          isDisabled={hand.busy || over}
          confirm={{
            title: "停止获取此文献的 PDF？",
            description: "Agent 将停止操作网页；已采用的 PDF 保留。",
            confirmLabel: "停止",
          }}
          onPress={() =>
            hand.run(async () => {
              if (!hand.mine()) await hand.control("takeover");
              await hand.control("cancel");
            })
          }
        >
          停止此文献
        </Button>
        {/* For a problem report (design core rule 8). */}
        <CopyDiagnostics text={() => diagnostics(props)} />
      </div>
      {view.session_cleanup_failure && hand.active ? (
        <ErrorNotice message="浏览器资源清理未完成" />
      ) : null}
      <PageElements {...props} over={over} />
      <Guidance hand={hand} view={view} session={session} />
      <Candidates {...props} />
    </Disclosure>
  );
}

function PageElements({
  hand,
  view,
  observed,
  otherController,
  over,
}: ToolsProps & { over: boolean }) {
  return (
    <>
      <p className="ui-description">网页上的链接与按钮，点击即操作网页</p>
      <div className="browser-elements">
        {observed?.elements
          .filter((element) => !element.editable)
          .map((element) => (
            <Button
              key={element.element_id}
              size="compact"
              isDisabled={
                hand.busy || over || view.state === "paused" || otherController
              }
              onPress={() =>
                hand.input(
                  {
                    kind: "click-element",
                    element_id: element.element_id,
                    revision: observed.observation_revision,
                  },
                  observed,
                )
              }
            >
              {element.name || element.element_id}
            </Button>
          ))}
      </div>
      <p className="browser-page-text">{observed?.text ?? "尚无可读页面"}</p>
    </>
  );
}

/** What was already asked of the Agent, and whether it read it. */
function Guidance({
  hand,
  view,
  session,
}: Pick<ToolsProps, "hand" | "view" | "session">) {
  const api = useApi(),
    [text, setText] = useState("");
  const asked = hand.active ? (view.guidance ?? []) : [];
  return (
    <>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!text.trim()) return;
          void hand.run(async () => {
            api.accept(
              (
                await api.request("/api/guidance", {
                  guidance_id: randomId(),
                  session_id: session.session_id,
                  article_id: session.article_id,
                  control_epoch: hand.bound().control.epoch,
                  text,
                })
              ).view,
            );
            setText("");
            hand.setFeedback("指导已提交");
          });
        }}
      >
        <TextArea
          label="对当前文献的指导"
          value={text}
          onChange={setText}
          maxLength={4096}
        />
        <Button type="submit" isDisabled={!text.trim() || hand.busy}>
          提交指导
        </Button>
      </form>
      {asked.length ? (
        <ol className="browser-guidance" aria-label="已提交的指导">
          {asked.map((item) => (
            <li key={item.guidance_id}>
              <span>{item.text}</span>
              <span className="ui-description">
                {GUIDANCE_STATES[item.state]}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
    </>
  );
}

const CHOICES = [
  ["accept", "采用此文件"],
  ["abandon", "放弃此文件"],
] as const;
/** The files the page has offered; decided by the service in production. */
function Candidates({ hand, view, session }: ToolsProps) {
  const api = useApi();
  const files = hand.active ? view.candidates : [];
  if (!files.length) return null;
  return (
    <section className="browser-candidates" aria-label="下载的文件">
      <h4>下载的文件</h4>
      {files.map((candidate) => (
        <div key={candidate.transfer_id}>
          <p>
            {candidateStatus(view, candidate)} · {candidate.page_count} 页 ·{" "}
            {Math.ceil(candidate.size_bytes / 1024)} KB
          </p>
          {view.mode === "production" ? null : (
            <div className="browser-controls">
              {CHOICES.map(([action, label]) => (
                <Button
                  key={action}
                  isDisabled={
                    hand.busy ||
                    !hand.human ||
                    !!candidate.publication ||
                    (action === "accept" &&
                      candidate.disposition !== "accepted")
                  }
                  onPress={() =>
                    hand.run(async () => {
                      const reply = await api.request(
                        `/api/candidate/${action}`,
                        {
                          session_id: session.session_id,
                          control_epoch: hand.bound().control.epoch,
                          transfer_id: candidate.transfer_id,
                          sha256: candidate.sha256,
                        },
                      );
                      api.accept(reply.view);
                    })
                  }
                >
                  {label}
                </Button>
              ))}
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

/** “复制诊断信息” of the live picture: `key: value` lines, the codes last. */
function diagnostics({ view, session, cast }: ToolsProps): string {
  return [
    `session_id: ${session.session_id}`,
    `article_id: ${session.article_id}`,
    `phase: ${session.phase}`,
    ...(session.stop?.reason ? [`stop: ${session.stop.reason}`] : []),
    ...(session.outcome?.code ? [`outcome: ${session.outcome.code}`] : []),
    problemCodes(stopProblem(session)),
    ...(view.session_cleanup_failure
      ? [
          `cleanup: ${view.session_cleanup_failure}`,
          problemCodes(view.problem ?? null),
        ]
      : []),
    ...(cast?.problem
      ? [`screencast: ${cast.status}`, problemCodes(cast.problem)]
      : []),
    ...(view.guidance ?? []).map(
      (item) => `guidance: ${item.guidance_id} · ${item.state}`,
    ),
    ...view.candidates.map(
      (candidate) =>
        `candidate: ${candidate.transfer_id} · ${candidate.disposition} · sha256 ${candidate.sha256}`,
    ),
  ]
    .filter(Boolean)
    .join("\n");
}
