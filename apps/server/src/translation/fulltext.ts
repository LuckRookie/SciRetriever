import { rm } from "node:fs/promises";
import {
  TranslationInputError,
  formulaSpans,
  isTranslationLanguage,
  parseFullTextPageRequest,
  type DocumentAlignmentFile,
  type DocumentAlignmentPair,
  type DocumentRef,
  type DocumentTranslationFile,
  type DocumentTranslationState,
  type FullTextBlock,
  type FullTextPage,
  type FullTextSummary,
  type TranslationLanguage,
  type TranslationOrigin,
} from "@sciretriever/contracts";
import { TranslationError } from "./service.js";

/** Block types translated in place; others keep the print (ADR 0051 §2). */
const TRANSLATED_TYPES = new Set([
  "text",
  "title",
  "caption",
  "list",
  "footnote",
]);
/** Roles that keep the print even when their blocks are text. */
const KEPT_ROLES = new Set(["references", "authors"]);
export interface FullTextSource {
  readonly page_count: number;
  readonly blocks: readonly (Omit<
    FullTextBlock,
    "translation" | "placement"
  > & {
    readonly page_index: number;
  })[];
  /** The fixed default version the blocks come from. */
  readonly document?: DocumentRef;
  /** The leaves of each merged segment of a draft, which is one segment (spec 9.11). */
  readonly segments?: ReadonlyMap<string, readonly string[]>;
}
type Region = readonly [number, number, number, number];
/** The share of a's area that b covers. */
const covered = ([a0, b0, a1, b1]: Region, [c0, d0, c1, d1]: Region) =>
  (Math.max(0, Math.min(a1, c1) - Math.max(a0, c0)) *
    Math.max(0, Math.min(b1, d1) - Math.max(b0, d0))) /
  Math.max(1, (a1 - a0) * (b1 - b0));
/** The blocks of one page that are translated, in reading order. */
export function translatedBlocks(
  source: FullTextSource,
  page: number,
): FullTextSource["blocks"] {
  return source.blocks.filter(
    (b) =>
      b.page_index === page &&
      TRANSLATED_TYPES.has(b.type) &&
      !KEPT_ROLES.has(b.role) &&
      b.source.trim().length > 0,
  );
}
const BREAK = /[\s.,;:!?。，、；：！？）)」』]/u;
/** Punctuation kept at the end of the preceding piece (spec 9.6). */
const TRAILING_PUNCT = /[.,;:!?。，、；：！？）)」』”’"'\]）》〉】]/u;
/** Convert UTF-16 formula spans to code-point `[start, end)` indices on `chars`. */
function formulaCodePointSpans(
  text: string,
  chars: readonly string[],
): readonly (readonly [number, number])[] {
  const utf16 = formulaSpans(text);
  if (!utf16.length) return [];
  const toCp = new Uint32Array(text.length + 1);
  let u = 0;
  for (let cp = 0; cp < chars.length; cp++) {
    toCp[u] = cp;
    u += chars[cp]!.length;
  }
  toCp[text.length] = chars.length;
  return utf16.map(([start, end]) => [toCp[start]!, toCp[end]!] as const);
}
const OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  "[": "]",
  "(": ")",
  "（": "）",
  "【": "】",
};
const CLOSERS = new Set(Object.values(OPEN_TO_CLOSE));

/**
 * Atomic code-point `[start, end)` spans that `splitTranslation` must never
 * cut inside: `$…$` / `$$…$$` formulas and matched `[…]`, `(…)`, `（…）`, `【…】`
 * brackets (spec 9.6).
 */
