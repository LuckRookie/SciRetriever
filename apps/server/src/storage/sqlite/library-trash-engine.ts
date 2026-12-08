import type { DatabaseSync } from "node:sqlite";
import {
  noteDisplayTitle,
  type LibraryTrashAttachmentKind,
  type LibraryTrashRequest,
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
const { visibleLiteratureSql }: typeof import("./intake-visibility.js") =
  await import(
    new URL(
      import.meta.url.endsWith(".ts")
        ? "./intake-visibility.ts"
        : "./intake-visibility.js",
      import.meta.url,
    ).href
  );

export type LibraryTrashStorageCommand =
  | { readonly kind: "count" }
  | {
      readonly kind: "list";
      readonly limit: number;
      readonly after:
        | readonly [deleted_at: string, literature_id: string]
        | null;
    }
  | {
      readonly kind: "list-attachments";
      readonly limit: number;
      readonly after:
        | readonly [
            removed_at: string,
            kind: LibraryTrashAttachmentKind,
            id: string,
          ]
        | null;
    }
  | {
      readonly kind: "write";
      readonly request: LibraryTrashRequest;
      readonly at: string;
      readonly actor: string;
    };
export interface LibraryTrashStorageItem {
  readonly literature: {
    readonly literature_id: string;
    readonly identifiers: readonly { namespace: unknown; value: unknown }[];
    readonly title: unknown;
    readonly year: unknown;
  };
  readonly deleted_at: string;
  readonly deleted_by: string;
}
export interface LibraryTrashStoragePage {
  readonly items: readonly LibraryTrashStorageItem[];
  readonly more: boolean;
}
export interface LibraryTrashAttachmentStorageItem {
  readonly kind: LibraryTrashAttachmentKind;
  readonly id: string;
  readonly label: string | null;
  readonly literature: {
    readonly literature_id: string;
    readonly identifiers: readonly { namespace: unknown; value: unknown }[];
    readonly title: unknown;
    readonly year: unknown;
  };
  readonly removed_at: string;
}
export interface LibraryTrashAttachmentStoragePage {
  readonly items: readonly LibraryTrashAttachmentStorageItem[];
  readonly more: boolean;
}

function fail(code: string): never {
  throw Object.assign(new Error(code), { code });
}

/** Both reads touch only library_trash and the listed papers' bibliography. */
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

function list(
  db: DatabaseSync,
  limit: number,
  after: readonly [string, string] | null,
): LibraryTrashStoragePage {
  const select =
    "SELECT t.literature_id,t.deleted_at,t.deleted_by,m.title,m.publication_year AS year FROM library_trash t INDEXED BY library_trash_order LEFT JOIN literature_metadata m ON m.literature_id=t.literature_id";
  const order = " ORDER BY t.deleted_at DESC,t.literature_id LIMIT ?";
  const rows = after
    ? db
        .prepare(
          select +
            " WHERE t.deleted_at<=? AND (t.deleted_at<? OR t.literature_id>?)" +
            order,
        )
        .all(after[0], after[0], after[1], limit + 1)
    : db.prepare(select + order).all(limit + 1);
  const page = rows.slice(0, limit);
  const identifiers = new Map<
    string,
    { namespace: unknown; value: unknown }[]
  >();
  for (const row of db
    .prepare(
      "SELECT literature_id,namespace,value FROM literature_metadata_identifiers WHERE literature_id IN (SELECT value FROM json_each(?)) ORDER BY literature_id,ordinal",
    )
    .all(JSON.stringify(page.map((row) => row.literature_id)))) {
    const id = String(row.literature_id),
      items = identifiers.get(id) ?? [];
    items.push({ namespace: row.namespace, value: row.value });
    identifiers.set(id, items);
  }
  return {
    items: page.map((row) => ({
      literature: {
        literature_id: String(row.literature_id),
        identifiers: identifiers.get(String(row.literature_id)) ?? [],
        title: row.title ?? null,
        year: row.year ?? null,
      },
      deleted_at: String(row.deleted_at),
      deleted_by: String(row.deleted_by),
    })),
    more: rows.length > limit,
  };
}

/** One write transaction. A missing, withdrawn or already deleted paper is not
 * a change; a paper targeted by a queued or running task refuses the request,
 * as an intake withdrawal does. */
function write(
  db: DatabaseSync,
  {
    request,
    at,
    actor,
  }: Extract<LibraryTrashStorageCommand, { kind: "write" }>,
) {
  const ids = JSON.stringify(request.selector.literature_ids);
  beginCatalogWrite(db);
  try {
    let changed: number;
    if (request.operation === "delete") {
      const targets = db
        .prepare(
          `SELECT l.literature_id FROM json_each(?) j JOIN literatures l ON l.literature_id=j.value WHERE ${visibleLiteratureSql("l.literature_id")} ORDER BY l.literature_id`,
        )
        .all(ids)
        .map((row) => String(row.literature_id));
      const keys = JSON.stringify(targets);
      if (
        targets.length &&
        db
          .prepare(
            "SELECT 1 FROM json_each(?) j JOIN execution_targets t ON t.literature_id=j.value JOIN execution_jobs job ON job.job_id=t.job_id WHERE job.status IN ('queued','running') LIMIT 1",
          )
          .get(keys)
      )
        fail("library-trash-busy");
      const insert = db.prepare(
        "INSERT INTO library_trash(literature_id,deleted_at,deleted_by) VALUES(?,?,?)",
      );
      for (const id of targets) insert.run(id, at, actor);
      changed = targets.length;
    } else
      changed = Number(
        db
          .prepare(
            "DELETE FROM library_trash WHERE literature_id IN (SELECT value FROM json_each(?))",
          )
          .run(ids).changes,
      );
    // Each marker row advances the source revision from its trigger, as a
    // direct SQL writer would; one request publishes one revision.
    if (changed)
      db.prepare(
        "UPDATE retrieval_source_revision SET revision=revision+1-? WHERE singleton=1",
      ).run(changed);
    commitCatalogWrite(db);
    return {
      operation: request.operation,
      target_count: request.selector.literature_ids.length,
      changed,
    };
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function listAttachments(
  db: DatabaseSync,
  limit: number,
  after: readonly [string, LibraryTrashAttachmentKind, string] | null,
): LibraryTrashAttachmentStoragePage {
  const vis = (col: string) => visibleLiteratureSql(col);
  // Each branch scans its partial removed_at index bounded by LIMIT; merge-sort top (limit + 1).
  const fetchLimit = limit + 1;
  const cursorFilter = (kind: LibraryTrashAttachmentKind, idCol: string) =>
    after
      ? ` AND removed_at<=? AND (removed_at<? OR '${kind}'>? OR ('${kind}'=? AND ${idCol}>?))`
      : "";
  const queryArgs = after
    ? [after[0], after[0], after[1], after[1], after[2], fetchLimit]
    : [fetchLimit];

  const fileRows = db
    .prepare(
      `SELECT 'file' AS kind,attachment_id AS id,literature_id,label,NULL AS body,removed_at
       FROM literature_attachments INDEXED BY literature_attachments_removed
       WHERE removed_at IS NOT NULL AND ${vis("literature_id")}${cursorFilter("file", "attachment_id")}
       ORDER BY removed_at DESC,attachment_id ASC
       LIMIT ?`,
    )
    .all(...queryArgs) as Record<string, unknown>[];
  const linkRows = db
    .prepare(
      `SELECT 'link' AS kind,link_id AS id,literature_id,label,NULL AS body,removed_at
       FROM literature_links INDEXED BY literature_links_removed
       WHERE removed_at IS NOT NULL AND ${vis("literature_id")}${cursorFilter("link", "link_id")}
       ORDER BY removed_at DESC,link_id ASC
       LIMIT ?`,
    )
    .all(...queryArgs) as Record<string, unknown>[];
  const noteRows = db
    .prepare(
      `SELECT 'note' AS kind,note_id AS id,literature_id,title AS label,body,removed_at
       FROM literature_notes INDEXED BY literature_notes_removed
       WHERE removed_at IS NOT NULL AND ${vis("literature_id")}${cursorFilter("note", "note_id")}
       ORDER BY removed_at DESC,note_id ASC
       LIMIT ?`,
    )
    .all(...queryArgs) as Record<string, unknown>[];

  const merged = [...fileRows, ...linkRows, ...noteRows].sort((a, b) => {
    const ar = String(a.removed_at),
      br = String(b.removed_at);
    if (ar !== br) return ar < br ? 1 : -1;
    const ak = String(a.kind),
      bk = String(b.kind);
    if (ak !== bk) return ak < bk ? -1 : 1;
    const ai = String(a.id),
      bi = String(b.id);
    return ai < bi ? -1 : ai > bi ? 1 : 0;
  });
  const more = merged.length > limit;
  const page = merged.slice(0, limit);
  const litIds = [...new Set(page.map((row) => String(row.literature_id)))];
  const metaById = new Map<string, { title: unknown; year: unknown }>();
  const identifiers = new Map<
    string,
    { namespace: unknown; value: unknown }[]
  >();
  if (litIds.length) {
    const idsJson = JSON.stringify(litIds);
    for (const row of db
      .prepare(
        "SELECT literature_id,title,publication_year AS year FROM literature_metadata WHERE literature_id IN (SELECT value FROM json_each(?))",
      )
      .all(idsJson)) {
      metaById.set(String(row.literature_id), {
        title: row.title ?? null,
        year: row.year ?? null,
      });
    }
    for (const row of db
      .prepare(
        "SELECT literature_id,namespace,value FROM literature_metadata_identifiers WHERE literature_id IN (SELECT value FROM json_each(?)) ORDER BY literature_id,ordinal",
      )
      .all(idsJson)) {
      const id = String(row.literature_id),
        items = identifiers.get(id) ?? [];
      items.push({ namespace: row.namespace, value: row.value });
      identifiers.set(id, items);
    }
  }
  return {
    items: page.map((row) => {
      const litId = String(row.literature_id);
      const kind = String(row.kind) as LibraryTrashAttachmentKind;
      const meta = metaById.get(litId);
      const label =
        kind === "note"
          ? noteDisplayTitle(
              row.label === null ? null : String(row.label),
              String(row.body ?? ""),
            )
          : String(row.label);
      return {
        kind,
        id: String(row.id),
        label,
        literature: {
          literature_id: litId,
          identifiers: identifiers.get(litId) ?? [],
          title: meta?.title ?? null,
          year: meta?.year ?? null,
        },
        removed_at: String(row.removed_at),
      };
    }),
    more,
  };
}

export function runLibraryTrashStorage(
  db: DatabaseSync,
  command: LibraryTrashStorageCommand,
) {
  if (command.kind === "count")
    return read(db, () => {
      const total_count = Number(
        db.prepare("SELECT count(*) AS n FROM library_trash").get()!.n,
      );
      const attachments_total =
        Number(
          db
            .prepare(
              `SELECT count(*) AS n FROM literature_attachments INDEXED BY literature_attachments_removed WHERE removed_at IS NOT NULL AND ${visibleLiteratureSql("literature_id")}`,
            )
            .get()!.n,
        ) +
        Number(
          db
            .prepare(
              `SELECT count(*) AS n FROM literature_links INDEXED BY literature_links_removed WHERE removed_at IS NOT NULL AND ${visibleLiteratureSql("literature_id")}`,
            )
            .get()!.n,
        ) +
        Number(
          db
            .prepare(
              `SELECT count(*) AS n FROM literature_notes INDEXED BY literature_notes_removed WHERE removed_at IS NOT NULL AND ${visibleLiteratureSql("literature_id")}`,
            )
            .get()!.n,
        );
      return { total_count, attachments_total };
    });
  if (command.kind === "list")
    return read(db, () => list(db, command.limit, command.after));
  if (command.kind === "list-attachments")
    return read(db, () => listAttachments(db, command.limit, command.after));
  return write(db, command);
}
