import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  parseAssetId,
  parseLiteratureId,
  parseTagAssignmentItem,
  tagInteger,
  tagText,
  type Tag,
  type TagAssignment,
} from "@sciretriever/contracts";
import type { VocabularyStore } from "../../tags/vocabulary.js";

const { TagError, orderedTagItems }: typeof import("../../tags/rules.js") =
  await import(
    new URL(
      import.meta.url.endsWith(".ts")
        ? "../../tags/rules.ts"
        : "../../tags/rules.js",
      import.meta.url,
    ).href
  );

function followActiveTag(store: VocabularyStore, id: string): Tag {
  let tag = store.tag(id);
  const seen = new Set<string>();
  while (tag?.status === "merged") {
    if (seen.has(tag.tag_id)) throw new TagError("tag-merge-cycle");
    seen.add(tag.tag_id);
    tag = store.tag(tag.merged_into!);
  }
  if (!tag || tag.status !== "active") throw new TagError("tag-unavailable");
  return tag;
}

/**
 * Resolve an existing active tag (controlled or free) by normalized name, or
 * create a new uncontrolled free tag (`controlled: false`) without bumping
 * `vocabulary_state.version` or writing `vocabulary_changes`.
 */
export function ensureTagByName(store: VocabularyStore, rawName: string): Tag {
  const name = tagText(rawName, false, 256);
  const owner = store.nameOwner(name);
  if (owner) return followActiveTag(store, owner);
  const hasHan = /[\p{Script=Han}]/u.test(name);
  const created: Tag = {
    tag_id: randomUUID(),
    name_zh: hasHan ? name : "",
    name_en: hasHan ? "" : name,
    aliases: [],
    definition: { includes: "", excludes: "" },
    parent_id: null,
    category: null,
    kind: "topic",
    status: "active",
    merged_into: null,
    controlled: false,
    locked: false,
    created_vocab_version: Math.max(1, store.version()),
    backfilled_vocab_version: null,
    examples: [],
  };
  store.saveTag(created);
  return created;
}

function collectLiteratureIfNeeded(db: DatabaseSync, literatureId: string) {
  db.prepare(
    `INSERT INTO library_collected(literature_id,intake_at) VALUES(
      ?, (SELECT intake_at FROM literature_intake WHERE literature_id=?)
    ) ON CONFLICT(literature_id) DO NOTHING`,
  ).run(literatureId, literatureId);
}

function requireLiterature(db: DatabaseSync, literatureId: string) {
  if (
    !db
      .prepare("SELECT 1 FROM literatures WHERE literature_id=?")
      .get(literatureId)
  )
    throw new TagError("tag-unavailable");
}

/** Add one manual tag (by `tag_id` or `name`) without evidence or altering other tags. */
export function runAddManualTag(
  db: DatabaseSync,
  store: VocabularyStore,
  r: Record<string, unknown>,
): TagAssignment {
  const id = parseLiteratureId(r.literature_id);
  requireLiterature(db, id);
  const before = store.assignment(id);
  if (
    r.expected_revision !== undefined &&
    (before?.revision ?? 0) !== tagInteger(r.expected_revision, 0)
  )
    throw new TagError("tag-assignment-stale");
  const tag =
    typeof r.tag_id === "string"
      ? followActiveTag(store, parseAssetId(r.tag_id))
      : ensureTagByName(store, tagText(r.name, false, 256));
  const prevItems = before?.items ?? [];
  const prevSuppressed = before?.suppressed_tag_ids ?? [];
  const nextSuppressed = prevSuppressed.filter((s) => s !== tag.tag_id);
  if (prevItems.some((i) => i.tag_id === tag.tag_id)) {
    if (nextSuppressed.length === prevSuppressed.length && before)
      return before;
    return store.saveAssignment(
      {
        literature_id: id,
        items: prevItems,
        vocab_version: before?.vocab_version ?? 0,
        revision: 1,
        assignment_sha256: "0".repeat(64),
        model: before?.model ?? null,
        ...(nextSuppressed.length
          ? { suppressed_tag_ids: nextSuppressed }
          : {}),
      },
      "manual",
      tagText(r.reason ?? "", true, 1024) || "Manual add tag",
    );
  }
  if (prevItems.length >= 64) throw new TagError("tag-limit");
  const itemReason =
    typeof r.reason === "string" ? tagText(r.reason, true, 1024) : "";
  const nextItems = [
    ...prevItems,
    {
      tag_id: tag.tag_id,
      rank: prevItems.length + 1,
      reason: itemReason,
      evidence: [],
      origin: "manual" as const,
      locked: true,
    },
  ];
  const saved = store.saveAssignment(
    {
      literature_id: id,
      items: nextItems,
      vocab_version: before?.vocab_version ?? 0,
      revision: 1,
      assignment_sha256: "0".repeat(64),
      model: before?.model ?? null,
      ...(nextSuppressed.length ? { suppressed_tag_ids: nextSuppressed } : {}),
    },
    "manual",
    itemReason || "Manual add tag",
  );
  collectLiteratureIfNeeded(db, id);
  return saved;
}

