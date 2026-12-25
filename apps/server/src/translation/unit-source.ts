import { createHash } from "node:crypto";
import {
  archiveContentVersion,
  type ArchivePart,
  type ArchiveTextBundleV2,
  type DocumentRef,
  type DraftContent,
  type TranslationLanguage,
} from "@sciretriever/contracts";
import { arrangementLeafId } from "../archive/arrangement.js";
import {
  LEGACY_ARRANGED_DOCUMENT_BUILDER,
  isArrangedBuilder,
} from "../archive/render.js";
import { arrangeSourceLayout } from "../archive/source-layout.js";
import { sectionTitleKey } from "../document/section-rules.js";
import { SqliteDocumentStorage } from "../document/storage.js";
import type { VerifiedDocumentStructure } from "../document/verification-cache.js";
import { SqliteArchiveTextStorage } from "../storage/archive-text.js";
import type { FileStore } from "../storage/files/store.js";
import type { DocumentTranslationRow } from "../storage/sqlite/document-translation-engine.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import { SqliteAnnotationStorage } from "../storage/structure-annotations.js";
import { TranslationError } from "./service.js";

const decoder = new TextDecoder("utf-8", { fatal: true });
const sha = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

/** Leaf types translated (spec 9.2); formulas, tables, images and references keep the print. */
export const TRANSLATED_UNIT_TYPES: ReadonlySet<string> = new Set([
  "text",
  "title",
  "caption",
  "list",
  "footnote",
]);
const KEPT_ROLES: ReadonlySet<string> = new Set(["authors", "references"]);

export interface SourceUnit {
  readonly unit_id: string;
  readonly segment_ids: readonly string[];
  readonly source: string;
  readonly source_sha256: string;
  readonly section_id: string | null;
}
interface Segment {
  readonly segment_id: string;
  readonly start_utf8: number;
  readonly end_utf8: number;
  readonly section_id?: string | null;
  readonly page?: number;
}

/**
 * Where a unit's text lies in the fixed Markdown: from its first segment to
 * its last, joiners included. A heading segment begins with its marker, which
 * stays structure. null when the bytes are not the unit's source.
 */
export function unitSpan(
  markdown: Uint8Array,
  segments: readonly Pick<Segment, "start_utf8" | "end_utf8">[],
  sourceSha256: string,
): { start: number; payload: number; end: number } | null {
  const start = segments[0]?.start_utf8,
    end = segments.at(-1)?.end_utf8;
  if (start === undefined || end === undefined || end <= start) return null;
  let text: string;
  try {
    text = decoder.decode(markdown.subarray(start, end));
  } catch {
    return null;
  }
  if (sha(text) === sourceSha256) return { start, payload: start, end };
  const marker = /^#{1,6} /u.exec(text);
  if (marker && sha(text.slice(marker[0].length)) === sourceSha256)
    return { start, payload: start + Buffer.byteLength(marker[0]), end };
  return null;
}

/**
 * The translation units of a fixed proofread document (spec 9.2): each
 * rendered paragraph, a merged paragraph being one unit whose text joins its
 * leaves with the render joiners. Authors, references and the first-page
 * article information (affiliations, correspondence, dates) keep the print.
 */
export function documentUnits(
  bundle: ArchiveTextBundleV2,
  structure: { readonly segments: readonly Segment[] },
  markdown: Uint8Array,
  roles: ReadonlyMap<string, string>,
): { units: SourceUnit[]; unmatched: number } {
  if (!bundle.arrangement)
    throw new TranslationError("translation-not-archived");
  const layout = arrangeSourceLayout(bundle),
    rows = new Map(bundle.leaves.map((r) => [r.leaf.leaf_id, r])),
    segments = new Map(structure.segments.map((s) => [s.segment_id, s]));
  const units: SourceUnit[] = [];
  let unmatched = 0;
  for (const node of layout.nodes) {
    const first = rows.get(node.leaf_ids[0]!)!;
    const role =
      roles.get(first.leaf.leaf_id) ??
      (first.destination.kind === "assigned"
        ? first.destination.target.role
        : "");
    if (
      !TRANSLATED_UNIT_TYPES.has(first.leaf.type) ||
      KEPT_ROLES.has(role) ||
      layout.article_info.has(first.leaf.leaf_id)
    )
      continue;
    const source = node.leaf_ids
      .map(
        (id, i) =>
          (i ? node.joiners[i - 1]! : "") + rows.get(id)!.corrected_text,
      )
      .join("");
    if (!source.trim()) continue;
    const found = node.leaf_ids.map((id) => segments.get(id));
    const source_sha256 = sha(source);
    if (
      found.some((s) => !s) ||
      !unitSpan(markdown, found as Segment[], source_sha256)
    ) {
      unmatched++;
      continue;
    }
    units.push({
      unit_id: node.leaf_ids[0]!,
      segment_ids: [...node.leaf_ids],
      source,
      source_sha256,
      section_id: found[0]!.section_id ?? null,
    });
  }
  return { units, unmatched };
}

