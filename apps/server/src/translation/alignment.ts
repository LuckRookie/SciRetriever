import { createHash } from "node:crypto";
import { withActivity } from "../logging/activity.js";
import {
  ALIGN_CHUNK_RULE,
  DOCUMENT_ALIGNMENT_PROMPT_VERSION,
  TRANSLATION_BATCH_MAX_CODE_POINTS,
  TRANSLATION_BATCH_MAX_UNITS,
  TRANSLATION_LANGUAGES,
  alignChunks,
  archiveContentVersion,
  type AlignChunk,
  type DocumentAlignmentFile,
  type DocumentAlignmentPair,
  type DocumentAlignmentRange,
  type DocumentAlignmentState,
  type DocumentAlignmentUnit,
  type DocumentTranslationFile,
  type TranslationLanguage,
} from "@sciretriever/contracts";
import { remoteRetryDelayMs } from "../archive/text-session.js";
import {
  LEGACY_ARRANGED_DOCUMENT_BUILDER,
  isArrangedBuilder,
} from "../archive/render.js";
import { SqliteDocumentStorage } from "../document/storage.js";
import { SqliteArchiveTextStorage } from "../storage/archive-text.js";
import type { FileStore } from "../storage/files/store.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import { SqliteAnnotationStorage } from "../storage/structure-annotations.js";
import {
  majorityWriting,
  primaryLanguage,
  unitSpan,
  type DocumentTranslationStore,
} from "./document.js";
import {
  TranslationError,
  waitForTranslationRetry,
  type TranslationService,
  type UnitTranslationUsage,
} from "./service.js";

const ALIGNMENT_REPAIR_MAX_ROUNDS = 2;

const decoder = new TextDecoder("utf-8", { fatal: true });
const sha = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

/** System prompt for `align` (`translation-alignment-v1`, ADR 0076, spec 9.9). */
export function documentAlignmentSystem(language: TranslationLanguage): string {
  const name = TRANSLATION_LANGUAGES.find((l) => l.code === language)!.name;
  return `You align a scientific paper's paragraphs with their stored machine translation (${name}). You never change, improve or judge either text.
Each unit gives the original and the translation, both already cut into numbered chunks: "[n]" starts chunk n.
Return, for every unit, "pairs": which original chunks and which translation chunks say the same thing. Write each pair as "E|C", where E and C are chunk numbers on each side, joined by "," with "a-b" for a run (example "13-16|9,10"). Make each pair as small as the meaning allows: one chunk per side when that chunk alone renders it; join chunks only when no smaller match is faithful. When one chunk carries the meaning of several chunks on the other side, put all of those chunks into the same pair. The translator may reorder, so the numbers on the two sides need not run in the same order. Use each chunk at most once. Leave out chunks with no counterpart.
Answer with JSON only.`;
}

const alignmentBatchSchema = {
  type: "object",
  properties: {
    units: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          pairs: { type: "array", items: { type: "string" } },
        },
        required: ["id", "pairs"],
        additionalProperties: false,
      },
    },
  },
  required: ["units"],
  additionalProperties: false,
};

export interface LeafByteSpan {
  /** UTF-8 byte start in the proofread Markdown (after any heading marker). */
  readonly mdStart: number;
  /** UTF-8 byte end in the proofread Markdown. */
  readonly mdEnd: number;
  /** UTF-8 byte start in the unit's source text. */
  readonly unitStart: number;
  /** UTF-8 byte end in the unit's source text. */
  readonly unitEnd: number;
}

interface SegmentSpan {
  readonly segment_id: string;
  readonly start_utf8: number;
  readonly end_utf8: number;
}

/**
 * Resolve a translation unit's source text and each constituent leaf's UTF-8
 * byte span in both the proofread Markdown and the unit's source string.
 */
