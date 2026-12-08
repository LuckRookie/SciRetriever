import { readFileSync } from "node:fs";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
const { prepared }: typeof import("./catalog-write.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./catalog-write.ts"
      : "./catalog-write.js",
    import.meta.url,
  ).href
);
const { recordIntakeObject }: typeof import("./intake-objects.js") =
  await import(
    new URL(
      import.meta.url.endsWith(".ts")
        ? "./intake-objects.ts"
        : "./intake-objects.js",
      import.meta.url,
    ).href
  );
const {
  restoreWithdrawnLiterature,
}: typeof import("./intake-withdrawal-engine.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./intake-withdrawal-engine.ts"
      : "./intake-withdrawal-engine.js",
    import.meta.url,
  ).href
);
import {
  ContractValidationError,
  parseIntakeBatch,
  parseIntakeBatchQuery,
  parseIntakeBatchRename,
  parseIntakeBatchSummary,
  type IntakeBatch,
  type IntakeBatchId,
  type IntakeBatchState,
  type IntakeBatchSummaryPage,
  type IntakeBatchSummaryQuery,
} from "@sciretriever/contracts";
const { intakeBatchFullTextCounts }: typeof import("./full-text-counts.js") =
  await import(
    new URL(
      import.meta.url.endsWith(".ts")
        ? "./full-text-counts.ts"
        : "./full-text-counts.js",
      import.meta.url,
    ).href
  );
const { CURRENT_PARSE_SQL }: typeof import("./library-page.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts") ? "./library-page.ts" : "./library-page.js",
    import.meta.url,
  ).href
);

export interface IntakeMember {
  readonly batch_id: IntakeBatchId;
  readonly literature_id: string;
  readonly disposition: "created" | "enriched" | "matched" | "restored";
  readonly authoritative?: boolean;
  /** A decided retained item uses the existing finished-batch admission check. */
  readonly resolution?: { readonly item_id: string; readonly now: string };
}
export type IntakeWrite =
  | {
      readonly operation: "create";
      readonly batch: IntakeBatch;
      readonly owner_pid: number | null;
    }
  | { readonly operation: "member"; readonly member: IntakeMember }
  | {
      readonly operation: "resume-citation";
      readonly batch_id: IntakeBatchId;
      readonly discovery_run_id: string;
      readonly owner_pid: number;
    }
  | {
      readonly operation: "finish";
      readonly batch_id: IntakeBatchId;
      readonly result: NonNullable<IntakeBatch["result"]>;
      readonly discovery_run_id: string | null;
      readonly source_failures: number;
      readonly rejected: number;
    }
  | { readonly operation: "sweep-orphaned"; readonly now: string }
  | { readonly operation: "rename"; readonly request: unknown };

/**
 * Reliable OS-level liveness check for an intake owner PID.
 * Conservative on permission boundaries (EPERM / procfs hidepid -> alive) so
 * live batches in another same-machine process are never harmed.
 */
export function isOwnerProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen !== -1) {
        const stateChar = stat.slice(closeParen + 2, closeParen + 3);
        if (stateChar === "Z" || stateChar === "X") return false;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") return false;
      // EACCES / EPERM (e.g. hidepid) or procfs unavailable: stay conservative.
    }
  }
  return true;
}

