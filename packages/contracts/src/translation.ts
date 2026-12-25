import type { TranslationOrigin } from "./translation-origin.js";
import { ContractValidationError, parseLiteratureId } from "./index.js";
/** Reader translation (ADR 0049): request, result and the closed language list. */
export const TRANSLATION_LANGUAGES = [
  { code: "zh-Hans", label: "简体中文", name: "Simplified Chinese" },
  { code: "zh-Hant", label: "繁體中文", name: "Traditional Chinese" },
  { code: "en", label: "English", name: "English" },
  { code: "ja", label: "日本語", name: "Japanese" },
  { code: "ko", label: "한국어", name: "Korean" },
  { code: "de", label: "Deutsch", name: "German" },
  { code: "fr", label: "Français", name: "French" },
  { code: "es", label: "Español", name: "Spanish" },
  { code: "ru", label: "Русский", name: "Russian" },
] as const;
export type TranslationLanguage =
  (typeof TRANSLATION_LANGUAGES)[number]["code"];
export const TRANSLATION_DEFAULT_LANGUAGE: TranslationLanguage = "zh-Hans";
/** Longest selection sent at once, in Unicode code points. */
export const TRANSLATION_MAX_CHARS = 4000;
/**
 * Sentence cache entries. Archive translation puts every finished unit here
 * first so an interrupted step resumes without asking again: a long paper has
 * about 1,500 units and a few papers translate at once (ADR 0068).
 */
export const TRANSLATION_CACHE_LIMIT = 20_000;

export interface TranslationRequest {
  readonly text: string;
  readonly target_language: TranslationLanguage;
  /** A model registered when the service started; null uses analyze.model. */
  readonly model: string | null;
  /** Translate again even when the cache holds this sentence. */
  readonly force: boolean;
}
export interface TranslationResult {
  readonly translation: string;
  readonly target_language: TranslationLanguage;
  /** The model that produced this translation, possibly in an earlier request. */
  readonly model: string;
  readonly cached: boolean;
}
export interface TranslationCatalog {
  readonly models: readonly string[];
  readonly default_model: string | null;
  readonly languages: readonly {
    readonly code: TranslationLanguage;
    readonly label: string;
  }[];
  readonly max_chars: number;
}

export class TranslationInputError extends Error {
  readonly code = "translation-input-invalid" as const;
  constructor() {
    super("translation input invalid");
    this.name = "TranslationInputError";
  }
}
const LANGUAGE_CODES = new Set<string>(
  TRANSLATION_LANGUAGES.map((l) => l.code),
);
export function isTranslationLanguage(
  value: unknown,
): value is TranslationLanguage {
  return typeof value === "string" && LANGUAGE_CODES.has(value);
}
export function parseTranslationRequest(value: unknown): TranslationRequest {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TranslationInputError();
  const r = value as Record<string, unknown>;
  if (
    Object.keys(r).sort().join() !== "force,model,target_language,text" ||
    typeof r.text !== "string" ||
    !r.text.trim() ||
    [...r.text].length > TRANSLATION_MAX_CHARS ||
    !isTranslationLanguage(r.target_language) ||
    (r.model !== null &&
      (typeof r.model !== "string" || !r.model || r.model.length > 256)) ||
    typeof r.force !== "boolean"
  )
    throw new TranslationInputError();
  return {
    text: r.text,
    target_language: r.target_language,
    model: r.model as string | null,
    force: r.force,
  };
}

