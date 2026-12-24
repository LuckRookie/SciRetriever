import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = 3;

const MEMBERS = `
CREATE TABLE members(
  manuscript_id TEXT NOT NULL REFERENCES manuscripts(manuscript_id),
  account_id TEXT NOT NULL REFERENCES people(account_id),
  role TEXT NOT NULL CHECK(role IN ('owner','editor','reviewer','viewer')),
  added_at TEXT NOT NULL,
  PRIMARY KEY(manuscript_id, account_id)
) STRICT;
CREATE INDEX members_account ON members(account_id);
`;

/** A version has a row in `version_files` for each file that differs from the one before it. */
const HISTORY = `
CREATE TABLE versions(
  manuscript_id TEXT NOT NULL REFERENCES manuscripts(manuscript_id),
  version INTEGER NOT NULL,
  began TEXT NOT NULL,
  at TEXT NOT NULL,
  name TEXT,
  reason TEXT NOT NULL CHECK(reason IN ('created','imported','written','restored')),
  restored TEXT,
  by TEXT NOT NULL,
  PRIMARY KEY(manuscript_id, version)
) STRICT;
CREATE TABLE version_files(
  manuscript_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('text','asset')),
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  deleted INTEGER NOT NULL CHECK(deleted IN (0,1)),
  turned_by TEXT,
  moved_by TEXT,
  filled_by TEXT,
  steps BLOB NOT NULL,
  state TEXT CHECK(state IN ('added','changed','deleted')),
  inserted_chars INTEGER NOT NULL,
  deleted_chars INTEGER NOT NULL,
  PRIMARY KEY(manuscript_id, file_id, version),
  FOREIGN KEY(manuscript_id, version) REFERENCES versions(manuscript_id, version)
) STRICT;
CREATE INDEX version_files_version ON version_files(manuscript_id, version);
CREATE TABLE version_texts(
  manuscript_id TEXT NOT NULL REFERENCES manuscripts(manuscript_id),
  sha256 TEXT NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY(manuscript_id, sha256)
) STRICT;
`;

/** `starts` and `ends` are Yjs relative positions; a note is no part of the document. */
const NOTES = `
CREATE TABLE notes(
  note_id TEXT PRIMARY KEY,
  manuscript_id TEXT NOT NULL REFERENCES manuscripts(manuscript_id),
  file_id TEXT NOT NULL,
  starts TEXT NOT NULL,
  ends TEXT NOT NULL,
  quote TEXT NOT NULL,
  text TEXT NOT NULL,
  replacement TEXT,
  account_id TEXT NOT NULL REFERENCES people(account_id),
  at TEXT NOT NULL,
  edited_at TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','resolved','accepted','declined')),
  settled_by TEXT REFERENCES people(account_id),
  settled_at TEXT
) STRICT;
CREATE INDEX notes_file ON notes(manuscript_id, file_id);
CREATE TABLE note_replies(
  reply_id TEXT PRIMARY KEY,
  note_id TEXT NOT NULL REFERENCES notes(note_id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES people(account_id),
  at TEXT NOT NULL,
  text TEXT NOT NULL
) STRICT;
CREATE INDEX note_replies_note ON note_replies(note_id);
`;

const TABLES = `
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
${MEMBERS}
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
${HISTORY}
${NOTES}`;

const FROM_1 = `
ALTER TABLE members RENAME TO members_1;
DROP INDEX members_account;
${MEMBERS}
INSERT INTO members SELECT * FROM members_1 ORDER BY rowid;
DROP TABLE members_1;
${HISTORY}
${NOTES}`;

/**
 * Agents (technical 11 §3.6). `cites` is a `StoredCites`. Every database has
 * these columns from here, a new one too.
 */
const AGENTS = `
ALTER TABLE manuscripts ADD COLUMN agents INTEGER NOT NULL DEFAULT 0 CHECK(agents IN (0,1));
ALTER TABLE notes ADD COLUMN agent TEXT;
ALTER TABLE notes ADD COLUMN cites TEXT;
ALTER TABLE note_replies ADD COLUMN agent TEXT;
`;

/** A new name in a folder survives a power cut only once the folder is synced. */
export function syncFolder(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The tables as this version needs them; an older database is copied before it is touched. */
export function prepareSchema(
  db: DatabaseSync,
  path: string,
  transaction: (run: () => void) => void,
): void {
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  if (version === SCHEMA_VERSION) return;
  const before = [TABLES, FROM_1, ""][version];
  if (before === undefined)
    throw new Error(`writing-schema-unsupported: ${version}`);
  if (version) copyAside(db, `${path}.v${version}`);
  transaction(() =>
    db.exec(`${before}${AGENTS} PRAGMA user_version=${SCHEMA_VERSION};`),
  );
}

/**
 * By SQLite itself: opening and closing the file beside it would give up the
 * lock that keeps other processes out.
 */
function copyAside(db: DatabaseSync, copy: string): void {
  const unfinished = `${copy}.tmp`;
  rmSync(unfinished, { force: true });
  const file = openSync(unfinished, "wx", 0o600);
  try {
    db.prepare("VACUUM INTO ?").run(unfinished);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(unfinished, copy);
  syncFolder(dirname(copy));
}
