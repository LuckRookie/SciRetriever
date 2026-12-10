import {
  LAYERS_DATA_MAX,
  LAYERS_DIGEST_UNITS,
  LAYERS_EVIDENCE_QUOTE_MAX,
  LAYERS_EVIDENCE_QUOTES,
  LAYERS_KEY_TERM_MAX,
  LAYERS_KEY_TERMS_PER_ITEM,
  LAYERS_LIMIT_TEXT_MAX,
  LAYERS_LIMITS_MAX,
  LAYERS_PART_CODE_POINTS,
  LAYERS_PART_UNITS,
  LAYERS_POINT_KINDS,
  LAYERS_PRIMARY_MAX,
  LAYERS_QUANTITY_MAX,
  LAYERS_RELATION_TARGETS,
  LAYERS_RELATION_WORDS,
  LAYERS_RELATIONS_PER_POINT,
  LAYERS_SEE_MAX,
  LAYERS_STATEMENT_MAX_CJK,
  LAYERS_STATEMENT_MAX_WORDS,
  LAYERS_SUMMARY_MAX,
  LAYERS_TRANSLATION_TEXT_MAX,
  LAYERS_VALUE_MAX,
  layersKeywordKey,
  layersLabelFits,
  layersLabelInStatement,
  layersReasonFits,
  layersStatementFits,
  layersTextFits,
  matchKeyTerm,
  splitSentences,
  utf8Offset,
  type DocumentLayout,
  type DocumentTranslationGlossaryEntry,
  type LayersDataRow,
  type LayersDigest,
  type LayersEvidence,
  type LayersPoint,
  type LayersPointKind,
  type LayersRelation,
  type LayersRelationWord,
  type LayersSectionLine,
  type LayersTranslatedDataRow,
  type LayersTranslatedPoint,
} from "@sciretriever/contracts";
import {
  majorityWriting,
  primaryLanguage,
  unitSpan,
  type documentUnits,
} from "../translation/document.js";
import {
  filterGlossaryForTexts,
  mathSpans,
  scanMathSpans,
} from "../translation/service.js";
import { locateQuote, locateQuotes } from "./locate.js";

const decoder = new TextDecoder("utf-8", { fatal: true });
const codePoints = (s: string) => [...s].length;
const flat = (s: string) => s.replace(/\s+/gu, " ").trim();
const sameText = (a: string, b: string) => flat(a) === flat(b);

const PRIMARY_LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  en: "English",
  zh: "Chinese",
  ja: "Japanese",
  ko: "Korean",
  de: "German",
  fr: "French",
  es: "Spanish",
  ru: "Russian",
};
const displayLanguage = new Intl.DisplayNames(["en"], { type: "language" });
/**
 * The document's primary language (spec 10.3), determined by the same rule
 * as spec 9.3 `alreadyInLanguage`: bibliographic language first, then the
 * majority writing system of the translatable units when it identifies a
 * language (Chinese, Japanese or Korean).
 */
export function documentMainLanguage(
  bibliographic: string | null,
  texts: readonly string[],
): string | null {
  const code = primaryLanguage(bibliographic);
  if (code) {
    const known = PRIMARY_LANGUAGE_NAMES[code];
    if (known) return known;
    try {
      return displayLanguage.of(code) ?? code;
    } catch {
      return code;
    }
  }
  const found = majorityWriting(texts);
  if (found === "chinese") return "Chinese";
  if (found === "japanese") return "Japanese";
  if (found === "hangul") return "Korean";
  return null;
}

interface Segment {
  readonly segment_id: string;
  readonly kind: string;
  readonly start_utf8: number;
  readonly end_utf8: number;
  readonly section_id?: string | null;
}
interface Section {
  readonly section_id: string;
  readonly title: string | null;
  readonly level: number;
}
export interface LayersStructure {
  readonly segments: readonly Segment[];
  readonly sections: readonly Section[];
  readonly layout?: DocumentLayout;
  readonly long_document?: unknown;
}

/** A paragraph (spec 10.2): a translation unit of the body that is not a heading. */
export interface LayersParagraph {
  /** `pN`, unique in the document. */
  readonly short: string;
  readonly unit_id: string;
  /** The unit's text, in which its evidence quotes are located. */
  readonly source: string;
  /** UTF-8 position of the unit's text in the fixed Markdown. */
  readonly start_utf8: number;
  readonly kind: "paragraph" | "list item" | "caption" | "footnote";
  /** The figure group a caption belongs to. */
  readonly figure: LayersFigure | null;
  /** Its section; null when the paper has no titled section. */
  readonly section_id: string | null;
  /** Longer than a note: counted for coverage (spec 10.3). */
  readonly annotatable: boolean;
}
export interface LayersFigure {
  readonly short: string;
  readonly segment_id: string;
  readonly kind: "figure" | "scheme" | "table";
  readonly start_utf8: number;
  readonly caption: string | null;
  /** The group's own text (a table's cells) and its captions, for data rows. */
  readonly text: string;
  readonly section_id: string | null;
}
/** A heading, named in the inputs as `sN`. */
export interface LayersHeading {
  readonly short: string;
  readonly segment_id: string;
  readonly section_id: string | null;
  readonly line: string;
  readonly level: number;
}
/** The paragraphs of one section, asked together or in parts. */
export interface LayersGroup {
  readonly section_id: string | null;
  readonly heading: LayersHeading | null;
  readonly paragraphs: readonly LayersParagraph[];
  readonly figures: readonly LayersFigure[];
  /** Runs of paragraphs, one call each; one run unless the section is long. */
  readonly parts: readonly (readonly LayersParagraph[])[];
}
export interface LayersPlan {
  readonly title: string | null;
  readonly language?: string | null;
  readonly abstract: string;
  readonly headings: ReadonlyMap<string, LayersHeading>;
  readonly paragraphs: ReadonlyMap<string, LayersParagraph>;
  readonly units: ReadonlyMap<string, LayersParagraph>;
  readonly figures: ReadonlyMap<string, LayersFigure>;
  readonly groups: readonly LayersGroup[];
  readonly body_code_points: number;
  readonly annotatable: number;
}

