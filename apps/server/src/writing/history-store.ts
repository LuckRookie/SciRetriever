import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { deflateRaw, inflateRawSync } from "node:zlib";
import type {
  WritingFileChange,
  WritingVersion,
} from "@sciretriever/contracts";
import { deleted, inserted, type Steps } from "./changes.js";
import type {
  AuthoredUpdate,
  FileThen,
  FileVersion,
  NewFileVersion,
} from "./versions.js";

const squeeze = promisify(deflateRaw);
const unpack = (data: unknown): string =>
  inflateRawSync(data as Uint8Array).toString("utf8");

export type VersionReason = Pick<WritingVersion, "reason" | "restored">;

interface StoredVersion extends Omit<WritingVersion, "by"> {
  /** Account ids. */
  readonly by: readonly string[];
}

const fileThen = (row: Record<string, unknown>): FileThen => ({
  path: String(row.path),
  kind: row.kind as FileVersion["kind"],
  sha256: String(row.sha256),
  bytes: Number(row.bytes),
  deleted: row.deleted === 1,
});

const fileVersion = (row: Record<string, unknown>): FileVersion => ({
  ...fileThen(row),
  file_id: String(row.file_id),
  turned_by: row.turned_by as string | null,
  moved_by: row.moved_by as string | null,
  filled_by: row.filled_by as string | null,
  steps: JSON.parse(unpack(row.steps)) as Steps,
});

