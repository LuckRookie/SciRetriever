import type { DatabaseSync } from "node:sqlite";
import { parseDocumentReceipt } from "@sciretriever/contracts";
type Row = Record<string, unknown>;
const USAGE_SQL =
  "SELECT COALESCE(sum(calls),0) AS calls,COALESCE(sum(input_tokens),0) AS input_tokens,COALESCE(sum(output_tokens),0) AS output_tokens FROM (SELECT calls,input_tokens,output_tokens FROM task_model_usage WHERE job_id=? AND (? IS NULL OR literature_id=?) UNION ALL SELECT calls,input_tokens,output_tokens FROM agent_sessions WHERE job_id=? AND status='running' AND (? IS NULL OR COALESCE(literature_id,'')=?))";
export function projectTaskUsage(u: Row | undefined) {
  const calls = Number(u?.calls ?? 0),
    i = Number(u?.input_tokens ?? 0),
    o = Number(u?.output_tokens ?? 0),
    miss = calls > 0 && !i && !o;
  return {
    calls,
    input_tokens: miss ? null : i,
    output_tokens: miss ? null : o,
  };
}
export const readModelUsage = (
  db: DatabaseSync,
  id: string,
  lit: string | null = null,
) => db.prepare(USAGE_SQL).get(id, lit, lit, id, lit, lit) as Row;
/** Step rows keep progress; bound events own parse receipts and incomplete-usage flags. */
export function readTaskSteps(
  db: DatabaseSync,
  id: string,
  lit: string,
): Row[] {
  const rows = db
    .prepare(
      "SELECT job_id,literature_id,asset_id,step,status,reason,calls,input_tokens,output_tokens,elapsed_ms,updated_at FROM task_steps WHERE job_id=? AND literature_id=? ORDER BY updated_at",
    )
    .all(id, lit) as Row[];
  if (!rows.some((r) => r.step === "parse" || Number(r.calls) > 0))
    return rows.map((r) => ({ ...r, usage_complete: true }));
  const parseEv = new Map<string, Row>(),
    incomplete = new Set<string>();
  for (const row of db
    .prepare(
      "SELECT payload_json FROM execution_events WHERE job_id=? AND kind='archive-progress' AND json_extract(payload_json,'$.literature_id')=? ORDER BY sequence DESC",
    )
    .all(id, lit)) {
    const p = JSON.parse(String(row.payload_json)) as Row,
      a = String(p.asset_id),
      s = String(p.step),
      u = p.usage as Row | undefined;
    if (s === "parse" && !parseEv.has(a)) parseEv.set(a, p);
    if (
      p.phase !== "started" &&
      (u?.usage_complete === false ||
        u?.input_tokens === null ||
        u?.output_tokens === null)
    )
      incomplete.add(`${a}\0${s}`);
  }
  return rows.map((row) => {
    const k = `${String(row.asset_id)}\0${String(row.step)}`,
      miss =
        Number(row.calls) > 0 &&
        (incomplete.has(k) ||
          (!Number(row.input_tokens) && !Number(row.output_tokens))),
      base = {
        ...row,
        ...(miss ? projectTaskUsage({ calls: row.calls }) : {}),
        usage_complete: !miss,
      },
      p = row.step === "parse" ? parseEv.get(String(row.asset_id)) : undefined;
    if (!p || !("receipt" in p)) return base;
    const receipt = parseDocumentReceipt(p.receipt);
    if (receipt.literature_id !== lit || receipt.asset_id !== row.asset_id)
      throw new Error("review-invalid");
    return { ...base, receipt };
  });
}
