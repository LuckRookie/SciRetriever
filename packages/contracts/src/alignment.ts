import { ContractValidationError } from "./index.js";
import {
  isTranslationLanguage,
  type TranslationLanguage,
} from "./translation.js";

/** Chunking rule version recorded in stored alignment files (ADR 0076, spec 9.9). */
export const ALIGN_CHUNK_RULE = "align-chunk-v1" as const;
/** Prompt version recorded in stored alignment files (ADR 0076, spec 9.9). */
export const DOCUMENT_ALIGNMENT_PROMPT_VERSION =
  "translation-alignment-v1" as const;
/** Batch limits for chunk alignment (source + translation code points combined). */
export const ALIGNMENT_BATCH_MAX_CODE_POINTS = 16_000;
export const ALIGNMENT_BATCH_MAX_UNITS = 60;

export const DOCUMENT_ALIGNMENT_STATES = ["complete", "partial"] as const;
export type DocumentAlignmentState = (typeof DOCUMENT_ALIGNMENT_STATES)[number];

/** Half-open UTF-8 byte range `[start_utf8, end_utf8)` with `end_utf8 > start_utf8`. */
export type DocumentAlignmentRange = readonly [number, number];

export interface DocumentAlignmentPair {
  /** UTF-8 byte ranges in the proofread Markdown, split at merge seams. */
  readonly source: readonly DocumentAlignmentRange[];
  /** UTF-8 byte ranges in this unit's translation text. */
  readonly translation: readonly DocumentAlignmentRange[];
}

export interface DocumentAlignmentUnit {
  readonly unit_id: string;
  readonly source_sha256: string;
  readonly translation_sha256: string;
  /** Chunk alignment pairs; null when this unit could not be aligned. */
  readonly pairs: readonly DocumentAlignmentPair[] | null;
}

export interface DocumentAlignmentFile {
  readonly schema_version: 1;
  readonly literature_id: string;
  readonly asset_id: string;
  readonly document_version_id: string;
  readonly annotation_id: string;
  readonly content_version: string;
  readonly target_language: TranslationLanguage;
  readonly translation_sha256: string;
  readonly chunk_rule: string;
  readonly prompt_version: string;
  readonly model: string | null;
  readonly units: readonly DocumentAlignmentUnit[];
}

export interface AlignChunk {
  /** UTF-16 code unit start offset in the input string. */
  readonly start: number;
  /** UTF-16 code unit end offset in the input string (exclusive). */
  readonly end: number;
  /** UTF-8 byte start offset in the input string. */
  readonly start_utf8: number;
  /** UTF-8 byte end offset in the input string (exclusive). */
  readonly end_utf8: number;
  readonly text: string;
}

const EN_BREAK = new Set(
  "of in at on with by for from to and or but nor which that whose where when while whereas was were is are be been being has have had under between among using via as than into onto over after before during through upon within without because since although though if thus hence therefore however".split(
    " ",
  ),
);
const ZH_BREAK = new Set(
  "在 与 和 及 以及 对 对于 以 由 为 被 将 把 从 通过 使用 用 于 并 并且 而 而且 但 但是 其 其中 时 后 之后 之间 我们 可以 能够 导致 表明 显示 到 向 至 相比 比 且 或 即 则 因此 因为 由于 如 如图 根据 按 按照 经 经过 以便 从而 使 使得 所 同时 此外 然而 另外 结果 说明 证明 发现 采用 利用 基于 随着 当 可显著 需要 进行 实现 具有 包括 包含".split(
    " ",
  ),
);
const ABBR =
  /(?:^|[^A-Za-z])(Fig|Figs|Eq|Eqs|Ref|Refs|al|e\.g|i\.e|vs|ca|No|approx|Tab|Sec|Ch|cf|resp)$/;
const ZH_DE_SPLIT_AT = 6;

const EN_PUNCT = /^[,;:()[\]!?]$/;
const OTHER_PUNCT = /^[，。；：、（）()！？,;:[\]【】]$/;
const NUMBER_GLUE = /^[,:，]$/;
const ZH_LE_GUO = /^.{0,3}[了过]$/u;

/**
 * Same reading of `$` as sentence-split: `\` escapes, `$$…$$` is display math,
 * an inline `$…$` stops at a blank line, an unmatched `$` is text.
 * Shared by `alignChunks` (`align-chunk-v1`) and cross-region `splitTranslation`.
 */