/** Remove one tag from a literature; allows emptying `items: []` and records suppression. */
export function runRemoveManualTag(
  db: DatabaseSync,
  store: VocabularyStore,
  r: Record<string, unknown>,
): TagAssignment {
  const id = parseLiteratureId(r.literature_id);
  requireLiterature(db, id);
  const tagId = parseAssetId(r.tag_id);
  const before = store.assignment(id);
  if (
    r.expected_revision !== undefined &&
    (before?.revision ?? 0) !== tagInteger(r.expected_revision, 0)
  )
    throw new TagError("tag-assignment-stale");
  if (!before || !before.items.some((i) => i.tag_id === tagId))
    throw new TagError("tag-unavailable");
  const removed = before.items.find((i) => i.tag_id === tagId)!;
  const removedTag = store.tag(tagId);
  const nextItems = before.items
    .filter((i) => i.tag_id !== tagId)
    .map((i, idx) => ({ ...i, rank: idx + 1 }));
  const suppressed = new Set(before.suppressed_tag_ids ?? []);
  if (removed.origin !== "manual" || removedTag?.controlled !== false)
    suppressed.add(tagId);
  const nextSuppressed = [...suppressed].slice(0, 128);
  const reasonText =
    typeof r.reason === "string" ? tagText(r.reason, true, 1024) : "";
  return store.saveAssignment(
    {
      literature_id: id,
      items: nextItems,
      vocab_version: before.vocab_version,
      revision: 1,
      assignment_sha256: "0".repeat(64),
      model: before.model,
      ...(nextSuppressed.length ? { suppressed_tag_ids: nextSuppressed } : {}),
    },
    "manual",
    reasonText || "Manual remove tag",
  );
}

function importManualTagsOne(
  db: DatabaseSync,
  store: VocabularyStore,
  literatureId: string,
  names: unknown,
  batchId: string | null,
): number {
  const id = parseLiteratureId(literatureId);
  if (!Array.isArray(names) || !names.length) return 0;
  requireLiterature(db, id);
  const before = store.assignment(id);
  const prevItems = [...(before?.items ?? [])];
  const suppressed = new Set(before?.suppressed_tag_ids ?? []);
  const present = new Set(prevItems.map((i) => i.tag_id));
  let added = 0;
  for (const raw of names) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.normalize("NFC").trim().slice(0, 256);
    if (!trimmed || /[\p{Cc}\uD800-\uDFFF]/u.test(trimmed)) continue;
    if (prevItems.length >= 64) break;
    const tag = ensureTagByName(store, trimmed);
    if (present.has(tag.tag_id) || suppressed.has(tag.tag_id)) continue;
    present.add(tag.tag_id);
    prevItems.push({
      tag_id: tag.tag_id,
      rank: prevItems.length + 1,
      reason: "",
      evidence: [],
      origin: "manual",
      locked: true,
    });
    added++;
  }
  if (!added) return 0;
  const nextSuppressed = [...suppressed];
  const reason = batchId
    ? `Imported user tags (batch:${batchId})`
    : "Imported user tags";
  store.saveAssignment(
    {
      literature_id: id,
      items: prevItems,
      vocab_version: before?.vocab_version ?? 0,
      revision: 1,
      assignment_sha256: "0".repeat(64),
      model: before?.model ?? null,
      ...(nextSuppressed.length ? { suppressed_tag_ids: nextSuppressed } : {}),
    },
    "manual",
    reason,
  );
  return added;
}

/** Attach imported user tags (e.g. Zotero manual tags) as evidence-free manual tags in one tx. */
export function runImportManualTags(
  db: DatabaseSync,
  store: VocabularyStore,
  r: Record<string, unknown>,
): { readonly added: number } {
  const batchId =
    typeof r.batch_id === "string" &&
    r.batch_id.length > 0 &&
    r.batch_id.length <= 200
      ? r.batch_id
      : null;
  if (Array.isArray(r.items)) {
    let added = 0;
    for (const entry of r.items) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      added += importManualTagsOne(
        db,
        store,
        String(item.literature_id ?? ""),
        item.names,
        batchId,
      );
    }
    return { added };
  }
  return {
    added: importManualTagsOne(
      db,
      store,
      String(r.literature_id ?? ""),
      r.names,
      batchId,
    ),
  };
}