/** Shared single-source rule for projecting orphaned running non-import batches. */
export function projectIntakeBatchState(row: {
  readonly state: unknown;
  readonly result: unknown;
  readonly hasImportSession: boolean;
  readonly ownerPid: unknown;
}): { readonly state: unknown; readonly result: unknown } {
  if (
    row.state === "running" &&
    !row.hasImportSession &&
    row.ownerPid !== null &&
    row.ownerPid !== undefined &&
    !isOwnerProcessAlive(Number(row.ownerPid))
  ) {
    return { state: "finished", result: "interrupted" };
  }
  return { state: row.state, result: row.result };
}
export function recordIntakeMember(
  db: DatabaseSync,
  member: IntakeMember,
): void {
  if (member.resolution) {
    recordResolvedIntakeMember(
      db,
      member,
      member.resolution.item_id,
      member.resolution.now,
    );
    return;
  }
  const batch = prepared(
    db,
    "SELECT state FROM intake_batches WHERE batch_id=?",
  ).get(member.batch_id);
  if (batch?.state !== "running")
    throw new Error("intake batch is not running");
  insertIntakeMember(db, member);
}
/** Only resolution of a retained, decided item may add a member to a finished batch. */
export function recordResolvedIntakeMember(
  db: DatabaseSync,
  member: IntakeMember,
  itemId: string,
  now: string,
): void {
  const pending = prepared(
    db,
    "SELECT 1 FROM intake_items i JOIN intake_batches b USING(batch_id) WHERE i.batch_id=? AND i.item_id=? AND b.state='finished' AND i.disposition='pending-decision' AND i.retain_until>? AND json_extract(i.decision_json,'$.kind') IN ('new','merge') AND json_array_length(i.possible_duplicates_json)>0",
  ).get(member.batch_id, itemId, now);
  if (!pending)
    throw new Error("intake item is not awaiting a retained decision");
  insertIntakeMember(db, member);
}
function insertIntakeMember(db: DatabaseSync, member: IntakeMember): void {
  const discovery = !!prepared(
    db,
    "SELECT 1 FROM intake_batches WHERE batch_id=? AND kind IN ('topic','citation')",
  ).get(member.batch_id);
  if (restoreWithdrawnLiterature(db, member.literature_id, discovery))
    member = { ...member, disposition: "restored" };
  prepared(
    db,
    `INSERT INTO intake_batch_members(batch_id,literature_id,disposition) VALUES(?,?,?) ON CONFLICT(batch_id,literature_id) DO UPDATE SET disposition=${member.authoritative ? "excluded.disposition" : "CASE WHEN disposition='restored' OR excluded.disposition='restored' THEN 'restored' WHEN disposition='created' OR excluded.disposition='created' THEN 'created' WHEN disposition='enriched' OR excluded.disposition='enriched' THEN 'enriched' ELSE 'matched' END"}`,
  ).run(member.batch_id, member.literature_id, member.disposition);
  if (member.disposition === "created")
    recordIntakeObject(db, member.batch_id, "literature", member.literature_id);
}
export function intakeMemberships(db: DatabaseSync, id: string) {
  return db
    .prepare(
      "SELECT b.batch_id,coalesce(b.label,b.default_label) AS label FROM intake_batches b JOIN intake_batch_members m ON m.batch_id=b.batch_id WHERE m.literature_id=? ORDER BY b.created_at DESC,b.batch_id DESC",
    )
    .all(id);
}
export function readIntakeBatch(
  db: DatabaseSync,
  id: string,
  profile = "vlm-engine",
  plan?: BatchSummaryPlan,
): IntakeBatch {
  const facts = plan ?? probeBatchCatalogFacts(db);
  const { fields, parse } = readIntakeBatchFields(db, id, profile, facts);
  return parseIntakeBatch({
    full_text: intakeBatchFullTextCounts(db, id, {
      hasPrimaryPdfs: facts.hasPrimaryPdfs,
      hasExhaustions: facts.hasExhaustions,
      hasWithdrawals: facts.hasWithdrawals,
    }),
    estimates: { acquire_pdf: fields.pdf.pending, parse },
    ...fields,
  });
}

const BATCH_SUMMARY_PDF_PROBE_LIMIT = 1024;
interface BatchSummaryPlan {
  readonly sparsePrimaryPdfs: boolean;
  readonly hasPrimaryPdfs: boolean;
  readonly hasNeedsMetadata: boolean;
  readonly hasExhaustions: boolean;
  readonly hasDocuments: boolean;
  readonly hasWithdrawals: boolean;
}

