const {
  literatureAbsentById,
  literatureWithdrawn,
}: typeof import("./intake-visibility.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./intake-visibility.ts"
      : "./intake-visibility.js",
    import.meta.url,
  ).href
);
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
const { storedLibraryState }: typeof import("./library-state.js") =
  await import(
    new URL(
      import.meta.url.endsWith(".ts")
        ? "./library-state.ts"
        : "./library-state.js",
      import.meta.url,
    ).href
  );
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
import {
  canonicalJsonBytes,
  MATERIAL_LEVELS,
  materialLevelMeets,
  missingMaterialReason,
  parseProcessorMaterialLevel,
  snapshotMemberValue,
  snapshotDefinitionValue,
  parseSnapshotMember,
  parseSnapshotDefinition,
  SCOPE_PREVIEW_LIMIT,
  type MaterialLevel,
  type ProcessorMaterialLevel,
  type ScopePreview,
  type SnapshotMember,
  type SnapshotHeader,
} from "@sciretriever/contracts";
import type * as Names from "../../analysis/snapshot-names.js";
const { generatedSnapshotName }: typeof Names = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "../../analysis/snapshot-names.ts"
      : "../../analysis/snapshot-names.js",
    import.meta.url,
  ).href
);
import type * as Archive from "./archive-engine.js";
import type * as Metadata from "./metadata-rows.js";
import type * as State from "../../literature/state.js";
const { archiveStates }: typeof Archive = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./archive-engine.ts"
      : "./archive-engine.js",
    import.meta.url,
  ).href
);
const { readMetadataRow }: typeof Metadata = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./metadata-rows.ts"
      : "./metadata-rows.js",
    import.meta.url,
  ).href
);
const { deriveCurrentState }: typeof State = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "../../literature/state.ts"
      : "../../literature/state.js",
    import.meta.url,
  ).href
);
export type SnapshotStorageAction =
  | "capture"
  | "scope"
  | "publish"
  | "rename"
  | "read"
  | "list"
  | "member";
const hash = (v: unknown) =>
  createHash("sha256").update(canonicalJsonBytes(v)).digest("hex");
const json = (v: unknown) =>
  Buffer.from(canonicalJsonBytes(v)).toString("utf8");
