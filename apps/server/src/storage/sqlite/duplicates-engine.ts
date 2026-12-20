import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  canonicalJsonBytes,
  parseTagAssignment,
  type DuplicatePair,
  type DuplicateReason,
  type DuplicateScanSummary,
  type DuplicateSide,
  type DuplicatesQueryResult,
  type LiteratureId,
  type LiteratureMetadata,
  type MetadataFieldState,
  type MetadataObservation,
  type TagAssignmentItem,
} from "@sciretriever/contracts";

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
const {
  visibleLiteratureSql,
  visibleObjectSql,
}: typeof import("./intake-visibility.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./intake-visibility.ts"
      : "./intake-visibility.js",
    import.meta.url,
  ).href
);
const {
  historicalCollectionSql,
  recordCollectedLiteratures,
  storedLibraryState,
}: typeof import("./library-state.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./library-state.ts"
      : "./library-state.js",
    import.meta.url,
  ).href
);

export interface DuplicateScanPaperRow {
  readonly literature_id: LiteratureId;
  readonly title: string;
  readonly publication_year: number | null;
  readonly author_kind: "person" | "organization" | "unknown" | null;
  readonly author_display_name: string | null;
  readonly author_family_name: string | null;
  readonly has_stable_id: boolean;
}

export interface StoredDuplicatePair {
  readonly pair_id: string;
  readonly literature_ids: readonly [LiteratureId, LiteratureId];
  readonly similarity: number;
  readonly reasons: readonly DuplicateReason[];
}

export interface DuplicateMergeMoved {
  readonly observations: number;
  readonly folders: number;
  readonly manual_tags: number;
  readonly supplementary_assets: number;
  readonly attachments: number;
  readonly links: number;
  readonly notes: number;
  readonly primary_pdf: boolean;
  readonly marks: number;
  readonly collected: boolean;
}

export interface DuplicateMergeMetadataUpdate {
  readonly expected_revision: number;
  readonly expected_sha256: string;
  readonly metadata: LiteratureMetadata;
  readonly metadata_revision: number;
  readonly metadata_sha256: string;
  readonly fallback_identity_sha256: string | null;
  readonly field_states: readonly MetadataFieldState[];
}

export interface DuplicateMergeObservationCopy {
  readonly observation: MetadataObservation;
  readonly user_semantic_sha256: string | null;
}

export type DuplicateStorageCommand =
  | { readonly kind: "active-scan" }
  | {
      readonly kind: "scan-page";
      readonly after_id: string | null;
      readonly limit: number;
    }
  | {
      readonly kind: "query";
      readonly cursor: string | null;
      readonly limit: number;
    }
  | {
      readonly kind: "merge-prepare";
      readonly pair_id: string;
      readonly keep: LiteratureId;
    }
  | {
      readonly kind: "merge-commit";
      readonly pair_id: string;
      readonly keep: LiteratureId;
      readonly actor: string;
      readonly at: string;
      readonly metadata_update: DuplicateMergeMetadataUpdate | null;
      readonly observations: readonly DuplicateMergeObservationCopy[];
    };

export interface DuplicateMergeWriteHooks {
  writeMetadata(
    literatureId: LiteratureId,
    update: DuplicateMergeMetadataUpdate,
  ): void;
  storeObservation(
    literatureId: LiteratureId,
    copy: DuplicateMergeObservationCopy,
  ): void;
}

function fail(code: string): never {
  throw Object.assign(new Error(code), { code });
}

const json = (value: unknown) =>
  Buffer.from(canonicalJsonBytes(value)).toString("utf8");
const hash = (value: unknown) =>
  createHash("sha256").update(canonicalJsonBytes(value)).digest("hex");