/** A figure group's captions as one line of text. */
export function figureCaption(
  markdown: Uint8Array,
  group: DocumentLayout["figure_groups"][number],
): string | null {
  return flat(rangesText(markdown, group.captions)) || null;
}
function rangesText(
  markdown: Uint8Array,
  ranges: readonly { start_utf8: number; end_utf8: number }[],
) {
  return ranges
    .map((c) => {
      try {
        return decoder.decode(markdown.subarray(c.start_utf8, c.end_utf8));
      } catch {
        return "";
      }
    })
    .join(" ");
}
/** Sentences of a unit (spec 3.5), for display numbers only; captions are one sentence. */
export function unitSentences(source: string, kind: string) {
  return splitSentences(source, { whole: kind === "caption" }).map((s) => ({
    ...s,
    start_utf8: utf8Offset(source, s.start),
    end_utf8: utf8Offset(source, s.end),
  }));
}
const KINDS: Readonly<Record<string, LayersParagraph["kind"]>> = {
  list: "list item",
  caption: "caption",
  footnote: "footnote",
};
const ABSTRACT_TITLE = /^(?:abstract|summary|摘要|要旨|초록)$/iu;
/** Runs of at most 40 paragraphs and 12,000 code points, of about equal size. */
export function layersParts<T>(
  items: readonly T[],
  text: (item: T) => string,
): T[][] {
  const size = items.reduce((n, p) => n + codePoints(text(p)), 0);
  const k = Math.min(
    Math.max(1, items.length),
    Math.max(
      1,
      Math.ceil(items.length / LAYERS_PART_UNITS),
      Math.ceil(size / LAYERS_PART_CODE_POINTS),
    ),
  );
  const n = Math.max(1, Math.ceil(items.length / k));
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));
  return out;
}

/** The section roles whose paragraphs the layers leave out (spec 10.2). */
export const LAYERS_SKIPPED_ROLES: ReadonlySet<string> = new Set([
  "keywords",
  "end-matter",
]);
/**
 * What the calls are given (spec 10.3): the paragraphs in reading order with
 * short ids `pN` and their text, the headings `sN`, the figures,
 * schemes and tables `fN`, grouped by section. Units are those of the
 * translation (spec 9.2); a caption is a paragraph of its own and also names
 * its figure. Units of skipped roles and table notes (`figure_groups[].notes`)
 * are left out: they are not paragraphs and do not count toward coverage.
 */
export function layersPlan(
  units: ReturnType<typeof documentUnits>["units"],
  structure: LayersStructure,
  markdown: Uint8Array,
  roles: ReadonlyMap<string, string>,
  title: string | null,
  bibliographicLanguage: string | null = null,
): LayersPlan {
  const segments = new Map(structure.segments.map((s) => [s.segment_id, s]));
  const sections = new Map(structure.sections.map((s) => [s.section_id, s]));
  const titled = structure.sections.some((s) => s.title !== null);
  const groups = structure.layout?.figure_groups ?? [];
  const figureList: Omit<LayersFigure, "short">[] = [];
  for (const g of groups) {
    const object = g.objects[0];
    if (!object) continue;
    figureList.push({
      segment_id: object.segment_id,
      kind: g.kind,
      start_utf8: object.start_utf8,
      caption: figureCaption(markdown, g),
      text: `${rangesText(markdown, g.objects)} ${rangesText(markdown, g.captions)}`,
      section_id: titled
        ? (segments.get(object.segment_id)?.section_id ?? null)
        : null,
    });
  }
  figureList.sort((a, b) => a.start_utf8 - b.start_utf8);
  const figures = new Map<string, LayersFigure>();
  const figureOf = new Map<string, LayersFigure>();
  for (const f of figureList) {
    const short = `f${figures.size + 1}`;
    const figure = { short, ...f };
    figures.set(short, figure);
  }
  for (const g of groups) {
    const f = [...figures.values()].find(
      (x) => x.segment_id === g.objects[0]?.segment_id,
    );
    if (f) for (const c of g.captions) figureOf.set(c.segment_id, f);
  }
  // A table note goes with its table (ADR 0074 §2): it is no paragraph.
  const tableNotes = new Set(
    groups.flatMap((g) => (g.notes ?? []).map((n) => n.segment_id)),
  );
  type Item =
    | { at: number; heading: Omit<LayersHeading, "short"> }
    | { at: number; paragraph: Omit<LayersParagraph, "short"> };
  const items: Item[] = [];
  let body = 0;
  const abstractParts: string[] = [];
  for (const u of units) {
    const found = u.segment_ids.map((id) => segments.get(id)!);
    const first = found[0]!;
    // Keywords and end matter (acknowledgements, declarations, funding,
    // supplementary notices) are no part of the argument: no notes, no line.
    // Table notes are shown under their table and get no note either.
    if (
      LAYERS_SKIPPED_ROLES.has(
        roles.get(u.unit_id) ?? roles.get(first.segment_id) ?? "",
      ) ||
      u.segment_ids.some((id) => tableNotes.has(id))
    )
      continue;
    const span = unitSpan(markdown, found, u.source_sha256);
    if (!span) continue;
    if (first.kind === "heading") {
      const level = sections.get(first.section_id ?? "")?.level ?? 1;
      items.push({
        at: span.start,
        heading: {
          segment_id: first.segment_id,
          section_id: titled ? (first.section_id ?? null) : null,
          line: flat(u.source),
          level: Math.min(6, Math.max(1, level)),
        },
      });
      continue;
    }
    body += codePoints(u.source);
    if (roles.get(u.unit_id) === "abstract") abstractParts.push(flat(u.source));
    const kind = KINDS[first.kind] ?? "paragraph";
    items.push({
      at: span.payload,
      paragraph: {
        unit_id: u.unit_id,
        source: u.source,
        start_utf8: span.payload,
        kind,
        figure: figureOf.get(u.unit_id) ?? null,
        section_id: titled ? (first.section_id ?? null) : null,
        // A caption is noted only when it shows a result (prompt), so it
        // does not count toward the coverage a document must reach.
        annotatable:
          kind !== "caption" &&
          !layersTextFits(
            flat(u.source),
            LAYERS_STATEMENT_MAX_CJK,
            LAYERS_STATEMENT_MAX_WORDS,
            Number.MAX_SAFE_INTEGER,
          ),
      },
    });
  }
  items.sort((a, b) => a.at - b.at);
  const headings = new Map<string, LayersHeading>(),
    paragraphs = new Map<string, LayersParagraph>(),
    byUnit = new Map<string, LayersParagraph>();
  const grouped = new Map<string | null, LayersParagraph[]>();
  for (const item of items) {
    if ("heading" in item) {
      const short = `s${headings.size + 1}`;
      headings.set(short, { short, ...item.heading });
      continue;
    }
    const short = `p${paragraphs.size + 1}`;
    const p = { short, ...item.paragraph };
    paragraphs.set(short, p);
    byUnit.set(p.unit_id, p);
    const list = grouped.get(p.section_id) ?? [];
    if (!grouped.has(p.section_id)) grouped.set(p.section_id, list);
    list.push(p);
  }
  const headingOf = (section_id: string | null) =>
    section_id === null
      ? null
      : ([...headings.values()].find((h) => h.section_id === section_id) ??
        null);
  const sectionGroups: LayersGroup[] = [...grouped].map(([section_id, ps]) => ({
    section_id,
    heading: headingOf(section_id),
    paragraphs: ps,
    figures: [...figures.values()].filter((f) => f.section_id === section_id),
    parts: layersParts(ps, (p) => p.source),
  }));
  // No abstract role: the paragraphs under a heading named like one.
  let abstract = abstractParts.join(" ");
  if (!abstract) {
    const g = sectionGroups.find(
      (x) => x.heading && ABSTRACT_TITLE.test(x.heading.line),
    );
    abstract = g ? g.paragraphs.map((p) => flat(p.source)).join(" ") : "";
  }
  return {
    title: title ? flat(title) : null,
    language: documentMainLanguage(
      bibliographicLanguage,
      units.map((u) => u.source),
    ),
    abstract,
    headings,
    paragraphs,
    units: byUnit,
    figures,
    groups: sectionGroups,
    body_code_points: body,
    annotatable: [...paragraphs.values()].filter((p) => p.annotatable).length,
  };
}