function probeBatchCatalogFacts(db: DatabaseSync): BatchSummaryPlan {
  const facts = prepared(
    db,
    `SELECT NOT EXISTS(SELECT 1 FROM literature_assets
        INDEXED BY one_primary_pdf_per_literature WHERE role='primary-pdf' LIMIT 1 OFFSET ?) AS sparse_pdf,
      EXISTS(SELECT 1 FROM literature_assets
        INDEXED BY one_primary_pdf_per_literature WHERE role='primary-pdf' LIMIT 1) AS has_pdf,
      EXISTS(SELECT 1 FROM literature_needs_metadata LIMIT 1) AS has_needs_metadata,
      EXISTS(SELECT 1 FROM automatic_pdf_acquisition_exhaustions LIMIT 1) AS has_exhaustions,
      EXISTS(SELECT 1 FROM raw_parse_current WHERE raw_parse_id IS NOT NULL LIMIT 1) AS has_documents,
      (EXISTS(SELECT 1 FROM intake_withdrawn_objects LIMIT 1) OR EXISTS(SELECT 1 FROM library_trash LIMIT 1)) AS has_withdrawals`,
  ).get(BATCH_SUMMARY_PDF_PROBE_LIMIT)!;
  return {
    sparsePrimaryPdfs: Boolean(facts.sparse_pdf),
    hasPrimaryPdfs: Boolean(facts.has_pdf),
    hasNeedsMetadata: Boolean(facts.has_needs_metadata),
    hasExhaustions: Boolean(facts.has_exhaustions),
    hasDocuments: Boolean(facts.has_documents),
    hasWithdrawals: Boolean(facts.has_withdrawals),
  };
}

/** Exact SQL equivalent of StoredLibraryState.get(id)?.status ?? null with UDF fallback when absent/dirty. */
const INLINE_STATUS_UNREVIEWED_SQL = `COALESCE(
  (SELECT s.status FROM library_literature_states s
   JOIN library_state_progress p ON p.singleton=1 AND s.generation=p.generation
   WHERE s.literature_id=m.literature_id
     AND NOT EXISTS(SELECT 1 FROM library_state_dirty d WHERE d.literature_id=s.literature_id)),
  sr_status(m.literature_id)
)='UNREVIEWED'`;

