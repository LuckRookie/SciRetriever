import { createHash } from "node:crypto";
import {
  parseSearchEvidencePassagesRequest,
  parseSearchEvidenceRequest,
  type SearchEvidenceItem,
  type SearchEvidencePassage,
  type SearchEvidencePassageCounts,
  type SearchEvidencePassagesRequest,
  type SearchEvidencePassagesResponse,
  type SearchEvidenceResponse,
  type UnifiedSearchGap,
} from "@sciretriever/contracts";
import { ftsMatchQuery } from "../literature/query.js";
import {
  queryWords,
  wordMatches,
  type QueryWord,
} from "../literature/query-words.js";
import type { PdfTextReader } from "../proofread/pdf-text.js";
import type {
  PageMatch,
  PaperMatches,
  PassageMatch,
  ResultMatch,
  SearchEvidenceMatches,
} from "../storage/sqlite/search-evidence.js";
import type { LocatedPassage } from "../storage/sqlite/unified-search-hydrate.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import { PdfPageReader } from "./pdf-pages.js";
import { type OpenSearches, UnifiedSearchError } from "./model.js";
import {
  fewAtATime,
  inReferences,
  PassageReader,
  readableExcerpt,
  Recent,
  type PassageDocument,
  type PassageSources,
} from "./unified-search-passages.js";

/** One read of the catalog takes these papers and lets other reads in. */
const PAPERS_AT_A_TIME = 5;
/** Documents kept: 50 papers of a primary PDF and four supplementary ones. */
const RECENT_DOCUMENTS = 250;
/** Tried in order when the best one turns out to hold nothing but markup. */
const BEST_CANDIDATES = 3;

/** A passage of a parsed text, or a page of a PDF without one. */
type TextMatch = PassageMatch | PageMatch;
/** A paper's matches; `best` puts the most telling first. */
interface SortedPassages {
  readonly counts: SearchEvidencePassageCounts;
  readonly body: readonly TextMatch[];
  readonly references: readonly TextMatch[];
  readonly best: readonly TextMatch[];
}
/** What is quoted, and the SHA-256 of the text it stands in. */
interface Quoted {
  readonly passage: SearchEvidencePassage | null;
  readonly sha256: string;
}

const matchKey = (match: TextMatch) =>
  "stable_key" in match
    ? match.stable_key
    : `${match.asset_id}\0${match.page}\0${match.references}`;
const passageKey = (hit: LocatedPassage) =>
  `${hit.document_version_id}\0${hit.unit_ordinal}`;
const resultEvidence = (
  { text, ...result }: ResultMatch,
  words: readonly QueryWord[],
) => ({
  ...readableExcerpt(text, words),
  ...result,
});

function abstractEvidence(
  abstract: string | null,
  words: readonly QueryWord[],
) {
  if (!abstract) return null;
  const quoted = readableExcerpt(abstract, words);
  return quoted.matches.length ? quoted : null;
}

/** Names the list a cursor belongs to; the last passage seen follows. */
const cursorPrefix = (r: SearchEvidencePassagesRequest) =>
  `${createHash("sha256")
    .update(JSON.stringify([ftsMatchQuery(r.query), r.literature_id, r.group]))
    .digest("hex")}\0`;
/** How many of `matches` stand before the cursor. */
function cursorOffset(
  request: SearchEvidencePassagesRequest,
  matches: readonly TextMatch[],
): number {
  if (request.cursor === null) return 0;
  const cursor = Buffer.from(request.cursor, "base64url").toString("utf8");
  const prefix = cursorPrefix(request);
  const at = matches.findIndex((match) => prefix + matchKey(match) === cursor);
  // Also when the text it stood in was replaced: a new first page is needed.
  if (at < 0) throw new UnifiedSearchError("unified-search-cursor-invalid");
  return at + 1;
}

/**
 * Why given papers were found: the passages and results a query matches in
 * them. What it costs depends on those papers, never on the library.
 */
export class SearchEvidenceService {
  // Versions and annotations never change, and a page is asked for again when
  // the query is refined or one of its papers is selected.
  private readonly documents = new Recent<PassageDocument>(RECENT_DOCUMENTS);
  private readonly references = new Recent<ReadonlySet<number>>(
    RECENT_DOCUMENTS,
  );
  private readonly pages: PdfPageReader;
  /** All matching passages of one paper. */
  readonly passages = {
    search: (
      value: unknown,
      signal?: AbortSignal,
    ): Promise<SearchEvidencePassagesResponse> =>
      this.searches.run(() => this.passagesOf(value, signal), signal),
  };