/** Every leaf of each merged draft segment, under the segment's id: its first leaf. */
export const draftSegmentLeaves = (
  content: Pick<DraftContent, "operations">,
): ReadonlyMap<string, readonly string[]> =>
  new Map(
    content.operations.flatMap((op) =>
      op.kind === "merge" ? [[op.leaf_ids[0]!, op.leaf_ids] as const] : [],
    ),
  );
/** A draft's retained leaves, with what the parser said of each. */
export function draftLeaves(content: DraftContent) {
  const retained = new Set(content.leaves.map((leaf) => leaf.leaf_id));
  return content.source_blocks.flatMap((root) => {
    const leaf_id = arrangementLeafId(
      root.root_block_id,
      0,
      [...root.text].length,
      content.raw.result_sha256,
    );
    return retained.has(leaf_id)
      ? [
          {
            leaf_id,
            type: root.type,
            role: "",
            region: root.region_hint,
            page_index: root.page_hint,
            source: root.text,
          },
        ]
      : [];
  });
}
const REFERENCES =
  /^(?:references|bibliography|literature cited|参考文献|参考资料)(?![a-z])/u;
/**
 * The translation units of a draft (spec 9.11): one per rendered paragraph,
 * which is one segment. A draft knows no roles, so only what stands under a
 * references heading is known to be a reference.
 */
function draftUnits(
  content: DraftContent,
  structure: { readonly segments: readonly Segment[] },
  markdown: Uint8Array,
): { units: SourceUnit[]; unmatched: number } {
  const leaves = new Map(draftLeaves(content).map((l) => [l.leaf_id, l])),
    merges = new Map(
      content.operations.flatMap((op) =>
        op.kind === "merge" ? [[op.leaf_ids[0]!, op] as const] : [],
      ),
    );
  const units: SourceUnit[] = [];
  let unmatched = 0,
    references = false;
  for (const segment of structure.segments) {
    const first = leaves.get(segment.segment_id),
      merged = merges.get(segment.segment_id);
    if (!first) {
      unmatched++;
      continue;
    }
    const heading = first.type === "title";
    const source = heading
      ? first.source.replace(/^\s*#{1,6}\s+/u, "")
      : (merged?.leaf_ids ?? [first.leaf_id])
          .map(
            (id, i) =>
              (i ? merged!.joiners[i - 1]! : "") +
              (leaves.get(id)?.source ?? ""),
          )
          .join("");
    if (heading) references = REFERENCES.test(sectionTitleKey(source));
    if (
      !TRANSLATED_UNIT_TYPES.has(first.type) ||
      (references && !heading) ||
      !source.trim()
    )
      continue;
    const source_sha256 = sha(source);
    if (!unitSpan(markdown, [segment], source_sha256)) {
      unmatched++;
      continue;
    }
    units.push({
      unit_id: segment.segment_id,
      segment_ids: [segment.segment_id],
      source,
      source_sha256,
      section_id: segment.section_id ?? null,
    });
  }
  return { units, unmatched };
}

const FONT =
  "(?:math(?:rm|bf|it|sf|tt|normal)|text(?:rm|bf|it|sf|tt|normal|up)?|boldsymbol|bm|rm|bf|it|sf|tt)";
/**
 * A source without what only its writing differs in: spaces, font commands
 * and the sign a dash is written with (spec 9.11). Two that are alike say the
 * same; a space between two digits stays, as it may tell two numbers apart.
 */
export const writtenAlike = (source: string): string =>
  source
    .replace(
      new RegExp(`(?<![_^]\\s*)\\\\${FONT}\\s*\\{([^{}]*)\\}`, "gu"),
      "$1",
    )
    .replace(new RegExp(`\\\\${FONT}(?![A-Za-z])`, "gu"), "")
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/gu, "-")
    .replace(/(?<=\d)\s+(?=\d)/gu, "\0")
    .replace(/\s+|\\[,;:! ]/gu, "");

/**
 * What a version's content is told apart by: a proofread version's current
 * annotation, a draft's content file (spec 9.11). null when a proofread
 * version has no annotation yet, and so nothing to translate.
 */
export const translationBasis = (
  document: DocumentRef,
  annotation_id: string | null,
): string | null =>
  document.schema_version === 3 ? document.draft_content.sha256 : annotation_id;

