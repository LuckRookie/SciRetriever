import { useQuery } from "@tanstack/react-query";
import { archiveQuery, rows } from "../../data/archive.js";
import { useApi } from "../../data/query.js";
import { record } from "../../data/wire.js";
import { estimateStageName } from "../../strings.js";
import "./usage-estimate.css";

const formatted = (range: unknown) =>
  typeof range === "number"
    ? range.toLocaleString()
    : Array.isArray(range)
      ? range.map((n) => Number(n).toLocaleString()).join("–")
      : range &&
          typeof range === "object" &&
          "median" in range &&
          "p90" in range
        ? [range.median, range.p90]
            .map((n) => Number(n).toLocaleString())
            .filter((n, i, all) => i === 0 || n !== all[0])
            .join("–")
        : null;
/** What one step will work through, in its own unit (“校对 24 页”). */
function stepWork(
  step: Record<string, unknown>,
  basis: unknown,
): string | null {
  const name = estimateStageName(String(step.step ?? step.kind));
  if (step.units === null) return `${name}（页数将在执行时核对）`;
  const units = Number(step.units);
  if (!units) return null;
  const amount = `${units.toLocaleString()} ${step.unit === "page" ? "页" : "篇"}`;
  return step.step === "proofread" && basis !== "accepted-arrangement"
    ? `${name} ${amount}（按全部页数估计）`
    : `${name} ${amount}`;
}
/**
 * Archive V2 (2-B4): the steps to be done, each with how much of it, then
 * the model use as one total for the whole task, as the translation dialog
 * writes it (design core rule 8: usage is a task's total, never per step).
 * Steps that call no model and steps already done are left out.
 */
function ArchiveEstimate({ value }: { value: Record<string, unknown> }) {
  const total = record(value.total, "estimate total");
  const steps = rows(value, "components")
    .filter((c) => c.basis !== "deterministic")
    .map((c) => stepWork(c, value.page_basis))
    .filter((line): line is string => line !== null);
  return (
    <section className="usage-estimate" aria-label="启动前用量预估">
      <p>
        {Number(value.count)} 篇文献 · 可整篇复用 {Number(value.reused_count)}{" "}
        篇
      </p>
      {steps.length ? (
        <ul className="usage-estimate-steps" aria-label="各步工作量">
          {steps.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : (
        <p>各步均可复用已有结果。</p>
      )}
      <p className="usage-estimate-total">
        {formatted(total.calls) === null
          ? "合计暂时无法预估"
          : `合计约 ${formatted(total.calls)} 次模型调用 · 输入 ${formatted(total.input_tokens) ?? "未知"} / 输出 ${formatted(total.output_tokens) ?? "未知"} token`}
      </p>
      <p className="ui-description">
        范围取同方法、同模型成功历史的中位数至第 90 百分位。
      </p>
    </section>
  );
}

/**
 * “解析并翻译” (ADR 0089): how many papers, about how many pages (a paper
 * not parsed yet is taken at the usual length), and what translating them
 * will use. Parsing itself calls no model.
 */
function ParseEstimate({ value }: { value: Record<string, unknown> }) {
  const total = record(value.total, "estimate total"),
    input = formatted(total.input_tokens),
    output = formatted(total.output_tokens);
  return (
    <section className="usage-estimate" aria-label="启动前用量预估">
      <p>
        {`${Number(value.count).toLocaleString()} 篇文献 · `}
        {typeof value.total_pdf_pages === "number"
          ? `约 ${value.total_pdf_pages.toLocaleString()} 页`
          : "页数将在执行时核对"}
      </p>
      <p className="usage-estimate-total">
        {input === null || output === null
          ? "翻译用量暂时无法预估"
          : `翻译约用 输入 ${input} / 输出 ${output} token`}
      </p>
    </section>
  );
}

/** What every confirmation says when the estimate cannot be read. */
export const ESTIMATE_UNAVAILABLE =
  "当前无法预估 token。仍可确认启动，实际用量记录在任务中。";
/** While the estimate is read. */
export const ESTIMATE_PENDING = "正在核对历史用量与复用情况…";

/** The estimate of a request, read once for whoever asks for it. */
export function useUsageEstimate(request: unknown) {
  const api = useApi();
  const normalized = JSON.stringify(request, (key, value) =>
    ["idempotency_key", "name"].includes(key) ? undefined : value,
  );
  return useQuery({
    queryKey: ["usage-estimate", normalized],
    enabled: !!request,
    retry: false,
    staleTime: 30000,
    queryFn: ({ signal }) =>
      archiveQuery(api, "usage-estimate", request, signal).then((v) =>
        record(v, "usage estimate"),
      ),
  });
}

/** Informational estimate only; execution still needs the enclosing explicit confirmation. */
export function UsageEstimate({ request }: { request: unknown }) {
  const query = useUsageEstimate(request);
  if (!request) return null;
  if (query.isPending) return <p role="status">{ESTIMATE_PENDING}</p>;
  if (query.error || !query.data)
    return <p className="ui-description">{ESTIMATE_UNAVAILABLE}</p>;
  const value = query.data;
  if (value.schema_version === 2 && value.kind === "archive")
    return <ArchiveEstimate value={value} />;
  if (value.kind === "parse-documents") return <ParseEstimate value={value} />;
  return (
    <section className="usage-estimate" aria-label="启动前用量预估">
      <p>
        {typeof value.operation_count === "number"
          ? `${value.operation_count} 项处理 · `
          : ""}
        {typeof value.count === "number" ? `${value.count} 篇文献 · ` : ""}
        {typeof value.reused_count === "number"
          ? `可复用 ${value.reused_count} 篇`
          : "各步复用将在执行时核对"}
      </p>
      {rows(value, "components").map((c, i) => (
        <p key={i}>
          {estimateStageName(String(c.kind))}：输入{" "}
          {formatted(c.input_tokens) ?? "无法预估"} / 输出{" "}
          {formatted(c.output_tokens) ?? "无法预估"} token{" "}
          <span className="ui-description">
            （{Number(c.sample_count)} 个历史样本）
          </span>
        </p>
      ))}
      <p className="ui-description">
        范围采用历史中位数至第 90
        百分位；无样本时无法预估。只供确认参考，不设用量或完成时限。
      </p>
    </section>
  );
}
