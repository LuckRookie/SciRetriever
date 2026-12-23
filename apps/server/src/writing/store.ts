import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  mkdirSync,
  openSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  WritingCompile,
  WritingEngine,
  WritingMember,
  WritingProblem,
  WritingRole,
} from "@sciretriever/contracts";

const SCHEMA_VERSION = 1;

const DDL = `
CREATE TABLE people(
  account_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL
) STRICT;
CREATE TABLE manuscripts(
  manuscript_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  main_file TEXT,
  engine TEXT CHECK(engine IN ('pdflatex','xelatex','lualatex')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT REFERENCES people(account_id),
  deleted_at TEXT,
  cited INTEGER NOT NULL DEFAULT 0,
  missing_citations INTEGER NOT NULL DEFAULT 0,
  settled_seq INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE members(
  manuscript_id TEXT NOT NULL REFERENCES manuscripts(manuscript_id),
  account_id TEXT NOT NULL REFERENCES people(account_id),
  role TEXT NOT NULL CHECK(role IN ('owner','editor','viewer')),
  added_at TEXT NOT NULL,
  PRIMARY KEY(manuscript_id, account_id)
) STRICT;
CREATE INDEX members_account ON members(account_id);
CREATE TABLE document_updates(
  manuscript_id TEXT NOT NULL REFERENCES manuscripts(manuscript_id),
  seq INTEGER NOT NULL,
  account_id TEXT NOT NULL REFERENCES people(account_id),
  at TEXT NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY(manuscript_id, seq)
) STRICT;
CREATE TABLE document_merged(
  manuscript_id TEXT PRIMARY KEY REFERENCES manuscripts(manuscript_id),
  seq INTEGER NOT NULL,
  data BLOB NOT NULL
) STRICT;
CREATE TABLE assets(
  manuscript_id TEXT NOT NULL REFERENCES manuscripts(manuscript_id),
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  added_at TEXT NOT NULL,
  added_by TEXT NOT NULL REFERENCES people(account_id),
  PRIMARY KEY(manuscript_id, sha256)
) STRICT;
CREATE TABLE compiles(
  compile_id TEXT PRIMARY KEY,
  manuscript_id TEXT NOT NULL REFERENCES manuscripts(manuscript_id),
  state TEXT NOT NULL CHECK(state IN ('succeeded','failed','timed-out')),
  engine TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  problems TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  pdf_path TEXT,
  pdf_pages INTEGER,
  pdf_bytes INTEGER,
  bbl_path TEXT,
  sources TEXT
) STRICT;
CREATE INDEX compiles_manuscript ON compiles(manuscript_id, finished_at);
`;

interface ManuscriptRow {
  readonly manuscript_id: string;
  readonly title: string;
  readonly main_file: string | null;
  readonly engine: WritingEngine | null;
  readonly created_at: string;
  readonly updated_at: string;
  /** Display name. */
  readonly updated_by: string | null;
  readonly deleted_at: string | null;
  readonly cited: number;
  readonly missing_citations: number;
  /** The last change the counts and the plain files take in. */
  readonly settled_seq: number;
  readonly seq: number;
  readonly pages: number | null;
}

export interface DocumentChange {
  readonly account_id: string;
  readonly update: Uint8Array;
}

export interface StoredAsset {
  readonly sha256: string;
  readonly bytes: number;
}

/** A finished compile. Paths are relative to the manuscript's build folder. */
export interface CompileRecord extends WritingCompile {
  readonly finished_at: string;
  readonly content_sha256: string;
  readonly pdf: {
    readonly path: string;
    readonly pages: number;
    readonly bytes: number;
    readonly bbl: string | null;
    /** The texts it was made from, by file id. */
    readonly sources: Readonly<Record<string, CompiledSource>>;
  } | null;
}
interface CompiledSource {
  readonly path: string;
  readonly text: string;
}

const MANUSCRIPT = `
SELECT m.*, p.display_name AS updated_name,
  max(
    coalesce((SELECT max(seq) FROM document_updates u WHERE u.manuscript_id = m.manuscript_id), 0),
    coalesce((SELECT seq FROM document_merged d WHERE d.manuscript_id = m.manuscript_id), 0)
  ) AS seq,
  (SELECT pdf_pages FROM compiles c WHERE c.manuscript_id = m.manuscript_id
    AND c.state = 'succeeded' ORDER BY finished_at DESC, c.rowid DESC LIMIT 1) AS pages
FROM manuscripts m LEFT JOIN people p ON p.account_id = m.updated_by`;

function manuscriptRow(row: Record<string, unknown>): ManuscriptRow {
  const { updated_name, ...rest } = row;
  return { ...rest, updated_by: updated_name } as unknown as ManuscriptRow;
}