export function unitLeafSpans(
  markdown: Uint8Array,
  segments: readonly Pick<SegmentSpan, "start_utf8" | "end_utf8">[],
  sourceSha256: string,
): {
  readonly source: string;
  readonly leaves: readonly LeafByteSpan[];
} | null {
  if (!segments.length) return null;
  const span = unitSpan(markdown, segments, sourceSha256);
  if (span) {
    const source = decoder.decode(markdown.subarray(span.payload, span.end));
    const leaves: LeafByteSpan[] = [];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const mdStart = i === 0 ? span.payload : seg.start_utf8;
      const mdEnd = seg.end_utf8;
      if (mdEnd <= mdStart || mdStart < span.payload || mdEnd > span.end)
        return null;
      leaves.push({
        mdStart,
        mdEnd,
        unitStart: mdStart - span.payload,
        unitEnd: mdEnd - span.payload,
      });
    }
    return { source, leaves };
  }
  // Fallback when constituent leaves are separated by intervening blocks in Markdown.
  const decoded: { mdStart: number; mdEnd: number; text: string }[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.end_utf8 <= seg.start_utf8) return null;
    let raw: string;
    try {
      raw = decoder.decode(markdown.subarray(seg.start_utf8, seg.end_utf8));
    } catch {
      return null;
    }
    let mdStart = seg.start_utf8;
    if (i === 0) {
      const marker = /^#{1,6} /u.exec(raw);
      if (marker) {
        mdStart += Buffer.byteLength(marker[0]);
        raw = raw.slice(marker[0].length);
      }
    }
    decoded.push({ mdStart, mdEnd: seg.end_utf8, text: raw });
  }
  for (const joiner of [" ", ""]) {
    const joined = decoded.map((d) => d.text).join(joiner);
    if (sha(joined) !== sourceSha256) continue;
    const joinerBytes = Buffer.byteLength(joiner);
    const leaves: LeafByteSpan[] = [];
    let unitOffset = 0;
    for (let i = 0; i < decoded.length; i++) {
      if (i > 0) unitOffset += joinerBytes;
      const item = decoded[i]!;
      const len = item.mdEnd - item.mdStart;
      leaves.push({
        mdStart: item.mdStart,
        mdEnd: item.mdEnd,
        unitStart: unitOffset,
        unitEnd: unitOffset + len,
      });
      unitOffset += len;
    }
    return { source: joined, leaves };
  }
  return null;
}

/** Parse one side of `"E|C"` (`"13-16,18"`) into ascending 1-based chunk numbers, or null if malformed/out-of-range. */
export function parseAlignmentSide(
  side: string,
  maxChunk: number,
): number[] | null {
  if (!side.trim()) return null;
  const nums: number[] = [];
  const seen = new Set<number>();
  for (const part of side.split(",")) {
    const m = /^(\d+)(?:-(\d+))?$/u.exec(part.trim());
    if (!m) return null;
    const a = Number(m[1]);
    const b = Number(m[2] ?? m[1]);
    if (
      !Number.isSafeInteger(a) ||
      !Number.isSafeInteger(b) ||
      a < 1 ||
      b < a ||
      b > maxChunk ||
      b - a > 50
    )
      return null;
    for (let k = a; k <= b; k++) {
      if (seen.has(k)) return null;
      seen.add(k);
      nums.push(k);
    }
  }
  nums.sort((x, y) => x - y);
  return nums.length ? nums : null;
}

/** Merge consecutive chunk numbers into unit-relative UTF-8 byte ranges. */
function mergeAdjacentChunkRanges(
  nums: readonly number[],
  chunks: readonly AlignChunk[],
): DocumentAlignmentRange[] {
  const ranges: DocumentAlignmentRange[] = [];
  let runStart = nums[0]!;
  let runEnd = runStart;
  for (let i = 1; i < nums.length; i++) {
    const k = nums[i]!;
    if (k === runEnd + 1) {
      runEnd = k;
    } else {
      ranges.push([
        chunks[runStart - 1]!.start_utf8,
        chunks[runEnd - 1]!.end_utf8,
      ]);
      runStart = k;
      runEnd = k;
    }
  }
  ranges.push([chunks[runStart - 1]!.start_utf8, chunks[runEnd - 1]!.end_utf8]);
  return ranges;
}

/**
 * Project a unit-relative UTF-8 byte range onto proofread Markdown byte ranges,
 * splitting cleanly across merge seams between leaves (spec 9.9).
 */
export function projectSourceRange(
  range: DocumentAlignmentRange,
  leaves: readonly LeafByteSpan[],
): DocumentAlignmentRange[] {
  const [uStart, uEnd] = range;
  const out: DocumentAlignmentRange[] = [];
  for (const leaf of leaves) {
    const ovStart = Math.max(uStart, leaf.unitStart);
    const ovEnd = Math.min(uEnd, leaf.unitEnd);
    if (ovEnd > ovStart) {
      out.push([
        leaf.mdStart + (ovStart - leaf.unitStart),
        leaf.mdStart + (ovEnd - leaf.unitStart),
      ]);
    }
  }
  return out;
}