export function formulaSpans(
  text: string,
): readonly (readonly [number, number])[] {
  const spans: [number, number][] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] !== "$") continue;
    let end = -1;
    if (text[i + 1] === "$") {
      const k = text.indexOf("$$", i + 2);
      if (k > 0) end = k + 2;
    }
    if (end < 0) {
      for (let j = i + 1; j < text.length; j++) {
        if (text[j] === "\\") {
          j++;
          continue;
        }
        if (text[j] === "\n" && text[j + 1] === "\n") break;
        if (text[j] === "$") {
          end = j + 1;
          break;
        }
      }
    }
    if (end < 0) continue;
    spans.push([i, end]);
    i = end - 1;
  }
  return spans;
}

/** Map every UTF-16 offset `0..text.length` to its UTF-8 byte offset. */
function utf16ToUtf8Table(text: string): Uint32Array {
  const table = new Uint32Array(text.length + 1);
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    table[i] = bytes;
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < text.length &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff
    ) {
      bytes += 4;
      i++;
      table[i] = bytes;
    } else {
      bytes += 3;
    }
  }
  table[text.length] = bytes;
  return table;
}

function segmenterLocale(language: string): string {
  const trimmed = language.trim();
  if (!trimmed) return "und";
  try {
    // Validate the BCP 47 tag before instantiating Intl.Segmenter.
    new Intl.Segmenter(trimmed, { granularity: "word" });
    return trimmed;
  } catch {
    return "und";
  }
}

/**
 * `align-chunk-v1` (ADR 0076, spec 9.9): split one unit's text into small,
 * non-overlapping chunks using `Intl.Segmenter(lang, { granularity: "word" })`.
 * Formulas stay whole; abbreviations, decimals and commas/colons between digits
 * stay glued; English and Chinese use their function-word break lists, while
 * languages without a list break on punctuation only.
 */
export function alignChunks(
  text: string,
  language: string,
): readonly AlignChunk[] {
  if (!text) return [];
  const primary = language.trim().toLowerCase().split(/[-_]/u)[0] ?? "";
  const isEn = primary === "en";
  const isZh = primary === "zh";
  const formulas = formulaSpans(text);
  const toks: {
    start: number;
    end: number;
    word: boolean;
    f?: readonly [number, number];
    seg: string;
  }[] = [];
  const locale = isZh ? "zh" : isEn ? "en" : segmenterLocale(language);
  for (const s of new Intl.Segmenter(locale, { granularity: "word" }).segment(
    text,
  )) {
    const f = formulas.find(([a, b]) => s.index >= a && s.index < b);
    if (f) {
      if (toks.at(-1)?.f !== f) {
        toks.push({
          start: f[0],
          end: f[1],
          word: true,
          f,
          seg: text.slice(f[0], f[1]),
        });
      }
      continue;
    }
    toks.push({
      start: s.index,
      end: s.index + s.segment.length,
      word: Boolean(s.isWordLike),
      seg: s.segment,
    });
  }
  const punct = isEn ? EN_PUNCT : OTHER_PUNCT;
  const out: { start: number; end: number }[] = [];
  let cur: { start: number; end: number } | null = null;
  const close = () => {
    if (cur) out.push(cur);
    cur = null;
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if ((isEn || !isZh) && t.seg === ".") {
      const before = text.slice(Math.max(0, t.start - 8), t.start);
      const after = text.slice(t.end, t.end + 2);
      if (
        (isEn && ABBR.test(before)) ||
        (/^\s?\d/.test(after) && /\d$/.test(before))
      ) {
        if (cur) cur.end = t.end;
        continue;
      }
      close();
      continue;
    }
    // A comma or colon between digits belongs to a name or number ("2,6,10-", "1:1").
    if (
      NUMBER_GLUE.test(t.seg) &&
      /\d$/.test(text.slice(0, t.start)) &&
      /^\d/.test(text.slice(t.end))
    ) {
      if (cur) cur.end = t.end;
      continue;
    }
    if (punct.test(t.seg)) {
      close();
      continue;
    }
    if (/^\s+$/.test(t.seg)) continue;
    if (
      t.word &&
      !t.f &&
      cur &&
      ((isEn && EN_BREAK.has(t.seg.toLowerCase())) ||
        (isZh && ZH_BREAK.has(t.seg)))
    ) {
      close();
    }
    if (!cur) cur = { start: t.start, end: t.end };
    else cur.end = t.end;
    if (
      isZh &&
      (t.seg === "的" || t.seg === "等") &&
      cur.end - cur.start >= ZH_DE_SPLIT_AT
    ) {
      close();
    }
    if (isZh && cur && ZH_LE_GUO.test(t.seg) && cur.end - cur.start >= 4) {
      close();
    }
  }
  close();
  const utf8 = utf16ToUtf8Table(text);
  return Object.freeze(
    out.map((c) =>
      Object.freeze({
        start: c.start,
        end: c.end,
        start_utf8: utf8[c.start]!,
        end_utf8: utf8[c.end]!,
        text: text.slice(c.start, c.end),
      }),
    ),
  );
}