function read<T>(db: DatabaseSync, operation: () => T): T {
  const own = !db.isTransaction;
  if (own) db.exec("BEGIN");
  try {
    const value = operation();
    if (own) db.exec("COMMIT");
    return value;
  } catch (error) {
    if (own && db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function activeScan(db: DatabaseSync): { readonly job_id: string } | null {
  const row = db
    .prepare(
      `SELECT job_id
       FROM execution_jobs
       WHERE status IN ('queued','running')
         AND json_extract(selector_json,'$.schema_version')=3
         AND json_extract(selector_json,'$.request.operations[0].operation')='duplicate-scan'
       ORDER BY created_at DESC,job_id DESC
       LIMIT 1`,
    )
    .get() as { job_id?: string } | undefined;
  return row?.job_id ? { job_id: String(row.job_id) } : null;
}

const nonNegInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

function latestCompletedScan(db: DatabaseSync): {
  readonly scan: DuplicateScanSummary;
  readonly pairs: readonly StoredDuplicatePair[];
} | null {
  const job = db
    .prepare(
      `SELECT job_id,status,finished_at FROM execution_jobs
       WHERE status='completed' AND json_extract(selector_json,'$.schema_version')=3
         AND json_extract(selector_json,'$.request.operations[0].operation')='duplicate-scan'
       ORDER BY COALESCE(finished_at,created_at) DESC,job_id DESC LIMIT 1`,
    )
    .get() as
    | { job_id: string; status: string; finished_at: string | null }
    | undefined;
  if (!job) return null;
  const event = db
    .prepare(
      `SELECT payload_json FROM execution_events
       WHERE job_id=? AND kind='processing-result' ORDER BY sequence DESC LIMIT 1`,
    )
    .get(job.job_id) as { payload_json?: string } | undefined;
  let pairs: StoredDuplicatePair[] = [];
  const scan: {
    -readonly [K in keyof DuplicateScanSummary]: DuplicateScanSummary[K];
  } = {
    job_id: String(job.job_id),
    state: String(job.status),
    finished_at: job.finished_at === null ? null : String(job.finished_at),
  };
  if (event?.payload_json) {
    const res = (
      JSON.parse(String(event.payload_json)) as {
        result?: Record<string, unknown>;
      }
    )?.result;
    const g = nonNegInt(res?.skipped_generic_title_groups);
    const p = nonNegInt(res?.skipped_generic_title_papers);
    if (g !== undefined) scan.skipped_generic_title_groups = g;
    if (p !== undefined) scan.skipped_generic_title_papers = p;
    if (Array.isArray(res?.pairs)) {
      pairs = res.pairs
        .filter(
          (entry): entry is StoredDuplicatePair =>
            !!entry &&
            typeof entry === "object" &&
            typeof (entry as StoredDuplicatePair).pair_id === "string" &&
            Array.isArray((entry as StoredDuplicatePair).literature_ids) &&
            (entry as StoredDuplicatePair).literature_ids.length === 2,
        )
        .map((entry) => ({
          pair_id: String(entry.pair_id),
          literature_ids: [
            String(entry.literature_ids[0]) as LiteratureId,
            String(entry.literature_ids[1]) as LiteratureId,
          ],
          similarity: Number(entry.similarity),
          reasons: Array.isArray(entry.reasons)
            ? (entry.reasons.map(String) as DuplicateReason[])
            : ["title-similarity"],
        }));
    }
  }
  return { scan, pairs };
}

function scanPage(
  db: DatabaseSync,
  afterId: string | null,
  limit: number,
): readonly DuplicateScanPaperRow[] {
  const bound = Math.min(20_000, Math.max(1, limit));
  const rows = db
    .prepare(
      `SELECT l.literature_id,
              m.title,
              m.publication_year,
              a.kind AS author_kind,
              a.display_name AS author_display_name,
              a.family_name AS author_family_name,
              EXISTS(
                SELECT 1 FROM literature_metadata_identifiers i
                WHERE i.literature_id=l.literature_id
                  AND i.namespace IN ('doi','arxiv','pmid','pmcid')
              ) AS has_stable_id
       FROM literatures l
       JOIN literature_metadata m ON m.literature_id=l.literature_id
       LEFT JOIN literature_metadata_authors a
         ON a.literature_id=l.literature_id AND a.ordinal=0
       WHERE ${visibleLiteratureSql("l.literature_id")}
         AND m.title IS NOT NULL AND length(trim(m.title))>0${afterId === null ? "" : " AND l.literature_id>?"}
       ORDER BY l.literature_id LIMIT ?`,
    )
    .all(...(afterId === null ? [bound] : [afterId, bound])) as Record<
    string,
    unknown
  >[];
  return rows.map((row) => ({
    literature_id: String(row.literature_id) as LiteratureId,
    title: String(row.title),
    publication_year:
      row.publication_year === null ? null : Number(row.publication_year),
    author_kind:
      row.author_kind === null
        ? null
        : (String(row.author_kind) as "person" | "organization" | "unknown"),
    author_display_name:
      row.author_display_name === null ? null : String(row.author_display_name),
    author_family_name:
      row.author_family_name === null ? null : String(row.author_family_name),
    has_stable_id: Number(row.has_stable_id) === 1,
  }));
}

function visibleLiteratureSet(
  db: DatabaseSync,
  ids: readonly string[],
): Set<string> {
  if (!ids.length) return new Set();
  const rows = db
    .prepare(
      `SELECT l.literature_id
       FROM json_each(?) j
       JOIN literatures l ON l.literature_id=j.value
       WHERE ${visibleLiteratureSql("l.literature_id")}`,
    )
    .all(JSON.stringify([...new Set(ids)])) as { literature_id: string }[];
  return new Set(rows.map((r) => String(r.literature_id)));
}

function hydrateSides(
  db: DatabaseSync,
  ids: readonly LiteratureId[],
): Map<LiteratureId, DuplicateSide> {
  const unique = [...new Set(ids)];
  const map = new Map<LiteratureId, DuplicateSide>();
  if (!unique.length) return map;
  const jsonIds = JSON.stringify(unique);
  const baseRows = db
    .prepare(
      `SELECT l.literature_id,
              m.title,
              m.publication_year,
              m.venue,
              (SELECT i.value
               FROM literature_metadata_identifiers i
               WHERE i.literature_id=l.literature_id AND i.namespace='doi'
               ORDER BY i.ordinal ASC
               LIMIT 1) AS doi,
              EXISTS(
                SELECT 1
                FROM literature_assets la
                JOIN assets a ON a.asset_id=la.asset_id
                WHERE la.literature_id=l.literature_id
                  AND la.role='primary-pdf'
                  AND a.media_type='application/pdf'
                  AND ${visibleObjectSql("literature-asset", "la.literature_asset_id")}
              ) AS has_pdf
       FROM json_each(?) j
       JOIN literatures l ON l.literature_id=j.value
       LEFT JOIN literature_metadata m ON m.literature_id=l.literature_id`,
    )
    .all(jsonIds) as Record<string, unknown>[];
  const authorsByLit = new Map<string, string[]>();
  const authorRows = db
    .prepare(
      `SELECT literature_id,display_name
       FROM literature_metadata_authors
       WHERE literature_id IN (SELECT value FROM json_each(?))
         AND ordinal<3
       ORDER BY literature_id,ordinal`,
    )
    .all(jsonIds) as { literature_id: string; display_name: string }[];
  for (const row of authorRows) {
    const id = String(row.literature_id);
    const list = authorsByLit.get(id) ?? [];
    if (list.length < 3) list.push(String(row.display_name));
    authorsByLit.set(id, list);
  }
  for (const row of baseRows) {
    const id = String(row.literature_id) as LiteratureId;
    map.set(id, {
      literature_id: id,
      title:
        row.title === null || row.title === undefined ? "" : String(row.title),
      authors: authorsByLit.get(id) ?? [],
      publication_year:
        row.publication_year === null || row.publication_year === undefined
          ? null
          : Number(row.publication_year),
      container_title:
        row.venue === null || row.venue === undefined
          ? null
          : String(row.venue),
      doi: row.doi === null || row.doi === undefined ? null : String(row.doi),
      has_pdf: Number(row.has_pdf) === 1,
    });
  }
  return map;
}

function queryDuplicates(
  db: DatabaseSync,
  cursor: string | null,
  limit: number,
): DuplicatesQueryResult {
  const latest = latestCompletedScan(db);
  if (!latest) return { scan: null, items: [], next_cursor: null };
  const { scan } = latest;
  let start = 0;
  if (cursor !== null) {
    const index = latest.pairs.findIndex((p) => p.pair_id === cursor);
    if (index < 0) return { scan, items: [], next_cursor: null };
    start = index + 1;
  }
  const visiblePairs: StoredDuplicatePair[] = [];
  // Check visibility in bounded chunks so paging over many merged/deleted pairs stays fast.
  const chunkSize = Math.max(limit * 2, 100);
  for (
    let pos = start;
    pos < latest.pairs.length && visiblePairs.length <= limit;
    pos += chunkSize
  ) {
    const slice = latest.pairs.slice(pos, pos + chunkSize);
    const ids = slice.flatMap((p) => p.literature_ids);
    const visible = visibleLiteratureSet(db, ids);
    for (const pair of slice) {
      if (
        visible.has(pair.literature_ids[0]) &&
        visible.has(pair.literature_ids[1])
      ) {
        visiblePairs.push(pair);
        if (visiblePairs.length > limit) break;
      }
    }
  }
  const hasMore = visiblePairs.length > limit;
  const page = visiblePairs.slice(0, limit);
  const sides = hydrateSides(
    db,
    page.flatMap((p) => p.literature_ids),
  );
  const items: DuplicatePair[] = [];
  for (const pair of page) {
    const left = sides.get(pair.literature_ids[0]);
    const right = sides.get(pair.literature_ids[1]);
    if (!left || !right) continue;
    const ordered: readonly [DuplicateSide, DuplicateSide] =
      left.literature_id <= right.literature_id ? [left, right] : [right, left];
    items.push({
      pair_id: pair.pair_id,
      literatures: ordered,
      similarity: pair.similarity,
      reasons: pair.reasons,
    });
  }
  return {
    scan,
    items,
    next_cursor: hasMore && items.length ? items.at(-1)!.pair_id : null,
  };
}

function validatePairForMerge(
  db: DatabaseSync,
  pairId: string,
  keep: LiteratureId,
): { readonly kept: LiteratureId; readonly removed: LiteratureId } {
  const latest = latestCompletedScan(db);
  const pair = latest?.pairs.find((p) => p.pair_id === pairId);
  if (!pair) fail("duplicate-pair-missing");
  const [a, b] = pair.literature_ids;
  if (keep !== a && keep !== b) fail("duplicate-keep-invalid");
  const kept = keep;
  const removed = keep === a ? b : a;
  const visible = visibleLiteratureSet(db, [kept, removed]);
  if (!visible.has(kept) || !visible.has(removed)) fail("duplicate-pair-stale");
  const busy = db
    .prepare(
      `SELECT 1
       FROM execution_targets t
       JOIN execution_jobs job ON job.job_id=t.job_id
       WHERE t.literature_id IN (?,?)
         AND job.status IN ('queued','running')
       LIMIT 1`,
    )
    .get(kept, removed);
  if (busy) fail("duplicate-pair-busy");
  return { kept, removed };
}

function mergeManualTags(
  db: DatabaseSync,
  kept: LiteratureId,
  removed: LiteratureId,
  actor: string,
  at: string,
): number {
  const removedRow = db
    .prepare(
      "SELECT row_json FROM literature_tag_assignments WHERE literature_id=?",
    )
    .get(removed) as { row_json?: string } | undefined;
  if (!removedRow?.row_json) return 0;
  const removedAssignment = parseTagAssignment(
    JSON.parse(String(removedRow.row_json)),
  );
  const manualItems = removedAssignment.items.filter(
    (item) => item.origin === "manual",
  );
  if (!manualItems.length) return 0;
  const keptRow = db
    .prepare(
      "SELECT row_json FROM literature_tag_assignments WHERE literature_id=?",
    )
    .get(kept) as { row_json?: string } | undefined;
  const before = keptRow?.row_json
    ? parseTagAssignment(JSON.parse(String(keptRow.row_json)))
    : null;
  const existingTagIds = new Set(
    (before?.items ?? []).map((item) => item.tag_id),
  );
  const remaining = Math.max(0, 64 - (before?.items.length ?? 0));
  const toAdd = manualItems
    .filter((item) => !existingTagIds.has(item.tag_id))
    .slice(0, remaining);
  if (!toAdd.length) return 0;
  const vocabRow = db
    .prepare("SELECT version FROM vocabulary_state WHERE singleton=1")
    .get() as { version?: number } | undefined;
  const vocabVersion = Number(
    before?.vocab_version ??
      vocabRow?.version ??
      removedAssignment.vocab_version,
  );
  const combined: TagAssignmentItem[] = [
    ...(before?.items ?? []),
    ...toAdd.map((item) => ({ ...item, origin: "manual" as const })),
  ].map((item, index) => ({ ...item, rank: index + 1 }));
  const next = parseTagAssignment({
    literature_id: kept,
    items: combined,
    vocab_version: vocabVersion,
    model: before?.model ?? null,
    revision: (before?.revision ?? 0) + 1,
    assignment_sha256: hash({ literature_id: kept, items: combined }),
  });
  const body = json(next);
  db.prepare(
    `INSERT INTO literature_tag_assignments(literature_id,revision,vocab_version,assignment_sha256,row_json)
     VALUES(?,?,?,?,?)
     ON CONFLICT(literature_id) DO UPDATE SET
       revision=excluded.revision,
       vocab_version=excluded.vocab_version,
       assignment_sha256=excluded.assignment_sha256,
       row_json=excluded.row_json`,
  ).run(kept, next.revision, next.vocab_version, next.assignment_sha256, body);
  db.prepare("DELETE FROM literature_tag_items WHERE literature_id=?").run(
    kept,
  );
  const insertItem = db.prepare(
    "INSERT INTO literature_tag_items(literature_id,tag_id,rank,locked) VALUES(?,?,?,?)",
  );
  for (const item of next.items) {
    insertItem.run(kept, item.tag_id, item.rank, item.locked ? 1 : 0);
  }
  db.prepare(
    "INSERT INTO tag_assignment_changes(change_id,literature_id,revision,actor,before_json,after_json,reason,created_at) VALUES(?,?,?,?,?,?,?,?)",
  ).run(
    randomUUID(),
    kept,
    next.revision,
    actor,
    before ? json(before) : null,
    body,
    "duplicates-merge",
    at,
  );
  return toAdd.length;
}

function visiblePrimaryPdf(
  db: DatabaseSync,
  literatureId: LiteratureId,
): {
  readonly asset_id: string;
  readonly sha256: string;
  readonly provenance_id: string;
  readonly source_url: string | null;
} | null {
  const row = db
    .prepare(
      `SELECT la.asset_id,a.sha256,la.provenance_id,la.source_url
       FROM literature_assets la
       JOIN assets a ON a.asset_id=la.asset_id
       WHERE la.literature_id=?
         AND la.role='primary-pdf'
         AND a.media_type='application/pdf'
         AND ${visibleObjectSql("literature-asset", "la.literature_asset_id")}
       LIMIT 1`,
    )
    .get(literatureId) as
    | {
        asset_id: string;
        sha256: string;
        provenance_id: string;
        source_url: string | null;
      }
    | undefined;
  return row
    ? {
        asset_id: String(row.asset_id),
        sha256: String(row.sha256),
        provenance_id: String(row.provenance_id),
        source_url: row.source_url === null ? null : String(row.source_url),
      }
    : null;
}

function isCollected(db: DatabaseSync, literatureId: LiteratureId): boolean {
  if (
    db
      .prepare("SELECT 1 FROM library_collected WHERE literature_id=?")
      .get(literatureId)
  )
    return true;
  if (storedLibraryState(db).readPlan().collectionReady) return false;
  return !!db
    .prepare(
      `SELECT 1 FROM literatures l WHERE l.literature_id=? AND ${historicalCollectionSql("l.literature_id")}`,
    )
    .get(literatureId);
}

function mergeCommit(
  db: DatabaseSync,
  command: Extract<DuplicateStorageCommand, { kind: "merge-commit" }>,
  hooks: DuplicateMergeWriteHooks,
) {
  beginCatalogWrite(db);
  try {
    const { kept, removed } = validatePairForMerge(
      db,
      command.pair_id,
      command.keep,
    );
    // 1. Metadata observations + 2.5 adjudicated metadata (CAS checked).
    if (command.metadata_update) {
      const currentMeta = db
        .prepare(
          "SELECT metadata_revision,metadata_sha256 FROM literature_metadata WHERE literature_id=?",
        )
        .get(kept) as
        | { metadata_revision: number; metadata_sha256: string }
        | undefined;
      if (
        !currentMeta ||
        Number(currentMeta.metadata_revision) !==
          command.metadata_update.expected_revision ||
        String(currentMeta.metadata_sha256) !==
          command.metadata_update.expected_sha256
      )
        fail("duplicate-pair-stale");
    }
    let movedObservations = 0;
    for (const copy of command.observations) {
      hooks.storeObservation(kept, copy);
      movedObservations++;
    }
    if (command.metadata_update) {
      hooks.writeMetadata(kept, command.metadata_update);
    }

    // 2. Folder memberships (visible, not withdrawn).
    const folderRows = db
      .prepare(
        `SELECT fm.folder_id
         FROM folder_members fm
         JOIN folders f ON f.folder_id=fm.folder_id
         WHERE fm.literature_id=?
           AND ${visibleObjectSql("folder", "f.folder_id")}
           AND ${visibleObjectSql("folder-member", "json_array(fm.folder_id,fm.literature_id)")}`,
      )
      .all(removed) as { folder_id: string }[];
    const insertFolderMember = db.prepare(
      "INSERT OR IGNORE INTO folder_members(folder_id,literature_id,added_at,actor) VALUES(?,?,?,?)",
    );
    let movedFolders = 0;
    for (const row of folderRows) {
      movedFolders += Number(
        insertFolderMember.run(
          String(row.folder_id),
          kept,
          command.at,
          command.actor,
        ).changes,
      );
    }

    // 3. Manual tags (origin === 'manual').
    const movedManualTags = mergeManualTags(
      db,
      kept,
      removed,
      command.actor,
      command.at,
    );

    // 4. Supplementary assets (all non-primary-pdf visible links).
    const suppRows = db
      .prepare(
        `SELECT la.asset_id,la.role,la.provenance_id,la.source_url
         FROM literature_assets la
         WHERE la.literature_id=?
           AND la.role<>'primary-pdf'
           AND ${visibleObjectSql("literature-asset", "la.literature_asset_id")}`,
      )
      .all(removed) as {
      asset_id: string;
      role: string;
      provenance_id: string;
      source_url: string | null;
    }[];
    const insertAsset = db.prepare(
      "INSERT OR IGNORE INTO literature_assets(literature_asset_id,literature_id,asset_id,role,provenance_id,source_url) VALUES(?,?,?,?,?,?)",
    );
    let movedSupplementary = 0;
    for (const row of suppRows) {
      movedSupplementary += Number(
        insertAsset.run(
          randomUUID(),
          kept,
          String(row.asset_id),
          String(row.role),
          String(row.provenance_id),
          row.source_url === null ? null : String(row.source_url),
        ).changes,
      );
    }

    // 5. Primary PDF: if kept lacks one and removed has one, adopt removed's primary PDF;
    //    if both have different primary PDFs, attach removed's primary PDF as an attachment on kept.
    const removedPrimary = visiblePrimaryPdf(db, removed);
    let keptPrimary = visiblePrimaryPdf(db, kept);
    let movedPrimaryPdf = false;
    let movedAttachments = 0;
    const insertAttachment = db.prepare(
      "INSERT OR IGNORE INTO literature_attachments(attachment_id,literature_id,asset_id,label,media_type,source_ref,added_at,removed_at) VALUES(?,?,?,?,?,?,?,?)",
    );
    if (!keptPrimary && removedPrimary) {
      const hasAnyPrimaryRow = db
        .prepare(
          "SELECT 1 FROM literature_assets WHERE literature_id=? AND role='primary-pdf' LIMIT 1",
        )
        .get(kept);
      if (!hasAnyPrimaryRow) {
        insertAsset.run(
          randomUUID(),
          kept,
          removedPrimary.asset_id,
          "primary-pdf",
          removedPrimary.provenance_id,
          removedPrimary.source_url,
        );
        db.prepare(
          "DELETE FROM automatic_pdf_acquisition_exhaustions WHERE literature_id=?",
        ).run(kept);
        keptPrimary = removedPrimary;
        movedPrimaryPdf = true;
      }
    } else if (
      keptPrimary &&
      removedPrimary &&
      keptPrimary.sha256 !== removedPrimary.sha256
    ) {
      movedAttachments += Number(
        insertAttachment.run(
          randomUUID(),
          kept,
          removedPrimary.asset_id,
          "合并来源主 PDF",
          "application/pdf",
          null,
          command.at,
          null,
        ).changes,
      );
    }

    // 5b. Attachments, links and notes (spec 03 5.6.8 & 6.4.17): deduplicate by asset/url,
    //     preserve removed_at, never reject merge for exceeding 500 items.
    const attachmentRows = db
      .prepare(
        `SELECT att.asset_id,att.label,att.media_type,att.source_ref,att.added_at,att.removed_at,a.sha256
         FROM literature_attachments att
         JOIN assets a ON a.asset_id=att.asset_id
         WHERE att.literature_id=?`,
      )
      .all(removed) as {
      asset_id: string;
      label: string;
      media_type: string;
      source_ref: string | null;
      added_at: string;
      removed_at: string | null;
      sha256: string;
    }[];
    for (const row of attachmentRows) {
      if (keptPrimary && String(row.sha256) === keptPrimary.sha256) continue;
      movedAttachments += Number(
        insertAttachment.run(
          randomUUID(),
          kept,
          String(row.asset_id),
          String(row.label),
          String(row.media_type),
          row.source_ref === null ? null : String(row.source_ref),
          String(row.added_at),
          row.removed_at === null ? null : String(row.removed_at),
        ).changes,
      );
    }

    const linkRows = db
      .prepare(
        `SELECT url,label,source_ref,added_at,removed_at
         FROM literature_links
         WHERE literature_id=?`,
      )
      .all(removed) as {
      url: string;
      label: string;
      source_ref: string | null;
      added_at: string;
      removed_at: string | null;
    }[];
    const insertLink = db.prepare(
      "INSERT OR IGNORE INTO literature_links(link_id,literature_id,url,label,source_ref,added_at,removed_at) VALUES(?,?,?,?,?,?,?)",
    );
    let movedLinks = 0;
    for (const row of linkRows) {
      movedLinks += Number(
        insertLink.run(
          randomUUID(),
          kept,
          String(row.url),
          String(row.label),
          row.source_ref === null ? null : String(row.source_ref),
          String(row.added_at),
          row.removed_at === null ? null : String(row.removed_at),
        ).changes,
      );
    }

    const noteRows = db
      .prepare(
        `SELECT title,body,revision,created_at,updated_at,created_by,updated_by,source_ref,source_sha256,removed_at
         FROM literature_notes
         WHERE literature_id=?`,
      )
      .all(removed) as {
      title: string | null;
      body: string;
      revision: number;
      created_at: string;
      updated_at: string;
      created_by: string;
      updated_by: string;
      source_ref: string | null;
      source_sha256: string | null;
      removed_at: string | null;
    }[];
    const insertNote = db.prepare(
      "INSERT OR IGNORE INTO literature_notes(note_id,literature_id,title,body,revision,created_at,updated_at,created_by,updated_by,source_ref,source_sha256,removed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
    );
    let movedNotes = 0;
    for (const row of noteRows) {
      movedNotes += Number(
        insertNote.run(
          randomUUID(),
          kept,
          row.title === null ? null : String(row.title),
          String(row.body),
          Number(row.revision),
          String(row.created_at),
          String(row.updated_at),
          String(row.created_by),
          String(row.updated_by),
          row.source_ref === null ? null : String(row.source_ref),
          row.source_sha256 === null ? null : String(row.source_sha256),
          row.removed_at === null ? null : String(row.removed_at),
        ).changes,
      );
    }

    // 6. Reading marks: re-home only when both primary PDFs are byte-identical (same sha256).
    //    Document-only highlights require a matching document version (same source_sha256
    //    and representation_sha256) on kept; otherwise they stay on removed and are reported.
    let movedMarks = 0;
    const unmovedMarks: string[] = [];
    const markRows = db
      .prepare(
        `SELECT mark_id,pdf_page,document_version_id
         FROM reading_marks
         WHERE literature_id=?
           AND deleted_at IS NULL
           AND ${visibleObjectSql("mark", "mark_id")}
         ORDER BY mark_id`,
      )
      .all(removed) as {
      mark_id: string;
      pdf_page: number | null;
      document_version_id: string | null;
    }[];
    if (
      keptPrimary &&
      removedPrimary &&
      keptPrimary.sha256 === removedPrimary.sha256
    ) {
      const movePdfMark = db.prepare(
        "UPDATE reading_marks SET literature_id=?,document_version_id=NULL,document_start_utf8=NULL,document_end_utf8=NULL,updated_at=? WHERE mark_id=?",
      );
      const deleteDocPlaces = db.prepare(
        "DELETE FROM reading_mark_places WHERE mark_id=? AND target_kind='document'",
      );
      const findMatchingKeptVersion = db.prepare(
        `SELECT kv.document_version_id
         FROM document_versions rv
         JOIN document_versions kv
           ON kv.literature_id=?
          AND kv.source_sha256=rv.source_sha256
          AND kv.representation_sha256=rv.representation_sha256
         LEFT JOIN document_defaults dd
           ON dd.document_version_id=kv.document_version_id
         WHERE rv.document_version_id=?
         ORDER BY (dd.document_version_id IS NOT NULL) DESC, kv.created_at DESC, kv.document_version_id DESC
         LIMIT 1`,
      );
      const moveDocOnlyMark = db.prepare(
        "UPDATE reading_marks SET literature_id=?,document_version_id=?,updated_at=? WHERE mark_id=?",
      );
      for (const row of markRows) {
        const markId = String(row.mark_id);
        if (row.pdf_page !== null) {
          movedMarks += Number(
            movePdfMark.run(kept, command.at, markId).changes,
          );
          deleteDocPlaces.run(markId);
        } else if (row.document_version_id !== null) {
          const matched = findMatchingKeptVersion.get(
            kept,
            String(row.document_version_id),
          ) as { document_version_id: string } | undefined;
          if (matched) {
            movedMarks += Number(
              moveDocOnlyMark.run(
                kept,
                String(matched.document_version_id),
                command.at,
                markId,
              ).changes,
            );
            deleteDocPlaces.run(markId);
          } else {
            unmovedMarks.push(markId);
          }
        }
      }
    } else {
      for (const row of markRows) unmovedMarks.push(String(row.mark_id));
    }

    // 7. Library collection: if either is in the library, kept must be in the library.
    let movedCollected = false;
    if (isCollected(db, removed) && !isCollected(db, kept)) {
      movedCollected = recordCollectedLiteratures(db, [kept]) > 0;
    }

    // 8. Move the merged-away literature into recently deleted (library_trash).
    db.prepare(
      "INSERT INTO library_trash(literature_id,deleted_at,deleted_by) VALUES(?,?,?)",
    ).run(removed, command.at, command.actor);

    commitCatalogWrite(db);
    return {
      pair_id: command.pair_id,
      kept,
      removed,
      moved: {
        observations: movedObservations,
        folders: movedFolders,
        manual_tags: movedManualTags,
        supplementary_assets: movedSupplementary,
        attachments: movedAttachments,
        links: movedLinks,
        notes: movedNotes,
        primary_pdf: movedPrimaryPdf,
        marks: movedMarks,
        collected: movedCollected,
      } satisfies DuplicateMergeMoved,
      unmoved_marks: unmovedMarks,
    };
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function runDuplicateStorage(
  db: DatabaseSync,
  command: DuplicateStorageCommand,
  hooks?: DuplicateMergeWriteHooks,
): unknown {
  if (command.kind === "active-scan") return read(db, () => activeScan(db));
  if (command.kind === "scan-page")
    return read(db, () => scanPage(db, command.after_id, command.limit));
  if (command.kind === "query")
    return read(db, () => queryDuplicates(db, command.cursor, command.limit));
  if (command.kind === "merge-prepare")
    return read(db, () =>
      validatePairForMerge(db, command.pair_id, command.keep),
    );
  if (!hooks) fail("duplicate-merge-unavailable");
  return mergeCommit(db, command, hooks);
}
