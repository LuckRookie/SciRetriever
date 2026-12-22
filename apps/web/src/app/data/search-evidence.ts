import {
  SEARCH_EVIDENCE_MAX_PAPERS,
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
import { useCallback, useMemo, useState } from "react";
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
/**
 * The papers to read with one that is drawn: those around it that are not
 * `done` either. The rows on screen all ask after every read, so one that is
 * done itself costs no look at the others.
 */
export function readWith(
  id: string,
  rows: ReadonlyMap<string, string>,
  done: (paper: string) => boolean,
): readonly string[] {
  if (done(id)) return [];
  const missing = [...rows.keys()].filter(
    (paper) => rows.get(paper) === rows.get(id) && !done(paper),
  );
  const from =
    Math.floor(missing.indexOf(id) / SEARCH_EVIDENCE_MAX_PAPERS) *
    SEARCH_EVIDENCE_MAX_PAPERS;
  return missing.slice(from, from + SEARCH_EVIDENCE_MAX_PAPERS);
}
/**
 * The evidence of the rows, by paper, and `drawn`, by which a row says that it
 * is on screen: only then is it read, together with the papers listed around
 * it that were not read since the materials changed either. What was known of
 * a paper stands until the answer is there; `drawn` is another function when
 * the rows have to say it again. Other words or rows that leave cancel what is
 * under way; a read that fails says nothing (page specs “行下的证据”).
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
  const drawn = useCallback(
    (id: string) => {
      const words = rows.get(id);
      if (!words) return;
      const now = queries.getQueryData(known(words).queryKey),
        key = (paper: string) => `${revision} ${paper} ${words}`;
      const ids = readWith(
        id,
        rows,
        (paper) =>
          asked.has(key(paper)) || now?.get(paper)?.revision === revision,
      );
      if (!ids.length) return;
      const read = { revision, words, ids };
      setAsked(
        new Map([
          ...[...asked].filter(([, { revision: of }]) => of === revision),
          ...ids.map((paper) => [key(paper), read] as const),
        ]),
      );
    },
    [queries, revision, rows, asked],
  );
  useQueries({
    queries: [...new Set(asked.values())]
      .filter(({ words, ids }) => ids.some((id) => rows.get(id) === words))
      .map((read) => readQuery(api, queries, read)),
  });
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