  constructor(
    private readonly repository: Pick<
      SqliteWorker,
      "documentVersion" | "searchEvidence" | "unifiedSearchHydrate"
    >,
    private readonly sources: PassageSources,
    pdfs: Pick<PdfTextReader, "read">,
    private readonly searches: OpenSearches,
  ) {
    this.pages = new PdfPageReader(pdfs);
  }

  /** The best evidence of each paper on one page of results. */
  search(
    value: unknown,
    signal?: AbortSignal,
  ): Promise<SearchEvidenceResponse> {
    return this.searches.run(async () => {
      const { query, literature_ids } = parseSearchEvidenceRequest(value);
      const words = queryWords(query);
      const found = await this.page(words, words, literature_ids, signal);
      return { items: found.items, gaps: found.gaps };
    }, signal);
  }
  /**
   * The same of papers that hold only some of the `words`: a passage or a
   * result has to hold all of `held`, an abstract any of the words. Also tells
   * the SHA-256 of the best passage's text, by paper.
   */
  searchPartly(
    words: readonly QueryWord[],
    held: readonly QueryWord[],
    ids: readonly string[],
    signal?: AbortSignal,
  ): ReturnType<SearchEvidenceService["page"]> {
    return this.searches.run(() => this.page(words, held, ids, signal), signal);
  }

  /** A few papers at a time: a cancelled search stops between them. */
  private async match(
    words: readonly QueryWord[],
    ids: readonly string[],
    results: boolean,
    signal?: AbortSignal,
  ): Promise<SearchEvidenceMatches> {
    const parts: SearchEvidenceMatches[] = [];
    for (let i = 0; i < ids.length; i += PAPERS_AT_A_TIME)
      parts.push(
        await this.repository.searchEvidence(
          {
            literature_ids: ids.slice(i, i + PAPERS_AT_A_TIME),
            ftsQuery: wordMatches(words).join(" AND "),
            words,
            resultTokens: results ? wordMatches(words, true) : null,
          },
          signal,
        ),
      );
    const gaps = new Map(
      parts.flatMap((part) => part.gaps).map((gap) => [gap.code, gap]),
    );
    return {
      papers: parts.flatMap((part) => part.papers),
      passages_available: parts.every((part) => part.passages_available),
      gaps: [...gaps.values()],
    };
  }

  /** The units of a document that are its reference list. */
  private async referenceUnits(id: string): Promise<ReadonlySet<number>> {
    const { annotations } = this.sources;
    const { current } = await annotations.state(id);
    if (!current) return new Set();
    return this.references.get(current.annotation_id, async () => {
      const annotation = await annotations.byId(current.annotation_id);
      const units = annotation?.segment_roles.keys() ?? [];
      return new Set(
        [...units].filter((unit) => inReferences(annotation, unit)),
      );
    });
  }

  /** References come second. */
  private async sort(
    { passages, pages, passages_truncated: truncated }: PaperMatches,
    reader: PassageReader,
  ): Promise<SortedPassages> {
    const body: TextMatch[] = [];
    const references: TextMatch[] = [];
    // A page has no parts of its own to tell a paragraph from a caption.
    const paragraphs = new Set<TextMatch>(pages);
    const add = (supplementary: boolean) => {
      for (const page of pages)
        if (page.supplementary === supplementary)
          (page.references ? references : body).push(page);
    };
    add(false);
    for (const id of new Set(passages.map((p) => p.document_version_id))) {
      const [segments, inList] = await Promise.all([
        reader.segments(id),
        this.referenceUnits(id),
      ]);
      for (const match of passages) {
        if (match.document_version_id !== id) continue;
        if (segments.get(match.unit_start_utf8)?.paragraph)
          paragraphs.add(match);
        if (inList.has(match.unit_ordinal))
          references.push({ ...match, in_references: true });
        else body.push(match);
      }
    }
    add(true);
    const rank = (match: TextMatch) => Number(paragraphs.has(match));
    return {
      counts: {
        total: body.length + references.length,
        references: references.length,
        truncated,
      },
      body,
      references,
      // The sort is stable: of equals, the first in the paper.
      best: [...(body.length ? body : references)]
        .sort(
          (a, b) =>
            rank(b) - rank(a) || b.held - a.held || b.relevance - a.relevance,
        )
        .slice(0, BEST_CANDIDATES),
    };
  }

  /** Begins with those that are pages of PDFs: they take the longest. */
  private loadPages(matches: readonly (TextMatch | undefined)[]): void {
    this.pages.load(matches.flatMap((m) => (!m || "stable_key" in m ? [] : m)));
  }

