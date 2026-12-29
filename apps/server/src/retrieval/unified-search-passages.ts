import { createHash } from "node:crypto";
import {
  EXCERPT_FORMULA,
  SEARCH_FORMULA_PLACEHOLDER,
  type ArtifactRef,
  type DocumentRef,
  type DocumentStructureV2,
  type SearchEvidenceTextPassage,
  type SearchExcerpt,
  type StructureAnnotation,
  type UnifiedSearchPassageHit,
} from "@sciretriever/contracts";
import {
  densest,
  EXCERPT_LEAD,
  EXCERPT_LENGTH,
  withoutDiacritics,
  type PhraseHit,
} from "../literature/phrase-match.js";
import type { QueryWord } from "../literature/query-words.js";
import { ftsIndexText } from "../literature/unicode-casefold.js";
import type { FileStore } from "../storage/files/store.js";
import type { LocatedPassage } from "../storage/sqlite/unified-search-hydrate.js";
import type {
  RankedUnifiedRef,
  UnifiedSearchPlanResult,
} from "../storage/sqlite/unified-search-engine.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import type { SqliteAnnotationStorage } from "../storage/structure-annotations.js";
import type { DocumentTranslationStore } from "../translation/document.js";
import { plainText, readableText } from "./readable-text.js";

export interface PassageSources {
  readonly files: Pick<FileStore, "withVerified" | "withFileRanges">;
  readonly annotations: Pick<
    SqliteAnnotationStorage,
    "current" | "state" | "byId"
  >;
  readonly translations: Pick<DocumentTranslationStore, "lookup" | "load">;
}
export interface PassageDocument {
  readonly version: DocumentRef;
  readonly markdownPath: string;
  readonly sectionTitles: ReadonlyMap<string, string | null>;
  /** The segment an index unit begins with, by its first byte. */
  readonly segments: ReadonlyMap<number, PassageSegment>;
}
/** What the document structure says about one passage. */
interface PassageSegment {
  /** Running text, not a heading, a caption, a table or anything set with a figure. */
  readonly paragraph: boolean;
  /** One-based; null when the structure keeps no pages. */
  readonly page: number | null;
}

/** Words as the index splits them: each CJK character is one. */
const WORD =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]\p{M}*|[\p{L}\p{N}](?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}\p{M}])*/gu;
const CONCURRENT_PAPERS = 8;
const REFERENCE_ROLES: ReadonlySet<string> = new Set([
  "references",
  "si-references",
]);
const decoder = new TextDecoder("utf-8", { fatal: true });

async function collect(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const part of chunks) parts.push(part);
  return Buffer.concat(parts);
}

/** Runs `work` on a few items at a time; results keep the items' order. */
export async function fewAtATime<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENT_PAPERS }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await work(items[i]!);
      }
    }),
  );
  return results;
}

/** The last things read; one that could not be read is not kept. */
export class Recent<T> {
  private readonly entries = new Map<string, Promise<T>>();
  constructor(private readonly size: number) {}
  has(key: string): boolean {
    return this.entries.has(key);
  }
  get(key: string, load: () => Promise<T>): Promise<T> {
    const value = this.entries.get(key) ?? load();
    this.entries.delete(key);
    this.entries.set(key, value);
    if (this.entries.size > this.size)
      this.entries.delete(this.entries.keys().next().value!);
    value.catch(() => {
      if (this.entries.get(key) === value) this.entries.delete(key);
    });
    return value;
  }
}

/** Annotations exist only for structures whose units are their segments. */
export function inReferences(
  annotation: StructureAnnotation | null,
  unit: number,
) {
  const segment = annotation?.segment_roles[unit];
  return (
    !!segment &&
    (REFERENCE_ROLES.has(segment.role) ||
      annotation!.references.some((r) =>
        r.segment_ids.includes(segment.segment_id),
      ))
  );
}

/**
 * The ranking behind a cursor. A paper keeps the ranks its relevance gave it;
 * the first page that shows one of them reads the paper's annotation and
 * deals the ranks out again, body text before references. That order is kept,
 * so later pages neither repeat nor skip a hit when the annotation changes or
 * cannot be read.
 */