/** Full-text translation (ADR 0051): one page of translated blocks placed by their regions. */
export const FULLTEXT_TRANSLATION_LIMIT = 50;
export interface FullTextBlock {
  readonly leaf_id: string;
  readonly type: string;
  readonly role: string;
  /** 0–1000 page coordinates [x0, y0, x1, y1]; null when the parser gave none. */
  readonly region: readonly [number, number, number, number] | null;
  /** "text-layer" when the region is missing or lies over a figure (ADR 0051 §3). */
  readonly placement: "region" | "text-layer";
  readonly source: string;
  /** null when the model did not return this block after a second request. */
  readonly translation: string | null;
  /** Translation unit this block belongs to (ADR 0076, spec 9.9). */
  readonly unit_id?: string;
  /** UTF-8 byte start of this block's slice inside the unit's translation. */
  readonly translation_start?: number;
  /** UTF-8 byte end of this block's slice inside the unit's translation. */
  readonly translation_end?: number;
  /** UTF-8 byte start of this block's source text in the proofread Markdown. */
  readonly source_start?: number;
  /** UTF-8 byte end of this block's source text in the proofread Markdown. */
  readonly source_end?: number;
}
export interface FullTextPage extends TranslationOrigin {
  readonly literature_id: string;
  readonly page_index: number;
  readonly target_language: TranslationLanguage;
  readonly model: string | null;
  /** The page came from the saved translation without a model request. */
  readonly saved: boolean;
  readonly blocks: readonly FullTextBlock[];
  /** The stored translation the blocks come from (ADR 0068); added, never required. */
  readonly state?: DocumentTranslationState;
  /** Stored chunk alignments of units appearing on this page, keyed by unit_id (ADR 0076, spec 9.9). */
  readonly alignments?: Readonly<
    Record<string, readonly import("./alignment.js").DocumentAlignmentPair[]>
  >;
}
export interface FullTextSummary extends TranslationOrigin {
  readonly literature_id: string;
  readonly target_language: TranslationLanguage;
  readonly page_count: number;
  readonly pages: readonly {
    readonly page_index: number;
    readonly blocks: number;
    readonly saved: boolean;
  }[];
  /** The stored translation the pages come from (ADR 0068); added, never required. */
  readonly state?: DocumentTranslationState;
}
export interface FullTextPageRequest {
  readonly literature_id: string;
  readonly page_index: number;
  /** Absent reads the library default language (ADR 0072). */
  readonly target_language?: TranslationLanguage;
  readonly model: string | null;
  readonly force: boolean;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export function parseFullTextPageRequest(value: unknown): FullTextPageRequest {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TranslationInputError();
  const r = value as Record<string, unknown>;
  const languaged = Object.hasOwn(r, "target_language");
  if (
    Object.keys(r).sort().join() !==
      (languaged
        ? "force,literature_id,model,page_index,target_language"
        : "force,literature_id,model,page_index") ||
    typeof r.literature_id !== "string" ||
    !UUID.test(r.literature_id) ||
    !Number.isSafeInteger(r.page_index) ||
    (r.page_index as number) < 0 ||
    (r.page_index as number) > 10000 ||
    (languaged && !isTranslationLanguage(r.target_language)) ||
    (r.model !== null &&
      (typeof r.model !== "string" || !r.model || r.model.length > 256)) ||
    typeof r.force !== "boolean"
  )
    throw new TranslationInputError();
  return {
    literature_id: r.literature_id,
    page_index: r.page_index as number,
    ...(languaged
      ? { target_language: r.target_language as TranslationLanguage }
      : {}),
    model: r.model as string | null,
    force: r.force,
  };
}

/**
 * Stored full-text translation (ADR 0068, document spec 9). One immutable file
 * per literature, primary PDF, proofread content version and language; the
 * catalog registers its identity and counts only.
 */
export const DOCUMENT_TRANSLATION_PROMPT_VERSION = "document-translation-v5";
/** Maximum verified entries stored in a document translation's per-paper glossary (spec 9.3). */
export const TRANSLATION_GLOSSARY_MAX_ENTRIES = 60;
/** One verified source-to-target terminology pair for a translated document. */
export interface DocumentTranslationGlossaryEntry {
  readonly source: string;
  readonly translation: string;
}
/**
 * How each translation language writes the label of a figure, a table and a
 * scheme before its number (“图 8”, “表 3”), one space between. The document
 * translation prompt (v2) asks for these, in captions and in the text. The
 * reader shows what was stored and rewrites nothing.
 */
export const TRANSLATION_FIGURE_WORDS: Readonly<
  Record<
    TranslationLanguage,
    Readonly<Record<"figure" | "table" | "scheme", string>>
  >
> = {
  "zh-Hans": { figure: "图", table: "表", scheme: "方案" },
  "zh-Hant": { figure: "圖", table: "表", scheme: "方案" },
  ja: { figure: "図", table: "表", scheme: "スキーム" },
  ko: { figure: "그림", table: "표", scheme: "스킴" },
  en: { figure: "Fig.", table: "Table", scheme: "Scheme" },
  de: { figure: "Abb.", table: "Tab.", scheme: "Schema" },
  fr: { figure: "Fig.", table: "Tableau", scheme: "Schéma" },
  es: { figure: "Fig.", table: "Tabla", scheme: "Esquema" },
  ru: { figure: "Рис.", table: "Таблица", scheme: "Схема" },
};
/** Batch limits for full-text translation (spec 9.11): small, so that the first pages come first. */
export const TRANSLATION_BATCH_MAX_CODE_POINTS = 3_000;
export const TRANSLATION_BATCH_MAX_UNITS = 30;
export type DocumentTranslationStatus =
  | "complete"
  | "partial"
  | "same-language";
export type DocumentTranslationState =
  | "none"
  | "stale"
  | DocumentTranslationStatus;
export interface DocumentTranslationUnit {
  /** The first segment (leaf) of the rendered paragraph. */
  readonly unit_id: string;
  /** Every segment of the paragraph, in order; a merged paragraph has several. */
  readonly segment_ids: readonly string[];
  /** SHA-256 of the unit's source text (UTF-8, not normalized). */
  readonly source_sha256: string;
  /** null while missing. */
  readonly translation: string | null;
  readonly model: string | null;
  readonly prompt_version: string | null;
}
export interface DocumentTranslationFile {
  readonly schema_version: 1;
  readonly literature_id: string;
  readonly asset_id: string;
  readonly document_version_id: string;
  /** null for a draft, whose content sha256 stands for it in the content version (spec 9.11). */
  readonly annotation_id: string | null;
  readonly content_version: string;
  readonly target_language: TranslationLanguage;
  readonly status: DocumentTranslationStatus;
  /** Per-document bilingual glossary extracted once and reused on incremental/repair runs (spec 9.3). */
  readonly glossary?: readonly DocumentTranslationGlossaryEntry[];
  readonly units: readonly DocumentTranslationUnit[];
}
export interface DocumentTranslationSummary extends TranslationOrigin {
  readonly target_language: TranslationLanguage;
  readonly state: DocumentTranslationState;
  readonly units: number;
  readonly translated: number;
  /** Units with stored chunk alignment (ADR 0076, spec 9.9). Absent on older servers. */
  readonly aligned?: number;
}
const DIGEST = /^[0-9a-f]{64}$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;
function exactRecord(value: unknown, keys: readonly string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join() !== [...keys].sort().join()
  )
    throw new ContractValidationError();
  return value as Record<string, unknown>;
}
const nullableText = (value: unknown, max: number) => {
  if (value === null) return null;
  if (typeof value !== "string" || !value || value.length > max)
    throw new ContractValidationError();
  return value;
};
export function parseDocumentTranslationFile(
  value: unknown,
): DocumentTranslationFile {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ContractValidationError();
  const hasGlossary = Object.hasOwn(value, "glossary");
  const r = exactRecord(value, [
    "schema_version",
    "literature_id",
    "asset_id",
    "document_version_id",
    "annotation_id",
    "content_version",
    "target_language",
    "status",
    ...(hasGlossary ? ["glossary"] : []),
    "units",
  ]);
  if (
    r.schema_version !== 1 ||
    ![r.literature_id, r.asset_id, r.document_version_id].every(
      (v) => typeof v === "string" && ID.test(v),
    ) ||
    ![r.annotation_id ?? r.content_version, r.content_version].every(
      (v) => typeof v === "string" && DIGEST.test(v),
    ) ||
    !isTranslationLanguage(r.target_language) ||
    !["complete", "partial", "same-language"].includes(String(r.status)) ||
    !Array.isArray(r.units) ||
    r.units.length > 100_000
  )
    throw new ContractValidationError();
  let glossary: readonly DocumentTranslationGlossaryEntry[] | undefined;
  if (hasGlossary) {
    if (
      !Array.isArray(r.glossary) ||
      r.glossary.length > TRANSLATION_GLOSSARY_MAX_ENTRIES
    )
      throw new ContractValidationError();
    glossary = Object.freeze(
      r.glossary.map((item): DocumentTranslationGlossaryEntry => {
        const g = exactRecord(item, ["source", "translation"]);
        if (
          typeof g.source !== "string" ||
          !g.source.trim() ||
          g.source.length > 200 ||
          typeof g.translation !== "string" ||
          !g.translation.trim() ||
          g.translation.length > 200
        )
          throw new ContractValidationError();
        return Object.freeze({ source: g.source, translation: g.translation });
      }),
    );
  }
  const seen = new Set<string>();
  const units = r.units.map((item): DocumentTranslationUnit => {
    const u = exactRecord(item, [
      "unit_id",
      "segment_ids",
      "source_sha256",
      "translation",
      "model",
      "prompt_version",
    ]);
    if (
      typeof u.unit_id !== "string" ||
      !ID.test(u.unit_id) ||
      seen.has(u.unit_id) ||
      !Array.isArray(u.segment_ids) ||
      !u.segment_ids.length ||
      u.segment_ids[0] !== u.unit_id ||
      u.segment_ids.some((s) => typeof s !== "string" || !ID.test(s)) ||
      typeof u.source_sha256 !== "string" ||
      !DIGEST.test(u.source_sha256)
    )
      throw new ContractValidationError();
    seen.add(u.unit_id);
    const translation =
      u.translation === null ? null : nullableText(u.translation, 1_000_000);
    const model = nullableText(u.model, 256),
      prompt = nullableText(u.prompt_version, 128);
    if (
      (translation === null) !== (model === null) ||
      (model === null) !== (prompt === null)
    )
      throw new ContractValidationError();
    return {
      unit_id: u.unit_id,
      segment_ids: Object.freeze([...(u.segment_ids as string[])]),
      source_sha256: u.source_sha256,
      translation,
      model,
      prompt_version: prompt,
    };
  });
  const translated = units.filter((u) => u.translation !== null).length;
  if (
    (r.status === "same-language" && translated !== 0) ||
    (r.status === "complete" && translated !== units.length) ||
    (r.status === "partial" && translated === units.length)
  )
    throw new ContractValidationError();
  return Object.freeze({
    schema_version: 1,
    literature_id: r.literature_id as string,
    asset_id: r.asset_id as string,
    document_version_id: r.document_version_id as string,
    annotation_id: r.annotation_id as string | null,
    content_version: r.content_version as string,
    target_language: r.target_language,
    status: r.status as DocumentTranslationStatus,
    ...(glossary !== undefined ? { glossary } : {}),
    units: Object.freeze(units),
  });
}

