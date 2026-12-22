import {
  globalLibraryCountScope,
  type LibraryQuery,
} from "@sciretriever/contracts";

export interface LibraryMemberPosition {
  readonly workset_at: string | null;
  readonly literature_id: string;
}
export interface LibraryHitWindow {
  readonly oldest_rowid: string;
  readonly newest_rowid: string;
  readonly limit: number;
  readonly scan_incomplete?: true;
}
export interface LibraryMemberWindow {
  readonly side: "members";
  readonly newest: LibraryMemberPosition;
  readonly oldest: LibraryMemberPosition;
  readonly limit: number;
  readonly scan_incomplete?: true;
}
export type LibrarySearchWindow = LibraryHitWindow | LibraryMemberWindow;
/** A hit continuation is its exclusive rowid. Member continuations carry a workset key. */
export type LibraryWindowStart = string | LibraryMemberPosition;

export function libraryWorksetTimeSort(query: LibraryQuery) {
  if (query.deleted) return "deleted-desc";
  if (query.recently_opened) return "opened-desc";
  if (
    query.folder ||
    query.intake_batch_ids.length ||
    query.discovery_run_ids.length
  )
    return "added-desc";
  if (query.collection_scope === "collected") return "collected-desc";
  return undefined;
}

export function isWorksetTimeSort(query: LibraryQuery, sort: string): boolean {
  const timeSort = libraryWorksetTimeSort(query);
  if (!timeSort) return false;
  return (
    sort === timeSort ||
    (timeSort === "collected-desc" && sort === "added-desc")
  );
}

/** Whether a library page request depends on paged/collection/count state projections. */
export function needsLibraryPagingState(request: {
  readonly query: LibraryQuery;
  readonly sort: string;
  readonly after: { readonly total?: unknown } | null;
}): boolean {
  const { query, sort } = request;
  return (
    sort === "collected-desc" ||
    Boolean(query.folder) ||
    query.intake_batch_ids.length > 0 ||
    query.discovery_run_ids.length > 0 ||
    query.collection_scope === "collected" ||
    query.collection_scope === "candidates" ||
    (!request.after?.total && globalLibraryCountScope(query) !== null)
  );
}

export function compareLibraryMemberPositions(
  a: LibraryMemberPosition,
  b: LibraryMemberPosition,
) {
  if (a.workset_at !== b.workset_at) {
    if (a.workset_at === null) return 1;
    if (b.workset_at === null) return -1;
    return a.workset_at > b.workset_at ? -1 : 1;
  }
  return a.literature_id < b.literature_id
    ? -1
    : a.literature_id > b.literature_id
      ? 1
      : 0;
}
