import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  IMPORT_LIMITS,
  type IntakeBatch,
  type IntakeBatchLines,
} from "@sciretriever/contracts";
const { prepared }: typeof import("./catalog-write.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./catalog-write.ts"
      : "./catalog-write.js",
    import.meta.url,
  ).href
);
/** Lines of a `lookup` batch read at most: the contract takes no more (6.4.12). */
const LOOKUP_LINES_READ = IMPORT_LIMITS.lookup_lines;
/**
 * A `lookup` batch's lines, counted in SQL so a list of batches reads no item:
 * by its result once a line has one (the work kept for recognition is dropped
 * when the batch ends), before that as `lookupSummary` tells them apart.
 */
function readBatchLines(db: DatabaseSync, id: string): IntakeBatchLines {
  const row = prepared(
    db,
    `SELECT count(*) AS total,
      count(*) FILTER (WHERE done IS NOT NULL OR refused IS NOT NULL OR state IS NOT NULL) AS settled,
      count(*) FILTER (WHERE CASE
        WHEN done IS NOT NULL THEN done IN ('rejected','excluded') AND reason IS NOT 'duplicate-line'
        WHEN refused IS NOT NULL THEN refused<>'duplicate-line'
        ELSE state IS NOT NULL AND state<>'recognized' END) AS unmatched
    FROM (SELECT r.disposition AS done,r.reason AS reason,
        json_extract(i.recognition_json,'$.lookup.reason') AS refused,
        json_extract(i.recognition_json,'$.result.recognition.state') AS state
      FROM intake_items i LEFT JOIN import_record_results r ON r.item_id=i.item_id
      WHERE i.batch_id=? AND i.origin='data' LIMIT ?)`,
  ).get(id, LOOKUP_LINES_READ)!;
  return {
    total: Number(row.total),
    settled: Number(row.settled),
    unmatched: Number(row.unmatched),
  };
}
/** The first paper's title among the first items; else, for lines, the first. */
function readFirstTitle(
  db: DatabaseSync,
  id: string,
  named: boolean,
): string | null {
  const title =
    prepared(
      db,
      `SELECT m.title FROM (SELECT literature_id FROM intake_items WHERE batch_id=?
          ORDER BY sequence,record_index LIMIT ?) i
        CROSS JOIN literature_metadata m ON m.literature_id=i.literature_id
        WHERE m.title IS NOT NULL LIMIT 1`,
    ).get(id, LOOKUP_LINES_READ)?.title ??
    (named
      ? prepared(
          db,
          `SELECT external_id AS line FROM intake_items WHERE batch_id=?
            ORDER BY sequence,record_index LIMIT 1`,
        ).get(id)?.line
      : null);
  const text = String(title ?? "")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .trim();
  return [...text].slice(0, 1000).join("").trim() || null;
}

/**
 * What a list calls a batch by, and how its lines went: `first_title` only
 * where the label says merely how it came in (“指定文献”, or a format's name).
 */
export function batchNaming(
  db: DatabaseSync,
  row: Record<string, SQLOutputValue>,
  imported: unknown,
): Pick<IntakeBatch, "first_title" | "lines"> {
  if (!imported) return {};
  const id = String(row.batch_id),
    request = JSON.parse(String(row.request_json));
  const named = request.format === "lookup";
  const plain =
    row.label === null &&
    ((named && !request.source) || row.default_label === request.format);
  const first_title = plain ? readFirstTitle(db, id, named) : null;
  return {
    ...(first_title === null ? {} : { first_title }),
    ...(named ? { lines: readBatchLines(db, id) } : {}),
  };
}
