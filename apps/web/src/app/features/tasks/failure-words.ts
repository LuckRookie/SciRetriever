import { knownServiceMessage, problemPhrase } from "../../strings.js";

/**
 * The code task-run gives a failed target that recorded no failure of its
 * own: no reason was kept, so none is named.
 */
const UNRECORDED = new Set(["processing-failed"]);

/** A failure's stable code, wherever the record keeps it; null without one. */
export function failureCode(failure: unknown): string | null {
  if (typeof failure === "string") return failure;
  if (failure && typeof failure === "object" && "code" in failure)
    return String(failure.code);
  return null;
}

/**
 * Why a step or a paper failed (2-B5): the reason in words; a code without
 * words as its error code; with no reason kept, “原因未记录” and the
 * diagnostic number, the end of the id “复制诊断信息” carries in full.
 */
export function failureReason(
  code: string | null,
  diagnostic: string | null = null,
): string {
  if (code && !UNRECORDED.has(code))
    return problemPhrase(code) ?? knownServiceMessage(code) ?? `错误码 ${code}`;
  return diagnostic
    ? `原因未记录（诊断编号 ${diagnosticNumber(diagnostic)}）`
    : "原因未记录";
}

/** The last eight characters of an id: enough to find it in the copied diagnostics. */
function diagnosticNumber(id: string): string {
  return id.slice(-8);
}
