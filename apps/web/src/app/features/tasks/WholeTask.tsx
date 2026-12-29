import type { ReactNode } from "react";
import type { TaskSummary } from "@sciretriever/contracts";
import { Button, ErrorNotice } from "../../components/index.js";
import { sourceName } from "../../data/acquisition-wording.js";
import { DISCOVERY_ENDS } from "../../data/process-text.js";
import { isUnderWay, type TaskPageDetail } from "../../data/task-page.js";
import { navigate } from "../../data/url.js";
import { useNow } from "../../data/use-now.js";
import { record } from "../../data/wire.js";
import { failureCode, failureReason } from "../../data/failure-words.js";
import { errorMessage } from "../../strings.js";
import { openBatch } from "../library/Folders.js";
import { CitationSources } from "./CitationSources.js";
import { TaskModelRecord } from "./ModelRecord.js";

/**
 * What a task did that is no single paper's: the sources of a search, the
 * papers recognized, a processor's results, a failure of the task itself.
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
  const sections: ReactNode[] = [
    task.runtime_failure ? (
      <ErrorNotice
        key="runtime"
        message={errorMessage(new Error(task.runtime_failure))}
      />
    ) : null,
    task.discovery_sources.length ? (
      <Discovery key="sources" summary={summary} task={task} />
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
      {sections.length ? (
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

/** Each source of a search: what it found, what of it is new, why not all. */
function Discovery({
  summary,
  task,
}: {
  summary: TaskSummary;
  task: TaskPageDetail;
}) {
  const last = task.results.at(-1)?.result,
    batch =
      last && typeof last === "object" && "intake_batch_id" in last
        ? last.intake_batch_id
        : null;
  const found = summary.result.type === "discovery";
  return (
    <section aria-label="来源">
      <table className="step-table" data-discovery="">
        <thead>
          <tr>
            <th scope="col">来源</th>
            <th scope="col">{found ? "找到" : "查到"}</th>
            <th scope="col">其中新的</th>
            <th scope="col">说明</th>
          </tr>
        </thead>
        <tbody>
          {task.discovery_sources.map(
            ({ source, found, new: fresh, incomplete }) => (
              <tr key={source}>
                <th scope="row">{sourceName(source)}</th>
                <td>{found.toLocaleString()} 条</td>
                <td>{fresh === null ? "—" : `${fresh.toLocaleString()} 篇`}</td>
                <td
                  data-tone={
                    incomplete?.reason === "failed" ? "problem" : undefined
                  }
                >
                  {incomplete
                    ? [
                        DISCOVERY_ENDS[incomplete.reason],
                        incomplete.reason === "failed" && incomplete.code
                          ? knownReason(incomplete.code)
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")
                    : ""}
                </td>
              </tr>
            ),
          )}
        </tbody>
      </table>
      {typeof batch === "string" ? (
        <Button className="task-out" onPress={() => openBatch(batch)}>
          在文献池查看
        </Button>
      ) : null}
    </section>
  );
}
const REASONS: Readonly<Record<string, string>> = {
  "metadata-provider-authentication": "密钥被拒绝",
  "metadata-provider-credential-unavailable": "未配置密钥",
  "metadata-provider-not-configured": "未配置",
  "metadata-provider-rate-limited": "被限制访问频率",
};
/** A reason a person can use; what else went wrong stays “请求失败”. */
const knownReason = (code: string) => REASONS[code] ?? null;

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
