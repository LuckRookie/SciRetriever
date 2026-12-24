import {
  searchesFullText,
  type AcquirePdfSelector,
} from "@sciretriever/contracts";
import type {
  LibraryPageQuery,
  PassageOnlyPaper,
} from "../literature/query.js";
import type { FileStore } from "../storage/files/store.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import { SqliteAnnotationStorage } from "../storage/structure-annotations.js";
import {
  fewAtATime,
  inReferences,
  type PassageSources,
} from "./unified-search-passages.js";

type Judged = NonNullable<LibraryPageQuery["judged"]>;
interface Answer {
  readonly unjudged?: readonly PassageOnlyPaper[];
  readonly ranking_id?: string;
}

/**
 * Asks storage again until no paper is left to judge. The index cannot tell
 * which papers match only in their reference list, so storage names the ones
 * it is about to show or take and waits. An annotation that is missing or
 * unreadable moves nothing.
 */
async function judge<T extends Answer>(
  annotations: PassageSources["annotations"],
  read: (judged: Judged) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const referencesOf = async ({ passages }: PassageOnlyPaper) => {
    const found: (typeof passages)[number][] = [];
    for (const version of new Set(passages.map((p) => p.document_version_id))) {
      const annotation = await annotations.current(version).catch(() => null);
      found.push(
        ...passages.filter(
          (p) =>
            p.document_version_id === version &&
            inReferences(annotation, p.unit_ordinal),
        ),
      );
    }
    return found;
  };
  let judged: Judged = { ranking_id: null, papers: [] };
  for (;;) {
    const answer = await read(judged);
    if (!answer.unjudged) return answer;
    const papers = await fewAtATime(answer.unjudged, async (paper) => {
      const in_references = await referencesOf(paper);
      return {
        literature_id: paper.literature_id,
        references_only: in_references.length === paper.passages.length,
        in_references,
      };
    });
    judged = {
      ranking_id: answer.ranking_id ?? null,
      papers: [...judged.papers, ...papers],
    };
    signal?.throwIfAborted();
  }
}

/**
 * The catalog, except that a library search which reads full text puts the
 * papers it matches only in their references last. Lists and the selections
 * that take the first few papers of a list share that order.
 */
export function inListOrder(
  database: SqliteWorker,
  files: FileStore | undefined,
): SqliteWorker {
  if (!files) return database;
  const annotations = new SqliteAnnotationStorage(database, files);
  const judging =
    <R extends { readonly judged?: Judged | undefined }, T extends Answer>(
      read: (request: R, signal?: AbortSignal) => Promise<T>,
      needed: (request: R) => boolean,
    ) =>
    (request: R, signal?: AbortSignal) =>
      needed(request)
        ? judge(
            annotations,
            (judged) => read.call(database, { ...request, judged }, signal),
            signal,
          )
        : read.call(database, request, signal);
  const takesFirst = ({ selector }: { selector: AcquirePdfSelector }) =>
    selector.kind === "query" &&
    selector.limit !== null &&
    selector.sort === "relevance" &&
    searchesFullText(selector.query);
  const reads: Partial<SqliteWorker> = {
    librarySearchPage: judging(
      database.librarySearchPage,
      (request: LibraryPageQuery) =>
        !!request.rankingKey && searchesFullText(request.query),
    ),
    acquirePdfSelection: judging(database.acquirePdfSelection, takesFirst),
    parseDocumentSelection: judging(
      database.parseDocumentSelection,
      takesFirst,
    ),
    draftBackfillCandidates: judging(
      database.draftBackfillCandidates,
      takesFirst,
    ),
  };
  return new Proxy(database, {
    get(target, key) {
      if (Object.hasOwn(reads, key)) return reads[key as keyof SqliteWorker];
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function"
        ? (value as () => unknown).bind(target)
        : value;
    },
  });
}
