import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Application } from "../src/bootstrap/application.js";
import { expect, vi } from "vitest";
import { ftsIndexText } from "../src/literature/unicode-casefold.js";
import { SqliteAnnotationStorage } from "../src/storage/structure-annotations.js";
import { StoredLibraryState } from "../src/storage/sqlite/library-state.js";
import type { archiveFixture } from "./archive-fixture.js";

export function finalizeSeededDb(db: DatabaseSync) {
  db.prepare(
    "UPDATE library_state_progress SET ready=1, collection_ready=1 WHERE singleton=1",
  ).run();
  db.exec("COMMIT");
  drainPendingDocFts(db);
}

export function drainPendingDocFts(db: DatabaseSync) {
  const state = new StoredLibraryState(db, {
    max_tags: 6,
    archive_profile: "vlm-engine",
  });
  let more = true;
  while (more) {
    db.exec("BEGIN IMMEDIATE");
    try {
      more = state.refreshBatch().more;
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }
}

export function insertPassageRow(
  db: DatabaseSync,
  doc: Record<string, SQLInputValue>,
  opts: {
    ordinal: number;
    title: string;
    body: string;
    unitStart?: SQLInputValue;
    unitEnd?: SQLInputValue;
    unitSha?: SQLInputValue;
    sectionId?: SQLInputValue;
  },
) {
  const { lastInsertRowid } = db
    .prepare(
      "INSERT INTO retrieval_entries(generation_id,kind,literature_id,meta_literature_id,metadata_revision,metadata_sha256,document_version_id,representation_sha256,source_asset_id,source_asset_sha256,unit_start_utf8,unit_end_utf8,unit_sha256,section_id,unit_ordinal,is_default,translation_language,translation_sha256) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)",
    )
    .run(
      doc.generation_id!,
      "document",
      doc.literature_id!,
      doc.meta_literature_id!,
      doc.metadata_revision!,
      doc.metadata_sha256!,
      doc.document_version_id!,
      doc.representation_sha256!,
      doc.source_asset_id!,
      doc.source_asset_sha256!,
      opts.unitStart ?? doc.unit_start_utf8!,
      opts.unitEnd ?? doc.unit_end_utf8!,
      opts.unitSha ?? doc.unit_sha256!,
      opts.sectionId ?? doc.section_id!,
      opts.ordinal,
      doc.is_default!,
    );
  db.prepare("INSERT INTO retrieval_fts(rowid,title,body) VALUES(?,?,?)").run(
    lastInsertRowid,
    opts.title,
    opts.body,
  );
  return lastInsertRowid;
}

export function makeBibSeeder(db: DatabaseSync) {
  const insMeta = db.prepare(
    "INSERT INTO meta_literatures(meta_literature_id,representative_literature_id) VALUES(?,?)",
  );
  const insLit = db.prepare(
    "INSERT INTO literatures(literature_id,meta_literature_id,version_role) VALUES(?,?,'published')",
  );
  const insLitMeta = db.prepare(
    "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title,abstract,publication_year) VALUES(?,1,?,?,?,2024)",
  );
  const insCollected = db.prepare(
    "INSERT INTO library_collected(literature_id,intake_at) VALUES(?,'2025-01-01T00:00:00.000Z')",
  );
  const insFts = db.prepare(
    "INSERT INTO literature_search_fts(literature_id,title,abstract,authors,affiliations,identifiers,keywords,venue,publisher,volume,issue,pages,content_body) VALUES(?,?,?,'','','','','','','','','','')",
  );
  const insState = db.prepare(
    "INSERT OR REPLACE INTO library_literature_states(literature_id,status,missing_step,material_level,generation,intake_at) VALUES(?,'UNREVIEWED','primary-pdf','none',(SELECT generation FROM library_state_progress WHERE singleton=1),'2025-01-01T00:00:00.000Z')",
  );
  return (
    litId: string,
    hash: string,
    title: string,
    abstract: string,
    collected: boolean,
  ) => {
    const metaId = randomUUID();
    insMeta.run(metaId, litId);
    insLit.run(litId, metaId);
    insLitMeta.run(litId, hash, title, abstract);
    if (collected) insCollected.run(litId);
    insFts.run(litId, title.toLowerCase(), abstract.toLowerCase());
    insState.run(litId);
    return metaId;
  };
}

/** Rewrites a paper's original entries as builds before 2026-12-22 wrote them: one per unit, markup included. */
export async function indexWithMarkup(
  app: Application,
  db: DatabaseSync,
  literatureId: string,
) {
  const rows = db
    .prepare(
      "SELECT e.*,f.title,f.body FROM retrieval_entries e JOIN retrieval_fts f ON f.rowid=e.entry_id WHERE e.kind='document' AND e.translation_sha256 IS NULL AND e.literature_id=? ORDER BY e.unit_ordinal",
    )
    .all(literatureId) as Record<string, SQLInputValue>[];
  let added = -rows.length;
  for (const version of new Set(rows.map((r) => r.document_version_id))) {
    const old = rows.filter((r) => r.document_version_id === version);
    const titles = new Map(old.map((r) => [r.section_id, r.title]));
    for (const { entry_id } of old) {
      db.prepare("DELETE FROM retrieval_entries WHERE entry_id=?").run(
        entry_id!,
      );
      db.prepare("DELETE FROM retrieval_fts WHERE rowid=?").run(entry_id!);
    }
    await app.documentRead.withVerifiedTextVersion(
      String(version),
      async (_version, markdown, { segments }) => {
        added += segments.length;
        for (const [ordinal, segment] of segments.entries()) {
          const unit = markdown.subarray(segment.start_utf8, segment.end_utf8);
          insertPassageRow(db, old[0]!, {
            ordinal,
            title: String(titles.get(segment.section_id) ?? ""),
            body: ftsIndexText(Buffer.from(unit).toString()),
            unitStart: segment.start_utf8,
            unitEnd: segment.end_utf8,
            unitSha: createHash("sha256").update(unit).digest("hex"),
            sectionId: segment.section_id,
          });
        }
      },
    );
  }
  db.prepare(
    "UPDATE retrieval_generations SET entry_count=entry_count+?,fts_count=fts_count+?,content_sha256=?,posting_sha256=?",
  ).run(added, added, "0".repeat(64), "a".repeat(64));
  drainPendingDocFts(db);
}

export async function runUnifiedRecordsExtract(
  e: Awaited<ReturnType<typeof archiveFixture>>,
  key: string,
  field = "method",
) {
  const job = await e.app.processors!.submit({
    schema_version: 1,
    idempotency_key: key,
    name: key,
    processor: { id: "records", version: "2" },
    spec: {
      record_meaning: `Extract ${key}`,
      fields: [{ name: field, description: field }],
    },
    inputs: [{ kind: "literature", literature_id: e.id }],
  });
  await e.app.processingTasks!.run(job.job_id);
  expect((await e.app.processingTasks!.read(job.job_id)).failures).toEqual([]);
}

/** Annotation reads fail while `failing` says so. */
export function failAnnotationReads(failing: () => boolean) {
  const original = SqliteAnnotationStorage.prototype.current;
  return vi
    .spyOn(SqliteAnnotationStorage.prototype, "current")
    .mockImplementation(function (
      this: SqliteAnnotationStorage,
      ...args: Parameters<typeof original>
    ) {
      return failing()
        ? Promise.reject(new Error("synthetic read failure"))
        : original.apply(this, args);
    });
}
