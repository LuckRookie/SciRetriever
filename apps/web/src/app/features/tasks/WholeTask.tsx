import type { ReactNode } from "react";
import type { TaskSummary } from "@sciretriever/contracts";
import { Button, ErrorNotice } from "../../components/index.js";
import { isUnderWay, type TaskPageDetail } from "../../data/task-page.js";
import { navigate } from "../../data/url.js";
import { useNow } from "../../data/use-now.js";
import { record } from "../../data/wire.js";
import { failureCode, failureReason } from "../../data/failure-words.js";
import { openBatch } from "../library/Folders.js";
import { CitationSources } from "./CitationSources.js";
import { TaskModelRecord } from "./ModelRecord.js";
import { sourceTable } from "./source-lines.js";

/**
 * What a task did that is no single paper's: where a search put what it
 * found, the papers recognized, a processor's results, a failure of the task
 * itself. Which source gave what is `TaskSources`.
 * `beside` the papers it says nothing when there is nothing of the kind.
 */
export function WholeTask({
  summary,
  task,
  beside = false,
}: {
  summary: TaskSummary;
  task: TaskPageDetail | undefined;
  beside?: boolean;
}) {
  const cooling = task?.citation_source_cooldowns.some(
    ({ status }) => status === "cooling",
  );
  const now = useNow(!!cooling);
  if (!task) return null;
  const { literature_recognition: recognized } = task;
  // A paper's failure is said once, with the paper (2-B5).
  const failures = task.failures.filter(
    ({ target_id }) => typeof target_id !== "string" || !beside,
  );
  // Where a search put what it found.
  const last = task.results.at(-1)?.result,
    batch =
      last && typeof last === "object" && "intake_batch_id" in last
        ? last.intake_batch_id
        : null;
  const sections: ReactNode[] = [
    task.runtime_failure ? (
      <ErrorNotice
        key="runtime"
        message={failureReason(task.runtime_failure)}
      />
    ) : null,
    task.citation_source_cooldowns.length ? (
      <CitationSources
        key="cooling"
        sources={task.citation_source_cooldowns}
        truncated={task.citation_source_cooldowns_truncated}
        now={now}
      />
    ) : null,
    recognized ? (
      <section key="recognized" className="task-facts" aria-label="识别结果">
        <p>
          已处理 {recognized.processed.toLocaleString()} /{" "}
          {recognized.total.toLocaleString()} 篇
        </p>
        <Facts rows={recognized.outcomes} />
        <Facts title="未读出内容的 PDF" rows={recognized.unread} />
        <Facts title="跳过" rows={recognized.skipped} />
      </section>
    ) : null,
    typeof batch === "string" ? (
      <Button key="batch" className="task-out" onPress={() => openBatch(batch)}>
        在文献池查看
      </Button>
    ) : null,
    task.collections.length ? (
      <Collection key="collection" task={task} id={summary.job_id} />
    ) : null,
    summary.result.type === "duplicates" && summary.result.pairs > 0 ? (
      <Button
        key="duplicates"
        className="task-out"
        onPress={() =>
          navigate({ view: "dups", task: null }, { clearSource: true })
        }
      >
        查看疑似重复
      </Button>
    ) : null,
    failures.length ? (
      <ul key="failures" className="task-failures" aria-label="失败原因">
        {[
          ...new Set(
            failures.map((failure) =>
              failureReason(
                failureCode(failure.failure) ?? failureCode(failure),
                String(failure.attempt_id ?? failure.target_id ?? "") || null,
              ),
            ),
          ),
        ].map((reason) => (
          <li key={reason}>{reason}</li>
        ))}
      </ul>
    ) : null,
  ].filter(Boolean);
  if (beside)
    return sections.length ? (
      <div className="task-whole">{sections}</div>
    ) : null;
  return (
    <div className="task-whole">
      {sections.length || sourceTable(task) ? (
        sections
      ) : (
        <p className="process-note">
          {summary.finished_at ? "未记录处理过程" : "尚无结果"}
        </p>
      )}
      <TaskModelRecord
        task={summary.job_id}
        running={isUnderWay(summary.status)}
      />
    </div>
  );
}

function Facts({
  title,
  rows,
}: {
  title?: string;
  rows: readonly (readonly [string, number])[];
}) {
  if (!rows.length) return null;
  return (
    <>
      {title ? <h3>{title}</h3> : null}
      <dl>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value.toLocaleString()} 篇</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function Collection({ task, id }: { task: TaskPageDetail; id: string }) {
  const collection = task.collections.at(-1)!;
  const count = (key: string) =>
    Number(record(collection, "results")[key]) || 0;
  return (
    <section className="task-facts" aria-label="处理结果">
      <Facts
        rows={(
          [
            ["新生成", count("computed")],
            ["复用", count("reused")],
            ["部分覆盖", count("partial")],
            ["未形成结果", count("failed")],
          ] as const
        ).filter(([, value]) => value > 0)}
      />
      {typeof collection.collection_id === "string" ? (
        <Button
          className="task-out"
          onPress={() =>
            navigate(
              {
                view: "ext",
                collection: String(collection.collection_id),
                task: id,
              },
              { clearSource: true },
            )
          }
        >
          查看本次结果
        </Button>
      ) : null}
    </section>
  );
}