/**
 * A lead-in label of the authors' keywords ("Keywords", "Key words:",
 * "关键词：" and the like), with Markdown emphasis around it.
 */
const KEYWORDS_LEAD_IN =
  /^(?:\*\*|__|\*|_)?\s*(?:key\s*-?\s*words?|index\s+terms|关键词|关键字|關鍵詞|關鍵字|キーワード|키워드|주제어)(?![\p{L}\p{N}-])\s*(?:\*\*|__|\*|_)?\s*[:：.．]?\s*(?:\*\*|__|\*|_)?\s*/iu;
/**
 * Named bibliographic or classification code prefixes (PACC, PACS, MSC, JEL,
 * CCS, UDC, CLC, OCIS, DOI, 中图分类号, 文献标识码, 文章编号, etc.).
 */
const CLASSIFICATION_CODE_PREFIX =
  /^(?:\*\*|__|\*|_)?\s*(?:PACC|PACS(?:\s+(?:numbers?|codes?|classifications?))?|MSC(?:\s*\d{4})?|JEL(?:\s+classifications?)?|CCS(?:\s+concepts?)?|UDC|CLC|OCIS(?:\s+codes?)?|DOI|中图(?:法)?分类号|分类号|文献标[识志]码|文章编号)(?![\p{L}\p{N}-])\s*(?:\*\*|__|\*|_)?\s*[:：]/iu;
/** Generic short uppercase code prefix followed by a colon, e.g. "PACC: 8115; 8110". */
const GENERIC_CODE_PREFIX =
  /^(?:\*\*|__|\*|_)?\s*[A-Z]{2,8}(?:\s+\d{4})?\s*(?:\*\*|__|\*|_)?\s*[:：]\s*(.+)$/u;
/** Whether a line is a classification/code entry rather than an author keyword. */
function isClassificationCodeLine(text: string): boolean {
  if (CLASSIFICATION_CODE_PREFIX.test(text)) return true;
  const generic = GENERIC_CODE_PREFIX.exec(text);
  if (!generic) return false;
  const body = generic[1]!.replace(/[\s;；,，、.。]+$/u, "").trim();
  if (!body || !/\d/u.test(body)) return false;
  const tokens = body.split(/[\s,;；，、/()]+/u).filter(Boolean);
  return (
    tokens.length > 0 &&
    tokens.every((tok) => /^(?:(?=.*\d)[A-Za-z0-9._+-]+|[A-Z])$/u.test(tok))
  );
}
/**
 * One author keyword from the text of a unit with structure role
 * `keywords` (spec 10.7): a lead-in label, a list marker and closing
 * separators left out; null when nothing is left (only the label) or when the
 * line is a classification/bibliographic code (PACC, PACS, MSC, JEL, CCS,
 * 中图分类号, 文献标识码, etc.).
 */
export function authorKeyword(text: string): string | null {
  const cleaned = flat(text).replace(/^(?:[-*+]|\d+[.)])\s+/u, "");
  if (!cleaned || isClassificationCodeLine(cleaned)) return null;
  const t = cleaned
    .replace(KEYWORDS_LEAD_IN, "")
    .replace(/[\s;；,，、.。]+$/u, "")
    .trim();
  if (!t || isClassificationCodeLine(t)) return null;
  return t;
}
/**
 * Extract and deduplicate author keywords (spec 10.7): each keyword appears
 * at most once (ignoring whitespace runs, case and NFKC differences), keeping
 * the first occurrence and adopting a translation from a duplicate if the
 * first occurrence had none.
 */
export function authorKeywords(
  entries: readonly {
    readonly text: string;
    readonly translation?: string | null;
  }[],
): { readonly item: string; readonly translation: string | null }[] {
  const seen = new Map<string, { item: string; translation: string | null }>();
  const out: { item: string; translation: string | null }[] = [];
  for (const entry of entries) {
    const item = authorKeyword(entry.text);
    if (item === null) continue;
    const translated = entry.translation
      ? authorKeyword(entry.translation)
      : null;
    const key = layersKeywordKey(item.normalize("NFKC"));
    const prev = seen.get(key);
    if (prev) {
      if (prev.translation === null && translated !== null)
        prev.translation = translated;
      continue;
    }
    const kept = { item, translation: translated };
    seen.set(key, kept);
    out.push(kept);
  }
  return out;
}

/** The headings, indented by level below the highest one. */
function outline(plan: LayersPlan, here: LayersHeading | null) {
  const headings = [...plan.headings.values()];
  const top = Math.min(...headings.map((h) => h.level));
  return headings
    .map(
      (h) =>
        `${"  ".repeat(h.level - top)}${h === here ? "▶ " : ""}[${h.short}] ${h.line}`,
    )
    .join("\n");
}
const kindLine = (p: LayersParagraph) =>
  p.kind === "caption" && p.figure ? `caption of ${p.figure.short}` : p.kind;
const figureLine = (f: LayersFigure) =>
  `[${f.short}] ${f.kind}: ${f.caption ?? "(no caption)"}`;