/** Save a full tag assignment list for manual, auto, or backfill actors. */
export function runAssignTag(
  db: DatabaseSync,
  store: VocabularyStore,
  r: Record<string, unknown>,
): TagAssignment {
  const id = parseLiteratureId(r.literature_id),
    before = store.assignment(id),
    max = tagInteger(r.max ?? 6, 1);
  if (max > 64) throw new TagError("tag-limit");
  if (
    (before?.revision ?? 0) !== tagInteger(r.expected_revision) ||
    store.version() !== tagInteger(r.expected_version)
  )
    throw new TagError("tag-assignment-stale");
  if (
    !Array.isArray(r.items) ||
    !["auto", "manual", "backfill"].includes(String(r.actor))
  )
    throw new TagError("tags-invalid");
  const items = r.items.map(parseTagAssignmentItem),
    tags = new Map(items.map((i) => [i.tag_id, store.tag(i.tag_id)!]));
  const prevEvidence = new Map(
    (before?.items ?? []).map((i) => [i.tag_id, JSON.stringify(i.evidence)]),
  );
  for (const item of items) {
    if (!item.evidence.length) continue;
    const unchanged =
      prevEvidence.get(item.tag_id) === JSON.stringify(item.evidence);
    if (unchanged && (r.actor === "manual" || item.origin === "manual"))
      continue;
    for (const evidence of item.evidence) {
      if (
        !db
          .prepare(
            "SELECT 1 FROM document_versions d JOIN document_defaults f ON f.document_version_id=d.document_version_id WHERE d.document_version_id=? AND d.literature_id=? AND d.schema_version=2",
          )
          .get(evidence.document_version_id, id)
      )
        throw new TagError("tag-evidence-stale");
    }
  }
  if (r.source !== undefined) {
    if (!r.source || typeof r.source !== "object" || Array.isArray(r.source))
      throw new TagError("tags-invalid");
    const source = r.source as Record<string, unknown>;
    if (
      db
        .prepare(
          "SELECT metadata_revision FROM literature_metadata WHERE literature_id=?",
        )
        .get(id)?.metadata_revision !== source.metadata_revision
    )
      throw new TagError("tag-input-stale");
    if (
      source.document_version_id !== undefined &&
      !db
        .prepare(
          "SELECT 1 FROM document_defaults d JOIN structure_annotation_current a ON a.document_version_id=d.document_version_id JOIN document_versions v ON v.document_version_id=d.document_version_id JOIN literature_assets l ON l.literature_id=v.literature_id AND l.asset_id=v.source_asset_id AND l.role='primary-pdf' WHERE d.document_version_id=? AND d.revision=? AND a.annotation_id=?",
        )
        .get(
          String(source.document_version_id),
          Number(source.default_revision),
          String(source.annotation_id),
        )
    )
      throw new TagError("tag-input-stale");
  }
  const ordered = orderedTagItems(
    items,
    before?.items ?? [],
    tags,
    max,
    r.actor as "auto" | "manual" | "backfill",
  );
  const suppressed =
    r.actor === "manual"
      ? nextManualSuppressedTagIds(store, before, ordered, r.suppressed_tag_ids)
      : Array.isArray(r.suppressed_tag_ids)
        ? r.suppressed_tag_ids.filter((v): v is string => typeof v === "string")
        : (before?.suppressed_tag_ids ?? []);
  const assignment = store.saveAssignment(
    {
      literature_id: id,
      items: ordered,
      vocab_version:
        r.actor === "manual" ? (before?.vocab_version ?? 0) : store.version(),
      revision: 1,
      assignment_sha256: "0".repeat(64),
      model: r.model === null ? null : tagText(r.model),
      ...(suppressed.length ? { suppressed_tag_ids: suppressed } : {}),
    },
    String(r.actor),
    tagText(r.reason),
  );
  if (
    r.actor === "manual" &&
    assignment.items.some(
      (item) =>
        item.origin === "manual" &&
        !before?.items.some(
          (previous) =>
            previous.tag_id === item.tag_id && previous.origin === "manual",
        ),
    )
  )
    collectLiteratureIfNeeded(db, id);
  return assignment;
}

/** Compute next `suppressed_tag_ids` when `actor === "manual"` saves a full `assign` list. */
export function nextManualSuppressedTagIds(
  store: VocabularyStore,
  before: TagAssignment | null,
  ordered: readonly TagAssignment["items"][number][],
  explicit?: unknown,
): readonly string[] {
  const suppressed = new Set<string>(
    Array.isArray(explicit)
      ? explicit.filter((v): v is string => typeof v === "string")
      : (before?.suppressed_tag_ids ?? []),
  );
  const kept = new Set(ordered.map((i) => i.tag_id));
  for (const old of before?.items ?? []) {
    if (!kept.has(old.tag_id)) {
      const tag = store.tag(old.tag_id);
      if (old.origin !== "manual" || tag?.controlled !== false)
        suppressed.add(old.tag_id);
    }
  }
  for (const id of kept) suppressed.delete(id);
  return [...suppressed].slice(0, 128);
}
