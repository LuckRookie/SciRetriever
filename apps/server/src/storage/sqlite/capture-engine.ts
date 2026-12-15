const {
  beginCatalogWrite,
  commitCatalogWrite,
}: typeof import("./catalog-write.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./catalog-write.ts"
      : "./catalog-write.js",
    import.meta.url,
  ).href
);
import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import {
  parseIntakeBatchId,
  type Identifier,
  type IntakePageResult as CaptureResult,
  type ImportFileStatus,
  type IntakeBatch,
  type IntakeExcluded,
  type IntakeBatchItem,
} from "@sciretriever/contracts";
import type * as Intake from "./intake-engine.js";
import type { IntakeItemWork } from "./intake-items.js";
const {
  insertImportBatch,
  insertImportFiles,
  readImportStorage,
}: typeof import("./import-engine.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./import-engine.ts"
      : "./import-engine.js",
    import.meta.url,
  ).href
);

export interface StoredCapture {
  item_id: string;
  connection_id: string;
  request_sha256: string;
  batch_id: string;
  literature_id: string | null;
  disposition: CaptureResult["disposition"];
  created_at: string;
  result: Omit<CaptureResult, "file"> | null;
  file: CaptureResult["file"];
}
export interface RecentCaptureCompletion {
  readonly job_id: string | null;
}
export type CaptureRead =
  | { op?: "get"; item_id: string; connection_id: string }
  | {
      op: "recent-completion";
      literature_id: string;
      exclude_item_id: string;
      since: string;
      now: string;
    };
export type CaptureWrite =
  | {
      op: "decision";
      item_id: string;
      connection_id: string;
      candidates: IntakeBatchItem["possible_duplicates"];
      decision:
        | { kind: "new" }
        | { kind: "merge"; literature_id: string }
        | null;
      now: string;
    }
  | {
      op: "file-rejected";
      item_id: string;
      connection_id: string;
      reason: string;
      result: Omit<CaptureResult, "file">;
    }
  | {
      op: "completion";
      item_id: string;
      connection_id: string;
      completion: CaptureResult["metadata"];
    }
  | {
      op: "pending";
      item_id: string;
      connection_id: string;
      work: IntakeItemWork;
    }
  | {
      op: "ensure";
      item_id: string;
      connection_id: string;
      request_id: string;
      request_sha256: string;
      day: string;
      now: string;
      title: string | null;
      file_name: string | null;
      batch: IntakeBatch;
    }
  | {
      op: "accepted";
      item_id: string;
      connection_id: string;
      literature_id: string;
      disposition: NonNullable<CaptureResult["disposition"]>;
      replay: boolean;
      file: ImportFileStatus | null;
      source_url?: string | null;
      excluded?: readonly IntakeExcluded[];
      now: string;
    }
  | {
      op: "result";
      item_id: string;
      connection_id: string;
      result: Omit<CaptureResult, "file">;
    };
