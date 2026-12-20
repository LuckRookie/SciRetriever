import { Disclosure } from "../../components/index.js";
import { record, type JsonRecord } from "../../data/wire.js";
import { operationLabels, type TaskDetail } from "../../data/tasks.js";
import { skipReasons } from "../../strings.js";
import { failureCode, failureReason } from "./failure-words.js";

const CONFIG_CODES = [
  "knowledge-unconfigured",
  "agent-role-unconfigured",
  "agent-unconfigured",
  "agent-configuration",
];

/**
 * The task's skipped and failed items under “未处理 n 项” and “失败 n 项”.
 * A paper's failure is said once, on its row of 逐篇结果 (2-B5): with those
 * rows shown, “失败” lists only what no row carries.
 */
export function TaskProblems({
  task,
  rowsShown,
}: {
  task: TaskDetail;
  rowsShown: boolean;
}) {
  const failures = rowsShown
    ? task.failures.filter((f) => typeof f.target_id !== "string")
    : task.failures;
  return (
    <>
      {(
        [
          ["未处理", task.skipped],
          ["失败", failures],
        ] as const
      ).map(([label, list]) =>
        list.length ? (
          <Disclosure
            key={label}
            title={`${label} ${list.length} 项`}
            defaultExpanded={label === "失败"}
          >
            {list.map((value, index) => (
              <p key={index}>{detailsText(value, task)}</p>
            ))}
          </Disclosure>
        ) : null,
      )}
      {task.failures.some((value) =>
        CONFIG_CODES.some((code) =>
          JSON.stringify(value).includes(`"${code}"`),
        ),
      ) ? (
        // The summary carries “前往模型设置”: one action per failure.
        <p>
          分析模型尚未配置或配置不可用。请在设置中配置模型与角色，保存并重启 Web
          后，回到此任务重试；未修复配置时重试仍会失败。
        </p>
      ) : null}
    </>
  );
}

function detailsText(value: JsonRecord, task: TaskDetail): string {
  // Why it was skipped: the operation's receipt, else the skip's own event.
  const receipt = task.results.find((r) => r.target_id === value.target_id),
    outcome =
      receipt?.disposition === "skipped" &&
      receipt.result &&
      typeof receipt.result === "object" &&
      "outcome" in receipt.result
        ? String(receipt.result.outcome)
        : String(value.skipped_reason);
  if (skipReasons[outcome]) return skipReasons[outcome];
  // Where and why it failed (2-B5): the task's operation, then the reason
  // in words, a code without words, or “原因未记录” with a number to find
  // in the diagnostics.
  const stage = taskStage(task),
    id = [value.attempt_id, value.target_id].find((v) => typeof v === "string");
  const code =
      failureCode(value.failure) ??
      (typeof value.code === "string" ? value.code : null),
    // A reason written in words by the server is shown as it is.
    said = ["reason", "message", "detail"]
      .map((name) => value[name])
      .find((v) => typeof v === "string" && /[\u3400-\u9fff]/u.test(v));
  const reason =
    !code && typeof said === "string"
      ? said
      : failureReason(code, typeof id === "string" ? id : null);
  return stage ? `${stage} · ${reason}` : reason;
}
/** The task's operation by name (“解析全文”), when it runs one kind. */
function taskStage(task: TaskDetail): string | null {
  try {
    const selector = record(task.job.selector, "selector");
    const operations = record(selector.request ?? {}, "request").operations;
    const names = Array.isArray(operations)
      ? [
          ...new Set(
            operations.map(
              (o) =>
                operationLabels[String((o as JsonRecord | null)?.operation)],
            ),
          ),
        ]
      : [];
    return names.length === 1 ? (names[0] ?? null) : null;
  } catch {
    return null;
  }
}