/**
 * Translate one paper into a language on request (ADR 0072, document spec
 * 9.6.1): maintenance operation `document-translate`. It runs only the
 * archive `translate` step, as a task.
 */
export interface DocumentTranslateRequest {
  readonly literature_id: string;
  readonly target_language: TranslationLanguage;
}
export interface DocumentTranslateResult {
  readonly literature_id: string;
  readonly target_language: TranslationLanguage;
  /** `skipped`: this content already has the language (complete or same-language). */
  readonly outcome: "queued" | "skipped";
  /** The state of the stored translation in the language when skipped. */
  readonly state: DocumentTranslationState | null;
  /** The queued task (a `build-archive` task with `translate_only`), or null when skipped. */
  readonly job: { readonly job_id: string } | null;
}
export function parseDocumentTranslateRequest(
  value: unknown,
): DocumentTranslateRequest {
  const r = exactRecord(value, ["literature_id", "target_language"]);
  if (!isTranslationLanguage(r.target_language))
    throw new ContractValidationError();
  return Object.freeze({
    literature_id: String(parseLiteratureId(r.literature_id)),
    target_language: r.target_language,
  });
}

/**
 * Translated-page clean PDF and layout geometry (ADR 0083, document spec 9.10).
 * Replaces white-box overlay with glyph-removed clean PDF + structured flow groups.
 */
