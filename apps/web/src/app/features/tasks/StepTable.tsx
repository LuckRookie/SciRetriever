import { useQuery } from "@tanstack/react-query";
import type {
  TaskPaperProcess,
  TaskPaperStep,
  TaskSummary,
} from "@sciretriever/contracts";
import { Button } from "../../components/index.js";
import { archiveQuery, rows } from "../../data/archive.js";
import { canonicalStep, duration, livePhrase } from "../../data/live-steps.js";
import { pacedInterval } from "../../data/polling.js";
import { stepResult } from "../../data/process-text.js";
import { useApi } from "../../data/query.js";
import { fullTextStep } from "../../data/task-text.js";
import { navigate } from "../../data/url.js";
import { useNow } from "../../data/use-now.js";
import { record, type JsonRecord } from "../../data/wire.js";
import { useShell } from "../../shell/context.js";
import { archiveStrings } from "../../strings.js";
import { MappedPapers } from "./MappedPapers.js";
import { ReadNow, useReadable } from "./RunReadable.js";
import { stepsNow } from "./run-steps.js";
import { ResultText } from "./TaskNames.js";

const WAN = 10_000;
/** “33 万”, “3.1 万”, “8,200”. */
const about = (value: number) =>
  value < WAN
    ? `${value.toLocaleString()} `
    : `${(value / WAN).toLocaleString("zh-CN", { maximumFractionDigits: value < 10 * WAN ? 1 : 0 })} 万`;

/** The paper's own row of the task's run: its pages, what is still to come. */
function useRunRow(process: TaskPaperProcess, running: boolean) {
  const api = useApi(),
    { job_id, paper } = process;
  return useQuery({
    queryKey: ["tasks", "detail", job_id, "run", paper.target_id],
    queryFn: async ({ signal }) => {
      const run = await archiveQuery(
        api,
        "task-run",
        { job_id, target_id: paper.target_id },
        signal,
      );
      return run ? (rows(run)[0] ?? null) : null;
    },
    refetchInterval: (query) => pacedInterval(query, running ? 3000 : false),
  }).data;
}

/**
 * The full text or another processing of a paper, a line for each step: what
 * came of it, where to see it, how long it took. Only what this task did.
 */
export function StepTable({
  process,
  summary,
}: {
  process: TaskPaperProcess;
  summary: TaskSummary;
}) {
  const { paper, steps, usage } = process,
    running = paper.state === "running";
  const now = useNow(running);
  const row = useRunRow(process, running),
    readable = useReadable(row ?? undefined, running);
  const at = row && running ? stepsNow(row) : null;
  const ran = new Set(steps.map(({ step }) => canonicalStep(step)));
  const coming = at?.coming.filter((step) => !ran.has(step)) ?? [];
  const assets = [...new Set(steps.map(({ asset_id }) => asset_id))];
  if (!steps.length && !row) return null;
  // Steps that ran at the same time: their sum is not the task's time.
  const sum = steps.reduce((total, { elapsed_ms }) => total + elapsed_ms, 0);
  const together = steps.length > 1 && sum > paper.elapsed_ms * 1.05 + 1000;
  return (
    <>
      <table className="step-table">
        <thead>
          <tr>
            <th scope="col">步骤</th>
            <th scope="col">结果</th>
            <th scope="col">去处</th>
            <th scope="col">用时</th>
          </tr>
        </thead>
        <tbody>
          {steps.map((step, index) => {
            const live =
              step.status === "running"
                ? at?.live.get(canonicalStep(step.step))
                : undefined;
            const spent =
              step.status === "running" && step.started_at
                ? now - Date.parse(step.started_at)
                : step.elapsed_ms;
            return (
              <tr
                key={`${step.asset_id}:${step.step}:${index}`}
                data-status={step.status}
              >
                <th scope="row">
                  {fullTextStep(step.step)}
                  {assets.length > 1 ? (
                    <small> 材料 {assets.indexOf(step.asset_id) + 1}</small>
                  ) : null}
                </th>
                <td>
                  {live ? (
                    livePhrase([live], null)
                  ) : (
                    <ResultText parts={[stepResult(step)]} />
                  )}
                </td>
                <td>
                  <StepLink step={step} paper={paper.literature_id} />
                </td>
                <td>{step.reused ? "" : duration(spent)}</td>
              </tr>
            );
          })}
          {coming.map((step) => (
            <tr key={step} data-status="pending">
              <th scope="row">{fullTextStep(step)}</th>
              <td>等待</td>
              <td />
              <td />
            </tr>
          ))}
        </tbody>
      </table>
      <ReadNow readable={readable} task={process.job_id} />
      {usage.calls > 0 || together ? (
        <p className="process-note">
          {usage.calls > 0
            ? usage.input_tokens === null || usage.output_tokens === null
              ? "模型用量未记录"
              : `模型用量 ${about(usage.input_tokens)}输入、${about(usage.output_tokens)}输出${running ? "（进行中）" : ""}`
            : null}
          {usage.calls > 0 && together ? " · " : null}
          {together ? "部分步骤同时进行，各步相加不等于总用时" : null}
        </p>
      ) : null}
      {row ? <Outcome row={row} summary={summary} process={process} /> : null}
    </>
  );
}

/** Where a step's result is looked at; a step that did not finish, its open items. */
function StepLink({
  step: { step, status },
  paper,
}: {
  step: TaskPaperStep;
  paper: string | null;
}) {
  const shell = useShell();
  if (!paper) return null;
  const link = (label: string, open: () => void) => (
    <Button variant="text" size="compact" onPress={open}>
      {label}
    </Button>
  );
  if (status === "failed" || status === "unavailable")
    return canonicalStep(step) in archiveStrings.steps &&
      canonicalStep(step) !== "parse"
      ? link("查看问题", () =>
          navigate(
            {
              view: "task",
              task: null,
              literature: null,
              open: "incomplete",
              focusLiterature: paper,
            },
            { clearSource: true },
          ),
        )
      : null;
  if (status !== "done") return null;
  switch (canonicalStep(step)) {
    case "proofread":
      return link("查看改动", () => shell.openPaper(paper, "edit"));
    case "tags":
      return link("查看标签", () => shell.openPaper(paper, "doc"));
    case "layers":
      return link("查看要点", () =>
        shell.openPaper(paper, "doc", { layer: "outline" }),
      );
    case "translate":
      return link("查看译文", () => shell.openPaper(paper, "doc"));
    default:
      return null;
  }
}

/** What a processor made of the paper, and the papers a synthesis read. */
function Outcome({
  row,
  summary,
  process,
}: {
  row: JsonRecord;
  summary: TaskSummary;
  process: TaskPaperProcess;
}) {
  const result = row.result ? record(row.result, "result") : null;
  return (
    <>
      {summary.kind === "run-processor" &&
      typeof result?.result_id === "string" ? (
        <Button
          onPress={() =>
            navigate(
              {
                view: "ext",
                results: "all",
                result: String(result.result_id),
                resultHash: String(result.content_sha256),
                literature: null,
              },
              { clearSource: true },
            )
          }
        >
          打开结果
        </Button>
      ) : null}
      {row.synthesis ? (
        <MappedPapers
          id={process.job_id}
          target={process.paper.target_id}
          running={process.paper.state === "running"}
        />
      ) : null}
    </>
  );
}
