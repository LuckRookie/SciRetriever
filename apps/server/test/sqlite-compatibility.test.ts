import { SCHEMA_VERSION } from "../src/storage/sqlite/schema.js";
import { describe, expect, it } from "vitest";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RetrievalStorage } from "../src/retrieval/storage.js";
import { runNoteStorage } from "../src/storage/sqlite/attachments-engine.js";
import { initializeCatalogSchema } from "../src/storage/sqlite/catalog-schema.js";
import { runDuplicateStorage } from "../src/storage/sqlite/duplicates-engine.js";
import {
  SqliteWorker,
  SqliteWorkerError,
} from "../src/storage/sqlite/worker.js";

const literature = {
  literature_id: "00000000-0000-0000-0000-000000000004" as never,
  meta_literature_id: "00000000-0000-0000-0000-000000000006" as never,
  version_role: "published" as const,
  status: "UNREVIEWED" as const,
  metadata: {
    title: "Worker fixture",
    authors: [
      {
        kind: "person" as const,
        display_name: "Ada Lovelace",
        given_name: "Ada",
        family_name: "Lovelace",
        orcid: null,
        affiliations: [],
      },
    ],
    abstract: null,
    publication_date: null,
    publication_year: 2026,
    publication_form: "journal-article" as const,
    article_kind: null,
    language: "en",
    venue: null,
    publisher: null,
    volume: null,
    issue: null,
    pages: null,
    identifiers: [{ namespace: "doi", value: "10.1234/worker" }],
    keywords: ["offline"],
    subject_terms: [],
  },
};

describe("typed sqlite worker", () => {
  it("owns the connection in a worker and round trips normalized rows", async () => {
    const worker = new SqliteWorker();
    try {
      await expect(worker.schema()).resolves.toMatchObject({
        product: "sciretriever",
        schema_version: SCHEMA_VERSION,
      });
      await expect(worker.putLiterature(literature)).resolves.toBe(true);
      await expect(
        worker.getLiterature(literature.literature_id),
      ).resolves.toMatchObject({
        literature_id: literature.literature_id,
        metadata: {
          title: "Worker fixture",
          authors: [{ display_name: "Ada Lovelace" }],
          keywords: ["offline"],
          subject_terms: [],
        },
      });
      await expect(worker.snapshotCounts()).resolves.toMatchObject({
        tables: { literatures: 1, literature_metadata_authors: 1 },
      });
    } finally {
      await worker.close();
    }
  });

  it("rejects unknown commands and commands after close", async () => {
    const worker = new SqliteWorker();
    await expect(
      worker.run({ kind: "arbitrary_sql" } as never),
    ).rejects.toBeInstanceOf(SqliteWorkerError);
    await worker.close();
    await expect(worker.schema()).rejects.toBeInstanceOf(SqliteWorkerError);
  });

  it("returns a stable ordered page and signed continuation cursor", async () => {
    const worker = new SqliteWorker();
    try {
      await worker.putLiterature(literature);
      await worker.putLiterature({
        ...literature,
        literature_id: "00000000-0000-0000-0000-000000000005" as never,
        metadata: { ...literature.metadata, title: "Second fixture" },
      });
      const first = await worker.listLiterature(null, 1);
      expect(first.items).toHaveLength(1);
      expect(first.next_cursor).toEqual(expect.any(String));
      const second = await worker.listLiterature(first.next_cursor, 1);
      expect(second.items).toHaveLength(1);
      expect(second.items[0]?.literature_id).not.toBe(
        first.items[0]?.literature_id,
      );
      await expect(
        worker.listLiterature(`${first.next_cursor}=`, 1),
      ).rejects.toBeInstanceOf(SqliteWorkerError);
    } finally {
      await worker.close();
    }
  });

  it("propagates worker initialization failure instead of silently falling back", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sciretriever-sqlite-"));
    const worker = new SqliteWorker(directory);
    await expect(worker.schema()).rejects.toBeInstanceOf(SqliteWorkerError);
    await worker.close();
  });

  it("uses indexed SEARCH (no table SCAN) for all cursor-paginated queries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-cursor-eqp-"));
    const catalog = join(dir, "c.sqlite");
    await initializeCatalogSchema(catalog);
    const retrieval = new RetrievalStorage(catalog, true);
    const db = new DatabaseSync(catalog, { readOnly: true });
    const sqls: string[] = [];
    for (const t of [(retrieval as unknown as { db: DatabaseSync }).db, db]) {
      const orig = t.prepare.bind(t);
      t.prepare = ((s: string) => {
        if (/^(?!EXPLAIN)[\s\S]*>[\s\S]*ORDER BY[\s\S]*LIMIT/.test(s))
          sqls.push(s);
        return orig(s);
      }) as typeof t.prepare;
    }
    try {
      const id = "00000000-0000-4000-8000-000000000000";
      retrieval.metadataPage(id, 10);
      retrieval.documentPage(id, 10);
      runNoteStorage(db, {
        kind: "export-all",
        after_literature_id: id,
        limit: 10,
      });
      runDuplicateStorage(db, { kind: "scan-page", after_id: id, limit: 10 });
      expect(sqls).toHaveLength(5);
      for (const s of sqls) {
        const rows = db.prepare(`EXPLAIN QUERY PLAN ${s}`).all();
        const d = rows.map((r) => `${r.detail}`);
        expect(d.filter((x) => /^SCAN (?!u$)/.test(x))).toEqual([]);
        expect(d.some((x) => /^SEARCH .*[<>]/.test(x))).toBe(true);
      }
      const sdir = join(import.meta.dirname, "../src/storage/sqlite");
      for (const f of await readdir(sdir))
        if (f.endsWith(".ts"))
          expect(await readFile(join(sdir, f), "utf8")).not.toMatch(
            /\?\s+IS\s+NULL\s+OR\s+[a-z_.]+\s*[<>]=?\s*\?/i,
          );
    } finally {
      retrieval.close();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