function readIntakeBatchFields(
  db: DatabaseSync,
  id: string,
  parseProfile: string | null,
  plan?: BatchSummaryPlan,
) {
  const facts = plan ?? probeBatchCatalogFacts(db);
  const row = prepared(
    db,
    "SELECT batch_id,kind,default_label,label,origin,created_at,finished_at,state,result,confirmation,confirmed_at,initiated_by,request_json,discovery_run_id,rejected,source_failures,owner_pid FROM intake_batches WHERE batch_id=?",
  ).get(id);
  if (!row)
    throw Object.assign(new Error("intake batch not found"), {
      code: "intake-batch-missing",
    });
  const imported =
    row.kind === "import"
      ? prepared(
          db,
          "SELECT library_json,phase,record_count,folder_ids_json,file_items_count,recognition_summary_json FROM import_sessions WHERE batch_id=?",
        ).get(id)
      : undefined;

  const needParse = parseProfile !== null && facts.hasPrimaryPdfs;
  const parseEstimate = !needParse
    ? ", 0 AS parse"
    : !facts.hasDocuments
      ? ", count(p.asset_id) AS parse"
      : `, count(*) FILTER (WHERE p.asset_id IS NOT NULL AND EXISTS(SELECT 1 FROM assets a
          WHERE a.asset_id=p.asset_id AND NOT ${CURRENT_PARSE_SQL})) AS parse`;
  const sparsePrimaryPdfs = facts.sparsePrimaryPdfs && parseProfile === null;
  const hasPrimaryPdfs = facts.hasPrimaryPdfs;
  const hasNeedsMetadata = facts.hasNeedsMetadata;
  const hasExhaustions = facts.hasExhaustions;
  const exhaustion = `EXISTS(SELECT 1 FROM automatic_pdf_acquisition_exhaustions ex
    WHERE ex.literature_id=m.literature_id)`;
  const unavailablePdf =
    !hasPrimaryPdfs || sparsePrimaryPdfs
      ? sparsePrimaryPdfs
        ? `${exhaustion} AND NOT EXISTS(SELECT 1 FROM literature_assets pdf
            WHERE pdf.literature_id=m.literature_id AND pdf.role='primary-pdf')`
        : exhaustion
      : `p.literature_id IS NULL AND ${exhaustion}`;
  const joinPdf = hasPrimaryPdfs && !sparsePrimaryPdfs;
  const countArgs: SQLInputValue[] =
    needParse && facts.hasDocuments ? [parseProfile!, id] : [id];

  // The member's foreign key already guarantees the Literature exists.
  const counts = prepared(
    db,
    `SELECT count(*) AS hits,
      count(*) FILTER (WHERE m.disposition='created') AS created,
      count(*) FILTER (WHERE m.disposition='enriched') AS enriched,
      count(*) FILTER (WHERE m.disposition='matched') AS matched,
      count(*) FILTER (WHERE m.disposition='restored') AS restored,
      ${hasNeedsMetadata ? "count(n.literature_id)" : "0"} AS needs_metadata,
      ${joinPdf ? "count(p.literature_id)" : "0"} AS has_pdf,
      ${!hasExhaustions ? "0" : `count(*) FILTER (WHERE ${unavailablePdf} AND ${INLINE_STATUS_UNREVIEWED_SQL})`} AS unavailable${parseEstimate}
    FROM intake_batch_members m
    ${joinPdf ? "LEFT JOIN literature_assets p ON p.literature_id=m.literature_id AND p.role='primary-pdf'" : ""}
    ${hasNeedsMetadata ? "LEFT JOIN literature_needs_metadata n ON n.literature_id=m.literature_id" : ""}
    WHERE m.batch_id=?`,
  ).get(...countArgs)!;

  const actualHits = Number(counts.hits);
  const has_pdf =
    sparsePrimaryPdfs && hasPrimaryPdfs
      ? Number(
          prepared(
            db,
            `SELECT count(*) AS has_pdf
             FROM literature_assets p INDEXED BY one_primary_pdf_per_literature
             CROSS JOIN intake_batch_members m ON m.literature_id=p.literature_id AND m.batch_id=?
             WHERE p.role='primary-pdf'`,
          ).get(id)!.has_pdf,
        )
      : Number(counts.has_pdf);
  const unavailable = Number(counts.unavailable);
  const parse = Number(counts.parse);
  const members = {
    hits: actualHits,
    created: Number(counts.created),
    enriched: Number(counts.enriched),
    matched: Number(counts.matched),
    restored: Number(counts.restored),
    needs_metadata: Number(counts.needs_metadata),
  };
  const { state, result } = projectIntakeBatchState({
    state: row.state,
    result: row.result,
    hasImportSession: Boolean(imported),
    ownerPid: row.owner_pid,
  });
  let file_items = 0;
  let recognition: {
    readonly state: "idle" | "running" | "done" | "cancelled";
    readonly recognized: number;
    readonly total: number;
  } | null = null;
  if (imported) {
    const preConfirmation =
      row.confirmed_at === null &&
      (state === "collecting" || state === "awaiting-confirmation");
    if (imported.file_items_count !== null) {
      file_items = Number(imported.file_items_count);
      if (file_items > 0 && preConfirmation) {
        const rec: {
          total?: number;
          recognized?: number;
          cancelled?: number;
          previewed?: boolean;
          running_pid?: number | null;
        } =
          imported.recognition_summary_json === null
            ? {}
            : JSON.parse(String(imported.recognition_summary_json));
        const total = typeof rec.total === "number" ? rec.total : 0;
        const recognized =
          typeof rec.recognized === "number" ? rec.recognized : 0;
        const cancelled = typeof rec.cancelled === "number" ? rec.cancelled : 0;
        const running =
          typeof rec.running_pid === "number" &&
          isOwnerProcessAlive(rec.running_pid);
        const recState = running
          ? ("running" as const)
          : cancelled > 0
            ? ("cancelled" as const)
            : rec.previewed !== true
              ? ("idle" as const)
              : recognized === total
                ? ("done" as const)
                : ("idle" as const);
        recognition = { state: recState, recognized, total };
      }
    } else {
      // Pre-addition row fallback: count file items without rewriting the batch.
      const legacy = db
        .prepare(
          `SELECT count(*) AS file_items,
            coalesce(sum(json_extract(recognition_json,'$.reason') IS NULL AND json_extract(recognition_json,'$.paired_to') IS NULL AND (unpaired=0 OR json_extract(decision_json,'$.kind')='include' OR coalesce(json_extract(recognition_json,'$.included'),0)=1)),0) AS total,
            coalesce(sum(json_extract(recognition_json,'$.reason') IS NULL AND json_extract(recognition_json,'$.paired_to') IS NULL AND (unpaired=0 OR json_extract(decision_json,'$.kind')='include' OR coalesce(json_extract(recognition_json,'$.included'),0)=1) AND json_type(recognition_json,'$.result')='object'),0) AS recognized,
            coalesce(sum(json_extract(recognition_json,'$.reason') IS NULL AND json_extract(recognition_json,'$.paired_to') IS NULL AND (unpaired=0 OR json_extract(decision_json,'$.kind')='include' OR coalesce(json_extract(recognition_json,'$.included'),0)=1) AND json_extract(recognition_json,'$.result.recognition.state')='cancelled'),0) AS cancelled
          FROM intake_items WHERE batch_id=? AND origin='file'`,
        )
        .get(id)!;
      file_items = Number(legacy.file_items);
      if (file_items > 0 && preConfirmation) {
        const total = Number(legacy.total);
        const recognized = Number(legacy.recognized);
        const cancelled = Number(legacy.cancelled);
        recognition = {
          state:
            cancelled > 0
              ? "cancelled"
              : total > 0 && recognized === total
                ? "done"
                : "idle",
          recognized,
          total,
        };
      }
    }
  }
  const records = prepared(
    db,
    "SELECT count(*) AS processed,coalesce(sum(disposition='rejected'),0) AS rejected,coalesce(sum(disposition='conflict'),0) AS conflicts,coalesce(sum(disposition='pending-decision'),0) AS pending_decision FROM import_record_results WHERE batch_id=?",
  ).get(id)!;
  const items = prepared(
    db,
    "SELECT count(*) AS possible_duplicates FROM intake_items WHERE batch_id=? AND possible_duplicates_json IS NOT NULL AND possible_duplicates_json<>'[]' AND json_array_length(possible_duplicates_json)>0",
  ).get(id)!;
  const progress =
    state === "running" && imported
      ? {
          phase: imported.phase,
          processed_items: records.processed,
          total_items: imported.record_count,
          files: prepared(
            db,
            "SELECT coalesce(sum(status='uploaded' AND NOT (reason='differs-from-primary' AND file_use='attachment')),0) AS uploaded,coalesce(sum(status='existing'),0) AS existing,coalesce(sum(status='uploaded' AND reason='differs-from-primary' AND file_use='attachment'),0) AS attached,coalesce(sum(status='conflict'),0) AS conflicts,coalesce(sum(status='pending'),0) AS pending FROM import_files WHERE batch_id=?",
          ).get(id)!,
        }
      : null;
  // Query acquisition skips exactly the two categories already counted here.
  const pendingPdf = actualHits - has_pdf - unavailable;
  const fields = {
    batch_id: row.batch_id,
    kind: row.kind,
    label: row.label ?? row.default_label,
    default_label: row.default_label,
    renamed: row.label !== null,
    origin: row.origin,
    created_at: row.created_at,
    finished_at: row.finished_at,
    state,
    result,
    confirmation: row.confirmation,
    folder_ids: imported ? JSON.parse(String(imported.folder_ids_json)) : [],
    confirmed_at: row.confirmed_at,
    initiated_by: row.initiated_by,
    source: imported ? JSON.parse(String(imported.library_json)) : null,
    progress,
    file_items,
    recognition,
    request: JSON.parse(String(row.request_json)),
    counts: {
      ...members,
      rejected: imported ? Number(records.rejected) : Number(row.rejected),
      conflicts: Number(records.conflicts),
      pending_decision: Number(records.pending_decision),
      possible_duplicates: Number(items.possible_duplicates),
    },
    pdf: {
      has_pdf,
      unavailable,
      pending: pendingPdf,
    },
    discovery_run_id: row.discovery_run_id,
    source_failures: row.source_failures,
  };
  return { fields, parse };
}
export function queryIntakeBatches(
  db: DatabaseSync,
  value: unknown,
  profile = "vlm-engine",
) {
  const q = parseIntakeBatchQuery(value);
  const facts = probeBatchCatalogFacts(db);
  if (q.operation === "get")
    return readIntakeBatch(db, q.request.batch_id, profile, facts);
  return readIntakeBatchPage(db, q.request, (id) =>
    readIntakeBatch(db, id, profile, facts),
  );
}
export function queryIntakeBatchSummaries(
  db: DatabaseSync,
  request: IntakeBatchSummaryQuery["request"],
): IntakeBatchSummaryPage {
  // Probe once in the page snapshot. A small PDF index costs less to intersect
  // with each batch than a PDF lookup for every member of that batch.
  const summary = probeBatchCatalogFacts(db);
  return readIntakeBatchPage(db, request, (id) =>
    parseIntakeBatchSummary(
      readIntakeBatchFields(db, id, null, summary).fields,
    ),
  );
}
export interface IntakeBatchPageFilter {
  readonly after: { readonly at: string; readonly id: string } | null;
  readonly limit: number;
  readonly initiated_by?: string | null;
  readonly states?: readonly IntakeBatchState[];
}
/**
 * Indexed page query for intake batches (newest first by created_at, batch_id).
 * Each requested state uses `intake_batches_state_order` with a bounded LIMIT,
 * applying the same orphaned-owner projection rule as single-batch reads.
 */