/**
 * Validate raw `"E|C"` strings from the model, drop invalid/out-of-range/reused
 * pairs (keeping the first occurrence), and convert chunk numbers to UTF-8 byte ranges.
 */
export function resolveUnitPairs(
  rawPairs: readonly unknown[],
  sourceChunks: readonly AlignChunk[],
  translationChunks: readonly AlignChunk[],
  leaves: readonly LeafByteSpan[],
): {
  readonly pairs: DocumentAlignmentPair[];
  readonly usedSource: number;
  readonly usedTranslation: number;
  readonly dropped: number;
} {
  const usedE = new Set<number>();
  const usedC = new Set<number>();
  const pairs: DocumentAlignmentPair[] = [];
  let dropped = 0;
  for (const raw of rawPairs) {
    if (typeof raw !== "string") {
      dropped++;
      continue;
    }
    const sides = raw.split("|");
    if (sides.length !== 2) {
      dropped++;
      continue;
    }
    const eNums = parseAlignmentSide(sides[0]!, sourceChunks.length);
    const cNums = parseAlignmentSide(sides[1]!, translationChunks.length);
    if (!eNums || !cNums) {
      dropped++;
      continue;
    }
    if (eNums.some((k) => usedE.has(k)) || cNums.some((k) => usedC.has(k))) {
      dropped++;
      continue;
    }
    const sourceRanges = mergeAdjacentChunkRanges(eNums, sourceChunks).flatMap(
      (r) => projectSourceRange(r, leaves),
    );
    const translationRanges = mergeAdjacentChunkRanges(
      cNums,
      translationChunks,
    );
    if (!sourceRanges.length || !translationRanges.length) {
      dropped++;
      continue;
    }
    for (const k of eNums) usedE.add(k);
    for (const k of cNums) usedC.add(k);
    pairs.push({
      source: sourceRanges,
      translation: translationRanges,
    });
  }
  return {
    pairs,
    usedSource: usedE.size,
    usedTranslation: usedC.size,
    dropped,
  };
}

/**
 * Remap reused alignment pairs from an older content version's Markdown byte
 * offsets onto the current content version's leaf spans. Returns null if any
 * range cannot be mapped cleanly.
 */
export function remapAlignmentPairs(
  oldPairs: readonly DocumentAlignmentPair[],
  oldLeaves: readonly LeafByteSpan[],
  newLeaves: readonly LeafByteSpan[],
): DocumentAlignmentPair[] | null {
  const mapped: DocumentAlignmentPair[] = [];
  for (const pair of oldPairs) {
    const newSource: DocumentAlignmentRange[] = [];
    for (const [a, b] of pair.source) {
      const oldLeaf = oldLeaves.find((l) => a >= l.mdStart && b <= l.mdEnd);
      if (!oldLeaf) return null;
      const uStart = oldLeaf.unitStart + (a - oldLeaf.mdStart);
      const uEnd = oldLeaf.unitStart + (b - oldLeaf.mdStart);
      const projected = projectSourceRange([uStart, uEnd], newLeaves);
      if (!projected.length) return null;
      for (const r of projected) {
        const prev = newSource.at(-1);
        if (prev && prev[1] === r[0]) {
          newSource[newSource.length - 1] = [prev[0], r[1]];
        } else {
          newSource.push(r);
        }
      }
    }
    if (!newSource.length) return null;
    mapped.push({
      source: newSource,
      translation: pair.translation.map(([a, b]) => [a, b] as const),
    });
  }
  return mapped;
}

/** Count how many source and translation chunks are covered by a unit's pairs. */
function countMatchedChunks(
  pairs: readonly DocumentAlignmentPair[],
  sourceChunks: readonly AlignChunk[],
  translationChunks: readonly AlignChunk[],
  leaves: readonly LeafByteSpan[],
): { readonly source: number; readonly translation: number } {
  const sourceRanges = pairs.flatMap((p) => p.source);
  const translationRanges = pairs.flatMap((p) => p.translation);
  let matchedSource = 0;
  for (const chunk of sourceChunks) {
    const projected = projectSourceRange(
      [chunk.start_utf8, chunk.end_utf8],
      leaves,
    );
    if (
      projected.length > 0 &&
      projected.every(([a, b]) =>
        sourceRanges.some(([sa, sb]) => sa <= a && sb >= b),
      )
    )
      matchedSource++;
  }
  let matchedTranslation = 0;
  for (const chunk of translationChunks) {
    if (
      translationRanges.some(
        ([ta, tb]) => ta <= chunk.start_utf8 && tb >= chunk.end_utf8,
      )
    )
      matchedTranslation++;
  }
  return { source: matchedSource, translation: matchedTranslation };
}

