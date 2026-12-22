import { createHash } from "node:crypto";
import type {
  ArtifactRef,
  DocumentRef,
  StructureAnnotation,
  UnifiedSearchPassageHit,
} from "@sciretriever/contracts";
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
import { readableText } from "./readable-text.js";

export interface PassageSources {
  readonly files: Pick<FileStore, "withVerified" | "withFileRanges">;
  readonly annotations: Pick<SqliteAnnotationStorage, "current">;
  readonly translations: Pick<DocumentTranslationStore, "lookup" | "load">;
}
interface PassageDocument {
  readonly version: DocumentRef;
  readonly markdownPath: string;
  readonly sectionTitles: ReadonlyMap<string, string | null>;
}

const SNIPPET_LENGTH = 300;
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

/** Annotations exist only for structures whose units are their segments. */
function inReferences(annotation: StructureAnnotation | null, unit: number) {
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

/** The stretch of `text` holding the most of the query, matched as the index matches. */
function snippet(
  text: string,
  phrases: readonly (readonly string[])[],
): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  if (clean.length <= SNIPPET_LENGTH) return clean;
  const lead = Math.floor(SNIPPET_LENGTH * 0.3);
  const found: { readonly at: number; readonly phrase: number }[] = [];
  const words = [...clean.matchAll(WORD)].map(({ 0: word, index: at }) => ({
    at,
    end: at + word.length,
    term: ftsIndexText(word),
  }));
  const follows = (i: number) =>
    !clean.slice(words[i - 1]!.end, words[i]!.at).trim();
  for (const [i, { at }] of words.entries())
    for (const [phrase, terms] of phrases.entries())
      if (
        terms.every(
          (term, k) =>
            words[i + k]?.term === term && (k === 0 || follows(i + k)),
        )
      )
        found.push({ at, phrase });
  let hit = 0;
  let most = 0;
  for (const [i, { at }] of found.entries()) {
    const held = new Set<number>();
    for (let j = i; found[j] && found[j]!.at < at + SNIPPET_LENGTH - lead; j++)
      held.add(found[j]!.phrase);
    if (held.size > most) [hit, most] = [at, held.size];
  }
  let start = Math.max(0, Math.min(hit - lead, clean.length - SNIPPET_LENGTH));
  let end = Math.min(clean.length, start + SNIPPET_LENGTH);
  // Never cut a surrogate pair.
  if (/[\uDC00-\uDFFF]/u.test(clean.charAt(start))) start--;
  if (/[\uDC00-\uDFFF]/u.test(clean.charAt(end))) end--;
  return `${start ? "…" : ""}${clean.slice(start, end).trim()}${end < clean.length ? "…" : ""}`;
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
    private readonly phrases: readonly (readonly string[])[],
    private readonly signal?: AbortSignal,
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
    const loading = (async () => {
      const found = await this.catalog.documentVersion(id);
      if (!found) throw new Error("passage document missing");
      const { version } = found;
      const structure = await this.sources.files.withVerified(
        found.structure_artifact_path,
        version.structure,
        collect,
        this.options(version.structure),
      );
      const { sections } = JSON.parse(decoder.decode(structure)) as {
        sections: { section_id: string; title: string | null }[];
      };
      return {
        version,
        markdownPath: found.markdown_artifact_path,
        sectionTitles: new Map(sections.map((s) => [s.section_id, s.title])),
      };
    })();
    this.documents.set(id, loading);
    return loading;
  }
  /** Null when nothing but markup is there; rejects when it cannot be read. */
  async read({
    unit_sha256,
    translation_sha256,
    ...hit
  }: LocatedPassage): Promise<UnifiedSearchPassageHit | null> {
    const document = await this.document(hit.document_version_id);
    if (document.version.representation_sha256 !== hit.representation_sha256)
      throw new Error("passage document changed");
    const text = readableText(
      translation_sha256
        ? await this.translation(document, hit, translation_sha256)
        : await this.original(document, hit, unit_sha256),
    );
    if (!text.trim()) return null;
    const title = document.sectionTitles.get(hit.section_id ?? "");
    return {
      ...hit,
      snippet: snippet(text, this.phrases),
      section_title: title ? readableText(title) : null,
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
