import type {
  SourceProblem,
  SourceProblemDisplay,
  SourceTechnicalDetails,
} from "@sciretriever/contracts";
import { CopyDiagnostics } from "../../components/index.js";
import "./problem.css";

/**
 * Requests fail in ways that cannot be enumerated, so the interface never sorts them:
 * every failure reads “错误”, and only the three cases a person can act on get a name.
 * Reason codes are never shown: “复制诊断信息” copies them (design core rule 8).
 */
const problemNames: Readonly<Record<SourceProblemDisplay, string>> = {
  error: "错误",
  "not-configured": "未配置",
  "credential-invalid": "凭据无效",
  "no-fulltext-permission": "无全文权限",
};

export function problemText(display: string): string {
  return problemNames[display as SourceProblemDisplay] ?? "错误";
}

/** One short failure label; shared by source tests, task details, source statistics and the browser page. */
export function ProblemLabel({
  display,
}: {
  display: SourceProblemDisplay | string;
}) {
  return (
    <span className="problem-label" data-display={display}>
      {problemText(display)}
    </span>
  );
}

/**
 * A failure's reason codes, one `reason: …` line each, for “复制诊断信息”;
 * empty when it carries none.
 */
export function problemCodes(
  problem: { readonly technical_details: SourceTechnicalDetails } | null,
): string {
  return (problem?.technical_details.diagnostics ?? [])
    .map(
      (d) =>
        `reason: ${[
          d.code,
          d.scope,
          d.field,
          d.http_status === undefined ? null : `HTTP ${d.http_status}`,
        ]
          .filter(Boolean)
          .join(" · ")}`,
    )
    .join("\n");
}
/**
 * “复制诊断信息” beside a failure where its object has no menu (page specs
 * “错误的呈现”): the reason codes, after the `context` lines given (the
 * session, the paper); nothing when there is neither.
 */
export function ProblemDiagnostics({
  problem,
  context,
}: {
  problem: SourceProblem | null;
  context?: Readonly<Record<string, string | null | undefined>>;
}) {
  const lines = [
    ...Object.entries(context ?? {}).flatMap(([key, value]) =>
      value ? [`${key}: ${value}`] : [],
    ),
    problemCodes(problem),
  ].filter(Boolean);
  if (!problemCodes(problem)) return null;
  return <CopyDiagnostics text={() => lines.join("\n")} />;
}