function compileRecord(row: Record<string, unknown>): CompileRecord {
  return {
    compile_id: String(row.compile_id),
    state: row.state as CompileRecord["state"],
    engine: row.engine as WritingEngine,
    started_at: String(row.started_at),
    finished_at: String(row.finished_at),
    problems: JSON.parse(String(row.problems)) as WritingProblem[],
    content_sha256: String(row.content_sha256),
    pdf:
      row.pdf_path === null
        ? null
        : {
            path: String(row.pdf_path),
            pages: Number(row.pdf_pages),
            bytes: Number(row.pdf_bytes),
            bbl: row.bbl_path === null ? null : String(row.bbl_path),
            sources: JSON.parse(String(row.sources)) as Record<
              string,
              CompiledSource
            >,
          },
  };
}

/** A new name in a folder survives a power cut only once the folder is synced. */
export function syncFolder(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * `writing.sqlite`: every manuscript, whose it is and what is in it. Only the
 * writing process opens it, with an exclusive lock, so that one left over from
 * a killed service cannot write beside its successor.
 */
export class WritingStore {
  private constructor(private readonly db: DatabaseSync) {}

  static open(root: string): WritingStore {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    syncFolder(dirname(root));
    const path = join(root, "writing.sqlite");
    closeSync(
      openSync(
        path,
        constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
        0o600,
      ),
    );
    chmodSync(path, 0o600);
    const db = new DatabaseSync(path, { timeout: 15_000 });
    try {
      db.exec(
        "PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;",
      );
      const store = new WritingStore(db);
      store.transaction(() => {
        const { user_version: version } = db
          .prepare("PRAGMA user_version")
          .get() as { user_version: number };
        if (version === 0)
          db.exec(`${DDL} PRAGMA user_version=${SCHEMA_VERSION};`);
        else if (version !== SCHEMA_VERSION)
          throw new Error(`writing-schema-unsupported: ${version}`);
      });
      return store;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private transaction<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** The name the portal last sent for an account. */
  remember(accountId: string, displayName: string): void {
    this.db
      .prepare(
        `INSERT INTO people VALUES(?, ?) ON CONFLICT(account_id) DO UPDATE
         SET display_name = excluded.display_name
         WHERE display_name <> excluded.display_name`,
      )
      .run(accountId, displayName);
  }

  create(input: {
    readonly manuscript_id: string;
    readonly title: string;
    readonly account_id: string;
    readonly document: Uint8Array;
    readonly assets: readonly StoredAsset[];
  }): void {
    const at = new Date().toISOString();
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO manuscripts(manuscript_id, title, created_at, updated_at, updated_by)
           VALUES(?, ?, ?, ?, ?)`,
        )
        .run(input.manuscript_id, input.title, at, at, input.account_id);
      this.db
        .prepare("INSERT INTO members VALUES(?, ?, 'owner', ?)")
        .run(input.manuscript_id, input.account_id, at);
      this.write(
        input.manuscript_id,
        0,
        [{ account_id: input.account_id, update: input.document }],
        input.assets,
        at,
      );
    });
  }

  row(manuscriptId: string): ManuscriptRow | null {
    const row = this.db
      .prepare(`${MANUSCRIPT} WHERE m.manuscript_id = ?`)
      .get(manuscriptId);
    return row ? manuscriptRow(row) : null;
  }

  /** What an account can open; of the deleted, what it can restore. */
  list(accountId: string, deleted: boolean): readonly ManuscriptRow[] {
    return this.db
      .prepare(
        `${MANUSCRIPT} JOIN members b ON b.manuscript_id = m.manuscript_id
         WHERE b.account_id = ? AND ${
           deleted
             ? "m.deleted_at IS NOT NULL AND b.role = 'owner'"
             : "m.deleted_at IS NULL"
         } ORDER BY m.updated_at DESC, m.manuscript_id`,
      )
      .all(accountId)
      .map(manuscriptRow);
  }

  role(manuscriptId: string, accountId: string): WritingRole | null {
    const row = this.db
      .prepare(
        "SELECT role FROM members WHERE manuscript_id = ? AND account_id = ?",
      )
      .get(manuscriptId, accountId) as { role: WritingRole } | undefined;
    return row?.role ?? null;
  }

  members(manuscriptId: string): readonly WritingMember[] {
    return this.db
      .prepare(
        `SELECT account_id, display_name, role FROM members JOIN people USING(account_id)
         WHERE manuscript_id = ? ORDER BY role = 'owner' DESC, added_at, account_id`,
      )
      .all(manuscriptId) as unknown as WritingMember[];
  }

  setDetails(
    manuscriptId: string,
    accountId: string,
    details: {
      readonly title?: string | undefined;
      readonly main_file?: string | undefined;
      readonly engine?: WritingEngine | null | undefined;
    },
  ): void {
    const row = this.row(manuscriptId)!;
    this.db
      .prepare(
        `UPDATE manuscripts SET title = ?, main_file = ?, engine = ?,
         updated_at = ?, updated_by = ? WHERE manuscript_id = ?`,
      )
      .run(
        details.title ?? row.title,
        details.main_file ?? row.main_file,
        details.engine === undefined ? row.engine : details.engine,
        new Date().toISOString(),
        accountId,
        manuscriptId,
      );
  }

  setDeleted(manuscriptId: string, deleted: boolean): void {
    this.db
      .prepare("UPDATE manuscripts SET deleted_at = ? WHERE manuscript_id = ?")
      .run(deleted ? new Date().toISOString() : null, manuscriptId);
  }

  /** The document as the updates that make it up, oldest first. */
  document(manuscriptId: string): {
    readonly seq: number;
    readonly loose: number;
    readonly updates: readonly Uint8Array[];
  } {
    const merged = this.db
      .prepare("SELECT seq, data FROM document_merged WHERE manuscript_id = ?")
      .get(manuscriptId) as { seq: number; data: Uint8Array } | undefined;
    const rows = this.db
      .prepare(
        "SELECT seq, data FROM document_updates WHERE manuscript_id = ? ORDER BY seq",
      )
      .all(manuscriptId) as unknown as { seq: number; data: Uint8Array }[];
    return {
      seq: rows.at(-1)?.seq ?? merged?.seq ?? 0,
      loose: rows.length,
      updates: [...(merged ? [merged.data] : []), ...rows.map((r) => r.data)],
    };
  }

  /** On return the changes are on disk. Answers the last one's number. */
  append(
    manuscriptId: string,
    after: number,
    changes: readonly DocumentChange[],
    assets: readonly StoredAsset[] = [],
  ): number {
    return this.transaction(() =>
      this.write(
        manuscriptId,
        after,
        changes,
        assets,
        new Date().toISOString(),
      ),
    );
  }

  private write(
    manuscriptId: string,
    after: number,
    changes: readonly DocumentChange[],
    assets: readonly StoredAsset[],
    at: string,
  ): number {
    const asset = this.db.prepare(
      "INSERT OR IGNORE INTO assets VALUES(?, ?, ?, ?, ?)",
    );
    const by = changes.at(-1)!.account_id;
    for (const item of assets)
      asset.run(manuscriptId, item.sha256, item.bytes, at, by);
    const insert = this.db.prepare(
      "INSERT INTO document_updates VALUES(?, ?, ?, ?, ?)",
    );
    let seq = after;
    for (const change of changes)
      insert.run(manuscriptId, ++seq, change.account_id, at, change.update);
    this.db
      .prepare(
        "UPDATE manuscripts SET updated_at = ?, updated_by = ? WHERE manuscript_id = ?",
      )
      .run(at, by, manuscriptId);
    return seq;
  }

  /** One update in place of all up to `seq`. */
  merge(manuscriptId: string, seq: number, data: Uint8Array): void {
    this.transaction(() => {
      this.db
        .prepare("INSERT OR REPLACE INTO document_merged VALUES(?, ?, ?)")
        .run(manuscriptId, seq, data);
      this.db
        .prepare(
          "DELETE FROM document_updates WHERE manuscript_id = ? AND seq <= ?",
        )
        .run(manuscriptId, seq);
    });
  }

  settled(
    manuscriptId: string,
    seq: number,
    counts: { readonly cited: number; readonly missing: number },
  ): void {
    this.db
      .prepare(
        `UPDATE manuscripts SET cited = ?, missing_citations = ?, settled_seq = ?
         WHERE manuscript_id = ?`,
      )
      .run(counts.cited, counts.missing, seq, manuscriptId);
  }

  latestCompile(manuscriptId: string): CompileRecord | null {
    return this.compile(manuscriptId, "");
  }

  /** The compile whose PDF can be opened. */
  pdfCompile(manuscriptId: string): CompileRecord | null {
    return this.compile(manuscriptId, "AND state = 'succeeded'");
  }

  private compile(manuscriptId: string, which: string): CompileRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM compiles WHERE manuscript_id = ? ${which}
         ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
      )
      .get(manuscriptId);
    return row ? compileRecord(row) : null;
  }

  /** Kept are this compile and, when it made no PDF, the last that did. */
  recordCompile(manuscriptId: string, record: CompileRecord): void {
    const pdf = record.pdf;
    this.transaction(() => {
      const kept = pdf ? null : this.pdfCompile(manuscriptId);
      this.db
        .prepare(
          "DELETE FROM compiles WHERE manuscript_id = ? AND compile_id <> ?",
        )
        .run(manuscriptId, kept?.compile_id ?? "");
      this.db
        .prepare(
          "INSERT INTO compiles VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          record.compile_id,
          manuscriptId,
          record.state,
          record.engine,
          record.started_at,
          record.finished_at,
          JSON.stringify(record.problems),
          record.content_sha256,
          pdf?.path ?? null,
          pdf?.pages ?? null,
          pdf?.bytes ?? null,
          pdf?.bbl ?? null,
          pdf ? JSON.stringify(pdf.sources) : null,
        );
    });
  }
}
