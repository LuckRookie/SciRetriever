import { expect, expectTypeOf, it } from "vitest";
import {
  globalLibraryCountScope,
  parseFullTextCounts,
  parseLibraryCounts,
  parseLibraryExactCount,
  parseLibraryExactCountRequest,
  parseLibraryFacets,
  parseLibraryFacetsRequest,
  parseLibrarySearchTotal,
  parseLibrarySearchRequest,
  resolveQueryMaterialLevels,
  type LibrarySearchPage,
} from "../src/index.js";

const counts = {
  total: 2,
  recently_opened: 0,
  unavailable_pdf: 1,
  with_primary_pdf: 0,
  full_text: { total: 1, obtained: 1, missing: 0, exhausted: 0 },
  statuses: {
    UNREVIEWED: 2,
    ASSET_READY: 0,
    ARCHIVING: 0,
    ARCHIVE_FAILED: 0,
    READY: 0,
    EXCLUDED: 0,
  },
};

it("keeps an unfinished text scan separate from count and relevance limits", () => {
  expectTypeOf<LibrarySearchPage["scan_incomplete"]>().toEqualTypeOf<
    true | undefined
  >();
  expectTypeOf<LibrarySearchPage["scan_side"]>().toEqualTypeOf<
    "hits" | "members" | undefined
  >();
  const page: LibrarySearchPage = {
    total_count: 0,
    scan_incomplete: true,
    scan_side: "members",
    scan_limit: 20_000,
    relevance_limit: 1_000,
    next_window_cursor: "earlier",
    items: [],
    next_cursor: null,
  };
  expect(
    parseLibrarySearchTotal({
      total_count: page.total_count,
      scan_incomplete: page.scan_incomplete,
    }),
  ).toEqual({ total_count: 0, scan_incomplete: true });
  expect(() =>
    parseLibrarySearchTotal({ total_count: 0, scan_incomplete: false }),
  ).toThrow();
  expect(() =>
    parseLibrarySearchTotal({
      total_count: 0,
      count_truncated: true,
      scan_incomplete: true,
    }),
  ).toThrow();
  expect(
    parseLibraryCounts({ ...counts, scan_incomplete: true }).scan_incomplete,
  ).toBe(true);
  const query = { text: "ranked" };
  expect(
    parseLibrarySearchRequest({ query, window_cursor: "earlier" })
      .window_cursor,
  ).toBe("earlier");
  expect(
    parseLibraryFacetsRequest({ query, limit: 10, window_cursor: "earlier" })
      .window_cursor,
  ).toBe("earlier");
  for (const invalid of [
    { query, window_cursor: " not a cursor " },
    { query, window_cursor: "earlier", cursor: "page" },
    { query: {}, window_cursor: "earlier" },
  ])
    expect(() => parseLibrarySearchRequest(invalid)).toThrow();
});

it("exposes the number of scored workset matches only on a search page", () => {
  expectTypeOf<LibrarySearchPage["relevance_scored_count"]>().toEqualTypeOf<
    number | undefined
  >();
  const page: LibrarySearchPage = {
    total_count: 1,
    relevance_scored_count: 0,
    items: [],
    next_cursor: null,
  };
  expect(() =>
    parseLibrarySearchTotal({
      total_count: page.total_count,
      relevance_scored_count: page.relevance_scored_count,
    }),
  ).toThrow();
});

