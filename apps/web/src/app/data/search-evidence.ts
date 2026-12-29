import {
  parseSearchEvidencePassagesRequest,
  parseSearchEvidenceRequest,
  type SearchEvidenceItem,
  type SearchEvidencePassagesRequest,
  type SearchEvidencePassagesResponse,
} from "@sciretriever/contracts";
import {
  queryOptions,
  skipToken,
  useQueries,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApiClient } from "./api.js";
import { queryKeys, useApi } from "./query.js";
import { listField, record, stringField, type JsonRecord } from "./wire.js";

/** Why a paper was found, and by which words: rows can outlast a search. */
export interface PaperEvidence extends SearchEvidenceItem {
  readonly words: string;
  /** The change of the materials it was read after. */
  readonly revision: number;
}

/**
 * Whether an excerpt can be shown: its ranges are cut out of the text on
 * screen, so they must lie in it, in order. One that cannot is left out
 * alone; what else was read stands.
 */
function sound(excerpt: unknown): boolean {
  try {
    const value = record(excerpt, "excerpt"),
      { length } = stringField(value, "snippet");
    let at = 0;
    for (const range of listField(value, "matches")) {
      if (!Array.isArray(range)) return false;
      const [start, end] = range as unknown[];
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        Number(start) < at ||
        Number(end) <= Number(start) ||
        Number(end) > length
      )
        return false;
      at = Number(end);
    }
    return true;
  } catch {
    return false;
  }
}
/** A part of the evidence without its best excerpt when that is not sound. */
function soundPart(value: unknown): JsonRecord | null {
  if (value === null) return null;
  const part = record(value, "search evidence");
  return sound(part.best) ? part : { ...part, best: null };
}

/** Why each of these papers was found. */
async function readEvidence(
  api: ApiClient,
  { words, ids, revision }: Read,
  signal: AbortSignal,
): Promise<readonly (readonly [string, PaperEvidence])[]> {
  const request = parseSearchEvidenceRequest({
    query: words,
    literature_ids: ids,
  });
  const { result } = await api.query("search-evidence", request, signal);
  return listField(record(result, "search evidence"), "items").map((value) => {
    const item = record(value, "search evidence");
    const evidence = {
      ...item,
      passages: soundPart(item.passages),
      results: soundPart(item.results),
      abstract: sound(item.abstract) ? item.abstract : null,
      words,
      revision,
    } as unknown as PaperEvidence;
    return [stringField(item, "literature_id"), evidence] as const;
  });
}
/** The next passages of one paper that match, in reading order. */
export async function readPassages(
  api: ApiClient,
  request: SearchEvidencePassagesRequest,
  signal: AbortSignal,
): Promise<SearchEvidencePassagesResponse> {
  const { result } = await api.query(
    "search-evidence-passages",
    parseSearchEvidencePassagesRequest(request),
    signal,
  );
  const page = record(result, "search passages");
  return {
    ...page,
    items: listField(page, "items").filter(sound),
    abstract: sound(page.abstract) ? page.abstract : null,
  } as unknown as SearchEvidencePassagesResponse;
}

type Rows = readonly {
  readonly literature: { readonly literature_id: string };
}[];
/** Papers asked about together, by which words and after which change. */
interface Read {
  readonly revision: number;
  readonly words: string;
  readonly ids: readonly string[];
}
/** All that is known of the papers found by some words; the reads write it. */
const known = (words: string) =>
  queryOptions<ReadonlyMap<string, PaperEvidence>>({
    queryKey: [...queryKeys.evidence, "known", words],
    queryFn: skipToken,
  });
/** Made out here: a cached query keeps what its function can see. */
const readQuery = (api: ApiClient, queries: QueryClient, read: Read) => ({
  queryKey: [...queryKeys.evidence, "read", read],
  queryFn: async ({ signal }: { signal: AbortSignal }) => {
    const items = await readEvidence(api, read, signal);
    queries.setQueryData(
      known(read.words).queryKey,
      (before) => new Map([...(before ?? []), ...items]),
    );
    return null;
  },
  // Once for each change; the next one asks anew.
  staleTime: "static" as const,
});
/** Rows in sight that are read together: each few lines come as they are read. */
const IN_SIGHT = 5;
const IN_SIGHT_READS = 2;
/** The rest of the fifty around them follows while nothing else is read. */
const AROUND = 50;
const REST = 15;
/**
 * The papers to read next: those in sight first, in the order of the list,
 * then those listed around them. None while enough is `underWay`, and none
 * that are `done`.
 */
