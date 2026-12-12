import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LiteratureQueryService } from "../src/literature/query.js";
import { initializeCurrentCatalog } from "../src/storage/sqlite/catalog-layout.js";
import { SqliteReadLane, SqliteWorker } from "../src/storage/sqlite/worker.js";

export function sequentialLiteratureId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

interface ReadOnlyCatalogFixture {
  home: string;
  path: string;
  db: DatabaseSync;
  service: LiteratureQueryService;
  prepareLiteratureInserts: () => {
    meta: ReturnType<DatabaseSync["prepare"]>;
    version: ReturnType<DatabaseSync["prepare"]>;
    metadata: ReturnType<DatabaseSync["prepare"]>;
  };
}

export async function withReadOnlyCatalog<T>(
  prefix: string,
  run: (ctx: ReadOnlyCatalogFixture) => Promise<T>,
): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), prefix));
  const path = join(home, "catalog.sqlite");
  const db = new DatabaseSync(path);
  const lane = new SqliteReadLane();
  const worker = new SqliteWorker(path, undefined, {
    readOnly: true,
    readLane: lane,
  });
  const service = new LiteratureQueryService(worker);
  try {
    initializeCurrentCatalog(db);
    db.exec("PRAGMA journal_mode=WAL");
    const prepareLiteratureInserts = () => ({
      meta: db.prepare("INSERT INTO meta_literatures VALUES(?,?)"),
      version: db.prepare("INSERT INTO literatures VALUES(?,?,'published')"),
      metadata: db.prepare(
        "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title,publication_year) VALUES(?,1,?,?,?)",
      ),
    });
    return await run({ home, path, db, service, prepareLiteratureInserts });
  } finally {
    db.close();
    await worker.close();
    await lane.close();
    await rm(home, { recursive: true, force: true });
  }
}