  /** Quotes any of these matches; null where nothing but markup stands. */
  private async quoting(
    matches: readonly TextMatch[],
    reader: PassageReader,
    words: readonly QueryWord[],
    signal?: AbortSignal,
  ): Promise<(match: TextMatch) => Promise<Quoted>> {
    const refs = matches.filter((match) => "stable_key" in match);
    const hits = refs.length
      ? await this.repository.unifiedSearchHydrate({ refs, terms: [] }, signal)
      : [];
    const located = new Map(
      hits
        .filter((hit) => hit.kind === "passage")
        .map((hit) => [passageKey(hit), hit]),
    );
    return async (match) => {
      if (!("stable_key" in match)) return this.pages.quote(match, words);
      const hit = located.get(match.stable_key);
      // Gone since it was matched: the index has just been refreshed.
      if (!hit) throw new Error("passage missing");
      return { passage: await reader.evidence(hit), sha256: hit.unit_sha256 };
    };
  }

  private reader(
    words: readonly QueryWord[],
    signal?: AbortSignal,
  ): PassageReader {
    return new PassageReader(
      this.repository,
      this.sources,
      words,
      signal,
      this.documents,
    );
  }

  private async page(
    words: readonly QueryWord[],
    held: readonly QueryWord[],
    literature_ids: readonly string[],
    signal?: AbortSignal,
  ): Promise<
    SearchEvidenceResponse & { readonly texts: ReadonlyMap<string, string> }
  > {
    const texts = new Map<string, string>();
    const found = await this.match(held, literature_ids, true, signal);
    const reader = this.reader(held, signal);
    const gaps: UnifiedSearchGap[] = [...found.gaps];
    const gap = (code: string, literature_id: string) =>
      gaps.push({ code, literature_id });
    const there = new Set(found.papers.map((paper) => paper.literature_id));
    for (const id of literature_ids)
      if (!there.has(id)) gap("literature-not-found", id);
    const sorted = await fewAtATime(found.papers, (paper) =>
      signal?.aborted
        ? Promise.resolve(null)
        : this.sort(paper, reader).catch(() => null),
    );
    this.loadPages(sorted.map((passages) => passages?.best[0]));
    const quote = await this.quoting(
      sorted.flatMap((passages) => passages?.best ?? []),
      reader,
      held,
      signal,
    );
    const items = await fewAtATime(
      found.papers.map((paper, i) => ({ paper, passages: sorted[i]! })),
      async ({ paper, passages }): Promise<SearchEvidenceItem> => {
        const { literature_id, results } = paper;
        let best: SearchEvidencePassage | null = null;
        try {
          for (const match of passages?.best ?? []) {
            const quoted = await quote(match);
            best = quoted.passage;
            texts.set(literature_id, quoted.sha256);
            if (best) break;
          }
          if (!passages) throw new Error("passages unreadable");
        } catch {
          gap("passage-source-unavailable", literature_id);
        }
        return {
          literature_id,
          passages:
            passages && (found.passages_available || passages.counts.total)
              ? { ...passages.counts, best }
              : null,
          results: results && {
            ...results,
            best: results.best && resultEvidence(results.best, held),
          },
          abstract: abstractEvidence(paper.abstract, words),
        };
      },
    );
    return { items, gaps, texts };
  }

  private async passagesOf(
    value: unknown,
    signal?: AbortSignal,
  ): Promise<SearchEvidencePassagesResponse> {
    const request = parseSearchEvidencePassagesRequest(value);
    const { query, literature_id, group, limit } = request;
    const words = queryWords(query);
    const found = await this.match(words, [literature_id], false, signal);
    const gaps: UnifiedSearchGap[] = [...found.gaps];
    const paper = found.papers[0];
    const abstract = paper?.abstract
      ? readableExcerpt(paper.abstract, words, Infinity)
      : null;
    const none = {
      ...{ literature_id, abstract },
      ...{ items: [], next_cursor: null, counts: null },
    };
    if (!paper) gaps.push({ code: "literature-not-found", literature_id });
    if (!paper || !(found.passages_available || paper.pages.length))
      return { ...none, gaps };
    const unreadable = { code: "passage-source-unavailable", literature_id };
    const reader = this.reader(words, signal);
    const passages = await this.sort(paper, reader).catch(() => null);
    if (!passages) return { ...none, gaps: [...gaps, unreadable] };
    const start = cursorOffset(request, passages[group]);
    const shown = passages[group].slice(start, start + limit);
    this.loadPages(shown);
    const quote = await this.quoting(shown, reader, words, signal);
    const read = await fewAtATime(shown, (match) =>
      quote(match).then(
        ({ passage }) => passage,
        () => undefined,
      ),
    );
    if (read.includes(undefined)) gaps.push(unreadable);
    return {
      literature_id,
      abstract,
      counts: passages.counts,
      items: read.filter((item) => !!item),
      gaps,
      next_cursor:
        start + shown.length < passages[group].length
          ? Buffer.from(
              cursorPrefix(request) + matchKey(shown.at(-1)!),
            ).toString("base64url")
          : null,
    };
  }
}