function protectedCodePointSpans(
  text: string,
  chars: readonly string[],
): readonly (readonly [number, number])[] {
  const formulas = formulaCodePointSpans(text, chars);
  const insideFormula = (cp: number) =>
    formulas.some(([start, end]) => cp >= start && cp < end);

  const raw: [number, number][] = formulas.map(([s, e]) => [s, e]);
  const stack: { close: string; start: number }[] = [];
  for (let cp = 0; cp < chars.length; cp++) {
    if (insideFormula(cp)) continue;
    const ch = chars[cp]!;
    const close = OPEN_TO_CLOSE[ch];
    if (close) {
      stack.push({ close, start: cp });
      continue;
    }
    if (CLOSERS.has(ch)) {
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k]!.close === ch) {
          raw.push([stack[k]!.start, cp + 1]);
          stack.length = k;
          break;
        }
      }
    }
  }
  if (!raw.length) return [];
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [raw[0]!];
  for (let i = 1; i < raw.length; i++) {
    const [s, e] = raw[i]!;
    const prev = merged.at(-1)!;
    if (s < prev[1]) prev[1] = Math.max(prev[1], e);
    else merged.push([s, e]);
  }
  return merged;
}

/**
 * Split a unit's translation over the page regions of its leaves (spec 9.6):
 * by each leaf's share of the source characters, at the punctuation nearest
 * to each cut; without punctuation nearby the cut falls where the share says.
 * Whitespace and punctuation inside `$…$` / `$$…$$` formulas or matched
 * `[…]`, `(…)`, `（…）`, `【…】` brackets do not count as cut points, and a cut
 * never lands inside one (a proportional cut landing inside moves to right
 * after it). Trailing punctuation stays in the preceding piece.
 */
export function splitTranslation(
  translation: string,
  weights: readonly number[],
): string[] {
  if (weights.length <= 1) return [translation];
  const chars = [...translation],
    spans = protectedCodePointSpans(translation, chars),
    protectedAt = (pos: number) =>
      spans.find(([start, end]) => pos > start && pos < end),
    isBreakAfter = (pos: number) => {
      const ch = chars[pos - 1]!;
      if (!BREAK.test(ch)) return false;
      // Do not split a decimal/section number like `4.1` or `1,000`.
      if (
        (ch === "." || ch === ",") &&
        pos >= 2 &&
        pos < chars.length &&
        /\d/u.test(chars[pos - 2]!) &&
        /\d/u.test(chars[pos]!)
      )
        return false;
      return true;
    },
    total = weights.reduce((a, b) => a + Math.max(0, b), 0) || 1,
    window = Math.max(1, Math.floor(chars.length / weights.length / 2));
  const parts: string[] = [];
  let at = 0,
    share = 0;
  for (const weight of weights.slice(0, -1)) {
    share += Math.max(0, weight);
    const target = Math.round((chars.length * share) / total);
    let cut = Math.min(chars.length, Math.max(at, target));
    for (let d = 0; d <= window; d++) {
      const after = target + d,
        before = target - d;
      if (
        after > at &&
        after <= chars.length &&
        !protectedAt(after) &&
        isBreakAfter(after)
      ) {
        cut = after;
        break;
      }
      if (
        before > at &&
        before <= chars.length &&
        !protectedAt(before) &&
        isBreakAfter(before)
      ) {
        cut = before;
        break;
      }
    }
    const inside = protectedAt(cut);
    if (inside) cut = inside[1];
    while (
      cut < chars.length &&
      !protectedAt(cut) &&
      TRAILING_PUNCT.test(chars[cut]!)
    ) {
      cut++;
    }
    parts.push(chars.slice(at, cut).join(""));
    at = cut;
  }
  parts.push(chars.slice(at).join(""));
  return parts;
}
/** Where the stored translation of a default version is read (ADR 0068, ADR 0076). */
export type StoredTranslation = (
  document: DocumentRef,
  language: TranslationLanguage,
  signal?: AbortSignal,
) => Promise<{
  readonly state: DocumentTranslationState;
  readonly file: DocumentTranslationFile | null;
  readonly alignment?: DocumentAlignmentFile | null;
  /** Marks added to a page and a summary: being made, and from which text (spec 9.11). */
  readonly origin?: TranslationOrigin;
}>;
/** A unit's leaves: a draft's segment stands for all the leaves merged in it. */
export const leavesOf = (
  segment_ids: readonly string[],
  segments: FullTextSource["segments"],
): readonly string[] =>
  segments
    ? segment_ids.flatMap((id) => segments.get(id) ?? [id])
    : segment_ids;