export const TRANSLATED_PAGE_RULE_VERSION = "translated-page-v7" as const;
export const TRANSLATED_PAGE_CACHE_LIMIT = 50;

export type TranslatedPageStatus = "ok" | "no-text-layer" | "verify-failed";
export type TranslatedPageAlign = "justify" | "left" | "center" | "right";
export type TranslatedPageBox = readonly [number, number, number, number];

export interface TranslatedPageTrailing {
  readonly text: string;
  readonly right: number;
  readonly leader: boolean;
}

export interface TranslatedPageColorRun {
  readonly text: string;
  readonly color: string;
}

export interface TranslatedPageMarkerInk {
  readonly width: number;
  readonly height: number;
}

export interface TranslatedPageItem {
  readonly leaf_id: string;
  readonly lines: readonly TranslatedPageBox[];
  readonly first_x: number;
  readonly hang_x: number;
  readonly right_x: number;
  readonly align: TranslatedPageAlign;
  readonly font_size: number;
  readonly bold: boolean;
  readonly italic: boolean;
  /** True when the majority of characters use a serif typeface (v2+; defaults true if absent in v1 payloads). */
  readonly serif?: boolean;
  readonly color: string;
  /** Source text spans whose color differs from this item's dominant color (v3+; defaults [] if absent). */
  readonly color_runs?: readonly TranslatedPageColorRun[];
  readonly line_pitch: number;
  readonly trailing: TranslatedPageTrailing | null;
  /** Previous leaf_id on the same page that this item continues (same unit, paragraph-break merge, or split-cluster part); null when none. */
  readonly continues?: string | null;
  /** Sliced translation for this part when a single leaf splits into multiple separated clusters on the page; absent/null when the full leaf translation applies. */
  readonly translation?: string | null;
  /** Hanging list bullet or enumerator extracted from the PDF text layer left of hang_x (v5+; null when none). */
  readonly marker?: string | null;
  /** Dominant color of the hanging marker glyphs when it differs from `color` (v6+; null when absent or same as `color`). */
  readonly marker_color?: string | null;
  /** Rendered ink bounding box in pt (rounded to 2 decimals) for single-symbol bullet markers (v6+; null for enumerators or when absent). */
  readonly marker_ink?: TranslatedPageMarkerInk | null;
}