function context(plan: LayersPlan, group: LayersGroup) {
  return [
    `Title: ${plan.title ?? "(none)"}`,
    ...(plan.language ? [`Document language: ${plan.language}`] : []),
    "",
    "Abstract, for context:",
    plan.abstract || "(none)",
    "",
    "Outline (▶ marks this section):",
    outline(plan, group.heading) || "(the document has no headings)",
    "",
    `This section: ${group.heading ? `[${group.heading.short}] ${group.heading.line}` : "(no heading)"}`,
  ];
}

/** The input of one section call (spec 10.3); `part` when the section is asked in parts. */
export function sectionInput(
  plan: LayersPlan,
  group: LayersGroup,
  paragraphs: readonly LayersParagraph[],
  part: { readonly index: number; readonly of: number } | null,
): string {
  const lines = context(plan, group);
  if (part)
    lines.push(
      `This is part ${part.index} of ${part.of} of this section: paragraphs ${paragraphs[0]!.short} to ${paragraphs.at(-1)!.short}.`,
    );
  lines.push("", "Paragraphs:");
  for (const p of paragraphs) {
    // The text as it is, neither split nor numbered (ADR 0074 §4).
    lines.push("", `[${p.short}] ${kindLine(p)}`, flat(p.source));
  }
  if (group.figures.length)
    lines.push(
      "",
      "Figures, schemes and tables of this section:",
      ...group.figures.map(figureLine),
    );
  return lines.join("\n") + "\n";
}
const glossaryBlock = (
  glossary: readonly DocumentTranslationGlossaryEntry[] | undefined,
  texts: readonly string[],
): string[] => {
  const matched = filterGlossaryForTexts(glossary, texts);
  return matched.length
    ? [
        "",
        "Glossary (use these exact translations for the listed terms):",
        ...matched.map((g) => `- ${g.source} => ${g.translation}`),
      ]
    : [];
};

/**
 * The input of a section-line call: the notes of a section asked in parts.
 * For the translation part (`heading` given) only the title, the heading's
 * translation, the original section line (when given), any matching glossary
 * entries and the notes: the context would be in the original language.
 */
export function sectionLineInput(
  plan: LayersPlan,
  group: LayersGroup,
  notes: readonly { readonly short: string; readonly statement: string }[],
  heading?: string | null,
  originalLine?: string | null,
  glossary?: readonly DocumentTranslationGlossaryEntry[],
): string {
  return (
    [
      ...(heading === undefined
        ? context(plan, group)
        : [
            `Title: ${plan.title ?? "(none)"}`,
            "",
            `This section: ${heading ?? "(no heading)"}`,
            ...(originalLine
              ? ["", "Original section line:", flat(originalLine)]
              : []),
            ...glossaryBlock(glossary, [
              plan.title ?? "",
              group.heading?.line ?? "",
              originalLine ?? "",
              ...group.paragraphs.map((p) => p.source),
            ]),
          ]),
      "",
      "Notes of its paragraphs:",
      ...notes.map((n) => `[${n.short}] ${n.statement}`),
    ].join("\n") + "\n"
  );
}
/**
 * The input of a translated section-line call when a section has an original
 * line but no translated paragraph notes (spec 10.5): the title, heading,
 * original section line, any matching glossary entries, and any stored
 * paragraph translations (capped to one part's budget) for terminology.
 */
export function sectionLineTranslationInput(
  plan: LayersPlan,
  heading: string | null,
  originalLine: string,
  paragraphs: readonly { readonly short: string; readonly text: string }[] = [],
  glossary?: readonly DocumentTranslationGlossaryEntry[],
  sourceTexts: readonly string[] = [],
): string {
  const lines = [
    `Title: ${plan.title ?? "(none)"}`,
    "",
    `This section: ${heading ?? "(no heading)"}`,
    "",
    "Original section line:",
    flat(originalLine),
    ...glossaryBlock(glossary, [
      plan.title ?? "",
      originalLine,
      ...sourceTexts,
    ]),
  ];
  const kept: string[] = [];
  let budget = 0;
  for (const p of paragraphs) {
    const text = flat(p.text);
    if (!text) continue;
    const len = codePoints(text);
    if (kept.length && budget + len > LAYERS_PART_CODE_POINTS) break;
    kept.push(`[${p.short}] ${text}`);
    budget += len;
  }
  if (kept.length)
    lines.push("", "Stored translations of its paragraphs:", ...kept);
  return lines.join("\n") + "\n";
}

export class LayersAnswerError extends Error {
  constructor() {
    super("layers-answer-invalid");
  }
}
const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const records = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter(isRecord) : [];
const trimmed = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** Key terms kept: found in their text by key-term-match-v1, at most two. */
export function keepTerms(text: string, terms: readonly string[]) {
  const kept: string[] = [];
  for (const raw of terms) {
    const term = raw.trim();
    if (
      !term ||
      codePoints(term) > LAYERS_KEY_TERM_MAX ||
      kept.some((k) => k.toLowerCase() === term.toLowerCase()) ||
      !matchKeyTerm(text, term).length
    )
      continue;
    if (kept.length < LAYERS_KEY_TERMS_PER_ITEM) kept.push(term);
  }
  return { kept, dropped: terms.length - kept.length };
}

/** The counters of spec 10.3's checks; see `LayersDropped`. */
export function emptyDropped() {
  return {
    unanswered: 0,
    points: 0,
    evidence: 0,
    key_terms: 0,
    kinds: 0,
    labels: 0,
    reasons: 0,
    see: 0,
    sections: 0,
    relations: 0,
    primary: 0,
    digest_units: 0,
    data: 0,
    places: 0,
    limits: 0,
  };
}
export type Dropped = ReturnType<typeof emptyDropped>;

/** A paragraph's checked note, before the whole-document call numbers it. */
export interface LayersNote {
  readonly paragraph: LayersParagraph;
  readonly statement: string;
  readonly reason: string | null;
  readonly label: string | null;
  readonly kind: LayersPointKind | null;
  readonly key_terms: readonly string[];
  readonly evidence: readonly LayersEvidence[];
  /** Segment ids of the figures it names (`see`). */
  readonly see: readonly string[];
}
/**
 * A note's evidence quotes located in its paragraph (spec 10.3): 1 to 2,
 * each at most 300 code points, as UTF-8 ranges in the fixed Markdown. A
 * quote that is not a string, too long, not found or found more than once,
 * and a third and later one, are dropped and counted.
 */
