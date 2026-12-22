import {
  SEARCH_EVIDENCE_MAX_PAPERS,
  parseSearchEvidencePassagesRequest,
  parseSearchEvidenceRequest,
  type SearchEvidenceItem,
  type SearchEvidencePassagesRequest,
  type SearchEvidencePassagesResponse,
} from "@sciretriever/contracts";
import { useQueries } from "@tanstack/react-query";
import { useRef } from "react";
import type { ApiClient } from "./api.js";
import { queryKeys, useApi } from "./query.js";
import { listField, record, stringField, type JsonRecord } from "./wire.js";

/** Why a paper was found, and by which words: rows can outlast a search. */
export interface PaperEvidence extends SearchEvidenceItem {
  readonly words: string;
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
  words: string,
  ids: readonly string[],
  signal: AbortSignal,
): Promise<readonly PaperEvidence[]> {
  const request = parseSearchEvidenceRequest({
    query: words,
    literature_ids: ids,
  });
  const { result } = await api.query("search-evidence", request, signal);
  return listField(record(result, "search evidence"), "items").map((value) => {
    const item = record(value, "search evidence");
    stringField(item, "literature_id");
    return {
      ...item,
      passages: soundPart(item.passages),
      results: soundPart(item.results),
      abstract: sound(item.abstract) ? item.abstract : null,
      words,
    } as unknown as PaperEvidence;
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
  } as unknown as SearchEvidencePassagesResponse;
}

type Rows = readonly {
  readonly literature: { readonly literature_id: string };
}[];
/** Papers asked about together, and by which words. */
interface Read {
  readonly words: string;
  readonly ids: readonly string[];
}
/**
 * What to ask so that every row has its evidence. A read stays as it was
 * asked while one of its papers is listed: rows that leave or move ask for
 * nothing, and only papers not asked about yet make a new read.
 */
function planReads(
  asked: readonly Read[],
  rows: ReadonlyMap<string, string>,
): readonly Read[] {
  const missing = new Map(rows);
  const kept = asked.filter(({ words, ids }) => {
    const listed = ids.filter((id) => rows.get(id) === words);
    for (const id of listed) missing.delete(id);
    return listed.length > 0;
  });
  const fresh = [...new Set(missing.values())].flatMap((words) => {
    const ids = [...missing.keys()].filter((id) => missing.get(id) === words);
    return Array.from(
      { length: Math.ceil(ids.length / SEARCH_EVIDENCE_MAX_PAPERS) },
      (_, i) => ({
        words,
        ids: ids.slice(
          i * SEARCH_EVIDENCE_MAX_PAPERS,
          (i + 1) * SEARCH_EVIDENCE_MAX_PAPERS,
        ),
      }),
    );
  });
  return fresh.length || kept.length < asked.length
    ? [...kept, ...fresh]
    : asked;
}
/**
 * The evidence of the listed rows, by paper. Other words or rows that leave
 * cancel what is under way; a read that fails leaves its rows without
 * evidence and says nothing (page specs “行下的证据”). Read again with the
 * materials (`invalidateMaterials`), it stands until the answer is there.
 */
export function useSearchEvidence(
  words: string | null,
  lists: readonly {
    readonly pages: readonly { readonly items: Rows }[];
    /** The rows are still those of the search before. */
    readonly former: boolean;
  }[],
): ReadonlyMap<string, PaperEvidence> {
  const api = useApi();
  // The words each list's rows were found by: rows kept on screen while the
  // next search is read keep the evidence they had.
  const found = useRef<(string | null)[]>([]),
    asked = useRef<readonly Read[]>([]);
  const rows = new Map<string, string>();
  for (const [i, { pages, former }] of lists.entries()) {
    if (!former) found.current[i] = words;
    const by = found.current[i];
    if (by && words)
      for (const { literature } of pages.flatMap((page) => page.items))
        rows.set(literature.literature_id, by);
  }
  asked.current = planReads(asked.current, rows);
  return useQueries({
    queries: asked.current.map((read) => evidenceQuery(api, read)),
    combine: byPaper,
  });
}
const evidenceQuery = (api: ApiClient, { words, ids }: Read) => ({
  queryKey: [...queryKeys.evidence, words, ids],
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    readEvidence(api, words, ids, signal),
  staleTime: Infinity,
});
const byPaper = (
  results: readonly { readonly data: readonly PaperEvidence[] | undefined }[],
) =>
  new Map(
    results.flatMap(({ data }) =>
      (data ?? []).map((item) => [item.literature_id, item] as const),
    ),
  );