export class PassageRanking {
  private readonly refs: RankedUnifiedRef[];
  private readonly spare: readonly RankedUnifiedRef[];
  private readonly papers = new Map<string, Promise<void>>();
  constructor(
    plan: Pick<UnifiedSearchPlanResult, "ranked" | "spare_passages">,
  ) {
    this.refs = [...plan.ranked];
    this.spare = plan.spare_passages;
  }

  async page(
    start: number,
    count: number,
    annotations: PassageSources["annotations"],
  ): Promise<readonly RankedUnifiedRef[]> {
    const papers = new Set<string>();
    for (const ref of this.refs.slice(start, start + count))
      if (ref.kind === "passage") papers.add(ref.literature_id!);
    await fewAtATime([...papers], (id) => {
      const settled = this.papers.get(id) ?? this.settle(id, annotations);
      this.papers.set(id, settled);
      return settled;
    });
    return this.refs.slice(start, start + count);
  }
  /** Not cancelled with a request: another one may be waiting for the order. */
  private async settle(
    id: string,
    annotations: PassageSources["annotations"],
  ): Promise<void> {
    const ofPaper = (ref: RankedUnifiedRef) =>
      ref.kind === "passage" && ref.literature_id === id;
    const candidates = [...this.refs, ...this.spare].filter(ofPaper);
    const read = new Map<string, StructureAnnotation | null>();
    for (const { document_version_id: version } of candidates)
      if (!read.has(version!))
        read.set(
          version!,
          await annotations.current(version!).catch(() => null),
        );
    const body: RankedUnifiedRef[] = [];
    const references: RankedUnifiedRef[] = [];
    for (const ref of candidates)
      if (inReferences(read.get(ref.document_version_id!)!, ref.unit_ordinal!))
        references.push({ ...ref, in_references: true });
      else body.push(ref);
    const order = [...body, ...references].values();
    for (const [slot, ref] of this.refs.entries())
      if (ofPaper(ref)) this.refs[slot] = order.next().value!;
  }
}

type Range = readonly [number, number];

/** Where the words of a query stand in `text`, matched as the index matches. */
function wordRanges(
  text: string,
  query: readonly QueryWord[],
): (PhraseHit & { readonly end: number })[] {
  const wanted = query.flatMap((word, phrase) =>
    word.map((terms, i) => ({
      phrase,
      terms: terms.map(withoutDiacritics),
      // Only what is typed as CJK has its characters next to each other.
      apart: i > 0,
    })),
  );
  const words = [...text.matchAll(WORD)].map(({ 0: word, index: at }) => ({
    at,
    end: at + word.length,
    term: withoutDiacritics(ftsIndexText(word)),
  }));
  const follows = (i: number) =>
    !text.slice(words[i - 1]!.end, words[i]!.at).trim();
  const found: (PhraseHit & { readonly end: number })[] = [];
  for (const [i, { at }] of words.entries())
    for (const { phrase, terms, apart } of wanted)
      if (
        terms.every(
          (term, k) =>
            words[i + k]?.term === term && (k === 0 || apart || follows(i + k)),
        )
      )
        found.push({ at, phrase, end: words[i + terms.length - 1]!.end });
  return found;
}

/**
 * The stretch of `text`, which is one line, that holds the most of the query,
 * and where the matches stand in it. A formula is kept or left out whole, and
 * one with a match in it is marked whole, because a part cannot be displayed.
 * A sign stands for one too long for an excerpt.
 */