export function selectIntakeBatchIdsPage(
  db: DatabaseSync,
  filter: IntakeBatchPageFilter,
): { readonly batch_id: string; readonly created_at: string }[] {
  const after = filter.after;
  const initiatedBy = filter.initiated_by ?? null;
  const fetchLimit = filter.limit + 1;
  const states =
    filter.states === undefined ? undefined : [...new Set(filter.states)];
  if (states === undefined) {
    const conditions = [
      ...(initiatedBy === null ? [] : ["initiated_by=?"]),
      ...(after ? ["(created_at,batch_id)<(?,?)"] : []),
    ];
    return db
      .prepare(
        `SELECT batch_id,created_at FROM intake_batches INDEXED BY intake_batches_order ${conditions.length ? "WHERE " + conditions.join(" AND ") : ""} ORDER BY created_at DESC,batch_id DESC LIMIT ?`,
      )
      .all(
        ...(initiatedBy === null ? [] : [initiatedBy]),
        ...(after ? [after.at, after.id] : []),
        fetchLimit,
      )
      .map((row) => ({
        batch_id: String(row.batch_id),
        created_at: String(row.created_at),
      }));
  }
  if (states.length === 0) return [];
  const stateSet = new Set<IntakeBatchState>(states);
  const needsProjectionFilter =
    stateSet.has("running") !== stateSet.has("finished");
  if (!needsProjectionFilter) {
    return queryStateCandidates(
      db,
      states,
      initiatedBy,
      after,
      fetchLimit,
      false,
    ).map((row) => ({
      batch_id: String(row.batch_id),
      created_at: String(row.created_at),
    }));
  }
  const dbStates: IntakeBatchState[] = stateSet.has("running")
    ? states
    : [...states, "running"];
  const results: { readonly batch_id: string; readonly created_at: string }[] =
    [];
  let chunkAfter = after;
  const chunkSize = Math.max(fetchLimit, 32);
  for (;;) {
    const candidates = queryStateCandidates(
      db,
      dbStates,
      initiatedBy,
      chunkAfter,
      chunkSize,
      true,
    );
    for (const row of candidates) {
      const projected = projectIntakeBatchState({
        state: row.state,
        result: null,
        hasImportSession: Boolean(row.has_import_session),
        ownerPid: row.owner_pid,
      }).state as IntakeBatchState;
      if (stateSet.has(projected)) {
        results.push({
          batch_id: String(row.batch_id),
          created_at: String(row.created_at),
        });
        if (results.length >= fetchLimit) return results;
      }
    }
    if (candidates.length < chunkSize) return results;
    const last = candidates[candidates.length - 1]!;
    chunkAfter = {
      at: String(last.created_at),
      id: String(last.batch_id),
    };
  }
}