it("parses exact version counts and paper counts without equating their units", () => {
  // The matching preprint can lack PDF while its sibling outside the scope has one.
  expect(parseLibraryCounts(counts)).toEqual(counts);
  for (const bad of [
    { ...counts, extra: 0 },
    { ...counts, with_primary_pdf: -1 },
    { ...counts, with_primary_pdf: 0.5 },
    { ...counts, with_primary_pdf: 3 },
    {
      ...counts,
      full_text: { total: 3, obtained: 3, missing: 0, exhausted: 0 },
    },
    { ...counts, full_text: { ...counts.full_text, total: 2 } },
    { ...counts, full_text: { ...counts.full_text, exhausted: 1 } },
    { ...counts, full_text: { ...counts.full_text, unknown: 1 } },
    { ...counts, recently_opened: 3 },
    { ...counts, unavailable_pdf: 3 },
    { ...counts, statuses: { ...counts.statuses, READY: 1 } },
  ])
    expect(() => parseLibraryCounts(bad)).toThrow();
  const { full_text, ...missingFullText } = counts;
  const { with_primary_pdf, ...missingPrimary } = counts;
  void full_text;
  void with_primary_pdf;
  expect(() => parseLibraryCounts(missingFullText)).toThrow();
  expect(() => parseLibraryCounts(missingPrimary)).toThrow();
});
it("accepts material counts only beside a truncated total, each limited on its own", () => {
  const limited = {
    ...counts,
    total: 10_000,
    unavailable_pdf: 0,
    full_text: { total: 0, obtained: 0, missing: 0, exhausted: 0 },
    statuses: { ...counts.statuses, UNREVIEWED: 10_000 },
    count_truncated: true,
  };
  const material_counts = {
    READY: { count: 0 },
    ASSET_READY: { count: 12 },
    metadata: { count: 10_000, truncated: true },
    ARCHIVING: { count: 0 },
    ARCHIVE_FAILED: { count: 0 },
    unavailable: { count: 3 },
    EXCLUDED: { count: 0 },
  };
  expect(
    parseLibraryCounts({ ...limited, material_counts }).material_counts,
  ).toEqual(material_counts);
  expect(parseLibraryCounts(limited).material_counts).toBeUndefined();
  for (const bad of [
    { ...counts, material_counts },
    { ...limited, material_counts: { ...material_counts, READY: undefined } },
    {
      ...limited,
      material_counts: { ...material_counts, other: { count: 0 } },
    },
    {
      ...limited,
      material_counts: { ...material_counts, READY: { count: 10_001 } },
    },
    {
      ...limited,
      material_counts: {
        ...material_counts,
        READY: { count: 9, truncated: true },
      },
    },
    {
      ...limited,
      material_counts: {
        ...material_counts,
        READY: { count: 0, truncated: false },
      },
    },
  ])
    expect(() => parseLibraryCounts(bad)).toThrow();
});
it("checks FullTextCounts relations, exact keys and bounded integers", () => {
  expect(
    parseFullTextCounts({ total: 0, obtained: 0, missing: 0, exhausted: 0 }),
  ).toEqual({ total: 0, obtained: 0, missing: 0, exhausted: 0 });
  for (const bad of [
    { total: 1, obtained: 0, missing: 0, exhausted: 0 },
    { total: 1, obtained: 1, missing: 0, exhausted: 1 },
    { total: 1, obtained: -1, missing: 2, exhausted: 0 },
    {
      total: Number.MAX_SAFE_INTEGER + 1,
      obtained: 0,
      missing: 0,
      exhausted: 0,
    },
  ])
    expect(() => parseFullTextCounts(bad)).toThrow();
});
it("validates the truncation boundary, facet coverage, collection totals and exact snapshots", () => {
  for (const total_count of [9999, 10_000, 10_001]) {
    expect(parseLibrarySearchTotal({ total_count })).toEqual({ total_count });
    const truncated = { total_count, count_truncated: true };
    if (total_count === 10_000)
      expect(parseLibrarySearchTotal(truncated)).toEqual(truncated);
    else expect(() => parseLibrarySearchTotal(truncated)).toThrow();
  }
  const collection_counts = { collected: 1, discovered_only: 1 };
  expect(
    parseLibraryCounts({ ...counts, collection_counts }).collection_counts,
  ).toEqual(collection_counts);
  expect(() =>
    parseLibraryCounts({
      ...counts,
      collection_counts: { collected: 2, discovered_only: 1 },
    }),
  ).toThrow();
  const facets = {
    total: 10_001,
    coverage: { tags: 0, keywords: 10_000, subject_terms: 0 },
    tags: [],
    keywords: [],
    subject_terms: [],
  };
  expect(
    parseLibraryFacets({ ...facets, facets_truncated: true }).facets_truncated,
  ).toBe(true);
  expect(() =>
    parseLibraryFacets({
      ...facets,
      facets_truncated: true,
      coverage: { ...facets.coverage, keywords: 10_001 },
    }),
  ).toThrow();
  const snapshot_at = "2026-11-22T08:00:00.000Z";
  expect(
    parseLibraryExactCount({ snapshot_at, kind: "counts", counts }),
  ).toEqual({ snapshot_at, kind: "counts", counts });
  expect(() =>
    parseLibraryExactCount({
      snapshot_at,
      kind: "facets",
      facets: { ...facets, facets_truncated: true },
    }),
  ).toThrow();
  expect(() =>
    parseLibraryExactCount({ snapshot_at: "never", kind: "counts", counts }),
  ).toThrow();
  expect(() =>
    parseLibraryExactCountRequest({ kind: "counts", query: {}, limit: 1 }),
  ).toThrow();
  expect(() =>
    parseLibraryExactCountRequest({ kind: "facets", query: {} }),
  ).toThrow();
});
it("accepts true, false and null primary-PDF filters while preserving omitted query bytes", () => {
  const legacy =
    '{"text":null,"title":"Legacy","author":null,"author_orcids":[],"identifiers":[],"publication_year_from":null,"publication_year_to":null,"venue":null,"publisher":null,"publication_forms":[],"article_kinds":[],"languages":[],"intake_batch_ids":[],"subject_terms":[],"keywords":[],"version_roles":[],"statuses":[],"missing_steps":[],"needs_manual_pdf":null,"discovery_run_ids":[]}';
  const read = (query: Record<string, unknown>) =>
    parseLibrarySearchRequest({ query }).query;
  expect(JSON.stringify(read({ title: "Legacy" }))).toBe(legacy);
  expect(Object.hasOwn(read({ title: "Legacy" }), "has_primary_pdf")).toBe(
    false,
  );
  expect(JSON.stringify(read({ title: "Legacy", has_primary_pdf: null }))).toBe(
    legacy,
  );
  for (const value of [true, false])
    expect(read({ has_primary_pdf: value }).has_primary_pdf).toBe(value);
  for (const value of ["true", 0, 1, [], {}])
    expect(() => read({ has_primary_pdf: value })).toThrow();
});
it("validates min_material_level, overlapping material_levels counts, and legacy aliases", () => {
  const read = (query: Record<string, unknown>) =>
    parseLibrarySearchRequest({ query }).query;
  expect(Object.hasOwn(read({}), "min_material_level")).toBe(false);
  expect(JSON.stringify(read({ min_material_level: null }))).toBe(
    JSON.stringify(read({})),
  );
  for (const level of ["original", "text", "proofread"] as const)
    expect(read({ min_material_level: level }).min_material_level).toBe(level);
  for (const bad of ["none", "draft", 1, true, []])
    expect(() => read({ min_material_level: bad })).toThrow();

  expect(resolveQueryMaterialLevels({})).toBeNull();
  expect(
    resolveQueryMaterialLevels({ min_material_level: "original" }),
  ).toEqual(["original", "text", "proofread"]);
  expect(resolveQueryMaterialLevels({ min_material_level: "text" })).toEqual([
    "text",
    "proofread",
  ]);
  expect(
    resolveQueryMaterialLevels({ min_material_level: "proofread" }),
  ).toEqual(["proofread"]);
  expect(resolveQueryMaterialLevels({ has_primary_pdf: true })).toEqual([
    "original",
    "text",
    "proofread",
  ]);
  expect(resolveQueryMaterialLevels({ has_primary_pdf: false })).toEqual([
    "none",
  ]);
  expect(resolveQueryMaterialLevels({ text_levels: ["draft"] })).toEqual([
    "text",
  ]);
  expect(resolveQueryMaterialLevels({ text_levels: ["proofread"] })).toEqual([
    "proofread",
  ]);
  expect(
    resolveQueryMaterialLevels({
      min_material_level: "proofread",
      has_primary_pdf: false,
    }),
  ).toEqual([]);
  expect(
    globalLibraryCountScope(read({ min_material_level: "proofread" }), true),
  ).toBe("all");
  expect(
    globalLibraryCountScope(read({ min_material_level: "proofread" }), false),
  ).toBeNull();

  // Overlapping material_levels do not sum to total; only monotonic bounds hold.
  const overlapping = {
    ...counts,
    total: 5,
    with_primary_pdf: 4,
    statuses: { ...counts.statuses, UNREVIEWED: 5 },
    material_levels: { original: 4, text: 3, proofread: 2 },
  };
  expect(parseLibraryCounts(overlapping).material_levels).toEqual({
    original: 4,
    text: 3,
    proofread: 2,
  });
  for (const bad of [
    { original: 6, text: 3, proofread: 2 },
    { original: 3, text: 4, proofread: 2 },
    { original: 4, text: 2, proofread: 3 },
    { original: -1, text: 0, proofread: 0 },
    { original: 4, text: 3 },
  ])
    expect(() =>
      parseLibraryCounts({ ...overlapping, material_levels: bad }),
    ).toThrow();
});