function quotedEvidence(
  v: unknown,
  p: LayersParagraph,
  dropped: { evidence: number },
): { start_utf8: number; end_utf8: number }[] {
  const asked = Array.isArray(v) ? v : [];
  const quotes = asked.map((q) => (typeof q === "string" ? q : ""));
  const found = locateQuotes(
    p.source,
    quotes,
    LAYERS_EVIDENCE_QUOTES,
    LAYERS_EVIDENCE_QUOTE_MAX,
  );
  dropped.evidence += found.dropped;
  return found.ranges.map((r) => ({
    start_utf8: p.start_utf8 + utf8Offset(p.source, r.start),
    end_utf8: p.start_utf8 + utf8Offset(p.source, r.end),
  }));
}
function lineOf(
  v: unknown,
  dropped: { sections: number; labels: number },
  originalLine: string | null = null,
) {
  const r = isRecord(v) ? v : {};
  const statement = trimmed(r.statement);
  if (
    !statement ||
    !layersStatementFits(statement) ||
    (originalLine !== null && sameText(statement, originalLine))
  ) {
    dropped.sections++;
    return null;
  }
  const asked = trimmed(r.label);
  const label =
    asked && layersLabelFits(asked) && layersLabelInStatement(statement, asked)
      ? asked
      : null;
  if (asked && !label) dropped.labels++;
  return { statement, label };
}
/** A label kept: fits and is found in its statement. */
function labelOf(statement: string, v: unknown, dropped: { labels: number }) {
  const asked = trimmed(v);
  const label =
    asked && layersLabelFits(asked) && layersLabelInStatement(statement, asked)
      ? asked
      : null;
  if (asked && !label) dropped.labels++;
  return label;
}
function reasonOf(v: unknown, dropped: { reasons: number }) {
  const asked = trimmed(v);
  if (asked && !layersReasonFits(asked)) dropped.reasons++;
  return asked && layersReasonFits(asked) ? asked : null;
}
/**
 * The answer's entries for the asked paragraphs, by id. Throws
 * LayersAnswerError when it is not the structure asked for or names fewer
 * than half of them (it is asked again, spec 10.3).
 */
function entries(
  value: unknown,
  asked: readonly LayersParagraph[],
): Map<LayersParagraph, Record<string, unknown>> {
  if (!isRecord(value) || !Array.isArray(value.units))
    throw new LayersAnswerError();
  const byShort = new Map(asked.map((p) => [p.short, p]));
  const out = new Map<LayersParagraph, Record<string, unknown>>();
  for (const raw of value.units) {
    if (!isRecord(raw) || typeof raw.statement !== "string")
      throw new LayersAnswerError();
    const p = byShort.get(trimmed(raw.id).toLowerCase());
    if (p && !out.has(p)) out.set(p, raw);
  }
  if (out.size * 2 < asked.length) throw new LayersAnswerError();
  return out;
}

export type MissingAnnotatableReason =
  | "unanswered"
  | "empty"
  | "overlong"
  | "no-evidence";
export interface MissingAnnotatableUnit {
  readonly unit_id: string;
  readonly short: string;
  readonly section_id: string | null;
  readonly reason: MissingAnnotatableReason;
  readonly start_utf8: number;
}
export interface CheckedSection {
  readonly notes: readonly LayersNote[];
  /** The section's line; null when not given (a part) or dropped. */
  readonly line: { statement: string; label: string | null } | null;
  /** Annotatable paragraphs in `asked` that produced no note, with their exact reason. */
  readonly missing: readonly MissingAnnotatableUnit[];
}
/**
 * The check of one section call's answer (spec 10.3, ADR 0073 §7, ADR 0074
 * §4): ids exist, evidence quotes are found in their paragraph and touching
 * ones become one evidence, lengths fit, label and key terms are found in
 * the statement, `see` names figures of
 * this section. A failing item is dropped and counted; the text is never
 * rewritten. An empty statement means the paragraph has no note.
 */
export function checkSectionAnswer(
  value: unknown,
  group: LayersGroup,
  asked: readonly LayersParagraph[],
  part: boolean,
  dropped: Dropped,
): CheckedSection {
  const found = entries(value, asked);
  const figures = new Map(group.figures.map((f) => [f.short, f]));
  const notes: LayersNote[] = [];
  const missing: MissingAnnotatableUnit[] = [];
  const recordMissing = (
    p: LayersParagraph,
    reason: MissingAnnotatableReason,
  ) => {
    if (p.annotatable)
      missing.push({
        unit_id: p.unit_id,
        short: p.short,
        section_id: group.section_id,
        reason,
        start_utf8: p.start_utf8,
      });
  };
  for (const p of asked) {
    const raw = found.get(p);
    if (!raw) {
      dropped.unanswered++;
      recordMissing(p, "unanswered");
      continue;
    }
    const statement = trimmed(raw.statement);
    if (!statement) {
      recordMissing(p, "empty");
      continue;
    }
    if (!layersStatementFits(statement)) {
      dropped.points++;
      recordMissing(p, "overlong");
      continue;
    }
    const located = quotedEvidence(raw.evidence, p, dropped);
    if (!located.length) {
      dropped.points++;
      recordMissing(p, "no-evidence");
      continue;
    }
    const evidence: LayersEvidence[] = located.map((r) => ({
      kind: "sentence",
      unit_id: p.unit_id,
      ...r,
    }));
    // A caption's note also rests on its own figure or table (spec 10.2).
    if (p.figure)
      evidence.push({ kind: "block", segment_id: p.figure.segment_id });
    const kind = LAYERS_POINT_KINDS.includes(raw.kind as LayersPointKind)
      ? (raw.kind as LayersPointKind)
      : null;
    if (!kind && trimmed(raw.kind)) dropped.kinds++;
    const see: string[] = [];
    for (const s of strings(raw.see)) {
      const f = figures.get(s.trim().toLowerCase());
      if (
        !f ||
        f === p.figure ||
        see.includes(f.segment_id) ||
        see.length >= LAYERS_SEE_MAX
      ) {
        dropped.see++;
        continue;
      }
      see.push(f.segment_id);
    }
    const terms = keepTerms(statement, strings(raw.key_terms));
    dropped.key_terms += terms.dropped;
    notes.push({
      paragraph: p,
      statement,
      reason: reasonOf(raw.reason, dropped),
      label: labelOf(statement, raw.label, dropped),
      kind,
      key_terms: terms.kept,
      evidence,
      see,
    });
  }
  const section = isRecord(value) ? value.section : undefined;
  return { notes, line: part ? null : lineOf(section, dropped), missing };
}
/** The check of a section-line call's answer. Throws when not the structure. */
export function checkLineAnswer(
  value: unknown,
  dropped: { sections: number; labels: number },
  originalLine: string | null = null,
) {
  if (!isRecord(value) || !isRecord(value.section))
    throw new LayersAnswerError();
  return lineOf(value.section, dropped, originalLine);
}