/** The stored translation of a part's current text, whichever level it has. */
export async function partTranslation(
  database: Pick<SqliteWorker, "archive" | "documentVersion">,
  part: ArchivePart,
  target_language: TranslationLanguage,
  signal?: AbortSignal,
): Promise<DocumentTranslationRow | null> {
  const { document_version_id } = part;
  if (!document_version_id) return null;
  let content_version = part.content_version;
  if (part.text_level === "draft") {
    const snapshot = await database.documentVersion(document_version_id);
    if (!snapshot) return null;
    content_version = await archiveContentVersion(
      document_version_id,
      translationBasis(snapshot.version, null)!,
    );
  }
  if (!content_version) return null;
  return database.archive<DocumentTranslationRow | null>(
    "translation",
    { document_version_id, content_version, target_language },
    signal,
  );
}

/** A fixed text as it is translated: its units, and what a glossary is drawn from. */
export interface TranslationText {
  readonly document: DocumentRef;
  readonly annotation_id: string | null;
  readonly basis: string;
  readonly content_version: string;
  readonly page_count: number;
  readonly units: readonly SourceUnit[];
  readonly unmatched: number;
  readonly sections: ReadonlyMap<string, string | null>;
  readonly terms: {
    readonly title: string | null;
    readonly abstract: string | null;
    readonly headings: readonly string[];
    readonly keywords: readonly string[];
  };
}
/** The text of a version to translate; null when it is not one that can be. */
export async function loadTranslationText(
  database: SqliteWorker,
  files: FileStore,
  input: {
    readonly literature_id: string;
    readonly asset_id: string;
    readonly document_version_id: string;
    readonly annotation_id: string | null;
  },
  signal?: AbortSignal,
): Promise<TranslationText | null> {
  const storage = new SqliteDocumentStorage(database, files),
    fixed = await storage.withVerifiedDocument(
      input.document_version_id,
      async (document, markdown, structure) => ({
        document,
        markdown,
        structure: structure as VerifiedDocumentStructure & {
          segments: readonly Segment[];
          sections: readonly { section_id: string; title: string | null }[];
        },
      }),
      signal,
    ),
    { document, markdown, structure } = fixed;
  if (
    document.source_material_ref.literature_id !== input.literature_id ||
    document.source_material_ref.asset_id !== input.asset_id
  )
    return null;
  const sections = new Map(
      structure.sections.map((s) => [s.section_id, s.title]),
    ),
    titles = structure.sections.flatMap((s) => s.title?.trim() || []);
  if (document.schema_version === 3) {
    const content = await storage.draftContent(document, signal),
      basis = document.draft_content.sha256;
    return {
      document,
      annotation_id: null,
      basis,
      content_version: await archiveContentVersion(
        document.document_version_id,
        basis,
      ),
      page_count: content.pages.length,
      ...draftUnits(content, structure, markdown),
      sections,
      terms: { title: null, abstract: null, headings: titles, keywords: [] },
    };
  }
  if (
    !input.annotation_id ||
    !isArrangedBuilder(document.builder_version) ||
    document.builder_version === LEGACY_ARRANGED_DOCUMENT_BUILDER
  )
    return null;
  const [text, annotation] = await Promise.all([
    new SqliteArchiveTextStorage(database, files).load(
      document.proofread_id,
      signal,
    ),
    new SqliteAnnotationStorage(database, files).byId(
      input.annotation_id,
      signal,
    ),
  ]);
  if (!text || annotation?.document_version_id !== document.document_version_id)
    return null;
  const roles = new Map(
    annotation.segment_roles.map((s) => [s.segment_id, String(s.role)]),
  );
  return {
    document,
    annotation_id: annotation.annotation_id,
    basis: annotation.annotation_id,
    content_version: await archiveContentVersion(
      document.document_version_id,
      annotation.annotation_id,
    ),
    page_count: text.bundle.page_count,
    ...documentUnits(text.bundle, structure, markdown, roles),
    sections,
    terms: proofreadTerms(text.bundle, roles, titles),
  };
}

function proofreadTerms(
  bundle: ArchiveTextBundleV2,
  roles: ReadonlyMap<string, string>,
  titles: readonly string[],
): TranslationText["terms"] {
  const headings = new Set(titles),
    keywords = new Set<string>(),
    abstract: string[] = [];
  let title: string | null = null;
  for (const { leaf, destination, corrected_text } of bundle.leaves) {
    if (destination.kind !== "assigned") continue;
    const role = roles.get(leaf.leaf_id) ?? destination.target.role,
      text = corrected_text.trim();
    if (role === "title") title ??= corrected_text;
    if (!text) continue;
    if (destination.presentation.kind !== "content") {
      if (role !== "title") headings.add(text);
    } else if (role === "abstract") abstract.push(text);
    else if (role === "keywords")
      for (const part of text
        .replace(/^\s*(?:keywords?|key\s+words?|关键词)\s*[:：]?\s*/iu, "")
        .split(/[;；,，\n]/u))
        if (part.trim()) keywords.add(part.trim());
  }
  return {
    title,
    abstract: abstract.length
      ? [...abstract.join("\n\n")].slice(0, 4000).join("")
      : null,
    headings: [...headings],
    keywords: [...keywords],
  };
}