export interface TranslatedPageGroup {
  readonly box: TranslatedPageBox;
  /** Unredacted obstacles inside `box` that browser layout wraps around (v3+; defaults [] if absent). */
  readonly obstacles?: readonly TranslatedPageBox[];
  readonly items: readonly TranslatedPageItem[];
}

export interface TranslatedPageLayoutPage {
  /** One-based PDF page number (1..pageCount). */
  readonly page: number;
  readonly status: TranslatedPageStatus;
  readonly reason: string | null;
  readonly size: readonly [number, number];
  readonly body_font_size: number;
  readonly groups: readonly TranslatedPageGroup[];
  readonly unplaced: readonly string[];
}

export interface TranslatedPageLayout {
  readonly key: string;
  readonly rule_version: string;
  readonly pages: readonly TranslatedPageLayoutPage[];
}

export function isTranslatedPageKey(value: unknown): value is string {
  return typeof value === "string" && DIGEST.test(value);
}

const finiteNum = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new ContractValidationError();
  return value;
};
const parseBox = (value: unknown): TranslatedPageBox => {
  if (!Array.isArray(value) || value.length !== 4)
    throw new ContractValidationError();
  return Object.freeze([
    finiteNum(value[0]),
    finiteNum(value[1]),
    finiteNum(value[2]),
    finiteNum(value[3]),
  ] as const);
};
const COLOR_HEX = /^#[0-9a-f]{6}$/u;