function excerpt(
  text: string,
  found: readonly (PhraseHit & { readonly end: number })[],
  limit: number,
): SearchExcerpt {
  const formulas = [...text.matchAll(EXCERPT_FORMULA)]
    .filter(({ 0: written }) => written.startsWith("$"))
    .map(({ 0: written, index }): Range => [index, index + written.length])
    // Between two amounts there is text, however long.
    .filter(
      ([from, to]) =>
        to - from <= limit || /[_^\\{}]/u.test(text.slice(from, to)),
    );
  const long = formulas.find(([from, to]) => to - from > limit);
  if (long) {
    const [from, to] = long;
    const sign = SEARCH_FORMULA_PLACEHOLDER;
    const moved = (at: number, inside: number) =>
      at <= from ? at : at < to ? inside : at - to + from + sign.length;
    return excerpt(
      text.slice(0, from) + sign + text.slice(to),
      found.map((match) => ({
        ...match,
        at: moved(match.at, from),
        end: moved(match.end, from + sign.length),
      })),
      limit,
    );
  }
  const around = (at: number) =>
    formulas.find(([from, to]) => from < at && at < to);
  const hit = found[densest(found).first]?.at ?? 0;
  const held = around(hit);
  let start = 0;
  let end = text.length;
  if (end > limit) {
    start = Math.max(0, Math.min(hit - EXCERPT_LEAD, end - limit));
    if (held) start = Math.max(held[1] - limit, Math.min(start, held[0]));
    start = around(start)?.[1] ?? start;
    // Never cut a surrogate pair.
    if (/[\uDC00-\uDFFF]/u.test(text.charAt(start))) start++;
    end = Math.min(end, start + limit);
    if (/[\uDC00-\uDFFF]/u.test(text.charAt(end))) end--;
    end = around(end)?.[0] ?? end;
    while (text[start] === " ") start++;
    while (text[end - 1] === " ") end--;
  }
  const lead = start ? "…" : "";
  const shift = lead.length - start;
  const matches: [number, number][] = [];
  for (const match of found) {
    const from = (around(match.at)?.[0] ?? match.at) + shift;
    const to = (around(match.end)?.[1] ?? match.end) + shift;
    if (from < lead.length || to > end + shift) continue;
    const last = matches.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else matches.push([from, to]);
  }
  return {
    snippet: `${lead}${text.slice(start, end)}${end < text.length ? "…" : ""}`,
    matches,
  };
}

/** The same for Markdown that is to be read as a page shows it; up to a limit
 * of Infinity, which quotes it whole. */
export function readableExcerpt(
  source: string,
  query: readonly QueryWord[],
  limit = EXCERPT_LENGTH,
): SearchExcerpt {
  const { text, source: written, place } = plainText(source);
  // A mark parts two words, as it does in the index, so they are found first.
  const found = wordRanges(written, query)
    .map((hit) => ({ ...hit, at: place[hit.at]!, end: place[hit.end]! }))
    .filter(({ at, end }) => at < end);
  return excerpt(text, found, limit);
}

/**
 * Original text for the passage hits of one search. Only the unit's own bytes
 * are read, checked against the hash the index holds for them. The structure
 * file is read once per document for section titles as printed; the index
 * keeps them folded.
 */
export class PassageReader {
  private readonly documents = new Map<string, Promise<PassageDocument>>();
  private readonly translated = new Map<
    string,
    Promise<ReadonlyMap<number, string | null>>
  >();
  constructor(
    private readonly catalog: Pick<SqliteWorker, "documentVersion">,
    private readonly sources: PassageSources,
    private readonly query: readonly QueryWord[],
    private readonly signal?: AbortSignal,
    private readonly recent?: Recent<PassageDocument>,
  ) {}