function queryStateCandidates(
  db: DatabaseSync,
  states: readonly IntakeBatchState[],
  initiatedBy: string | null,
  after: { readonly at: string; readonly id: string } | null,
  limit: number,
  includeProjectionColumns: boolean,
) {
  const columns = includeProjectionColumns
    ? "batch_id,created_at,state,owner_pid,CASE WHEN kind='import' THEN EXISTS(SELECT 1 FROM import_sessions s WHERE s.batch_id=intake_batches.batch_id) ELSE 0 END AS has_import_session"
    : "batch_id,created_at";
  const outerColumns = includeProjectionColumns
    ? "batch_id,created_at,state,owner_pid,has_import_session"
    : "batch_id,created_at";
  const branches: { sql: string; args: SQLInputValue[] }[] = [];
  for (const state of states) {
    const conditions = [
      "state=?",
      ...(initiatedBy === null ? [] : ["initiated_by=?"]),
      ...(after ? ["(created_at,batch_id)<(?,?)"] : []),
    ];
    branches.push({
      sql: `SELECT ${columns} FROM intake_batches INDEXED BY intake_batches_state_order WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC,batch_id DESC LIMIT ?`,
      args: [
        state,
        ...(initiatedBy === null ? [] : [initiatedBy]),
        ...(after ? [after.at, after.id] : []),
        limit,
      ],
    });
  }
  if (branches.length === 1) {
    return db.prepare(branches[0]!.sql).all(...branches[0]!.args);
  }
  const sql = `${branches.map((branch) => `SELECT ${outerColumns} FROM (${branch.sql})`).join(" UNION ALL ")} ORDER BY created_at DESC,batch_id DESC LIMIT ?`;
  const args: SQLInputValue[] = [
    ...branches.flatMap((branch) => branch.args),
    limit,
  ];
  return db.prepare(sql).all(...args);
}