/** The input of the whole-document call (spec 10.3): titles, lines and notes, never the full text. */
export function documentInput(
  plan: LayersPlan,
  lines: ReadonlyMap<string | null, { statement: string }>,
  notes: ReadonlyMap<string, LayersNote>,
): string {
  const out = [
    `Title: ${plan.title ?? "(none)"}`,
    "",
    "Abstract:",
    plan.abstract || "(none)",
    "",
    "Sections and the notes of their paragraphs:",
  ];
  for (const g of plan.groups) {
    const line = lines.get(g.section_id)?.statement;
    out.push(
      "",
      `${g.heading ? `[${g.heading.short}] ${g.heading.line}` : "(no heading)"}${line ? `: ${line}` : ""}`,
    );
    for (const p of g.paragraphs) {
      const n = notes.get(p.unit_id);
      if (n) out.push(`[${p.short}] ${n.kind ?? "note"}: ${n.statement}`);
    }
  }
  if (plan.figures.size)
    out.push(
      "",
      "Figures, schemes and tables:",
      ...[...plan.figures.values()].map(figureLine),
    );
  return out.join("\n") + "\n";
}

/** Every number in a value appears in the source text, not inside a longer number. */
function numbersFound(value: string, source: string): boolean {
  const numbers = value.match(/\d+(?:[.,]\d+)*/gu);
  if (!numbers) return false;
  return numbers.every((n) =>
    new RegExp(
      `(?<![\\d.,])${n.replace(/\./gu, "\\.")}(?![\\d]|[.,]\\d)`,
      "u",
    ).test(source),
  );
}

export interface CheckedDocument {
  readonly digest: LayersDigest;
  readonly data: readonly LayersDataRow[];
  /** Point numbers of the trunk, at most five, by number. */
  readonly primary: ReadonlySet<number>;
  /** Relations by point number, after the note's own `see`. */
  readonly relations: ReadonlyMap<number, readonly LayersRelation[]>;
  readonly summary_missing: boolean;
}
/**
 * The check of the whole-document call's answer (spec 10.3). `numbers` maps
 * a paragraph's `pN` to the number of its note; `see` how many relations a
 * note already has. Throws LayersAnswerError when it is not the structure.
 */
export function checkDocumentAnswer(
  value: unknown,
  plan: LayersPlan,
  numbers: ReadonlyMap<string, number>,
  seeCount: ReadonlyMap<number, number>,
  dropped: Dropped,
): CheckedDocument {
  if (
    !isRecord(value) ||
    !isRecord(value.digest) ||
    !isRecord(value.digest.summary)
  )
    throw new LayersAnswerError();
  const unitsOf = (v: unknown) => {
    const asked = strings(v),
      ids: string[] = [];
    for (const short of asked) {
      const p = plan.paragraphs.get(short.trim().toLowerCase());
      if (p && !ids.includes(p.unit_id) && ids.length < LAYERS_DIGEST_UNITS)
        ids.push(p.unit_id);
    }
    dropped.digest_units += asked.length - ids.length;
    return ids;
  };
  const termsOf = (text: string | null, v: unknown) => {
    const asked = strings(v);
    const t = text
      ? keepTerms(text, asked)
      : { kept: [], dropped: asked.length };
    dropped.key_terms += t.dropped;
    return t.kept;
  };
  const d = value.digest;
  const summaryRaw = d.summary as Record<string, unknown>;
  const summaryText = trimmed(summaryRaw.text);
  const summaryOk =
    !!summaryText && codePoints(summaryText) <= LAYERS_SUMMARY_MAX;
  const limits: { text: string; units: string[] }[] = [];
  for (const l of records(d.limits)) {
    const text = trimmed(l.text);
    if (
      !text ||
      codePoints(text) > LAYERS_LIMIT_TEXT_MAX ||
      limits.length >= LAYERS_LIMITS_MAX
    ) {
      dropped.limits++;
      continue;
    }
    // A limit is the authors' own (spec 10.2): without the paragraphs that
    // state it, it is dropped.
    const units = unitsOf(l.units);
    if (!units.length) {
      dropped.limits++;
      continue;
    }
    limits.push({ text, units });
  }
  const digest: LayersDigest = {
    summary: {
      text: summaryOk ? summaryText : "",
      units: unitsOf(summaryRaw.units),
      key_terms: termsOf(summaryOk ? summaryText : null, summaryRaw.key_terms),
    },
    // The model writes no keywords since 2026-11-30: only the authors' are read.
    keywords: [],
    limits,
    // No reading advice since 2026-11-29: the structure stays, empty.
    advice: {
      text: null,
      not_given: null,
      units: [],
      key_terms: [],
      places: [],
    },
  };
  // Data rows: a value's numbers must appear in its source's text.
  const data: LayersDataRow[] = [];
  for (const row of records(value.data)) {
    const quantity = trimmed(row.quantity),
      v = trimmed(row.value),
      source = trimmed(row.source).toLowerCase();
    const unit = plan.paragraphs.get(source),
      table = plan.figures.get(source);
    const text = unit?.source ?? (table?.kind === "table" ? table.text : null);
    if (
      !quantity ||
      codePoints(quantity) > LAYERS_QUANTITY_MAX ||
      !v ||
      // A quantity names what is measured, never only its value (spec 10.2).
      layersKeywordKey(quantity) === layersKeywordKey(v) ||
      codePoints(v) > LAYERS_VALUE_MAX ||
      text === null ||
      !numbersFound(v, text) ||
      data.length >= LAYERS_DATA_MAX
    ) {
      dropped.data++;
      continue;
    }
    data.push({
      quantity,
      value: v,
      source: unit
        ? { kind: "unit", unit_id: unit.unit_id }
        : { kind: "block", segment_id: table!.segment_id },
    });
  }
  const numberOf = (short: string) =>
    numbers.get(short.trim().toLowerCase()) ?? null;
  // The trunk: notes only, the first five by number.
  const asked: number[] = [];
  for (const short of strings(value.primary)) {
    const n = numberOf(short);
    if (n === null || asked.includes(n)) dropped.primary++;
    else asked.push(n);
  }
  asked.sort((a, b) => a - b);
  dropped.primary += Math.max(0, asked.length - LAYERS_PRIMARY_MAX);
  const primary = new Set(asked.slice(0, LAYERS_PRIMARY_MAX));
  // Relations between notes; `see` came with the section calls.
  const relations = new Map<number, LayersRelation[]>();
  for (const rel of records(value.relations)) {
    const from = numberOf(trimmed(rel.from));
    const word = rel.word as LayersRelationWord;
    const targetsAsked = strings(rel.targets);
    const targets = targetsAsked.map(numberOf);
    const own = from === null ? [] : (relations.get(from) ?? []);
    if (
      from === null ||
      word === "see" ||
      !LAYERS_RELATION_WORDS.includes(word) ||
      !targets.length ||
      targets.length > LAYERS_RELATION_TARGETS ||
      targets.some((t) => t === null || t === from) ||
      new Set(targets).size !== targets.length ||
      own.length + (seeCount.get(from) ?? 0) >= LAYERS_RELATIONS_PER_POINT
    ) {
      dropped.relations++;
      continue;
    }
    own.push({
      word,
      targets: (targets as number[]).map((number) => ({
        kind: "point",
        number,
      })),
    });
    relations.set(from, own);
  }
  return {
    digest,
    data,
    primary,
    relations,
    summary_missing: !summaryOk,
  };
}