/** The versions of the manuscripts, and the updates that no version has yet. */
export class HistoryStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly transaction: (run: () => void) => void,
  ) {}

  /** The document at the last version, and what came after it up to `seq`. */
  unkept(
    id: string,
    seq: number,
  ): {
    readonly base: Uint8Array | null;
    readonly updates: readonly (AuthoredUpdate & { readonly at: string })[];
  } {
    const merged = this.db
      .prepare("SELECT data FROM document_merged WHERE manuscript_id = ?")
      .get(id) as { data: Uint8Array } | undefined;
    return {
      base: merged?.data ?? null,
      updates: this.db
        .prepare(
          `SELECT account_id, at, data FROM document_updates
           WHERE manuscript_id = ? AND seq <= ? ORDER BY seq`,
        )
        .all(id, seq) as unknown as (AuthoredUpdate & { at: string })[],
    };
  }

  latest(id: string): number {
    const row = this.db
      .prepare(
        "SELECT coalesce(max(version), 0) AS version FROM versions WHERE manuscript_id = ?",
      )
      .get(id) as { version: number };
    return row.version;
  }

  /**
   * `document` takes the place of the updates up to `seq`. A version is made
   * of `files`, none when nothing came to differ.
   */
  async keep(
    id: string,
    seq: number,
    document: Uint8Array,
    made: VersionReason & { readonly from: string; readonly at: string },
    files: readonly NewFileVersion[],
  ): Promise<void> {
    const packed = await Promise.all(
      files.map(async ({ file, text, change }) => ({
        file,
        change,
        steps: await squeeze(JSON.stringify(file.steps)),
        text: text === null ? null : await squeeze(text),
      })),
    );
    const by = new Set(
      files.flatMap(({ file }) => [
        file.turned_by,
        file.moved_by,
        file.filled_by,
        ...file.steps.map((step) => (step.kind === "keep" ? null : step.by)),
      ]),
    );
    by.delete(null);
    this.transaction(() => {
      if (packed.length) {
        const version = this.latest(id) + 1;
        this.db
          .prepare("INSERT INTO versions VALUES(?, ?, ?, ?, NULL, ?, ?, ?)")
          .run(
            id,
            version,
            made.from,
            made.at,
            made.reason,
            made.restored && JSON.stringify(made.restored),
            JSON.stringify([...by]),
          );
        const row = this.db.prepare(
          "INSERT INTO version_files VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        );
        const content = this.db.prepare(
          "INSERT OR IGNORE INTO version_texts VALUES(?, ?, ?)",
        );
        for (const { file, change, steps, text } of packed) {
          row.run(
            id,
            file.file_id,
            version,
            file.path,
            file.kind,
            file.sha256,
            file.bytes,
            file.deleted ? 1 : 0,
            file.turned_by,
            file.moved_by,
            file.filled_by,
            steps,
            change?.state ?? null,
            inserted(change?.changes ?? []),
            deleted(change?.changes ?? []),
          );
          if (text) content.run(id, file.sha256, text);
        }
      }
      this.db
        .prepare("INSERT OR REPLACE INTO document_merged VALUES(?, ?, ?)")
        .run(id, seq, document);
      this.db
        .prepare(
          "DELETE FROM document_updates WHERE manuscript_id = ? AND seq <= ?",
        )
        .run(id, seq);
    });
  }

  /** Newest first; with `version` that one alone. */
  versions(
    id: string,
    version: number | null = null,
  ): readonly StoredVersion[] {
    const files = new Map<number, WritingVersion["files"][number][]>();
    for (const row of this.db
      .prepare(
        `SELECT version, file_id, path, state, inserted_chars, deleted_chars
         FROM version_files WHERE manuscript_id = ? AND version = coalesce(?, version)
         AND state IS NOT NULL ORDER BY version, path`,
      )
      .all(id, version)) {
      const of = Number(row.version);
      if (!files.has(of)) files.set(of, []);
      files.get(of)!.push({
        file_id: String(row.file_id),
        path: String(row.path),
        state: row.state as WritingFileChange["state"],
        inserted: Number(row.inserted_chars),
        deleted: Number(row.deleted_chars),
      });
    }
    return this.db
      .prepare(
        `SELECT * FROM versions WHERE manuscript_id = ? AND version = coalesce(?, version)
         ORDER BY version DESC`,
      )
      .all(id, version)
      .map((row) => ({
        version: Number(row.version),
        from: String(row.began),
        at: String(row.at),
        name: row.name as string | null,
        reason: row.reason as WritingVersion["reason"],
        restored:
          row.restored === null
            ? null
            : (JSON.parse(String(row.restored)) as WritingVersion["restored"]),
        by: JSON.parse(String(row.by)) as string[],
        files: files.get(Number(row.version)) ?? [],
      }));
  }

  /** Who has a part in the versions after one, up to another. */
  authors(id: string, from: number, to: number): readonly string[] {
    const rows = this.db
      .prepare(
        `SELECT by FROM versions WHERE manuscript_id = ?
         AND version > ? AND version <= ? ORDER BY version`,
      )
      .all(id, from, to);
    return [
      ...new Set(rows.flatMap((row) => JSON.parse(String(row.by)) as string[])),
    ];
  }

  name(id: string, version: number, name: string | null): void {
    this.db
      .prepare(
        "UPDATE versions SET name = ? WHERE manuscript_id = ? AND version = ?",
      )
      .run(name, id, version);
  }

  /** Every file as it was in a version, the deleted ones too. */
  filesAt(id: string, version: number): ReadonlyMap<string, FileThen> {
    const rows = this.db
      .prepare(
        `SELECT f.* FROM version_files f JOIN (
           SELECT file_id, max(version) AS version FROM version_files
           WHERE manuscript_id = ? AND version <= ? GROUP BY file_id
         ) last USING(file_id, version) WHERE f.manuscript_id = ?`,
      )
      .all(id, version, id);
    return new Map(rows.map((row) => [String(row.file_id), fileThen(row)]));
  }

  /** The versions of files after one version, up to another, in order; each is unpacked when it is asked for. */
  *filesBetween(id: string, from: number, to: number): Generator<FileVersion> {
    for (const row of this.db
      .prepare(
        `SELECT * FROM version_files WHERE manuscript_id = ?
         AND version > ? AND version <= ? ORDER BY version, path`,
      )
      .all(id, from, to))
      yield fileVersion(row);
  }

  text(id: string, sha256: string): string {
    const row = this.db
      .prepare(
        "SELECT data FROM version_texts WHERE manuscript_id = ? AND sha256 = ?",
      )
      .get(id, sha256);
    return unpack(row!.data);
  }
}