const parseColorRun = (value: unknown): TranslatedPageColorRun => {
  const cr = exactRecord(value, ["text", "color"]);
  if (
    typeof cr.text !== "string" ||
    !cr.text ||
    cr.text.length > 256 ||
    typeof cr.color !== "string" ||
    !COLOR_HEX.test(cr.color)
  )
    throw new ContractValidationError();
  return Object.freeze({ text: cr.text, color: cr.color });
};

export function parseTranslatedPageLayoutPage(
  entry: unknown,
): TranslatedPageLayoutPage {
  const p = exactRecord(entry, [
    "page",
    "status",
    "reason",
    "size",
    "body_font_size",
    "groups",
    "unplaced",
  ]);
  if (
    !Number.isSafeInteger(p.page) ||
    (p.page as number) < 1 ||
    (p.page as number) > 20_000 ||
    !["ok", "no-text-layer", "verify-failed"].includes(String(p.status)) ||
    (p.reason !== null &&
      (typeof p.reason !== "string" || p.reason.length > 512)) ||
    !Array.isArray(p.size) ||
    p.size.length !== 2 ||
    !Array.isArray(p.groups) ||
    !Array.isArray(p.unplaced)
  )
    throw new ContractValidationError();
  const size: readonly [number, number] = Object.freeze([
    finiteNum(p.size[0]),
    finiteNum(p.size[1]),
  ] as const);
  const body_font_size = finiteNum(p.body_font_size);
  const groups = p.groups.map((g): TranslatedPageGroup => {
    const hasObstacles =
      Boolean(g) &&
      typeof g === "object" &&
      !Array.isArray(g) &&
      Object.hasOwn(g as object, "obstacles");
    const gr = exactRecord(
      g,
      hasObstacles ? ["box", "obstacles", "items"] : ["box", "items"],
    );
    if (
      !Array.isArray(gr.items) ||
      (hasObstacles && !Array.isArray(gr.obstacles))
    )
      throw new ContractValidationError();
    const obstacles = hasObstacles
      ? Object.freeze((gr.obstacles as unknown[]).map(parseBox))
      : Object.freeze([]);
    const items = gr.items.map((it): TranslatedPageItem => {
      const isObj = Boolean(it) && typeof it === "object" && !Array.isArray(it);
      const hasSerif = isObj && Object.hasOwn(it as object, "serif");
      const hasColorRuns = isObj && Object.hasOwn(it as object, "color_runs");
      const hasContinues = isObj && Object.hasOwn(it as object, "continues");
      const hasTranslation =
        isObj && Object.hasOwn(it as object, "translation");
      const hasMarker = isObj && Object.hasOwn(it as object, "marker");
      const hasMarkerColor =
        isObj && Object.hasOwn(it as object, "marker_color");
      const hasMarkerInk = isObj && Object.hasOwn(it as object, "marker_ink");
      const expectedKeys = [
        "leaf_id",
        "lines",
        "first_x",
        "hang_x",
        "right_x",
        "align",
        "font_size",
        "bold",
        "italic",
        ...(hasSerif ? ["serif"] : []),
        "color",
        ...(hasColorRuns ? ["color_runs"] : []),
        "line_pitch",
        "trailing",
        ...(hasContinues ? ["continues"] : []),
        ...(hasTranslation ? ["translation"] : []),
        ...(hasMarker ? ["marker"] : []),
        ...(hasMarkerColor ? ["marker_color"] : []),
        ...(hasMarkerInk ? ["marker_ink"] : []),
      ];
      const ir = exactRecord(it, expectedKeys);
      if (
        typeof ir.leaf_id !== "string" ||
        !ID.test(ir.leaf_id) ||
        !Array.isArray(ir.lines) ||
        !["justify", "left", "center", "right"].includes(String(ir.align)) ||
        typeof ir.bold !== "boolean" ||
        typeof ir.italic !== "boolean" ||
        (hasSerif && typeof ir.serif !== "boolean") ||
        typeof ir.color !== "string" ||
        !COLOR_HEX.test(ir.color) ||
        (hasColorRuns && !Array.isArray(ir.color_runs)) ||
        (hasContinues &&
          ir.continues !== null &&
          (typeof ir.continues !== "string" || !ID.test(ir.continues))) ||
        (hasTranslation &&
          ir.translation !== null &&
          (typeof ir.translation !== "string" ||
            ir.translation.length > 65_536)) ||
        (hasMarker &&
          ir.marker !== null &&
          (typeof ir.marker !== "string" ||
            ir.marker.trim().length === 0 ||
            [...ir.marker].length > 6)) ||
        (hasMarkerColor &&
          ir.marker_color !== null &&
          (typeof ir.marker_color !== "string" ||
            !COLOR_HEX.test(ir.marker_color)))
      )
        throw new ContractValidationError();
      const color_runs = hasColorRuns
        ? Object.freeze((ir.color_runs as unknown[]).map(parseColorRun))
        : Object.freeze([]);
      const continues: string | null = hasContinues
        ? (ir.continues as string | null)
        : null;
      const marker: string | null = hasMarker
        ? (ir.marker as string | null)
        : null;
      const marker_color: string | null = hasMarkerColor
        ? (ir.marker_color as string | null)
        : null;
      let marker_ink: TranslatedPageMarkerInk | null = null;
      if (hasMarkerInk && ir.marker_ink !== null) {
        const mi = exactRecord(ir.marker_ink, ["width", "height"]);
        const width = finiteNum(mi.width);
        const height = finiteNum(mi.height);
        if (width < 0 || height < 0) throw new ContractValidationError();
        marker_ink = Object.freeze({ width, height });
      }
      let trailing: TranslatedPageTrailing | null = null;
      if (ir.trailing !== null) {
        const tr = exactRecord(ir.trailing, ["text", "right", "leader"]);
        if (
          typeof tr.text !== "string" ||
          !tr.text ||
          tr.text.length > 64 ||
          typeof tr.leader !== "boolean"
        )
          throw new ContractValidationError();
        trailing = Object.freeze({
          text: tr.text,
          right: finiteNum(tr.right),
          leader: tr.leader,
        });
      }
      return Object.freeze({
        leaf_id: ir.leaf_id,
        lines: Object.freeze(ir.lines.map(parseBox)),
        first_x: finiteNum(ir.first_x),
        hang_x: finiteNum(ir.hang_x),
        right_x: finiteNum(ir.right_x),
        align: ir.align as TranslatedPageAlign,
        font_size: finiteNum(ir.font_size),
        bold: ir.bold,
        italic: ir.italic,
        serif: hasSerif ? (ir.serif as boolean) : true,
        color: ir.color,
        color_runs,
        line_pitch: finiteNum(ir.line_pitch),
        trailing,
        continues,
        marker,
        marker_color,
        marker_ink,
        ...(hasTranslation
          ? { translation: ir.translation as string | null }
          : {}),
      });
    });
    return Object.freeze({
      box: parseBox(gr.box),
      obstacles,
      items: Object.freeze(items),
    });
  });
  const unplaced = p.unplaced.map((u) => {
    if (typeof u !== "string" || !ID.test(u))
      throw new ContractValidationError();
    return u;
  });
  return Object.freeze({
    page: p.page as number,
    status: p.status as TranslatedPageStatus,
    reason: p.reason as string | null,
    size,
    body_font_size,
    groups: Object.freeze(groups),
    unplaced: Object.freeze(unplaced),
  });
}

export function parseTranslatedPageLayout(
  value: unknown,
): TranslatedPageLayout {
  const r = exactRecord(value, ["key", "rule_version", "pages"]);
  if (
    !isTranslatedPageKey(r.key) ||
    typeof r.rule_version !== "string" ||
    !r.rule_version ||
    r.rule_version.length > 64 ||
    !Array.isArray(r.pages) ||
    r.pages.length > 20_000
  )
    throw new ContractValidationError();
  const pages = r.pages.map(parseTranslatedPageLayoutPage);
  return Object.freeze({
    key: r.key,
    rule_version: r.rule_version,
    pages: Object.freeze(pages),
  });
}