/**
 * Settle running non-import intake batches whose owner process is confirmed gone.
 * Preserves existing discovery_run_id and counts, marks any linked RUNNING
 * discovery_run INTERRUPTED, and never replays external actions.
 */
export function sweepOrphanedIntakeBatches(
  db: DatabaseSync,
  now: string,
): string[] {
  const candidates = db
    .prepare(
      `SELECT b.batch_id, b.discovery_run_id, b.owner_pid
       FROM intake_batches b INDEXED BY intake_batches_state_order
       WHERE b.state='running'
         AND b.owner_pid IS NOT NULL
         AND NOT EXISTS(SELECT 1 FROM import_sessions s WHERE s.batch_id=b.batch_id)`,
    )
    .all();
  const settled: string[] = [];
  const finishBatch = db.prepare(
    `UPDATE intake_batches
     SET state='finished', result='interrupted', finished_at=?, owner_pid=NULL
     WHERE batch_id=? AND state='running' AND owner_pid=?`,
  );
  const interruptRun = db.prepare(
    `UPDATE discovery_runs
     SET status='INTERRUPTED'
     WHERE discovery_run_id=? AND status='RUNNING'`,
  );
  for (const row of candidates) {
    const pid = Number(row.owner_pid);
    if (isOwnerProcessAlive(pid)) continue;
    const batchId = String(row.batch_id);
    const updated = finishBatch.run(now, batchId, pid);
    if (updated.changes !== 1) continue;
    if (typeof row.discovery_run_id === "string")
      interruptRun.run(row.discovery_run_id);
    settled.push(batchId);
  }
  return settled;
}
function readIntakeBatchPage<T>(
  db: DatabaseSync,
  { limit, cursor, states }: IntakeBatchSummaryQuery["request"],
  read: (id: string) => T,
) {
  let after: { at: string; id: string } | null = null;
  if (cursor !== null) {
    try {
      const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      if (
        typeof v.at !== "string" ||
        typeof v.id !== "string" ||
        Object.keys(v).sort().join() !== "at,id"
      )
        throw new Error("invalid cursor");
      after = v;
    } catch {
      throw new ContractValidationError();
    }
  }
  const rows = selectIntakeBatchIdsPage(db, {
    after,
    limit,
    ...(states === undefined ? {} : { states }),
  });
  const last = rows[limit - 1];
  return {
    items: rows.slice(0, limit).map((row) => read(row.batch_id)),
    next_cursor:
      rows.length > limit && last
        ? Buffer.from(
            JSON.stringify({ at: last.created_at, id: last.batch_id }),
          ).toString("base64url")
        : null,
  };
}
export function writeIntakeBatch(db: DatabaseSync, action: IntakeWrite) {
  if (action.operation === "create") {
    const b = parseIntakeBatch(action.batch);
    db.prepare(
      "INSERT INTO intake_batches(batch_id,kind,default_label,label,origin,created_at,finished_at,state,result,confirmation,confirmed_at,initiated_by,request_json,discovery_run_id,rejected,source_failures,owner_pid) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      b.batch_id,
      b.kind,
      b.default_label,
      b.renamed ? b.label : null,
      b.origin,
      b.created_at,
      b.finished_at,
      b.state,
      b.result,
      b.confirmation,
      b.confirmed_at,
      b.initiated_by,
      JSON.stringify(b.request),
      b.discovery_run_id,
      b.counts.rejected,
      b.source_failures,
      action.owner_pid,
    );
  } else if (action.operation === "member")
    recordIntakeMember(db, action.member);
  else if (action.operation === "resume-citation") {
    const resumed = db
      .prepare(
        "UPDATE intake_batches SET state='running',result=NULL,finished_at=NULL,owner_pid=?,discovery_run_id=? WHERE batch_id=? AND kind='citation' AND (discovery_run_id IS NULL OR discovery_run_id=?) AND (state='running' OR (state='finished' AND result='interrupted'))",
      )
      .run(
        action.owner_pid,
        action.discovery_run_id,
        action.batch_id,
        action.discovery_run_id,
      );
    if (resumed.changes !== 1) throw new Error("citation intake cannot resume");
  } else if (action.operation === "finish") {
    if (
      !["completed", "partial", "failed", "interrupted"].includes(
        action.result,
      ) ||
      !Number.isSafeInteger(action.rejected) ||
      action.rejected < 0 ||
      !Number.isSafeInteger(action.source_failures) ||
      action.source_failures < 0
    )
      throw new ContractValidationError();
    const result = db
      .prepare(
        "UPDATE intake_batches SET state='finished',result=?,finished_at=?,discovery_run_id=?,rejected=?,source_failures=?,owner_pid=NULL WHERE batch_id=? AND state='running'",
      )
      .run(
        action.result,
        new Date().toISOString(),
        action.discovery_run_id,
        action.rejected,
        action.source_failures,
        action.batch_id,
      );
    if (result.changes !== 1) throw new Error("intake batch already settled");
  } else if (action.operation === "sweep-orphaned") {
    if (typeof action.now !== "string" || !action.now.trim())
      throw new ContractValidationError();
    return sweepOrphanedIntakeBatches(db, action.now).length > 0;
  } else {
    const r = parseIntakeBatchRename(action.request);
    if (
      db
        .prepare("UPDATE intake_batches SET label=? WHERE batch_id=?")
        .run(r.label, r.batch_id).changes !== 1
    )
      throw Object.assign(new Error("intake batch not found"), {
        code: "intake-batch-missing",
      });
  }
  return true;
}