function fail(): never {
  throw new ContractValidationError();
}
function record(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const obj = value as Record<string, unknown>;
  const actual = Object.keys(obj);
  if (actual.length !== keys.length || keys.some((k) => !Object.hasOwn(obj, k)))
    fail();
  return obj;
}
function hash(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) fail();
  return value;
}
function id(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 128 ||
    /[\s\p{Cc}\p{Cf}]/u.test(value)
  )
    fail();
  return value;
}
function token(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(value))
    fail();
  return value;
}
function range(value: unknown): DocumentAlignmentRange {
  if (!Array.isArray(value) || value.length !== 2) fail();
  const [start, end] = value;
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start
  )
    fail();
  return Object.freeze([start, end] as const);
}

/**
 * A text's UTF-8 byte offsets as its string (UTF-16) indices: pairs are
 * stored as UTF-8 ranges (ADR 0076), a reader slices strings. An offset
 * inside a character's bytes goes to that character's start; offsets below
 * 0 or past the end go to 0 or the text's length.
 */
export function utf8Indexer(text: string): (byte: number) => number {
  const table = utf16ToUtf8Table(text);
  return (byte) => {
    if (!(byte > 0)) return 0;
    // The last index whose byte offset is at or before `byte`. A low
    // surrogate's entry equals the next index's, so it is never the last.
    let low = 0,
      high = text.length;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (table[mid]! <= byte) low = mid;
      else high = mid - 1;
    }
    return low;
  };
}
/** A UTF-8 range `[start, end)` of `text` as string indices, by `utf8Indexer`. */
export function utf8RangeToIndices(
  text: string,
  range: DocumentAlignmentRange,
  index: (byte: number) => number = utf8Indexer(text),
): readonly [number, number] {
  return [index(range[0]), index(range[1])];
}

export function isDocumentAlignmentState(
  value: unknown,
): value is DocumentAlignmentState {
  return value === "complete" || value === "partial";
}

export function parseDocumentAlignmentPair(
  value: unknown,
): DocumentAlignmentPair {
  const r = record(value, ["source", "translation"]);
  if (
    !Array.isArray(r.source) ||
    !r.source.length ||
    r.source.length > 10_000 ||
    !Array.isArray(r.translation) ||
    !r.translation.length ||
    r.translation.length > 10_000
  )
    fail();
  return Object.freeze({
    source: Object.freeze(r.source.map(range)),
    translation: Object.freeze(r.translation.map(range)),
  });
}

export function parseDocumentAlignmentUnit(
  value: unknown,
): DocumentAlignmentUnit {
  const r = record(value, [
    "unit_id",
    "source_sha256",
    "translation_sha256",
    "pairs",
  ]);
  if (r.pairs !== null && (!Array.isArray(r.pairs) || r.pairs.length > 10_000))
    fail();
  return Object.freeze({
    unit_id: id(r.unit_id),
    source_sha256: hash(r.source_sha256),
    translation_sha256: hash(r.translation_sha256),
    pairs:
      r.pairs === null
        ? null
        : Object.freeze(r.pairs.map(parseDocumentAlignmentPair)),
  });
}

export function parseDocumentAlignmentFile(
  value: unknown,
): DocumentAlignmentFile {
  const r = record(value, [
    "schema_version",
    "literature_id",
    "asset_id",
    "document_version_id",
    "annotation_id",
    "content_version",
    "target_language",
    "translation_sha256",
    "chunk_rule",
    "prompt_version",
    "model",
    "units",
  ]);
  if (
    r.schema_version !== 1 ||
    !isTranslationLanguage(r.target_language) ||
    (r.model !== null &&
      (typeof r.model !== "string" ||
        !r.model.trim() ||
        r.model.length > 256)) ||
    !Array.isArray(r.units) ||
    r.units.length > 100_000
  )
    fail();
  const units = r.units.map(parseDocumentAlignmentUnit);
  const seen = new Set<string>();
  for (const unit of units) {
    if (seen.has(unit.unit_id)) fail();
    seen.add(unit.unit_id);
  }
  return Object.freeze({
    schema_version: 1 as const,
    literature_id: id(r.literature_id),
    asset_id: id(r.asset_id),
    document_version_id: id(r.document_version_id),
    annotation_id: hash(r.annotation_id),
    content_version: hash(r.content_version),
    target_language: r.target_language,
    translation_sha256: hash(r.translation_sha256),
    chunk_rule: token(r.chunk_rule),
    prompt_version: token(r.prompt_version),
    model: r.model as string | null,
    units: Object.freeze(units),
  });
}