/** The notes numbered in reading order, with the whole-document call's marks (spec 10.2). */
export function numberedPoints(
  notes: readonly LayersNote[],
  document: CheckedDocument | null,
): LayersPoint[] {
  return notes.map((n, i) => {
    const number = i + 1;
    const primary = document?.primary.has(number) ?? false;
    return {
      number,
      unit_id: n.paragraph.unit_id,
      statement: n.statement,
      reason: n.reason,
      evidence: n.evidence,
      key_terms: n.key_terms,
      section_id: n.paragraph.section_id,
      primary,
      label: n.label,
      kind: n.kind,
      relations: [
        ...(n.see.length
          ? [
              {
                word: "see" as const,
                targets: n.see.map((segment_id) => ({
                  kind: "block" as const,
                  segment_id,
                })),
              },
            ]
          : []),
        ...(document?.relations.get(number) ?? []),
      ],
      basis: primary ? n.evidence[0]! : null,
    };
  });
}

/** A paragraph of the translation part: its stored translation, unsplit. */
export interface TranslatedParagraph {
  readonly paragraph: LayersParagraph;
  readonly point: LayersPoint;
  /** The unit's stored translation, in which the translated quotes are located. */
  readonly translation: string;
  /** Indices of the point's sentence evidence, named `e1`, `e2`… in the input. */
  readonly evidence: readonly number[];
}
/** The JSON input of one translation section call (spec 10.5). */
export function translationSectionInput(
  plan: LayersPlan,
  heading: string | null,
  paragraphs: readonly TranslatedParagraph[],
  markdown: Uint8Array,
  part: { readonly index: number; readonly of: number } | null,
  originalLine: string | null = null,
  glossary?: readonly DocumentTranslationGlossaryEntry[],
): string {
  const sectionId = paragraphs[0]?.paragraph.section_id ?? null;
  const origHeading = sectionId
    ? ([...plan.headings.values()].find((h) => h.section_id === sectionId)
        ?.line ?? "")
    : "";
  const matchedGlossary = filterGlossaryForTexts(glossary, [
    plan.title ?? "",
    origHeading,
    originalLine ?? "",
    ...paragraphs.flatMap((t) => [
      t.paragraph.source,
      t.point.statement,
      t.point.reason ?? "",
    ]),
  ]);
  return JSON.stringify({
    title: plan.title,
    section: heading,
    ...(part === null && originalLine
      ? { original_section_line: flat(originalLine) }
      : {}),
    part,
    ...(matchedGlossary.length ? { glossary: matchedGlossary } : {}),
    paragraphs: paragraphs.map((t) => ({
      id: t.paragraph.short,
      kind: t.point.kind,
      text: flat(t.translation),
      original_note: {
        statement: flat(t.point.statement),
        reason: t.point.reason ? flat(t.point.reason) : null,
      },
      evidence: t.evidence.map((index, k) => {
        const e = t.point.evidence[index]!;
        return {
          id: `e${k + 1}`,
          original:
            e.kind === "sentence"
              ? flat(
                  decoder.decode(markdown.subarray(e.start_utf8, e.end_utf8)),
                )
              : "",
        };
      }),
    })),
  });
}
type PartDropped = {
  points: number;
  sections: number;
  reasons: number;
  labels: number;
  key_terms: number;
  evidence: number;
  places: number;
  data_values: number;
};
/**
 * The check of a translation section answer (spec 10.5): the same rules as
 * the original's; each evidence's quote is located in the unit's stored
 * translation by the original's locator, or that evidence's translated
 * position is null. Throws LayersAnswerError when it is not the structure or
 * names fewer than half the paragraphs.
 */
export function checkTranslationSectionAnswer(
  value: unknown,
  asked: readonly TranslatedParagraph[],
  part: boolean,
  dropped: PartDropped,
  originalLine: string | null = null,
): {
  readonly points: ReadonlyMap<string, LayersTranslatedPoint>;
  readonly line: { statement: string; label: string | null } | null;
} {
  const found = entries(
    value,
    asked.map((t) => t.paragraph),
  );
  const points = new Map<string, LayersTranslatedPoint>();
  for (const t of asked) {
    const raw = found.get(t.paragraph);
    const statement = trimmed(raw?.statement);
    if (
      !raw ||
      !statement ||
      !layersStatementFits(statement) ||
      sameText(statement, t.point.statement)
    ) {
      dropped.points++;
      continue;
    }
    const given = records(raw.evidence);
    const evidence = t.point.evidence.map((_, index) => {
      const k = t.evidence.indexOf(index);
      if (k < 0) return null;
      const hit = given.find((g) => trimmed(g.id) === `e${k + 1}`);
      const at = locateQuote(
        t.translation,
        typeof hit?.quote === "string" ? hit.quote : "",
        LAYERS_TRANSLATION_TEXT_MAX,
      );
      if ("miss" in at) {
        dropped.evidence++;
        return null;
      }
      return {
        start_utf8: utf8Offset(t.translation, at.start),
        end_utf8: utf8Offset(t.translation, at.end),
      };
    });
    const terms = keepTerms(statement, strings(raw.key_terms));
    dropped.key_terms += terms.dropped;
    points.set(t.paragraph.unit_id, {
      statement,
      reason: reasonOf(raw.reason, dropped),
      label: labelOf(statement, raw.label, dropped),
      key_terms: terms.kept,
      evidence,
    });
  }
  const section = isRecord(value) ? value.section : undefined;
  return { points, line: part ? null : lineOf(section, dropped, originalLine) };
}