function fail(code: string): never {
  throw Object.assign(new Error("snapshot storage refused"), { code });
}
function snapshotRow(db: DatabaseSync, id: unknown) {
  return (
    db
      .prepare(
        "SELECT snapshot_id,created_at,definition_json,content_sha256,member_count,excluded_count,min_material_level FROM snapshots WHERE snapshot_id=?",
      )
      .get(String(id)) ?? fail("snapshot-not-found")
  );
}
/** Titles named in a scope preview; the levels' numbers say the rest. */
const SCOPE_LISTED = 200;
/** The papers given, or a snapshot's, with the level the library lists them at. */
function scope(db: DatabaseSync, r: Record<string, unknown>): ScopePreview {
  const total = Number(
    r.snapshot_id ? snapshotRow(db, r.snapshot_id).member_count : r.total_count,
  );
  const ids =
    total > SCOPE_PREVIEW_LIMIT
      ? []
      : r.snapshot_id
        ? db
            .prepare(
              "SELECT literature_id FROM snapshot_members WHERE snapshot_id=? ORDER BY ordinal",
            )
            .all(String(r.snapshot_id))
            .map((row) => String(row.literature_id))
        : (r.ids as string[]);
  const state = storedLibraryState(db),
    papers = ids.map((id) => ({
      id,
      material_level:
        (literatureAbsentById(db, id) ? null : state.get(id)?.material_level) ??
        fail("literature-not-found"),
    })),
    at = (level: MaterialLevel) =>
      papers.filter((paper) => paper.material_level === level);
  const title = db.prepare(
    "SELECT title FROM literature_metadata WHERE literature_id=?",
  );
  return {
    total_count: total,
    literature_ids: ids,
    levels: Object.fromEntries(
      MATERIAL_LEVELS.map((level) => [level, at(level).length]),
    ) as Record<MaterialLevel, number>,
    below_proofread: MATERIAL_LEVELS.filter((level) => level !== "proofread")
      .flatMap(at)
      .slice(0, SCOPE_LISTED)
      .map(({ id, material_level }) => ({
        title: title.get(id)!.title as string | null,
        material_level,
      })),
  };
}
function capture(
  db: DatabaseSync,
  ids: readonly string[],
  maxTags: number,
  archiveProfile: "pipeline" | "vlm-engine",
  minMaterialLevel: ProcessorMaterialLevel = "proofread",
) {
  const states = archiveStates(db, ids),
    members: SnapshotMember[] = [],
    excluded: { literature_id: string; reason: string }[] = [];
  for (const id of ids) {
    const state = states.get(id);
    if (!state || literatureWithdrawn(db, id)) {
      excluded.push({ literature_id: id, reason: "not-found" });
      continue;
    }
    const { material_level } = deriveCurrentState(
      state,
      maxTags,
      archiveProfile,
    );
    if (!materialLevelMeets(material_level, minMaterialLevel)) {
      excluded.push({
        literature_id: id,
        reason: missingMaterialReason(minMaterialLevel),
      });
      continue;
    }
    const tags = db
      .prepare(
        "SELECT t.row_json,i.rank FROM literature_tag_items i JOIN tags t ON t.tag_id=i.tag_id WHERE i.literature_id=? ORDER BY i.rank",
      )
      .all(id)
      .map((row) => {
        const t = JSON.parse(String(row.row_json)) as {
          tag_id: string;
          name_zh: string;
          name_en: string;
        };
        return {
          tag_id: t.tag_id,
          name_zh: t.name_zh,
          name_en: t.name_en,
          rank: Number(row.rank),
        };
      });
    members.push(
      parseSnapshotMember({
        literature_id: id,
        parts: state.parts
          .map((p) => {
            const available =
              p.content_version !== null &&
              (minMaterialLevel === "text" ||
                p.structure_annotation_id !== null);
            return {
              asset_id: p.asset_id,
              asset_sha256: p.asset_sha256,
              part: p.part,
              available,
              content_version: available ? p.content_version : null,
              document_version_id: available ? p.document_version_id : null,
              structure_annotation_id: available
                ? p.structure_annotation_id
                : null,
            };
          })
          .sort((a, b) => a.asset_id.localeCompare(b.asset_id)),
        description_version: state.description_version,
        metadata: readMetadataRow(db, "literature", id),
        tags,
      }),
    );
  }
  return {
    members: members.sort((a, b) =>
      a.literature_id.localeCompare(b.literature_id),
    ),
    excluded,
  };
}
function header(
  db: DatabaseSync,
  row: Record<string, unknown>,
): SnapshotHeader {
  const label = db
    .prepare("SELECT name FROM snapshot_labels WHERE snapshot_id=?")
    .get(String(row.snapshot_id));
  const definition = parseSnapshotDefinition(
    JSON.parse(String(row.definition_json)),
  );
  const tagNames =
    definition.kind === "query" && definition.query.tags?.ids.length
      ? db
          .prepare(
            "SELECT row_json FROM tags WHERE tag_id IN (SELECT value FROM json_each(?)) ORDER BY tag_id",
          )
          .all(JSON.stringify(definition.query.tags.ids))
          .map((t) => {
            const tag = JSON.parse(String(t.row_json)) as {
              name_zh: string;
              name_en: string;
            };
            return tag.name_zh || tag.name_en;
          })
      : [];
  const folderName =
    definition.kind === "query" && definition.query.folder
      ? db
          .prepare("SELECT name FROM folders WHERE folder_id=?")
          .get(definition.query.folder.id)?.name
      : null;
  return {
    name: label
      ? String(label.name)
      : generatedSnapshotName(
          definition,
          Number(row.member_count),
          tagNames,
          typeof folderName === "string" ? folderName : null,
        ),
    name_source: label ? "manual" : "generated",
    snapshot_id: String(row.snapshot_id),
    created_at: String(row.created_at),
    definition: parseSnapshotDefinition(
      JSON.parse(String(row.definition_json)),
    ),
    content_sha256: String(row.content_sha256),
    member_count: Number(row.member_count),
    excluded_count: Number(row.excluded_count),
    min_material_level:
      row.min_material_level === "text" ? "text" : "proofread",
  };
}
function publishSnapshot(
  db: DatabaseSync,
  r: Record<string, unknown>,
  maxTags: number,
  archiveProfile: "pipeline" | "vlm-engine",
): SnapshotHeader {
  const definition = parseSnapshotDefinition(r.definition),
    minMaterialLevel =
      r.min_material_level === undefined || r.min_material_level === null
        ? ("proofread" as const)
        : parseProcessorMaterialLevel(r.min_material_level),
    members = (r.members as unknown[]).map(parseSnapshotMember),
    ids = members.map((m) => m.literature_id);
  const current = capture(db, ids, maxTags, archiveProfile, minMaterialLevel);
  if (current.excluded.length || hash(current.members) !== hash(members))
    fail("snapshot-input-changed");
  const manifest = members.map((m) => ({
      literature_id: m.literature_id,
      sha256: hash(snapshotMemberValue(m)),
    })),
    digest = hash({
      definition: snapshotDefinitionValue(definition),
      members: manifest,
    });
  if (r.content_sha256 !== digest) fail("snapshot-integrity");
  db.prepare(
    "INSERT INTO snapshots(snapshot_id,created_at,definition_json,content_sha256,member_count,excluded_count,min_material_level) VALUES(?,?,?,?,?,?,?)",
  ).run(
    String(r.snapshot_id),
    String(r.created_at),
    json(snapshotDefinitionValue(definition)),
    digest,
    members.length,
    Number(r.excluded_count),
    minMaterialLevel,
  );
  for (const member of members)
    if (Buffer.byteLength(json(member)) > 1024 * 1024)
      fail("snapshot-member-budget");
  for (const [ordinal, member] of members.entries())
    db.prepare(
      "INSERT INTO snapshot_members(snapshot_id,literature_id,ordinal,member_sha256,member_json) VALUES(?,?,?,?,?)",
    ).run(
      String(r.snapshot_id),
      member.literature_id,
      ordinal,
      hash(snapshotMemberValue(member)),
      json(snapshotMemberValue(member)),
    );
  if (r.name !== null && r.name !== undefined)
    db.prepare(
      "INSERT INTO snapshot_labels(snapshot_id,name,updated_at,actor) VALUES(?,?,?,?)",
    ).run(
      String(r.snapshot_id),
      String(r.name),
      String(r.created_at),
      String(r.actor),
    );
  return header(db, snapshotRow(db, r.snapshot_id));
}
export function runSnapshotStorage(
  db: DatabaseSync,
  action: SnapshotStorageAction,
  value: unknown,
  maxTags = 6,
  archiveProfile: "pipeline" | "vlm-engine" = "vlm-engine",
): unknown {
  const r = value as Record<string, unknown>;
  const write = action === "publish" || action === "rename";
  if (write) beginCatalogWrite(db);
  else db.exec("BEGIN");
  try {
    let result: unknown;
    if (action === "capture") {
      const minMaterialLevel =
        r.min_material_level === undefined || r.min_material_level === null
          ? ("proofread" as const)
          : parseProcessorMaterialLevel(r.min_material_level);
      result = capture(
        db,
        r.ids as string[],
        maxTags,
        archiveProfile,
        minMaterialLevel,
      );
    } else if (action === "scope") {
      result = scope(db, r);
    } else if (action === "publish") {
      result = publishSnapshot(db, r, maxTags, archiveProfile);
    } else if (action === "rename") {
      const id = String(r.snapshot_id),
        row = snapshotRow(db, id);
      if (r.name === null)
        db.prepare("DELETE FROM snapshot_labels WHERE snapshot_id=?").run(id);
      else
        db.prepare(
          "INSERT INTO snapshot_labels(snapshot_id,name,updated_at,actor) VALUES(?,?,?,?) ON CONFLICT(snapshot_id) DO UPDATE SET name=excluded.name,updated_at=excluded.updated_at,actor=excluded.actor",
        ).run(id, String(r.name), String(r.updated_at), String(r.actor));
      result = header(db, row);
    } else if (action === "member") {
      const row = snapshotRow(db, r.snapshot_id);
      const manifest = db
        .prepare(
          "SELECT literature_id,member_sha256 FROM snapshot_members WHERE snapshot_id=? ORDER BY ordinal",
        )
        .all(String(r.snapshot_id))
        .map((m) => ({
          literature_id: m.literature_id,
          sha256: m.member_sha256,
        }));
      if (
        hash({
          definition: JSON.parse(String(row.definition_json)),
          members: manifest,
        }) !== row.content_sha256
      )
        fail("snapshot-integrity");
      let member: SnapshotMember | null = null;
      if (r.literature_id !== null) {
        const saved = db
          .prepare(
            "SELECT member_json,member_sha256 FROM snapshot_members WHERE snapshot_id=? AND literature_id=?",
          )
          .get(String(r.snapshot_id), String(r.literature_id));
        if (!saved) fail("snapshot-member-missing");
        member = parseSnapshotMember(JSON.parse(String(saved.member_json)));
        if (hash(snapshotMemberValue(member)) !== saved.member_sha256)
          fail("snapshot-integrity");
      }
      result = { ...header(db, row), member };
    } else if (action === "read") {
      const row = snapshotRow(db, r.snapshot_id);
      const offset = Number(r.offset ?? 0),
        limit = Math.min(200, Number(r.limit ?? 100)),
        budget = Number(r.max_bytes ?? 262144);
      const saved = db
        .prepare(
          "SELECT snapshot_id,literature_id,ordinal,member_sha256,member_json FROM snapshot_members WHERE snapshot_id=? AND ordinal>=? ORDER BY ordinal LIMIT ?",
        )
        .all(String(r.snapshot_id), offset, limit);
      const members: SnapshotMember[] = [];
      let bytes = Buffer.byteLength(json(header(db, row))) + 256;
      if (bytes > budget) fail("snapshot-read-budget");
      if (offset < Number(row.member_count) && saved.length === 0)
        fail("snapshot-integrity");
      for (const m of saved) {
        if (m.ordinal !== offset + members.length) fail("snapshot-integrity");
        const size = Buffer.byteLength(String(m.member_json));
        if (bytes + size > budget) {
          if (!members.length) fail("snapshot-member-budget");
          break;
        }
        const parsed = parseSnapshotMember(JSON.parse(String(m.member_json)));
        if (hash(snapshotMemberValue(parsed)) !== m.member_sha256)
          fail("snapshot-integrity");
        members.push(parsed);
        bytes += size;
      }
      const meta = header(db, row);
      result = {
        ...meta,
        members,
        next_offset:
          offset + members.length < meta.member_count
            ? offset + members.length
            : null,
      };
    } else if (action === "list") {
      const after = String(r.after ?? ""),
        limit = Math.min(200, Number(r.limit ?? 50)),
        list = db
          .prepare(
            "SELECT snapshot_id,created_at,definition_json,content_sha256,member_count,excluded_count,min_material_level FROM snapshots WHERE snapshot_id>? ORDER BY snapshot_id LIMIT ?",
          )
          .all(after, limit + 1);
      const items: SnapshotHeader[] = [];
      let bytes = 128;
      for (const row of list.slice(0, limit)) {
        const h = header(db, row),
          size = Buffer.byteLength(json(h));
        if (bytes + size > 1024 * 1024) break;
        items.push(h);
        bytes += size;
      }
      if (list.length && !items.length) fail("snapshot-read-budget");
      result = {
        items,
        next_after:
          list.length > items.length ? items.at(-1)!.snapshot_id : null,
      };
    } else fail("snapshot-operation-invalid");
    if (write) commitCatalogWrite(db);
    else db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