type StoredPieces = Awaited<ReturnType<FullTextTranslation["pieces"]>>;
/**
 * The PDF view's in-place translation (ADR 0051 §3, ADR 0068 §1): blocks of
 * the primary PDF's default version with the stored translation of the units
 * they belong to. It never asks a model; `force` is accepted and ignored.
 */
export class FullTextTranslation {
  constructor(
    private readonly options: {
      readonly source: (
        literatureId: string,
        signal?: AbortSignal,
      ) => Promise<FullTextSource | null>;
      readonly stored: StoredTranslation;
      /** The library default language, read when a request names none (ADR 0072). */
      readonly language?: TranslationLanguage;
    },
  ) {}
  private language(value: unknown): TranslationLanguage {
    if (value === null || value === undefined) {
      if (!this.options.language) throw new TranslationInputError();
      return this.options.language;
    }
    if (!isTranslationLanguage(value)) throw new TranslationInputError();
    return value;
  }
  private async load(literatureId: string, signal?: AbortSignal) {
    const source = await this.options.source(literatureId, signal);
    if (!source) throw new TranslationError("translation-not-archived");
    return source;
  }
  /** Each leaf's piece of its unit's translation; null for leaves left untranslated. */
  private async pieces(
    source: FullTextSource,
    language: TranslationLanguage,
    signal?: AbortSignal,
  ) {
    const found = source.document
      ? await this.options.stored(source.document, language, signal)
      : { state: "none" as const, file: null, alignment: null };
    const pieces = new Map<string, string | null>(),
      meta = new Map<
        string,
        {
          readonly unit_id: string;
          readonly translation_start?: number;
          readonly translation_end?: number;
        }
      >(),
      model = found.file?.units.find((u) => u.model)?.model ?? null;
    if (found.file) {
      const text = new Map(source.blocks.map((b) => [b.leaf_id, b.source]));
      for (const unit of found.file.units) {
        const leaves = leavesOf(unit.segment_ids, source.segments);
        if (unit.translation === null) {
          for (const id of leaves) {
            pieces.set(id, null);
            meta.set(id, { unit_id: unit.unit_id });
          }
          continue;
        }
        const split = splitTranslation(
          unit.translation,
          leaves.map((id) => [...(text.get(id) ?? "")].length),
        );
        let byteOffset = 0;
        leaves.forEach((id, i) => {
          const piece = split[i] ?? "";
          const len = Buffer.byteLength(piece);
          pieces.set(id, piece);
          meta.set(id, {
            unit_id: unit.unit_id,
            translation_start: byteOffset,
            translation_end: byteOffset + len,
          });
          byteOffset += len;
        });
      }
    }
    const alignments = new Map<string, readonly DocumentAlignmentPair[]>();
    if (found.alignment) {
      for (const u of found.alignment.units) {
        if (u.pairs !== null) alignments.set(u.unit_id, u.pairs);
      }
    }
    return {
      state: found.state,
      origin: found.origin,
      file: found.file,
      pieces,
      meta,
      alignments,
      model,
    };
  }
  private blocks(source: FullTextSource, page: number, stored: StoredPieces) {
    const blocks = translatedBlocks(source, page);
    // With a stored file its units decide; article information is not one.
    return stored.file
      ? blocks.filter((b) => stored.pieces.has(b.leaf_id))
      : blocks;
  }
  async summary(
    literatureId: unknown,
    language: unknown,
    signal?: AbortSignal,
  ): Promise<FullTextSummary> {
    return (await this.open(literatureId, language, signal)).summary;
  }
  /**
   * The summary, and every page with text to translate: the reader opens the
   * translated pages with one read. Asked page by page, the whole paper and
   * its translation would be read and verified again for each.
   */
  async open(
    literatureId: unknown,
    language: unknown,
    signal?: AbortSignal,
  ): Promise<{
    readonly summary: FullTextSummary;
    readonly pages: readonly FullTextPage[];
  }> {
    if (typeof literatureId !== "string") throw new TranslationInputError();
    const target = this.language(language);
    const source = await this.load(literatureId, signal),
      stored = await this.pieces(source, target, signal),
      summary = this.summarize(source, literatureId, target, stored);
    return {
      summary,
      pages: summary.pages
        .filter((p) => p.blocks)
        .map((p) =>
          this.pageOf(source, literatureId, p.page_index, target, stored),
        ),
    };
  }
  private summarize(
    source: FullTextSource,
    literatureId: string,
    target: TranslationLanguage,
    stored: StoredPieces,
  ): FullTextSummary {
    return {
      literature_id: literatureId,
      target_language: target,
      page_count: source.page_count,
      pages: Array.from({ length: source.page_count }, (_, page) => {
        const blocks = this.blocks(source, page, stored);
        return {
          page_index: page,
          blocks: blocks.length,
          saved: blocks.every((b) => stored.pieces.get(b.leaf_id) != null),
        };
      }),
      state: stored.state,
      ...stored.origin,
    };
  }
  async page(value: unknown, signal?: AbortSignal): Promise<FullTextPage> {
    const request = parseFullTextPageRequest(value),
      language = this.language(request.target_language);
    const source = await this.load(request.literature_id, signal);
    if (request.page_index >= source.page_count)
      throw new TranslationInputError();
    return this.pageOf(
      source,
      request.literature_id,
      request.page_index,
      language,
      await this.pieces(source, language, signal),
    );
  }
  private pageOf(
    source: FullTextSource,
    literatureId: string,
    page: number,
    language: TranslationLanguage,
    stored: StoredPieces,
  ): FullTextPage {
    // What keeps its print on this page (ADR 0051 §1, §3): figures, tables,
    // formulas and any other untranslated block. A translated block whose
    // region lies more than half over one of them (a caption the parser
    // gave the table's or figure's whole box) is placed by the text layer,
    // never covering it.
    const kept = source.blocks.flatMap((b) =>
      b.page_index === page &&
      b.region &&
      !(TRANSLATED_TYPES.has(b.type) && !KEPT_ROLES.has(b.role))
        ? [b.region]
        : [],
    );
    const blocks = this.blocks(source, page, stored);
    const pageAlignments: Record<string, readonly DocumentAlignmentPair[]> = {};
    for (const b of blocks) {
      const unitId = stored.meta.get(b.leaf_id)?.unit_id;
      if (unitId && !(unitId in pageAlignments)) {
        const pairs = stored.alignments.get(unitId);
        if (pairs) pageAlignments[unitId] = pairs;
      }
    }
    return {
      literature_id: literatureId,
      page_index: page,
      target_language: language,
      model: stored.model,
      saved: blocks.every((b) => stored.pieces.get(b.leaf_id) != null),
      blocks: blocks.map((b) => {
        const unitMeta = stored.meta.get(b.leaf_id);
        return {
          leaf_id: b.leaf_id,
          type: b.type,
          role: b.role,
          region: b.region,
          source: b.source,
          placement:
            b.region && !kept.some((f) => covered(b.region!, f) > 0.5)
              ? ("region" as const)
              : ("text-layer" as const),
          translation: stored.pieces.get(b.leaf_id) ?? null,
          ...(unitMeta?.unit_id !== undefined
            ? { unit_id: unitMeta.unit_id }
            : {}),
          ...(unitMeta?.translation_start !== undefined
            ? {
                translation_start: unitMeta.translation_start,
                translation_end: unitMeta.translation_end,
              }
            : {}),
          ...(b.source_start !== undefined && b.source_end !== undefined
            ? {
                source_start: b.source_start,
                source_end: b.source_end,
              }
            : {}),
        };
      }),
      state: stored.state,
      ...stored.origin,
      alignments: pageAlignments,
    };
  }
}
/** ADR 0051's per-page translation files are no longer read or written (ADR 0068 §3). */
export async function removeRetiredFullTextCache(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}