function resolveSourceLanguage(
  bibliographic: string | null,
  texts: readonly string[],
): string {
  const primary = primaryLanguage(bibliographic);
  if (primary) return primary;
  const found = majorityWriting(texts);
  if (found === "chinese") return "zh";
  if (found === "japanese") return "ja";
  if (found === "hangul") return "ko";
  if (found === "cyrillic") return "ru";
  if (found === "latin") return "en";
  return "und";
}

export class AlignmentStepError extends Error {
  constructor(
    readonly code: "alignment-incomplete" | "alignment-unavailable",
    readonly output: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "AlignmentStepError";
  }
}

export interface AlignStepInput {
  readonly literature_id: string;
  readonly asset_id: string;
  readonly document_version_id: string;
  readonly annotation_id: string;
  /** `from_step: align`: redo all units without reusing previous alignments. */
  readonly force: boolean;
  /** The language of the translation to align; absent is the library default. */
  readonly target_language?: TranslationLanguage;
}

interface PreparedAlignUnit {
  readonly unit_id: string;
  readonly segment_ids: readonly string[];
  readonly source: string;
  readonly source_sha256: string;
  readonly translation: string;
  readonly translation_sha256: string;
  readonly leaves: readonly LeafByteSpan[];
  readonly sourceChunks: readonly AlignChunk[];
  readonly translationChunks: readonly AlignChunk[];
}

const formatChunks = (chunks: readonly AlignChunk[]) =>
  chunks.map((c, i) => `[${i + 1}]${c.text}`).join(" ");

/**
 * The archive step `align` (ADR 0076, spec 9.9): chunk-level alignment of a
 * stored full-text translation against the proofread Markdown.
 */
export class DocumentAlignmentService {
  constructor(
    private readonly options: {
      readonly database: SqliteWorker;
      readonly files: FileStore;
      readonly store: DocumentTranslationStore;
      readonly translation: Pick<TranslationService, "structured">;
      /** `[proofread].max_concurrent_pages`: requests in flight at once. */
      readonly concurrency: number;
      readonly metadata: (
        literatureId: string,
        signal?: AbortSignal,
      ) => Promise<{
        readonly language: string | null;
      }>;
      readonly limits?: {
        readonly code_points: number;
        readonly units: number;
      };
    },
  ) {}

  get language() {
    return this.options.store.language;
  }

  /** Current stored translation sha256 for this content version and language, or null. */
  async translationSha256(
    document_version_id: string,
    content_version: string,
    language: TranslationLanguage = this.options.store.language,
    signal?: AbortSignal,
  ): Promise<string | null> {
    return (
      (
        await this.options.store.row(
          document_version_id,
          content_version,
          language,
          signal,
        )
      )?.sha256 ?? null
    );
  }

  build(input: AlignStepInput, signal?: AbortSignal) {
    return withActivity(
      { operation: "align", literature_id: input.literature_id },
      () => this.buildTracked(input, signal),
    );
  }