  private options(artifact: ArtifactRef) {
    return {
      maxBytes: artifact.byte_size,
      ...(this.signal ? { signal: this.signal } : {}),
    };
  }
  private document(id: string): Promise<PassageDocument> {
    const known = this.documents.get(id);
    if (known) return known;
    const load = async () => {
      const found = await this.catalog.documentVersion(id);
      if (!found) throw new Error("passage document missing");
      const { version } = found;
      const structure = await this.sources.files.withVerified(
        found.structure_artifact_path,
        version.structure,
        collect,
        // Not cancelled with a request: another one may be waiting for it.
        { maxBytes: version.structure.byte_size },
      );
      const { sections, segments, layout } = JSON.parse(
        decoder.decode(structure),
      ) as Pick<DocumentStructureV2, "sections" | "layout"> & {
        // Version 1 has neither pages nor a layout.
        segments: Pick<
          DocumentStructureV2["segments"][number],
          "segment_id" | "kind" | "start_utf8"
        >[];
      };
      const inFigure = new Set(
        layout?.figure_groups.flatMap((group) =>
          [...group.objects, ...group.captions, ...(group.notes ?? [])].map(
            (part) => part.segment_id,
          ),
        ),
      );
      return {
        version,
        markdownPath: found.markdown_artifact_path,
        sectionTitles: new Map(sections.map((s) => [s.section_id, s.title])),
        segments: new Map(
          segments.map((s) => [
            s.start_utf8,
            {
              paragraph:
                (s.kind === "text" || s.kind === "list") &&
                !inFigure.has(s.segment_id),
              page: "page" in s ? Number(s.page) + 1 : null,
            },
          ]),
        ),
      };
    };
    const loading = this.recent?.get(id, load) ?? load();
    this.documents.set(id, loading);
    return loading;
  }
  async segments(id: string): Promise<PassageDocument["segments"]> {
    return (await this.document(id)).segments;
  }
  /** Null when nothing but markup is there; rejects when it cannot be read. */
  async read({
    unit_sha256,
    translation_sha256,
    ...hit
  }: LocatedPassage): Promise<UnifiedSearchPassageHit | null> {
    const found = await this.evidence({
      ...hit,
      unit_sha256,
      translation_sha256,
    });
    return (
      found && {
        ...hit,
        snippet: found.snippet,
        section_title: found.section_title,
      }
    );
  }
  /** The same, with where the matches are and the page. */
  async evidence(
    hit: LocatedPassage,
  ): Promise<SearchEvidenceTextPassage | null> {
    const document = await this.document(hit.document_version_id);
    if (document.version.representation_sha256 !== hit.representation_sha256)
      throw new Error("passage document changed");
    const quoted = readableExcerpt(
      hit.translation_sha256
        ? await this.translation(document, hit, hit.translation_sha256)
        : await this.original(document, hit, hit.unit_sha256),
      this.query,
    );
    if (!quoted.snippet) return null;
    const title = document.sectionTitles.get(hit.section_id ?? "");
    return {
      ...quoted,
      document_version_id: hit.document_version_id,
      representation_sha256: hit.representation_sha256,
      asset_id: hit.asset_id,
      unit_start_utf8: hit.unit_start_utf8,
      unit_end_utf8: hit.unit_end_utf8,
      section_id: hit.section_id,
      section_title: title ? readableText(title) : null,
      page: document.segments.get(hit.unit_start_utf8)?.page ?? null,
      text_level: hit.text_level,
      ...(hit.in_references ? { in_references: true as const } : {}),
      ...(hit.matched ? { matched: hit.matched } : {}),
      ...(hit.language ? { language: hit.language } : {}),
    };
  }
  private async original(
    { version, markdownPath }: PassageDocument,
    { unit_start_utf8: start, unit_end_utf8: end }: UnifiedSearchPassageHit,
    sha256: string,
  ): Promise<string> {
    const bytes = await this.sources.files.withFileRanges(
      markdownPath,
      version.markdown,
      (read) => collect(read(start, end - start)),
      this.options(version.markdown),
    );
    if (createHash("sha256").update(bytes).digest("hex") !== sha256)
      throw new Error("passage text changed");
    return decoder.decode(bytes);
  }
  private async translation(
    { version }: PassageDocument,
    hit: UnifiedSearchPassageHit,
    sha256: string,
  ): Promise<string> {
    const { annotations, translations } = this.sources;
    let loading = this.translated.get(sha256);
    if (!loading) {
      loading = (async () => {
        const annotation = await annotations.current(
          version.document_version_id,
          this.signal,
        );
        const { row } = await translations.lookup(
          version,
          annotation?.annotation_id ?? null,
          this.signal,
          hit.language,
        );
        if (row?.sha256 !== sha256) throw new Error("translation changed");
        const { units } = await translations.load(row, this.signal);
        // A translated unit is named by its first segment.
        const text = new Map(units.map((u) => [u.unit_id, u.translation]));
        return new Map(
          annotation!.segment_roles.map((s, unit) => [
            unit,
            text.get(s.segment_id) ?? null,
          ]),
        );
      })();
      this.translated.set(sha256, loading);
    }
    const text = (await loading).get(hit.unit_ordinal);
    if (!text) throw new Error("translated passage missing");
    return text;
  }
}
