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
  type IntakePageResult as CaptureResult,
  type ImportFileStatus,
  type IntakeBatch,
  type IntakeExcluded,
  type IntakeBatchItem,
} from "@sciretriever/contracts";
import type * as Intake from "./intake-engine.js";
import type { IntakeItemWork } from "./intake-items.js";
import type {
  CaptureJobState,
  RecentCaptureCompletion,
  StoredCaptureAccepted,
  StoredCaptureFollowUp,
  UnfinishedWork,
} from "./capture-queries.js";
export type { CaptureJobState, RecentCaptureCompletion, StoredCaptureFollowUp };
const {
  findActiveAcquireJob,
  hasActiveArchiveJob,
  readJobByIdempotencyKey,
  readJobState,
  readPendingFollowUpKeys,
  readRecentCompletion,
  serializeProvisionalAccepted,
  serializeResultJson,
  skipPendingFollowUp,
  splitResultJson,
  unfinishedWork,
}: typeof import("./capture-queries.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./capture-queries.ts"
      : "./capture-queries.js",
    import.meta.url,
  ).href
);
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
  batch_state: IntakeBatch["state"];
  literature_id: string | null;
  disposition: CaptureResult["disposition"];
  created_at: string;
  result: Omit<CaptureResult, "file"> | null;
  metadata: CaptureResult["metadata"] | null;
  accepted: StoredCaptureAccepted | null;
  follow_up: StoredCaptureFollowUp | null;
  possible_duplicates: IntakeBatchItem["possible_duplicates"];
  file: CaptureResult["file"];
}
export type CaptureRead =
  | { op?: "get"; item_id: string; connection_id: string }
  | { op: "pending-follow-ups" }
  | { op: "active-acquire-job"; literature_id: string }
  | {
      op: "active-archive-job";
      literature_id: string;
      exclude_job_id?: string | null;
    }
  | {
      op: "unfinished-work";
      operation: Parameters<typeof unfinishedWork>[1];
    }
  | { op: "job-by-key"; idempotency_key: string }
  | { op: "job-state"; job_id: string }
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
      accepted?: StoredCaptureAccepted | null;
      follow_up?: StoredCaptureFollowUp | null;
      now: string;
    }
  | {
      op: "result";
      item_id: string;
      connection_id: string;
      result: Omit<CaptureResult, "file">;
      follow_up?: StoredCaptureFollowUp | null;
    }
  | {
      op: "follow-up";
      item_id: string;
      connection_id: string;
      follow_up: StoredCaptureFollowUp;
    };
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
export function readCapture(
  db: DatabaseSync,
  r: CaptureRead,
):
  | StoredCapture
  | StoredCapture[]
  | RecentCaptureCompletion
  | CaptureJobState
  | UnfinishedWork[]
  | boolean
  | null {
  if (r.op === "recent-completion") return readRecentCompletion(db, r);
  if (r.op === "pending-follow-ups")
    return readPendingFollowUpKeys(db).map((row) =>
      readStoredCapture(db, {
        item_id: String(row.item_id),
        connection_id: String(row.connection_id),
      }),
    );
  if (r.op === "active-acquire-job")
    return findActiveAcquireJob(db, r.literature_id);
  if (r.op === "active-archive-job")
    return hasActiveArchiveJob(db, r.literature_id, r.exclude_job_id ?? null);
  if (r.op === "unfinished-work") return unfinishedWork(db, r.operation);
  if (r.op === "job-by-key")
    return readJobByIdempotencyKey(db, r.idempotency_key);
  if (r.op === "job-state") return readJobState(db, r.job_id);
  const row = db
    .prepare(
      "SELECT p.connection_id,p.request_id,p.request_sha256,p.item_id,p.batch_id,b.state AS batch_state,p.result_json,i.literature_id,i.disposition,i.created_at FROM intake_page_requests p JOIN intake_items i USING(item_id) JOIN intake_batches b ON b.batch_id=p.batch_id WHERE p.item_id=? AND p.connection_id=?",
    )
    .get(r.item_id, r.connection_id);
  if (!row) fail("intake-item-missing");
  const file = db
    .prepare("SELECT file_id FROM import_files WHERE item_id=?")
    .get(r.item_id);
  const item = db
    .prepare(
      "SELECT file_name,recognition_json,possible_duplicates_json FROM intake_items WHERE item_id=?",
    )
    .get(r.item_id);
  const work: IntakeItemWork | null = item?.recognition_json
    ? JSON.parse(String(item.recognition_json))
    : null;
  const possible_duplicates: IntakeBatchItem["possible_duplicates"] =
    item?.possible_duplicates_json
      ? JSON.parse(String(item.possible_duplicates_json))
      : [];
  const { result, follow_up, metadata, accepted } = splitResultJson(
    row.result_json === null ? null : String(row.result_json),
  );
  return {
    item_id: String(row.item_id),
    connection_id: String(row.connection_id),
    request_sha256: String(row.request_sha256),
    batch_id: String(row.batch_id),
    batch_state: String(row.batch_state) as IntakeBatch["state"],
    literature_id:
      row.literature_id === null ? null : String(row.literature_id),
    disposition: ["created", "enriched", "matched", "restored"].includes(
      String(row.disposition),
    )
      ? (row.disposition as StoredCapture["disposition"])
      : null,
    created_at: String(row.created_at),
    result,
    metadata,
    accepted,
    follow_up,
    possible_duplicates,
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
function writeCaptureAccepted(
  db: DatabaseSync,
  old: StoredCapture,
  r: Extract<CaptureWrite, { op: "accepted" }>,
  intake: typeof Intake,
) {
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
    .prepare("SELECT meta_literature_id FROM literatures WHERE literature_id=?")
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
    db.prepare("UPDATE import_files SET source_url=? WHERE file_id=?").run(
      r.source_url,
      r.file.file_id,
    );
  if (r.excluded?.length) {
    const row = db
      .prepare("SELECT summary_json FROM import_sessions WHERE batch_id=?")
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
  db.prepare("UPDATE import_sessions SET updated_at=? WHERE batch_id=?").run(
    r.now,
    old.batch_id,
  );
  if ((r.accepted || r.follow_up) && !old.accepted && !old.follow_up) {
    const accepted: StoredCaptureAccepted = r.accepted ?? {
      matched_by: null,
      library_title: null,
      has_new_identifier: true,
      reused_job_id: null,
      completion_state: "undecided",
    };
    db.prepare(
      "UPDATE intake_page_requests SET result_json=? WHERE item_id=? AND connection_id=? AND result_json IS NULL",
    ).run(
      serializeProvisionalAccepted(
        r.item_id,
        old.batch_id,
        r.literature_id,
        String(disposition) as CaptureResult["disposition"],
        accepted,
        r.follow_up,
      ),
      r.item_id,
      r.connection_id,
    );
  }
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
        ).run(
          serializeResultJson(r.result, skipPendingFollowUp(old.follow_up)),
          r.item_id,
          r.connection_id,
        );
      } else if (r.op === "completion") {
        db.prepare(
          "UPDATE intake_page_requests SET result_json=json_set(result_json,'$.metadata',json(?)) WHERE item_id=? AND connection_id=? AND json_extract(result_json,'$.metadata.status')='pending'",
        ).run(JSON.stringify(r.completion), r.item_id, r.connection_id);
      } else if (r.op === "follow-up") {
        db.prepare(
          "UPDATE intake_page_requests SET result_json=json_set(result_json,'$.follow_up_state',json(?)) WHERE item_id=? AND connection_id=? AND result_json IS NOT NULL",
        ).run(JSON.stringify(r.follow_up), r.item_id, r.connection_id);
      } else if (r.op === "pending") {
        db.prepare(
          "UPDATE intake_items SET recognition_json=? WHERE item_id=? AND literature_id IS NULL",
        ).run(JSON.stringify(r.work), r.item_id);
      } else if (r.op === "accepted" && old.literature_id === null) {
        writeCaptureAccepted(db, old, r, intake);
      } else if (r.op === "result") {
        const mergedMetadata =
          old.metadata && old.metadata.status !== "pending"
            ? old.metadata
            : r.result.metadata;
        db.prepare(
          "UPDATE intake_page_requests SET result_json=CASE WHEN result_json IS NULL OR json_extract(result_json,'$.literature_id') IS NULL OR json_extract(result_json,'$.provisional')=1 THEN ? ELSE result_json END WHERE item_id=? AND connection_id=?",
        ).run(
          serializeResultJson(
            { ...r.result, metadata: mergedMetadata },
            old.follow_up ?? r.follow_up,
          ),
          r.item_id,
          r.connection_id,
        );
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
