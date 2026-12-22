import { createHash } from "node:crypto";
import {
  parseLiteratureId,
  parseUtcTimestamp,
  searchesFullText,
  type LibraryQuery,
} from "@sciretriever/contracts";
import {
  compareLibraryMemberPositions,
  libraryWorksetTimeSort,
  type LibraryHitWindow,
  type LibraryMemberPosition,
  type LibraryPageStart,
  type LibraryPageWindow,
  type LibraryRouteStarts,
  type LibrarySearchWindow,
} from "./library-workset-order.js";

export class LiteratureQueryError extends Error {
  readonly code = "literature-query";
  constructor() {
    super("literature query failed");
  }
}
export function fail(): never {
  throw new LiteratureQueryError();
}
export function compareText(a: string, b: string): number {
  const left = Array.from(a, (c) => c.codePointAt(0)!);
  const right = Array.from(b, (c) => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(left.length, right.length); i++)
    if (left[i] !== right[i]) return left[i]! < right[i]! ? -1 : 1;
  return left.length - right.length;
}
export const unique = (values: readonly string[]) =>
  [...new Set(values)].sort(compareText);
function floatJson(value: number): string {
  if (!Number.isFinite(value)) fail();
  if (Object.is(value, -0)) return "-0.0";
  if (value !== 0 && (Math.abs(value) < 0.0001 || Math.abs(value) >= 1e16))
    return value
      .toExponential()
      .replace(
        /e([+-])(\d+)$/u,
        (_all, sign: string, exponent: string) =>
          `e${sign}${exponent.padStart(2, "0")}`,
      );
  return Number.isInteger(value) ? `${value}.0` : String(value);
}
/** Python query cursors have their own JSON contract, including finite bm25 float spelling. */
export function canonical(value: unknown, key = ""): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail();
    return key === "bm25" ? floatJson(value) : JSON.stringify(value);
  }
  if (typeof value === "string" || typeof value === "boolean" || value === null)
    return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((item) => canonical(item)).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => compareText(a, b))
      .map(([name, item]) => `${JSON.stringify(name)}:${canonical(item, name)}`)
      .join(",")}}`;
  return fail();
}
export const digest = (value: unknown) =>
  createHash("sha256").update(canonical(value)).digest("hex");
export function object(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join() !== [...keys].sort().join()
  )
    fail();
  return value as Record<string, unknown>;
}

function validRowid(id: unknown): id is string {
  return (
    typeof id === "string" &&
    /^(?:0|-?[1-9]\d{0,18})$/u.test(id) &&
    BigInt.asIntN(64, BigInt(id)) === BigInt(id)
  );
}
function parseMemberPosition(value: unknown): LibraryMemberPosition {
  const { workset_at, literature_id } = object(value, [
    "workset_at",
    "literature_id",
  ]);
  return {
    workset_at: workset_at === null ? null : parseUtcTimestamp(workset_at),
    literature_id: parseLiteratureId(literature_id),
  };
}

/** The named fields of a window, and what every window has. */
function windowFields(value: unknown, keys: readonly string[]) {
  const incomplete = Object.hasOwn(value ?? {}, "scan_incomplete");
  const { limit, scan_incomplete, ...fields } = object(value, [
    ...keys,
    "limit",
    ...(incomplete ? ["scan_incomplete"] : []),
  ]);
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    (incomplete && scan_incomplete !== true)
  )
    return fail();
  return {
    fields,
    size: {
      limit,
      ...(incomplete ? { scan_incomplete: true as const } : {}),
    },
  };
}

export function parseHitWindow(value: unknown): LibraryHitWindow {
  const { fields, size } = windowFields(value, [
    "oldest_rowid",
    "newest_rowid",
  ]);
  const { oldest_rowid, newest_rowid } = fields;
  if (
    !validRowid(oldest_rowid) ||
    !validRowid(newest_rowid) ||
    BigInt(oldest_rowid) > BigInt(newest_rowid)
  )
    return fail();
  return { oldest_rowid, newest_rowid, ...size };
}

export function parseLibrarySearchWindow(value: unknown): LibrarySearchWindow {
  if (!Object.hasOwn(value ?? {}, "side")) return parseHitWindow(value);
  const { fields, size } = windowFields(value, ["side", "newest", "oldest"]);
  const newest = parseMemberPosition(fields.newest);
  const oldest = parseMemberPosition(fields.oldest);
  if (
    fields.side !== "members" ||
    compareLibraryMemberPositions(newest, oldest) > 0
  )
    fail();
  return { side: "members", newest, oldest, ...size };
}

function parseRouteStarts(value: unknown): LibraryRouteStarts {
  const { passage_index, ...places } = object(value, Object.keys(value ?? {}));
  if (passage_index !== undefined && typeof passage_index !== "string") fail();
  const starts = Object.entries(places).map(([at, start]) => [
    at,
    start === null || validRowid(start) ? start : parseMemberPosition(start),
  ]);
  return {
    ...(Object.fromEntries(starts) as LibraryRouteStarts),
    ...(passage_index === undefined ? {} : { passage_index }),
  };
}

/** The window of a page: of its one index, or of the places it searches. */
export function parseLibraryPageWindow(value: unknown): LibraryPageWindow {
  if ((value as { side?: unknown } | null)?.side !== "routes")
    return parseLibrarySearchWindow(value);
  const { next } = object(value, ["side", "next", "scan_incomplete"]);
  return {
    side: "routes",
    next: parseRouteStarts(next),
    scan_incomplete: true,
  };
}

function memberScopeFingerprint(query: LibraryQuery) {
  if (query.deleted) return digest({ deleted: true });
  if (query.recently_opened) return digest({ recently_opened: true });
  if (query.folder) return digest(query.folder);
  if (query.intake_batch_ids.length)
    return digest({ intake_batch_ids: unique(query.intake_batch_ids) });
  if (query.discovery_run_ids.length)
    return digest({ discovery_run_ids: unique(query.discovery_run_ids) });
  if (query.collection_scope === "collected")
    return digest({ collection_scope: "collected" });
  return fail();
}

/** Names the text and the workset it was given for, and where to go on. */
function encodeWindowCursor(
  query: LibraryQuery,
  ftsQuery: string,
  start: LibraryPageStart,
) {
  const fts_fingerprint = digest(ftsQuery);
  const scoped = libraryWorksetTimeSort(query) !== undefined;
  const scope_fingerprint = scoped ? memberScopeFingerprint(query) : null;
  const [version, place] =
    typeof start === "object" && "routes" in start
      ? [4, { scope_fingerprint, match_in: query.match_in, ...start }]
      : scoped
        ? [
            3,
            {
              scope_fingerprint,
              side: typeof start === "string" ? "hits" : "members",
              after: start,
            },
          ]
        : [2, { before_rowid: validRowid(start) ? start : fail() }];
  const core = {
    kind: "library-search-window",
    payload: { fts_fingerprint, ...place },
    version,
  };
  return Buffer.from(canonical({ checksum: digest(core), ...core })).toString(
    "base64url",
  );
}

/** What a page says of its window when earlier entries are left. */
export const nextWindow = (
  query: LibraryQuery,
  ftsQuery: string,
  window: LibraryPageWindow,
) => ({
  ...("limit" in window
    ? {
        scan_side: "side" in window ? window.side : ("hits" as const),
        scan_limit: window.limit,
      }
    : {}),
  next_window_cursor: encodeWindowCursor(
    query,
    ftsQuery,
    "next" in window
      ? { routes: window.next }
      : "side" in window
        ? window.oldest
        : window.oldest_rowid,
  ),
});

export function decodeWindowCursor(
  cursor: string,
  query: LibraryQuery,
  ftsQuery: string | null,
): LibraryPageStart {
  if (!ftsQuery) return fail();
  try {
    const { payload } = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    ) as { payload: Record<string, unknown> };
    const after = payload.after ?? payload.before_rowid;
    const start = searchesFullText(query)
      ? { routes: parseRouteStarts(payload.routes) }
      : validRowid(after)
        ? after
        : parseMemberPosition(after);
    // Written for this very search, it comes out the same.
    return encodeWindowCursor(query, ftsQuery, start) === cursor
      ? start
      : fail();
  } catch {
    return fail();
  }
}