  private async buildTracked(input: AlignStepInput, signal?: AbortSignal) {
    const { database, files, store } = this.options;
    const language = input.target_language ?? store.language;
    const docStorage = new SqliteDocumentStorage(database, files);
    const fixed = await docStorage.withVerifiedDocument(
      input.document_version_id,
      async (version, markdown, structure) => ({
        version,
        markdown,
        structure,
      }),
      signal,
    );
    const { version } = fixed;
    if (
      version.schema_version !== 2 ||
      !isArrangedBuilder(version.builder_version) ||
      version.builder_version === LEGACY_ARRANGED_DOCUMENT_BUILDER ||
      version.source_material_ref.literature_id !== input.literature_id ||
      version.source_material_ref.asset_id !== input.asset_id
    ) {
      throw new AlignmentStepError("alignment-unavailable", {
        failure_code: "alignment-not-archived",
      });
    }
    const text = await new SqliteArchiveTextStorage(database, files).load(
      version.proofread_id,
      signal,
    );
    const annotation = await new SqliteAnnotationStorage(database, files).byId(
      input.annotation_id,
      signal,
    );
    if (
      !text ||
      !annotation ||
      annotation.document_version_id !== version.document_version_id
    ) {
      throw new AlignmentStepError("alignment-unavailable", {
        failure_code: "alignment-not-archived",
      });
    }
    const content_version = await archiveContentVersion(
      version.document_version_id,
      annotation.annotation_id,
    );
    const noneUsage = {
      calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      usage_complete: true,
    };
    const emptyOutput = (
      status: "no-translation" | "same-language",
    ): Record<string, unknown> => ({
      document_version_id: version.document_version_id,
      annotation_id: annotation.annotation_id,
      content_version,
      target_language: language,
      alignment: {
        status,
        units: 0,
        aligned: 0,
        unaligned: 0,
        reused: 0,
        direct: 0,
        requested: 0,
        batches: 0,
        truncated: 0,
        repair_rounds: 0,
        repaired: 0,
        source_chunks: 0,
        translation_chunks: 0,
        matched_source_chunks: 0,
        matched_translation_chunks: 0,
        sha256: null,
      },
      usage: noneUsage,
      stats: {
        pages: text.bundle.page_count,
        units: 0,
        aligned: 0,
        unaligned: 0,
        reused: 0,
        direct_units: 0,
        requested_units: 0,
        batches: 0,
        truncated_units: 0,
        repair_rounds: 0,
        repaired_units: 0,
        source_chunks: 0,
        translation_chunks: 0,
        matched_source_chunks: 0,
        matched_translation_chunks: 0,
        status,
      },
    });

    const translationRow = await store.row(
      version.document_version_id,
      content_version,
      language,
      signal,
    );
    if (!translationRow) return emptyOutput("no-translation");
    if (translationRow.status === "same-language")
      return emptyOutput("same-language");

    const translationFile = await store.load(translationRow, signal);
    const translatedUnits = translationFile.units.filter(
      (u) => u.translation !== null && u.translation.trim().length > 0,
    );
    if (!translatedUnits.length) return emptyOutput("no-translation");

    const segsById = new Map(
      (fixed.structure.segments as readonly SegmentSpan[]).map((s) => [
        s.segment_id,
        s,
      ]),
    );
    const resolvedRaw: {
      unit_id: string;
      segment_ids: readonly string[];
      source: string;
      source_sha256: string;
      translation: string;
      translation_sha256: string;
      leaves: readonly LeafByteSpan[];
    }[] = [];
    for (const u of translatedUnits) {
      const segs = u.segment_ids.map((id) => segsById.get(id));
      if (segs.some((s) => !s)) continue;
      const resolved = unitLeafSpans(
        fixed.markdown,
        segs as SegmentSpan[],
        u.source_sha256,
      );
      if (!resolved) continue;
      resolvedRaw.push({
        unit_id: u.unit_id,
        segment_ids: u.segment_ids,
        source: resolved.source,
        source_sha256: u.source_sha256,
        translation: u.translation!,
        translation_sha256: sha(u.translation!),
        leaves: resolved.leaves,
      });
    }
    if (!resolvedRaw.length) return emptyOutput("no-translation");

    const metadata = await this.options.metadata(input.literature_id, signal);
    const srcLang = resolveSourceLanguage(
      metadata.language,
      resolvedRaw.map((u) => u.source),
    );
    const units: PreparedAlignUnit[] = resolvedRaw.map((u) => ({
      ...u,
      sourceChunks: alignChunks(u.source, srcLang),
      translationChunks: alignChunks(u.translation, language),
    }));

    // Reuse: latest alignment file for this literature and language (spec 9.9).
    const done = new Map<string, readonly DocumentAlignmentPair[]>();
    let reusedCount = 0;
    if (!input.force) {
      const latestRow = await store.latestAlignment(
        input.literature_id,
        language,
        signal,
      );
      if (latestRow) {
        try {
          const oldAlignment = await store.loadAlignment(latestRow, signal);
          if (oldAlignment) {
            const oldByKey = new Map<string, DocumentAlignmentUnit>();
            for (const oldUnit of oldAlignment.units) {
              if (oldUnit.pairs !== null) {
                oldByKey.set(
                  `${oldUnit.source_sha256}:${oldUnit.translation_sha256}`,
                  oldUnit,
                );
              }
            }
            const sameDoc =
              oldAlignment.document_version_id === version.document_version_id;
            let oldDoc: {
              markdown: Uint8Array;
              segsById: Map<string, SegmentSpan>;
              translationByUnit: Map<
                string,
                DocumentTranslationFile["units"][number]
              >;
            } | null = null;
            if (!sameDoc && oldByKey.size > 0) {
              try {
                const oldTranslation = await store.load(latestRow, signal);
                const oldFixed = await docStorage.withVerifiedDocument(
                  oldAlignment.document_version_id,
                  async (_v, md, st) => ({ md, st }),
                  signal,
                );
                oldDoc = {
                  markdown: oldFixed.md,
                  segsById: new Map(
                    (oldFixed.st.segments as readonly SegmentSpan[]).map(
                      (s) => [s.segment_id, s],
                    ),
                  ),
                  translationByUnit: new Map(
                    oldTranslation.units.map((tu) => [tu.unit_id, tu]),
                  ),
                };
              } catch {
                signal?.throwIfAborted();
                oldDoc = null;
              }
            }
            for (const u of units) {
              const oldUnit = oldByKey.get(
                `${u.source_sha256}:${u.translation_sha256}`,
              );
              if (!oldUnit || oldUnit.pairs === null) continue;
              if (sameDoc) {
                // Verify all source ranges still sit inside this unit's leaf spans.
                const valid = oldUnit.pairs.every((p) =>
                  p.source.every(([a, b]) =>
                    u.leaves.some((l) => a >= l.mdStart && b <= l.mdEnd),
                  ),
                );
                if (valid) {
                  done.set(u.unit_id, oldUnit.pairs);
                  reusedCount++;
                }
              } else if (oldDoc) {
                const oldTr = oldDoc.translationByUnit.get(oldUnit.unit_id);
                const oldSegs = oldTr?.segment_ids.map((id) =>
                  oldDoc!.segsById.get(id),
                );
                if (oldTr && oldSegs && oldSegs.every((s) => s)) {
                  const oldResolved = unitLeafSpans(
                    oldDoc.markdown,
                    oldSegs as SegmentSpan[],
                    oldUnit.source_sha256,
                  );
                  if (oldResolved) {
                    const remapped = remapAlignmentPairs(
                      oldUnit.pairs,
                      oldResolved.leaves,
                      u.leaves,
                    );
                    if (remapped) {
                      done.set(u.unit_id, remapped);
                      reusedCount++;
                    }
                  }
                }
              }
            }
          }
        } catch {
          // An unreadable earlier alignment file is not reused; units are aligned again.
          signal?.throwIfAborted();
        }
      }
    }

    // Single-chunk units (1 source chunk and 1 translation chunk) skip the model (spec 9.9).
    let directCount = 0;
    const wanted: PreparedAlignUnit[] = [];
    for (const u of units) {
      if (done.has(u.unit_id)) continue;
      if (u.sourceChunks.length === 0 || u.translationChunks.length === 0) {
        done.set(u.unit_id, []);
        directCount++;
        continue;
      }
      if (u.sourceChunks.length === 1 && u.translationChunks.length === 1) {
        const srcRanges = projectSourceRange(
          [u.sourceChunks[0]!.start_utf8, u.sourceChunks[0]!.end_utf8],
          u.leaves,
        );
        const trRanges: DocumentAlignmentRange[] = [
          [
            u.translationChunks[0]!.start_utf8,
            u.translationChunks[0]!.end_utf8,
          ],
        ];
        done.set(
          u.unit_id,
          srcRanges.length
            ? [{ source: srcRanges, translation: trRanges }]
            : [],
        );
        directCount++;
        continue;
      }
      wanted.push(u);
    }

    const limits = this.options.limits ?? {
      code_points: TRANSLATION_BATCH_MAX_CODE_POINTS,
      units: TRANSLATION_BATCH_MAX_UNITS,
    };
    const batches: PreparedAlignUnit[][] = [];
    let batchSize = 0;
    for (const u of wanted) {
      const n = [...u.source].length + [...u.translation].length;
      const last = batches.at(-1);
      if (
        last &&
        last.length < limits.units &&
        batchSize + n <= limits.code_points
      ) {
        last.push(u);
        batchSize += n;
      } else {
        batches.push([u]);
        batchSize = n;
      }
    }

    const system = documentAlignmentSystem(language);
    let calls = 0;
    let inputTokens: number | null = 0;
    let outputTokens: number | null = 0;
    let modelUsed: string | null = null;
    let unavailable: unknown = null;
    const truncatedIds = new Set<string>();
    const pendingBackoff = new Map<string, number>();

    const addUsage = (usage: UnitTranslationUsage) => {
      calls += usage.calls;
      inputTokens =
        inputTokens === null || usage.input_tokens === null
          ? null
          : inputTokens + usage.input_tokens;
      outputTokens =
        outputTokens === null || usage.output_tokens === null
          ? null
          : outputTokens + usage.output_tokens;
    };

    const askGroup = async (
      group: readonly PreparedAlignUnit[],
    ): Promise<void> => {
      if (!group.length || unavailable !== null) return;
      let waitUntil = 0;
      for (const u of group) {
        const until = pendingBackoff.get(u.unit_id) ?? 0;
        if (until > waitUntil) waitUntil = until;
        pendingBackoff.delete(u.unit_id);
      }
      const remaining = waitUntil - Date.now();
      if (remaining > 0) await waitForTranslationRetry(remaining, signal);
      const short = new Map(group.map((u, i) => [`u${i + 1}`, u]));
      const body = {
        units: group.map((u, i) => ({
          id: `u${i + 1}`,
          original: formatChunks(u.sourceChunks),
          translation: formatChunks(u.translationChunks),
        })),
      };
      const user = JSON.stringify(body);
      let result;
      try {
        result = await this.options.translation.structured(
          {
            system,
            user,
            media_type: "application/json",
            schema: alignmentBatchSchema,
            input_sha256: createHash("sha256")
              .update(
                JSON.stringify([
                  DOCUMENT_ALIGNMENT_PROMPT_VERSION,
                  ALIGN_CHUNK_RULE,
                  language,
                  body,
                ]),
              )
              .digest("hex"),
          },
          signal,
        );
      } catch (error) {
        if (
          error instanceof TranslationError &&
          error.code === "translation-model-unavailable"
        ) {
          unavailable = error;
          return;
        }
        throw error;
      }
      addUsage(result.usage);
      modelUsed = result.model;
      if (result.kind === "truncated") {
        if (group.length === 1) {
          truncatedIds.add(group[0]!.unit_id);
          return;
        }
        const half = Math.ceil(group.length / 2);
        await askGroup(group.slice(0, half));
        await askGroup(group.slice(half));
        return;
      }
      if (result.kind !== "answer") {
        if (result.kind === "failed" && result.retryable_remote) {
          const until =
            Date.now() +
            remoteRetryDelayMs(result.retryable_remote.retry_after_ms);
          for (const u of group) pendingBackoff.set(u.unit_id, until);
        }
        return;
      }
      const rawUnits =
        result.value &&
        typeof result.value === "object" &&
        "units" in result.value &&
        Array.isArray((result.value as { units?: unknown }).units)
          ? ((result.value as { units: unknown[] }).units as {
              id?: unknown;
              pairs?: unknown;
            }[])
          : [];
      const answered = new Set<string>();
      for (const entry of rawUnits) {
        const unit =
          typeof entry?.id === "string" ? short.get(entry.id) : undefined;
        if (!unit || answered.has(unit.unit_id) || !Array.isArray(entry.pairs))
          continue;
        answered.add(unit.unit_id);
        const resolved = resolveUnitPairs(
          entry.pairs,
          unit.sourceChunks,
          unit.translationChunks,
          unit.leaves,
        );
        if (resolved.pairs.length > 0) {
          pendingBackoff.delete(unit.unit_id);
          done.set(unit.unit_id, resolved.pairs);
        }
      }
    };

    const runBatches = async (
      roundBatches: readonly PreparedAlignUnit[][],
    ): Promise<void> => {
      if (!roundBatches.length || unavailable !== null) return;
      let nextBatch = 0;
      const worker = async () => {
        while (nextBatch < roundBatches.length && unavailable === null) {
          const batch = roundBatches[nextBatch++]!;
          await askGroup(batch);
        }
      };
      await Promise.all(
        Array.from(
          {
            length: Math.max(
              1,
              Math.min(this.options.concurrency, roundBatches.length),
            ),
          },
          worker,
        ),
      );
    };
    await runBatches(batches);
    let totalBatches = batches.length;
    let repairRounds = 0;
    let repairedCount = 0;
    while (repairRounds < ALIGNMENT_REPAIR_MAX_ROUNDS && unavailable === null) {
      const missing = wanted.filter(
        (u) => !done.has(u.unit_id) && !truncatedIds.has(u.unit_id),
      );
      if (!missing.length) break;
      repairRounds++;
      const before = done.size;
      const repairBatches = missing
        .map((u) => [u])
        .sort(
          (a, b) =>
            (pendingBackoff.get(a[0]!.unit_id) ?? 0) -
            (pendingBackoff.get(b[0]!.unit_id) ?? 0),
        );
      totalBatches += repairBatches.length;
      await runBatches(repairBatches);
      repairedCount += done.size - before;
    }

    const outUnits: DocumentAlignmentUnit[] = [];
    let totalSourceChunks = 0;
    let totalTranslationChunks = 0;
    let matchedSourceChunks = 0;
    let matchedTranslationChunks = 0;
    let alignedCount = 0;
    for (const u of units) {
      totalSourceChunks += u.sourceChunks.length;
      totalTranslationChunks += u.translationChunks.length;
      const pairs = done.get(u.unit_id) ?? null;
      if (pairs !== null) {
        alignedCount++;
        const matched = countMatchedChunks(
          pairs,
          u.sourceChunks,
          u.translationChunks,
          u.leaves,
        );
        matchedSourceChunks += matched.source;
        matchedTranslationChunks += matched.translation;
      }
      outUnits.push({
        unit_id: u.unit_id,
        source_sha256: u.source_sha256,
        translation_sha256: u.translation_sha256,
        pairs,
      });
    }
    const unalignedCount = units.length - alignedCount;
    const state: DocumentAlignmentState =
      unalignedCount === 0 ? "complete" : "partial";

    let alignmentSha256: string | null = null;
    if (alignedCount > 0) {
      const file: DocumentAlignmentFile = {
        schema_version: 1,
        literature_id: input.literature_id,
        asset_id: input.asset_id,
        document_version_id: version.document_version_id,
        annotation_id: annotation.annotation_id,
        content_version,
        target_language: language,
        translation_sha256: translationRow.sha256,
        chunk_rule: ALIGN_CHUNK_RULE,
        prompt_version: DOCUMENT_ALIGNMENT_PROMPT_VERSION,
        model: modelUsed,
        units: outUnits,
      };
      const published = await store.publishAlignment(file, state, signal);
      alignmentSha256 = published.alignment_sha256;
    }

    const output: Record<string, unknown> = {
      document_version_id: version.document_version_id,
      annotation_id: annotation.annotation_id,
      content_version,
      target_language: language,
      alignment: {
        status: state,
        units: units.length,
        aligned: alignedCount,
        unaligned: unalignedCount,
        reused: reusedCount,
        direct: directCount,
        requested: wanted.length,
        batches: totalBatches,
        truncated: truncatedIds.size,
        repair_rounds: repairRounds,
        repaired: repairedCount,
        source_chunks: totalSourceChunks,
        translation_chunks: totalTranslationChunks,
        matched_source_chunks: matchedSourceChunks,
        matched_translation_chunks: matchedTranslationChunks,
        sha256: alignmentSha256,
      },
      usage: {
        calls,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        usage_complete: inputTokens !== null && outputTokens !== null,
      },
      stats: {
        pages: text.bundle.page_count,
        units: units.length,
        aligned: alignedCount,
        unaligned: unalignedCount,
        reused: reusedCount,
        direct_units: directCount,
        requested_units: wanted.length,
        batches: totalBatches,
        truncated_units: truncatedIds.size,
        repair_rounds: repairRounds,
        repaired_units: repairedCount,
        source_chunks: totalSourceChunks,
        translation_chunks: totalTranslationChunks,
        matched_source_chunks: matchedSourceChunks,
        matched_translation_chunks: matchedTranslationChunks,
        status: state,
      },
    };
    if (unavailable !== null) {
      throw new AlignmentStepError("alignment-unavailable", output, {
        cause: unavailable,
      });
    }
    if (unalignedCount > 0) {
      throw new AlignmentStepError("alignment-incomplete", output);
    }
    return output;
  }
}