export function readNext(
  rows: ReadonlyMap<string, string>,
  inSight: { has(paper: string): boolean },
  done: (paper: string) => boolean,
  underWay: number,
): readonly string[] {
  if (underWay >= IN_SIGHT_READS) return [];
  const papers = [...rows.keys()];
  const together = (from: readonly string[], most: number) => {
    const missing = from.filter((paper) => !done(paper)),
      words = missing.length ? rows.get(missing[0]!) : undefined;
    return missing.filter((paper) => rows.get(paper) === words).slice(0, most);
  };
  const next = together(
    papers.filter((paper) => inSight.has(paper)),
    IN_SIGHT,
  );
  if (next.length || underWay) return next;
  const places = new Set(
    papers.flatMap((paper, i) =>
      inSight.has(paper) ? Math.floor(i / AROUND) : [],
    ),
  );
  return together(
    papers.filter((_, i) => places.has(Math.floor(i / AROUND))),
    REST,
  );
}
/**
 * The evidence of the rows, by paper, and `drawn`, by which a row says that it
 * is on screen, until the function it gets back is called. Rows in sight are
 * read first, a few at a time, then those around them, all but what was read
 * since the materials changed. What was known of a paper stands until the
 * answer is there. Other words or rows that leave cancel what is under way; a
 * read that fails says nothing (page specs “行下的证据”).
 */
export function useSearchEvidence(
  items: Rows,
  /** What they were found by: still the search before while its rows stand. */
  words: string | null,
  library: Rows | undefined,
  libraryWords: string | null,
) {
  const api = useApi(),
    queries = useQueryClient();
  const { data: revision = 0 } = useQuery<number>({
    queryKey: queryKeys.evidenceRevision,
    queryFn: skipToken,
  });
  const rows = useMemo(() => {
    const by = (rows: Rows, words: string | null) =>
      words
        ? rows.map((item) => [item.literature.literature_id, words] as const)
        : [];
    return new Map([...by(library ?? [], libraryWords), ...by(items, words)]);
  }, [items, words, library, libraryWords]);
  const [asked, setAsked] = useState<ReadonlyMap<string, Read>>(new Map());
  const underWay = useQueries({
    queries: [...new Set(asked.values())]
      .filter(({ words, ids }) => ids.some((id) => rows.get(id) === words))
      .map((read) => readQuery(api, queries, read)),
    combine: (reads) => reads.filter((read) => read.isFetching).length,
  });
  /** How many places show each paper: its row, the right column. */
  const inSight = useRef(new Map<string, number>());
  const asking = useRef({ next: () => {}, soon: false });
  // Rows come into sight many at a time while the list is scrolled: the page
  // is drawn again only when there is something to read.
  const drawn = useCallback((id: string) => {
    const by = (change: number) => {
      const count = (inSight.current.get(id) ?? 0) + change;
      if (count) inSight.current.set(id, count);
      else inSight.current.delete(id);
    };
    by(1);
    const { current } = asking;
    if (!current.soon) {
      current.soon = true;
      queueMicrotask(() => {
        current.soon = false;
        current.next();
      });
    }
    return () => by(-1);
  }, []);
  useEffect(() => {
    let latest = asked,
      reads = underWay;
    const { current } = asking;
    const key = (paper: string) => `${revision} ${paper} ${rows.get(paper)}`;
    const next = () => {
      const ids = readNext(
        rows,
        inSight.current,
        (paper) =>
          latest.has(key(paper)) ||
          queries.getQueryData(known(rows.get(paper)!).queryKey)?.get(paper)
            ?.revision === revision,
        reads,
      );
      if (!ids.length) return;
      reads++;
      const read = { revision, words: rows.get(ids[0]!)!, ids };
      latest = new Map([
        ...[...latest].filter(([, { revision: of }]) => of === revision),
        ...ids.map((paper) => [key(paper), read] as const),
      ]);
      setAsked(latest);
    };
    current.next = next;
    next();
    return () => {
      current.next = () => {};
    };
  }, [queries, revision, rows, asked, underWay]);
  const tables = useQueries({
    queries: [...new Set(rows.values())].map(known),
    combine: (results) => results.map(({ data }) => data),
  });
  // While one list is still that of the search before, a paper may be known by
  // both words: a row shows what it was itself found by.
  const evidence = useMemo(() => {
    const all = tables.flatMap((table) => [...(table ?? [])]);
    return new Map(all.filter(([id, item]) => rows.get(id) === item.words));
  }, [tables, rows]);
  return { evidence, drawn };
}
