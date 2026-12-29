import { Fragment, useState } from "react";
import type { TaskSummary } from "@sciretriever/contracts";
import { duration } from "../../data/live-steps.js";
import { causesText } from "../../data/process-text.js";
import {
  isUnderWay,
  useTaskCauses,
  type PaperFilter,
  type TaskPageDetail,
} from "../../data/task-page.js";
import type { useWalk } from "./use-walk.js";
import { useTaskUsage } from "./RunNow.js";
import { sourceTable, type SourceTable } from "./source-lines.js";

const n = (value: number) => value.toLocaleString();
/** So many sources are all shown; of more, those that gave nothing are folded. */
const LINES = 6;

/**
 * “按来源” (page specs “任务详情”; Owner 2026-12-29: “是查看每个任务都有那种
 * 方式获取PDF的任务统计页”): what each way brought in, the most first, for how
 * many it was tried, and its errors. A press on a way lists its papers.
 */
export function TaskSources({
  summary,
  task,
  filter,
  onNarrow,
}: {
  summary: TaskSummary;
  task: TaskPageDetail;
  filter: PaperFilter;
  /** Null where the task has no list of papers to narrow. */
  onNarrow: ((filter: PaperFilter) => void) | null;
}) {
  const table = sourceTable(task),
    pdf = summary.kind === "acquire-pdf";
  if (!table?.lines.length)
    // It asked them, and nothing was written down of it yet.
    return summary.finished_at &&
      (summary.result.type === "pdf"
        ? summary.result.obtained + summary.result.not_found > 0
        : summary.result.type === "discovery") &&
      !task.citation_source_cooldowns.length ? (
      <p className="process-note">该任务无逐来源记录</p>
    ) : null;
  // Obtained, and nothing says from where. One that was tried and has no
  // result, as the service stopped in the middle, is not said to be obtained.
  const unknown =
    summary.result.type === "pdf"
      ? summary.result.obtained - (task.source_results?.pdf?.obtained ?? 0)
      : 0;
  return (
    <section className="task-sources" aria-label="按来源">
      <h3>按来源</h3>
      <Lines
        table={table}
        chosen={filter && "via" in filter ? filter.via : null}
        onChoose={
          pdf && onNarrow
            ? (via) => onNarrow(via === null ? null : { via })
            : null
        }
      />
      {table.total ? <p className="process-note">{table.total}</p> : null}
      {unknown > 0 && !isUnderWay(summary.status) ? (
        <p className="process-note">另有 {n(unknown)} 篇已获取，未记录来源</p>
      ) : null}
    </section>
  );
}

function Lines({
  table: { columns, unit, whole, lines },
  chosen,
  onChoose,
}: {
  table: SourceTable;
  chosen: string | null;
  onChoose: ((source: string | null) => void) | null;
}) {
  const [all, setAll] = useState(false);
  const idle = lines.filter(
    ({ got, note, problem }) => !got && !note && !problem,
  );
  const folded = lines.length > LINES && idle.length > 1 && !all;
  const shown = folded ? lines.filter((line) => !idle.includes(line)) : lines;
  const errors = lines.some((line) => line.errors > 0);
  return (
    <>
      <table>
        <thead>
          <tr>
            <th scope="col">来源</th>
            <th scope="col" colSpan={2}>
              {columns[0]}
            </th>
            <th scope="col">{columns[1]}</th>
            {errors ? <th scope="col">错误</th> : null}
          </tr>
        </thead>
        <tbody>
          {shown.map((line) => {
            const { source, name, hint, got, beside, note, problem } = line,
              current = chosen === source;
            return (
              <Fragment key={source}>
                <tr data-current={current || undefined}>
                  <th scope="row">
                    {onChoose && got ? (
                      <button
                        type="button"
                        aria-pressed={current}
                        onClick={() => onChoose(current ? null : source)}
                      >
                        {name}
                      </button>
                    ) : (
                      name
                    )}
                    {hint ? <small> {hint}</small> : null}
                  </th>
                  <td className="task-source-bar" aria-hidden="true">
                    <i
                      style={{
                        width: `${Math.min(100, ((got ?? 0) / Math.max(1, whole)) * 100)}%`,
                      }}
                    />
                  </td>
                  <td data-none={!got || undefined}>
                    {got === null ? "—" : `${n(got)} ${unit}`}
                  </td>
                  <td>{beside === null ? "—" : n(beside)}</td>
                  {errors ? <td>{line.errors ? n(line.errors) : ""}</td> : null}
                </tr>
                {note || problem ? (
                  <tr data-note="" data-current={current || undefined}>
                    <td colSpan={errors ? 5 : 4}>
                      {note}
                      {note && problem ? " · " : null}
                      {problem ? (
                        <span data-tone="problem">{problem}</span>
                      ) : null}
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {folded ? (
        <button
          type="button"
          className="task-sources-more"
          onClick={() => setAll(true)}
        >
          另有 {n(idle.length)} 个来源尝试后未获取
        </button>
      ) : null}
    </>
  );
}

/** What is known of all the papers together (page specs “任务详情”). */
export function TaskFacts({
  summary,
  query,
}: {
  summary: TaskSummary;
  query: ReturnType<typeof useWalk>["query"];
}) {
  const running = isUnderWay(summary.status),
    first = query.data?.pages[0];
  const causes = useTaskCauses(
    summary.job_id,
    !running && (first?.unsuccessful ?? 0) > 1,
  );
  const used = useTaskUsage(summary.job_id, running);
  const why = causes && causesText(causes.papers),
    elapsed = first?.elapsed;
  const facts = [
    [
      summary.kind === "acquire-pdf" ? "未获取的原因" : "未成功的原因",
      why && `${why}${causes?.more ? "（前 200 篇）" : ""}`,
    ],
    [
      "每篇用时",
      elapsed &&
        `平均 ${duration(elapsed.average_ms)}，最长 ${duration(elapsed.longest_ms)}`,
    ],
    ["模型用量", used],
  ].filter((fact): fact is [string, string] => !!fact[1]);
  if (!facts.length) return null;
  return (
    <dl className="task-lines">
      {facts.map(([name, text]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{text}</dd>
        </div>
      ))}
    </dl>
  );
}