const WORD_OUTSIDE_MATH =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|\p{L}{2,}/u;
function outsideMath(text: string): string {
  let out = "",
    at = 0;
  for (const [start, end] of scanMathSpans(text)) {
    out += text.slice(at, start) + " ";
    at = end;
  }
  return out + text.slice(at);
}
/**
 * Whether a data row's `value` contains words outside math spans and should
 * be sent for translation (spec 10.5). Pure numbers, symbols, single-letter
 * units and TeX-only values keep the original directly.
 */
export function valueNeedsTranslation(value: string): boolean {
  return WORD_OUTSIDE_MATH.test(outsideMath(value));
}

/** The JSON input of the translation part's whole-document call. */
export function translationDocumentInput(
  plan: LayersPlan,
  file: {
    readonly digest: LayersDigest;
    readonly data: readonly LayersDataRow[];
  },
  sections: readonly {
    readonly heading: string | null;
    readonly line: string | null;
    readonly notes: readonly {
      readonly id: string;
      readonly note: string;
    }[];
  }[],
  glossary?: readonly DocumentTranslationGlossaryEntry[],
): string {
  const { summary, limits } = file.digest;
  const matchedGlossary = filterGlossaryForTexts(glossary, [
    plan.title ?? "",
    summary.text,
    ...limits.map((l) => l.text),
    ...file.data.flatMap((d) => [d.quantity, d.value]),
  ]);
  return JSON.stringify({
    title: plan.title,
    ...(matchedGlossary.length ? { glossary: matchedGlossary } : {}),
    sections,
    write: {
      summary: summary.text,
      limits: limits.map((l, i) => ({ id: `L${i + 1}`, text: l.text })),
      data: file.data.map((d, i) => ({
        id: `Q${i + 1}`,
        name: d.quantity,
        ...(valueNeedsTranslation(d.value) ? { value: d.value } : {}),
      })),
    },
  });
}
/** The check of the translation part's whole-document answer. Throws when not the structure. */
export function checkTranslationDocumentAnswer(
  value: unknown,
  file: {
    readonly digest: LayersDigest;
    readonly data: readonly LayersDataRow[];
  },
  dropped: PartDropped,
) {
  if (!isRecord(value) || !isRecord(value.summary))
    throw new LayersAnswerError();
  const text = (v: unknown) => {
    const t = trimmed(v);
    return t && codePoints(t) <= LAYERS_TRANSLATION_TEXT_MAX ? t : null;
  };
  const byId = (v: unknown, key: string) =>
    new Map(records(v).map((r) => [trimmed(r.id), r[key]]));
  const summaryRawText = text(value.summary.text);
  const summaryText =
    summaryRawText &&
    (!file.digest.summary.text ||
      !sameText(summaryRawText, file.digest.summary.text))
      ? summaryRawText
      : null;
  const summaryTerms = summaryText
    ? keepTerms(summaryText, strings(value.summary.key_terms))
    : { kept: [], dropped: strings(value.summary.key_terms).length };
  dropped.key_terms += summaryTerms.dropped;
  const limits = byId(value.limits, "text");
  const dataById = new Map(records(value.data).map((r) => [trimmed(r.id), r]));
  return {
    digest: {
      summary: { text: summaryText, key_terms: summaryTerms.kept },
      // Machine keywords of a 2026-11-29 file are not read: no versions.
      keywords: file.digest.keywords.map(() => null),
      limits: file.digest.limits.map((l, i) => {
        const t = text(limits.get(`L${i + 1}`));
        return t && !sameText(t, l.text) ? t : null;
      }),
      // The advice is no longer written; an earlier file's is not rewritten.
      advice: {
        text: null,
        key_terms: [],
        places: file.digest.advice.places.map(() => null),
      },
    },
    data: file.data.map((row, i): LayersTranslatedDataRow => {
      const raw = dataById.get(`Q${i + 1}`);
      return {
        quantity: translatedQuantity(text(raw?.name), row),
        value: translatedValue(raw?.value, row, dropped),
      };
    }),
  };
}
const numbersOf = (s: string): string[] => [
  ...(s.match(/\d+(?:[.,]\d+)*/gu) ?? []),
];
const sameSorted = (a: readonly string[], b: readonly string[]): boolean => {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((x, i) => x === sb[i]);
};
/**
 * A translated data value (spec 10.5): accepted only for rows whose original
 * `value` was sent for translation; numbers and `$...$`/`$$...$$` formulas
 * must match the original's multiset exactly. Failing values are rejected
 * (null, counted in `dropped.data_values`) and fall back to the original on
 * read without marking the translation part incomplete.
 */
function translatedValue(
  raw: unknown,
  row: LayersDataRow,
  dropped: { data_values: number },
): string | null {
  if (!valueNeedsTranslation(row.value)) return null;
  const t = trimmed(raw);
  if (!t || sameText(t, row.value)) return null;
  if (
    codePoints(t) > LAYERS_TRANSLATION_TEXT_MAX ||
    !sameSorted(numbersOf(t), numbersOf(row.value)) ||
    !sameSorted(mathSpans(t), mathSpans(row.value))
  ) {
    dropped.data_values++;
    return null;
  }
  return t;
}
/**
 * A translated quantity is a name (spec 10.5): dropped (null) when it is the
 * original quantity unchanged, the row's value, has no letters once TeX
 * commands are left out (only digits, symbols or TeX), or carries a number of
 * the value that the original quantity does not have.
 */
function translatedQuantity(
  t: string | null,
  row: LayersDataRow,
): string | null {
  if (
    t === null ||
    sameText(t, row.quantity) ||
    layersKeywordKey(t) === layersKeywordKey(row.value)
  )
    return null;
  if (!/\p{L}/u.test(t.replace(/\\[A-Za-z]+/gu, ""))) return null;
  const own = new Set(numbersOf(row.quantity));
  if (numbersOf(row.value).some((n) => !own.has(n) && numbersOf(t).includes(n)))
    return null;
  return t;
}
export type { LayersSectionLine };