export function hasNewIdentifiers(
  incoming: readonly Identifier[],
  existing: readonly Identifier[] | null,
): boolean {
  return (
    existing === null ||
    incoming.some(
      (item) =>
        !existing.some(
          (p) => p.namespace === item.namespace && p.value === item.value,
        ),
    )
  );
}
export function pendingPdfFile(
  itemId: string,
  literatureId: string,
  file: {
    readonly file_id: string;
    readonly file_name: string;
    readonly size_bytes: number | null;
    readonly sha256: string | null;
  },
  primarySha256: string | undefined,
): ImportFileStatus {
  const differs = Boolean(
    primarySha256 && file.sha256 !== null && file.sha256 !== primarySha256,
  );
  return {
    file_id: file.file_id,
    external_id: `${itemId}/pdf`,
    record_external_id: itemId,
    literature_id: literatureId,
    file_name: file.file_name,
    use: "primary-pdf",
    size_bytes: file.size_bytes,
    expected_sha256: file.sha256,
    action: primarySha256 && !differs ? "hash" : "upload",
    status: "pending",
    sha256: null,
    reason: differs ? "differs-from-primary" : null,
  };
}
export function makeCaptureBatch(
  batch_id: IntakeBatch["batch_id"],
  day: string,
  at: string,
): IntakeBatch {
  return {
    batch_id,
    kind: "import",
    label: `网页收藏 ${day}`,
    default_label: `网页收藏 ${day}`,
    renamed: false,
    origin: "web",
    created_at: at,
    finished_at: null,
    state: "running",
    result: null,
    confirmation: "per-item",
    folder_ids: [],
    confirmed_at: at,
    initiated_by: "web-key",
    source: {
      system: "web-page",
      library_id: "",
      identity: "adhoc",
      name: "网页收藏",
    },
    progress: {
      phase: "files",
      processed_items: 0,
      total_items: 0,
      files: { uploaded: 0, existing: 0, conflicts: 0, pending: 0 },
    },
    file_items: 0,
    recognition: null,
    request: { format: "web-page", file_name: null },
    counts: {
      hits: 0,
      created: 0,
      enriched: 0,
      matched: 0,
      rejected: 0,
      restored: 0,
      conflicts: 0,
      possible_duplicates: 0,
      pending_decision: 0,
      needs_metadata: 0,
    },
    full_text: { total: 0, obtained: 0, missing: 0, exhausted: 0 },
    estimates: { acquire_pdf: 0, parse: 0 },
    pdf: { has_pdf: 0, unavailable: 0, pending: 0 },
    discovery_run_id: null,
    source_failures: 0,
  };
}
function fail(code: string): never {
  throw Object.assign(new Error("Intake page storage rejected"), { code });
}
function readRecentCompletion(
  db: DatabaseSync,
  r: Extract<CaptureRead, { op: "recent-completion" }>,
): RecentCaptureCompletion | null {
  const sinceMs = Date.parse(r.since),
    nowMs = Date.parse(r.now);
  if (!Number.isFinite(sinceMs) || !Number.isFinite(nowMs)) return null;
  const rows = db
    .prepare(
      `SELECT i.item_id, i.created_at,
              json_extract(p.result_json,'$.metadata.status') AS meta_status,
              json_extract(p.result_json,'$.metadata.job_id') AS job_id,
              json_extract(p.result_json,'$.metadata.code') AS meta_code,
              j.job_id AS verified_job_id, j.status AS job_status,
              j.idempotency_key AS job_key, j.finished_at AS job_finished_at
       FROM intake_items i JOIN intake_page_requests p USING(item_id)
       LEFT JOIN execution_jobs j ON j.job_id=json_extract(p.result_json,'$.metadata.job_id')
       WHERE i.origin='page' AND i.literature_id=? AND i.item_id!=? AND p.result_json IS NOT NULL
       ORDER BY i.created_at ASC, i.rowid ASC`,
    )
    .all(r.literature_id, r.exclude_item_id) as Record<string, string | null>[];
  type Attempt = {
    orderMs: number;
    expiryMs: number;
    seq: number;
    qualifies: boolean;
    job_id: string | null;
  };
  const attempts: Attempt[] = [],
    seenJobIds = new Set<string>();
  let seq = 0;
  for (const row of rows) {
    const jobId =
      typeof row.job_id === "string" && row.job_id.length > 0
        ? row.job_id
        : null;
    if (
      jobId &&
      row.meta_status === "completed" &&
      (seenJobIds.has(jobId) ||
        (row.job_key !== null && row.job_key !== `web-capture-${row.item_id}`))
    )
      continue;
    if (jobId) seenJobIds.add(jobId);
    const createdMs = Date.parse(String(row.created_at)),
      finishedMs = row.job_finished_at
        ? Date.parse(String(row.job_finished_at))
        : Number.NaN,
      expiryMs =
        Number.isFinite(finishedMs) && finishedMs <= nowMs
          ? finishedMs
          : createdMs;
    if (!Number.isFinite(createdMs)) continue;
    const qualifies =
      jobId !== null &&
      row.verified_job_id !== null &&
      row.job_status === "completed" &&
      (row.meta_status === "completed" || row.meta_status === "partial") &&
      row.meta_code !== "intake-needs-metadata";
    attempts.push({
      orderMs: createdMs,
      expiryMs,
      seq: seq++,
      qualifies,
      job_id: jobId,
    });
  }
  const directJobs = db
    .prepare(
      `SELECT job_id, status, created_at, coalesce(finished_at, created_at) AS done_at
       FROM execution_jobs
       WHERE idempotency_key NOT LIKE 'web-capture-%'
         AND status IN ('completed','failed','interrupted','cancelled','queued','running','paused')
         AND created_at <= ? AND coalesce(finished_at, created_at) BETWEEN ? AND ?
         AND EXISTS(SELECT 1 FROM json_each(selector_json,'$.request.operations') op
           WHERE op.type='object' AND json_extract(op.value,'$.operation')='acquire-metadata'
             AND json_extract(op.value,'$.request.kind')='lookup'
             AND EXISTS(SELECT 1 FROM json_each(op.value,'$.request.literature_ids') lid WHERE lid.value=?))
       ORDER BY created_at ASC`,
    )
    .all(r.now, r.since, r.now, r.literature_id) as Record<string, string>[];
  for (const job of directJobs) {
    const jobId = String(job.job_id),
      orderMs = Date.parse(String(job.created_at)),
      expiryMs = Date.parse(String(job.done_at));
    if (seenJobIds.has(jobId) || !Number.isFinite(orderMs)) continue;
    attempts.push({
      orderMs,
      expiryMs: Number.isFinite(expiryMs) ? expiryMs : orderMs,
      seq: seq++,
      qualifies: job.status === "completed",
      job_id: jobId,
    });
  }
  let latest: Attempt | null = null;
  for (const a of attempts) {
    if (a.orderMs > nowMs) continue;
    if (
      !latest ||
      a.orderMs > latest.orderMs ||
      (a.orderMs === latest.orderMs && a.seq > latest.seq)
    )
      latest = a;
  }
  return latest && latest.qualifies && latest.expiryMs >= sinceMs
    ? { job_id: latest.job_id }
    : null;
}
export function readCapture(
  db: DatabaseSync,
  r: CaptureRead,
): StoredCapture | RecentCaptureCompletion | null {
  if (r.op === "recent-completion") return readRecentCompletion(db, r);
  const row = db
    .prepare(
      "SELECT p.connection_id,p.request_id,p.request_sha256,p.item_id,p.batch_id,p.result_json,i.literature_id,i.disposition,i.created_at FROM intake_page_requests p JOIN intake_items i USING(item_id) WHERE p.item_id=? AND p.connection_id=?",
    )
    .get(r.item_id, r.connection_id);
  if (!row) fail("intake-item-missing");
  const file = db
    .prepare("SELECT file_id FROM import_files WHERE item_id=?")
    .get(r.item_id);
  const item = db
    .prepare(
      "SELECT file_name,recognition_json FROM intake_items WHERE item_id=?",
    )
    .get(r.item_id);
  const work: IntakeItemWork | null = item?.recognition_json
    ? JSON.parse(String(item.recognition_json))
    : null;
  return {
    item_id: String(row.item_id),
    connection_id: String(row.connection_id),
    request_sha256: String(row.request_sha256),
    batch_id: String(row.batch_id),
    literature_id:
      row.literature_id === null ? null : String(row.literature_id),
    disposition: ["created", "enriched", "matched", "restored"].includes(
      String(row.disposition),
    )
      ? (row.disposition as StoredCapture["disposition"])
      : null,
    created_at: String(row.created_at),
    result:
      row.result_json === null ? null : JSON.parse(String(row.result_json)),
    file: file
      ? (readImportStorage(db, {
          op: "file",
          batch_id: String(row.batch_id),
          file_id: String(file.file_id),
        }) as ImportFileStatus)
      : work?.page?.is_pdf &&
          row.literature_id === null &&
          row.disposition === null
        ? {
            file_id: r.item_id,
            external_id: `${r.item_id}/pdf`,
            record_external_id: r.item_id,
            literature_id: null,
            file_name: String(item!.file_name),
            size_bytes: work.declared_file?.size_bytes ?? null,
            expected_sha256: work.declared_file?.sha256 ?? null,
            action: "upload",
            status: "pending",
            sha256: null,
            reason: null,
          }
        : null,
  };
}
function readStoredCapture(
  db: DatabaseSync,
  r: { item_id: string; connection_id: string },
): StoredCapture {
  return readCapture(db, {
    item_id: r.item_id,
    connection_id: r.connection_id,
  }) as StoredCapture;
}
export function writeCapture(
  db: DatabaseSync,
  r: CaptureWrite,
  intake: typeof Intake,
) {
  beginCatalogWrite(db);
  try {
    if (r.op === "ensure") {
      const old = db
        .prepare(
          "SELECT request_sha256 FROM intake_page_requests WHERE connection_id=? AND request_id=?",
        )
        .get(r.connection_id, r.request_id);
      if (old && old.request_sha256 !== r.request_sha256)
        fail("intake-request-conflict");
      if (!old) {
        const opener =
          r.connection_id === "web-key"
            ? "web-key"
            : `device:${r.connection_id}`;
        let opened = db
          .prepare(
            "SELECT batch_id FROM intake_open_batches WHERE opener=? AND day=?",
          )
          .get(opener, r.day);
        if (!opened) {
          const source = {
            system: "web-page",
            library_id: "",
            identity: "adhoc" as const,
            name: "网页收藏",
          };
          insertImportBatch(
            db,
            {
              op: "create",
              batch: r.batch,
              library_key: createHash("sha256")
                .update(r.batch.batch_id)
                .digest("hex"),
              source,
              format: "web-page",
              scope: "single-page capture",
              file_name: null,
              import_user_tags: false,
              identity_scope: `adhoc:${r.batch.batch_id}`,
            },
            intake.writeIntakeBatch,
          );
          db.prepare(
            "INSERT INTO intake_open_batches(opener,day,batch_id) VALUES(?,?,?)",
          ).run(opener, r.day, r.batch.batch_id);
          opened = { batch_id: r.batch.batch_id };
        }
        const batchId = String(opened.batch_id);
        if (
          db
            .prepare("SELECT state FROM intake_batches WHERE batch_id=?")
            .get(batchId)?.state !== "running"
        )
          fail("intake-batch-state");
        db.prepare(
          "INSERT INTO intake_items(item_id,batch_id,origin,external_id,title,file_name,created_at) VALUES(?,?,'page',?,?,?,?)",
        ).run(r.item_id, batchId, r.item_id, r.title, r.file_name, r.now);
        db.prepare(
          "INSERT INTO intake_page_requests(connection_id,request_id,request_sha256,item_id,batch_id) VALUES(?,?,?,?,?)",
        ).run(
          r.connection_id,
          r.request_id,
          r.request_sha256,
          r.item_id,
          batchId,
        );
        db.prepare(
          "UPDATE import_sessions SET record_count=record_count+1,updated_at=? WHERE batch_id=?",
        ).run(r.now, batchId);
      }
    } else {
      const old = readStoredCapture(db, r);
      if (r.op === "decision") {
        if (
          db
            .prepare("SELECT state FROM intake_batches WHERE batch_id=?")
            .get(old.batch_id)?.state !== "running" ||
          old.literature_id !== null
        )
          fail("intake-batch-state");
        db.prepare(
          "UPDATE intake_items SET possible_duplicates_json=?,needs_decision=0 WHERE item_id=?",
        ).run(JSON.stringify(r.candidates), r.item_id);
      } else if (r.op === "file-rejected") {
        const position = Number(
          db
            .prepare(
              "SELECT coalesce(max(record_index),-1)+1 n FROM import_record_results WHERE batch_id=? AND sequence=0",
            )
            .get(old.batch_id)!.n,
        );
        db.prepare(
          "UPDATE intake_items SET disposition='conflict' WHERE item_id=? AND literature_id IS NULL",
        ).run(r.item_id);
        db.prepare(
          "INSERT INTO import_record_results(batch_id,sequence,record_index,item_id,external_id,disposition,reason) VALUES(?,0,?,?,?,'conflict',?) ON CONFLICT DO NOTHING",
        ).run(old.batch_id, position, r.item_id, r.item_id, r.reason);
        db.prepare(
          "UPDATE intake_page_requests SET result_json=? WHERE item_id=? AND connection_id=?",
        ).run(JSON.stringify(r.result), r.item_id, r.connection_id);
      } else if (r.op === "completion") {
        db.prepare(
          "UPDATE intake_page_requests SET result_json=json_set(result_json,'$.metadata',json(?)) WHERE item_id=? AND connection_id=? AND json_extract(result_json,'$.metadata.status')='pending'",
        ).run(JSON.stringify(r.completion), r.item_id, r.connection_id);
      } else if (r.op === "pending") {
        db.prepare(
          "UPDATE intake_items SET recognition_json=? WHERE item_id=? AND literature_id IS NULL",
        ).run(JSON.stringify(r.work), r.item_id);
      } else if (r.op === "accepted" && old.literature_id === null) {
        const member = r.replay
          ? db
              .prepare(
                "SELECT disposition FROM intake_batch_members WHERE batch_id=? AND literature_id=?",
              )
              .get(old.batch_id, r.literature_id)
          : null;
        const disposition = member?.disposition ?? r.disposition;
        db.prepare(
          "UPDATE intake_items SET literature_id=?,disposition=? WHERE item_id=?",
        ).run(r.literature_id, disposition, r.item_id);
        const position = Number(
          db
            .prepare(
              "SELECT coalesce(max(record_index),-1)+1 n FROM import_record_results WHERE batch_id=? AND sequence=0",
            )
            .get(old.batch_id)!.n,
        );
        const meta = db
          .prepare(
            "SELECT meta_literature_id FROM literatures WHERE literature_id=?",
          )
          .get(r.literature_id)!.meta_literature_id;
        db.prepare(
          "INSERT INTO import_record_results(batch_id,sequence,record_index,item_id,external_id,disposition,literature_id,meta_literature_id,reason) VALUES(?,0,?,?,?,?,?,?,NULL)",
        ).run(
          old.batch_id,
          position,
          r.item_id,
          r.item_id,
          disposition,
          r.literature_id,
          meta!,
        );
        if (r.file) insertImportFiles(db, old.batch_id, r.item_id, [r.file]);
        if (r.file && r.source_url)
          db.prepare(
            "UPDATE import_files SET source_url=? WHERE file_id=?",
          ).run(r.source_url, r.file.file_id);
        if (r.excluded?.length) {
          const row = db
            .prepare(
              "SELECT summary_json FROM import_sessions WHERE batch_id=?",
            )
            .get(old.batch_id);
          const summary = row?.summary_json
            ? JSON.parse(String(row.summary_json))
            : { excluded: [] };
          summary.excluded ??= [];
          for (const e of r.excluded) {
            const found = summary.excluded.find(
              (v: IntakeExcluded) => v.kind === e.kind,
            );
            if (found) found.count += e.count;
            else summary.excluded.push(e);
          }
          db.prepare(
            "UPDATE import_sessions SET summary_json=? WHERE batch_id=?",
          ).run(JSON.stringify(summary), old.batch_id);
        }
        intake.recordIntakeMember(db, {
          batch_id: parseIntakeBatchId(old.batch_id),
          literature_id: r.literature_id,
          disposition: r.disposition,
        });
        db.prepare(
          "UPDATE import_sessions SET updated_at=? WHERE batch_id=?",
        ).run(r.now, old.batch_id);
      } else if (r.op === "result") {
        db.prepare(
          "UPDATE intake_page_requests SET result_json=CASE WHEN result_json IS NULL OR json_extract(result_json,'$.literature_id') IS NULL THEN ? ELSE result_json END WHERE item_id=? AND connection_id=?",
        ).run(JSON.stringify(r.result), r.item_id, r.connection_id);
      }
    }
    const value = readStoredCapture(db, r);
    commitCatalogWrite(db);
    return value;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
