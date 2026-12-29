import { expect, it } from "vitest";
import {
  EMPTY_METADATA,
  INTAKE_HTTP_ENDPOINTS,
  parseAcquirePdfCounts,
  parseAcquirePdfScope,
  parseAcquirePdfSelector,
  parseIntakeBatch,
  parseIntakeBatchId,
  parseIntakeBatchPage,
  parseIntakeBatchQuery,
  parseIntakeBatchRename,
  parseIntakeBatchSummary,
  parseIntakeBatchSummaryPage,
  parseIntakeBatchSummaryQuery,
  parseIntakeTaskScope,
  parseFullTextCounts,
  parseLibraryFacets,
  parseLibraryFacetsRequest,
  parseLibraryQuery,
  parseLibrarySearchRequest,
  parseLiteratureMetadata,
  type LibrarySort,
} from "../src/index.js";
const id = "00000000-0000-0000-0000-000000000001";
it("describes the intake folder response with its items wrapper and tree fields", () => {
  expect(
    INTAKE_HTTP_ENDPOINTS.find(
      (route) => route[1] === "/api/v1/intake/folders",
    ),
  ).toEqual([
    "POST",
    "/api/v1/intake/folders",
    "folders",
    "{}",
    "{items:[{folder_id,parent_id,name,position}]}",
  ]);
});
const batch = {
  batch_id: id,
  kind: "topic",
  label: "search",
  default_label: "search",
  renamed: false,
  origin: "web",
  created_at: "2026-11-01T00:00:00.000Z",
  finished_at: null,
  state: "running",
  result: null,
  confirmation: null,
  folder_ids: [],
  confirmed_at: null,
  initiated_by: "local:web",
  source: null,
  progress: null,
  file_items: 0,
  recognition: null,
  request: {
    query: "search",
    year_from: null,
    year_to: null,
    providers: ["crossref"],
  },
  counts: {
    hits: 3,
    created: 1,
    enriched: 1,
    matched: 1,
    rejected: 0,
    restored: 0,
    conflicts: 0,
    possible_duplicates: 0,
    pending_decision: 0,
    needs_metadata: 0,
  },
  pdf: { has_pdf: 1, unavailable: 1, pending: 1 },
  full_text: { total: 3, obtained: 1, missing: 2, exhausted: 1 },
  estimates: { acquire_pdf: 1, parse: 1 },
  discovery_run_id: null,
  source_failures: 0,
};
it("validates paper-level full-text counts and disjoint parse task scopes", () => {
  expect(parseFullTextCounts(batch.full_text)).toEqual(batch.full_text);
  const scope = {
    selector: { kind: "query", query: {}, sort: "title-asc", limit: null },
    counts: {
      matched: 4,
      process: 1,
      skipped_no_pdf: 2,
      skipped_parsed: 1,
      over_limit: 0,
    },
  };
  expect(parseIntakeTaskScope(scope)).toMatchObject({ counts: scope.counts });
  for (const counts of [
    { ...scope.counts, process: 2 },
    { ...scope.counts, skipped_no_pdf: -1 },
    { ...scope.counts, skipped_has_pdf: 0 },
  ])
    expect(() => parseIntakeTaskScope({ ...scope, counts })).toThrow();
  for (const counts of [
    { total: 3, obtained: 2, missing: 2, exhausted: 0 },
    { total: 3, obtained: 2, missing: 1, exhausted: 2 },
    { ...batch.full_text, total: -1 },
    { ...batch.full_text, obtained: 1.5 },
    { ...batch.full_text, extra: 0 },
  ])
    expect(() => parseFullTextCounts(counts)).toThrow();
});
it("round-trips the optional persisted metadata-only flag without accepting it on discovery batches", () => {
  const imported = {
    ...batch,
    kind: "import",
    confirmation: "batch",
    request: { format: "bibtex", metadata_only: true },
  };
  expect(parseIntakeBatch(imported).request.metadata_only).toBe(true);
  expect(
    parseIntakeBatch({ ...imported, request: { format: "bibtex" } }).request
      .metadata_only,
  ).toBeUndefined();
  for (const metadata_only of [1, "true", null])
    expect(() =>
      parseIntakeBatch({
        ...imported,
        request: { format: "bibtex", metadata_only },
      }),
    ).toThrow();
  expect(() =>
    parseIntakeBatch({
      ...batch,
      request: { ...batch.request, metadata_only: true },
    }),
  ).toThrow();
});
it("validates batch counters including the legacy exception and closed kind-specific inputs", () => {
  expect(parseIntakeBatch(batch)).toEqual(batch);
  const query = "energy\nAND storage";
  expect(
    parseIntakeBatch({
      ...batch,
      label: query,
      default_label: query,
      request: { ...batch.request, query },
    }).request.query,
  ).toBe(query);
  expect(parseIntakeBatchId(id)).toBe(id);
  expect(
    parseIntakeBatchPage({ items: [batch], next_cursor: null }).items,
  ).toHaveLength(1);
  expect(
    parseIntakeBatch({
      ...batch,
      kind: "legacy",
      origin: "migration",
      request: {},
      counts: { ...batch.counts, created: 0, enriched: 0, matched: 0 },
    }).counts.hits,
  ).toBe(3);
  for (const v of [
    { ...batch, counts: { ...batch.counts, hits: 4 } },
    { ...batch, pdf: { ...batch.pdf, pending: 0 } },
    { ...batch, full_text: { ...batch.full_text, total: 4 } },
    { ...batch, full_text: { ...batch.full_text, exhausted: 3 } },
    { ...batch, estimates: { acquire_pdf: -1, parse: 0 } },
    { ...batch, origin: "guessed" },
    { ...batch, request: { format: "ris" } },
    { ...batch, counts: { ...batch.counts, rejected: 1 } },
    { ...batch, extra: true },
    { ...batch, request: { year_from: 2027, year_to: 2026 } },
  ])
    expect(() => parseIntakeBatch(v)).toThrow();
});
it("bounds list, rename and facets requests without accepting unknown fields", () => {
  expect(parseIntakeBatchQuery({ operation: "list", request: {} })).toEqual({
    operation: "list",
    request: { limit: 50, cursor: null },
  });
  expect(
    parseIntakeBatchQuery({ operation: "get", request: { batch_id: id } })
      .operation,
  ).toBe("get");
  expect(
    parseIntakeBatchRename({ batch_id: id, label: "  new name  " }).label,
  ).toBe("new name");
  expect(
    parseIntakeBatchRename({ batch_id: id, label: null }).label,
  ).toBeNull();
  for (const label of ["  ", "x".repeat(121), "bad\nname"])
    expect(() => parseIntakeBatchRename({ batch_id: id, label })).toThrow();
  expect(() =>
    parseIntakeBatchQuery({ operation: "list", request: { limit: 101 } }),
  ).toThrow();
  expect(() => parseLibraryFacetsRequest({ query: {}, limit: 31 })).toThrow();
  expect(
    parseLibraryFacets({
      total: 3,
      coverage: { tags: 0, keywords: 2, subject_terms: 0 },
      tags: [],
      keywords: [{ value: "Energy", count: 2, tag: null }],
      subject_terms: [],
    }).keywords[0]?.count,
  ).toBe(2);
  expect(() =>
    parseLibraryFacets({
      total: 1,
      coverage: { tags: 0, keywords: 1, subject_terms: 0 },
      tags: [],
      keywords: [{ value: "a", count: 2, tag: null }],
      subject_terms: [],
    }),
  ).toThrow();
});
it("validates summary pages with exactly the shared batch fields and the full list request bounds", () => {
  const { full_text, estimates, ...item } = batch;
  const page = { items: [item], next_cursor: "abc_123" };
  expect(parseIntakeBatchSummary(item)).toEqual(item);
  expect(parseIntakeBatchSummaryPage(page)).toEqual(page);
  // The fields a batch has only when they apply to it.
  const named = {
    ...item,
    kind: "import" as const,
    request: { format: "lookup" },
    first_title: "A synthetic title",
    lines: { total: 4, settled: 3, unmatched: 1 },
  };
  expect(parseIntakeBatchSummary(named)).toEqual(named);
  for (const wrong of [
    { request: { format: "bibtex" } },
    { lines: { total: 2, settled: 3, unmatched: 1 } },
    { lines: { total: 4, settled: 1, unmatched: 2 } },
    { first_title: "" },
  ])
    expect(() => parseIntakeBatchSummary({ ...named, ...wrong })).toThrow();
  expect(() => parseIntakeBatch(item)).toThrow();
  expect(() => parseIntakeBatchPage(page)).toThrow();
  for (const extra of [{ full_text }, { estimates }])
    expect(() => parseIntakeBatchSummary({ ...item, ...extra })).toThrow();
  expect(() =>
    parseIntakeBatchSummary({ ...item, pdf: { ...item.pdf, pending: 0 } }),
  ).toThrow();
  expect(() => parseIntakeBatchSummaryPage({ ...page, extra: true })).toThrow();
  expect(() =>
    parseIntakeBatchSummaryPage({ ...page, items: Array(101).fill(item) }),
  ).toThrow();
  for (const request of [{}, { limit: 100, cursor: "abc_123" }]) {
    expect(
      parseIntakeBatchSummaryQuery({ operation: "list-summary", request }),
    ).toEqual({
      ...parseIntakeBatchQuery({ operation: "list", request }),
      operation: "list-summary",
    });
  }
  for (const request of [
    { limit: 0 },
    { limit: 101 },
    { cursor: "=" },
    { batch_id: id },
  ])
    expect(() =>
      parseIntakeBatchSummaryQuery({ operation: "list-summary", request }),
    ).toThrow();
  expect(() =>
    parseIntakeBatchQuery({ operation: "list-summary", request: {} }),
  ).toThrow();
});
it("requires all three facet layers, bounded coverage and closed nullable keyword tag links", () => {
  const facets = {
    total: 4,
    coverage: { tags: 2, keywords: 3, subject_terms: 4 },
    tags: [{ tag_id: id, value: "Energy", count: 2 }],
    keywords: [
      { value: "Batteries", count: 3, tag: { tag_id: id, name: "Energy" } },
    ],
    subject_terms: [{ value: "Physics", count: 4 }],
  };
  expect(parseLibraryFacets(facets)).toEqual(facets);
  for (const invalid of [
    { total: 4, keywords: [], subject_terms: [] },
    { ...facets, coverage: { ...facets.coverage, tags: 5 } },
    { ...facets, coverage: { ...facets.coverage, tags: -1 } },
    { ...facets, coverage: { ...facets.coverage, keywords: 0.5 } },
    { ...facets, coverage: { ...facets.coverage, subject_terms: Infinity } },
    { ...facets, coverage: { ...facets.coverage, extra: 0 } },
    { ...facets, tags: [{ tag_id: "invalid", value: "Energy", count: 2 }] },
    { ...facets, tags: [{ tag_id: id, value: "Energy", count: 3 }] },
    { ...facets, tags: Array.from({ length: 31 }, () => facets.tags[0]) },
    { ...facets, keywords: [{ value: "a", count: 1 }] },
    { ...facets, keywords: [{ value: "a", count: 1, tag: { tag_id: id } }] },
    {
      ...facets,
      keywords: [
        { value: "a", count: 1, tag: { tag_id: id, name: "", extra: true } },
      ],
    },
    { ...facets, subject_terms: [{ value: "Physics", count: 0 }] },
  ])
    expect(() => parseLibraryFacets(invalid)).toThrow();
});
it("decodes historic metadata and queries with empty new fields and preserves new selectors", () => {
  const old: Record<string, unknown> = { ...EMPTY_METADATA };
  delete old.subject_terms;
  expect(parseLiteratureMetadata(old).subject_terms).toEqual([]);
  expect(
    parseLiteratureMetadata({ ...old, subject_terms: ["Physics"] })
      .subject_terms,
  ).toEqual(["Physics"]);
  const query = parseLibrarySearchRequest({
    query: { intake_batch_ids: [id], subject_terms: ["physics"] },
  }).query;
  expect(parseLibraryQuery(query)).toEqual(query);
  const selector = { kind: "query", query, sort: "title-desc", limit: 2 };
  expect(parseAcquirePdfSelector(selector)).toEqual(selector);
  expect(
    parseAcquirePdfSelector({ kind: "literatures", literature_ids: [id, id] }),
  ).toEqual({ kind: "literatures", literature_ids: [id] });
  const counts = {
    matched: 10,
    process: 2,
    skipped_has_pdf: 2,
    skipped_unavailable: 1,
    over_limit: 5,
  };
  expect(parseAcquirePdfScope({ selector, counts })).toEqual({
    selector,
    counts,
  });
  expect(
    parseAcquirePdfCounts({
      ...counts,
      count_truncated: true,
      scan_incomplete: true,
    }),
  ).toEqual({ ...counts, count_truncated: true, scan_incomplete: true });
  expect(() =>
    parseAcquirePdfCounts({ ...counts, count_truncated: false }),
  ).toThrow();
  expect(() =>
    parseAcquirePdfCounts({ ...counts, scan_incomplete: false }),
  ).toThrow();
  expect(() => parseAcquirePdfCounts({ ...counts, matched: 11 })).toThrow();
  for (const v of [
    { ...selector, limit: 0 },
    { ...selector, sort: "random" },
    { ...selector, unknown: true },
    { kind: "literatures", literature_ids: [] },
  ])
    expect(() => parseAcquirePdfSelector(v)).toThrow();
});

it("accepts the candidates scope in intake order and refuses the library's entry time for it", () => {
  const query = { collection_scope: "candidates" };
  expect(parseLibrarySearchRequest({ query })).toMatchObject({
    query: { collection_scope: "candidates" },
    sort: "intake-desc",
  });
  expect(() =>
    parseLibrarySearchRequest({ query, sort: "collected-desc" }),
  ).toThrow();
  expect(() =>
    parseLibrarySearchRequest({ query: { collection_scope: "others" } }),
  ).toThrow();
});

it("shares the collected sort between search and persisted PDF selectors", () => {
  const sort: LibrarySort = "collected-desc";
  const query = { collection_scope: "collected" };
  const search = parseLibrarySearchRequest({ query, sort });
  expect(search.sort).toBe(sort);
  const selector = { kind: "query", query: search.query, sort, limit: 4 };
  expect(parseAcquirePdfSelector(selector)).toEqual(selector);
  const counts = {
    matched: 10,
    process: 4,
    skipped_has_pdf: 1,
    skipped_unavailable: 2,
    over_limit: 3,
  };
  expect(parseAcquirePdfScope({ selector, counts })).toEqual({
    selector,
    counts,
  });
  expect(() =>
    parseAcquirePdfSelector({ ...selector, cursor: "synthetic" }),
  ).toThrow();
});

it("binds the six batch states to nullable results and rejects the retired status field", () => {
  for (const state of [
    "collecting",
    "awaiting-confirmation",
    "running",
    "cancelled",
  ])
    expect(
      parseIntakeBatch({
        ...batch,
        kind: "import",
        request: { format: "records", file_name: null },
        state,
        result: null,
        confirmation: "batch",
      }).state,
    ).toBe(state);
  for (const result of ["completed", "partial", "failed", "interrupted"])
    expect(
      parseIntakeBatch({ ...batch, state: "finished", result }).result,
    ).toBe(result);
  expect(
    parseIntakeBatch({ ...batch, state: "withdrawn", result: null }).state,
  ).toBe("withdrawn");
  expect(
    parseIntakeBatch({ ...batch, initiated_by: "web-key" }).initiated_by,
  ).toBe("web-key");
  expect(
    parseIntakeBatch({
      ...batch,
      initiated_by: "device:00000000-0000-4000-8000-000000000001",
    }).initiated_by,
  ).toBe("device:00000000-0000-4000-8000-000000000001");
  for (const patch of [
    { state: "importing" },
    { state: "completed" },
    { state: "finished", result: null },
    { state: "running", result: "completed" },
    { status: "running" },
    { initiated_by: "invented" },
  ])
    expect(() => parseIntakeBatch({ ...batch, ...patch })).toThrow();
});
it("parses clue-unread counts with every reason and a matching total", async () => {
  const { emptyIntakeCluesUnread, parseIntakeCluesUnread } = await import(
    "../src/index.js"
  );
  const empty = emptyIntakeCluesUnread();
  expect(parseIntakeCluesUnread(empty)).toEqual(empty);
  const counted = {
    total: 3,
    by_reason: { ...empty.by_reason, "reader-unavailable": 2, "image-only": 1 },
  };
  expect(parseIntakeCluesUnread(counted)).toEqual(counted);
  for (const bad of [
    { ...counted, total: 2 },
    { total: 0, by_reason: { "reader-unavailable": 0 } },
    { ...empty, by_reason: { ...empty.by_reason, "clues-unavailable": 0 } },
  ])
    expect(() => parseIntakeCluesUnread(bad)).toThrow();
});
it("parses literature-recognize requests and their queued operations exactly", async () => {
  const {
    parseLiteratureRecognizeRequest,
    parseLiteratureId,
    parseProcessingOperation,
    summarizeLiteratureRecognition,
  } = await import("../src/index.js");
  expect(
    parseLiteratureRecognizeRequest({ selector: { kind: "needs-metadata" } }),
  ).toEqual({ selector: { kind: "needs-metadata" } });
  expect(
    parseLiteratureRecognizeRequest({
      selector: { kind: "literatures", literature_ids: [id] },
    }),
  ).toEqual({ selector: { kind: "literatures", literature_ids: [id] } });
  const many = Array.from(
    { length: 1001 },
    (_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
  );
  for (const bad of [
    {},
    { selector: { kind: "needs-metadata", limit: 1 } },
    { selector: { kind: "literatures", literature_ids: [] } },
    { selector: { kind: "literatures", literature_ids: [id, id] } },
    { selector: { kind: "literatures", literature_ids: many } },
    { selector: { kind: "query", query: {} } },
  ])
    expect(() => parseLiteratureRecognizeRequest(bad)).toThrow();
  expect(
    await parseProcessingOperation({
      operation: "recognize-literature",
      request: { literature_id: id },
    }),
  ).toEqual({
    operation: "recognize-literature",
    request: { literature_id: id },
  });
  await expect(
    parseProcessingOperation({
      operation: "recognize-literature",
      request: { literature_id: id, extra: true },
    }),
  ).rejects.toThrow();
  expect(
    summarizeLiteratureRecognition(3, [
      {
        literature_id: parseLiteratureId(id),
        outcome: "unread",
        reason: "reader-timeout",
        title_replaced: false,
      },
      {
        literature_id: parseLiteratureId(id),
        outcome: "skipped",
        reason: "no-pdf",
        title_replaced: false,
      },
    ]),
  ).toMatchObject({
    total: 3,
    processed: 2,
    unread: { total: 1, by_reason: { "reader-timeout": 1 } },
    skipped: { total: 1, by_reason: { "no-pdf": 1 } },
  });
});

it("parses add-from-reference requests, results, and batch request reference sources", async () => {
  const {
    parseIntakeReferenceSource,
    parseAddFromReferenceRequest,
    parseAddFromReferenceResult,
  } = await import("../src/index.js");
  const litId = "00000000-0000-4000-8000-000000000101";
  const refSource = {
    kind: "reference",
    literature_id: litId,
    reference_id: "0",
  };
  expect(parseIntakeReferenceSource(refSource)).toEqual(refSource);
  expect(() =>
    parseIntakeReferenceSource({ ...refSource, kind: "other" }),
  ).toThrow();
  expect(() =>
    parseIntakeReferenceSource({ ...refSource, reference_id: "" }),
  ).toThrow();

  expect(
    parseAddFromReferenceRequest({ literature_id: litId, reference_id: "2" }),
  ).toEqual({ literature_id: litId, reference_id: "2" });
  expect(
    parseAddFromReferenceRequest({
      literature_id: litId,
      reference_id: "2",
      doi: "https://doi.org/10.1021/ACS.JPCA.1C00001",
    }),
  ).toEqual({
    literature_id: litId,
    reference_id: "2",
    doi: "10.1021/acs.jpca.1c00001",
  });
  expect(
    parseAddFromReferenceRequest({
      literature_id: litId,
      reference_id: "2",
      doi: "doi: 10.5555/Example.DOI",
    }),
  ).toEqual({
    literature_id: litId,
    reference_id: "2",
    doi: "10.5555/example.doi",
  });
  for (const badDoi of [
    "",
    "   ",
    "not-a-doi",
    "https://example.com/article",
    "hello 10.5555/example",
    "foo10.5555/example",
    null,
    123,
  ])
    expect(() =>
      parseAddFromReferenceRequest({
        literature_id: litId,
        reference_id: "2",
        doi: badDoi,
      }),
    ).toThrow();
  expect(() =>
    parseAddFromReferenceRequest({ literature_id: litId }),
  ).toThrow();

  expect(
    parseAddFromReferenceResult({
      outcome: "in-library",
      literature_id: litId,
      batch_id: null,
      title: "Already here",
    }),
  ).toEqual({
    outcome: "in-library",
    literature_id: litId,
    batch_id: null,
    title: "Already here",
  });
  expect(
    parseAddFromReferenceResult({
      outcome: "collected",
      literature_id: litId,
      batch_id: null,
      title: null,
    }),
  ).toEqual({
    outcome: "collected",
    literature_id: litId,
    batch_id: null,
    title: null,
  });
  expect(
    parseAddFromReferenceResult({
      outcome: "added",
      literature_id: litId,
      batch_id: id,
      title: "Newly added",
    }),
  ).toEqual({
    outcome: "added",
    literature_id: litId,
    batch_id: id,
    title: "Newly added",
  });
  for (const bad of [
    { outcome: "added", literature_id: litId, batch_id: null, title: null },
    { outcome: "in-library", literature_id: litId, batch_id: id, title: null },
    { outcome: "collected", literature_id: litId, batch_id: id, title: null },
    { outcome: "unknown", literature_id: litId, batch_id: null, title: null },
  ])
    expect(() => parseAddFromReferenceResult(bad)).toThrow();

  const refBatch = {
    ...batch,
    kind: "import",
    confirmation: "batch",
    label: "《Reading Paper》的参考文献",
    default_label: "《Reading Paper》的参考文献",
    request: {
      format: "lookup",
      file_name: null,
      metadata_only: false,
      source: refSource,
    },
  };
  expect(parseIntakeBatch(refBatch).request.source).toEqual(refSource);
  expect(() =>
    parseIntakeBatch({
      ...batch,
      kind: "topic",
      request: { query: "abc", source: refSource },
    }),
  ).toThrow();
});

it("parses folder_ids and batch list states filters while rejecting removed confirmation and needs_decision fields", async () => {
  const {
    parseIntakeCreate,
    parseIntakeBatchListFilters,
    parseIntakePageSave,
    INTAKE_LIMITS,
    INTAKE_ERROR_STATUSES,
  } = await import("../src/index.js");
  const f1 = "00000000-0000-4000-8000-0000000000a1";
  const f2 = "00000000-0000-4000-8000-0000000000a2";

  expect(
    parseIntakeCreate({
      format: "file",
      source: null,
      scope: "Dragged PDFs",
      folder_ids: [f1, f2, f1],
    }),
  ).toEqual({
    format: "file",
    source: null,
    scope: "Dragged PDFs",
    file_name: null,
    import_user_tags: true,
    metadata_only: false,
    folder_ids: [f1, f2],
    path_folders: false,
  });

  // Defaults when folder_ids and path_folders are omitted
  expect(
    parseIntakeCreate({
      format: "bibtex",
      source: null,
      scope: "Export file",
    }),
  ).toMatchObject({
    folder_ids: [],
    path_folders: false,
  });

  // path_folders: true parsing & error status mapping
  expect(
    parseIntakeCreate({
      format: "file",
      source: null,
      scope: "Folder tree",
      folder_ids: [f1],
      path_folders: true,
    }),
  ).toMatchObject({
    folder_ids: [f1],
    path_folders: true,
  });
  for (const bad of [null, 1, "true"]) {
    expect(() =>
      parseIntakeCreate({
        format: "file",
        source: null,
        scope: "Folder tree",
        path_folders: bad,
      }),
    ).toThrow();
  }
  expect(INTAKE_ERROR_STATUSES["intake-path-folders-parent"]).toBe(400);

  // Removed confirmation field and invalid folder_ids are rejected
  for (const bad of [
    {
      format: "file",
      source: null,
      scope: "x",
      confirmation: "batch",
    },
    {
      format: "file",
      source: null,
      scope: "x",
      confirmation: "after-recognition",
    },
    {
      format: "file",
      source: null,
      scope: "x",
      confirmation: "per-item",
    },
    {
      format: "file",
      source: null,
      scope: "x",
      folder_ids: ["not-a-uuid"],
    },
    {
      format: "file",
      source: null,
      scope: "x",
      folder_ids: Array.from(
        { length: INTAKE_LIMITS.folder_ids + 1 },
        (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      ),
    },
  ])
    expect(() => parseIntakeCreate(bad)).toThrow();

  // Removed duplicate_decision on /pages/save is rejected
  expect(() =>
    parseIntakePageSave({
      request_id: f1,
      page: {
        url: "https://example.org/paper",
        title: "Paper",
        meta: [],
        json_ld: [],
        is_pdf: false,
      },
      duplicate_decision: { kind: "new" },
    }),
  ).toThrow();

  // Removed routes and error codes are absent from the contract tables
  const operations: readonly string[] = INTAKE_HTTP_ENDPOINTS.map((r) => r[2]);
  expect(
    operations.some((op) => op === "confirm" || op === "item-decide"),
  ).toBe(false);
  expect(INTAKE_ERROR_STATUSES).not.toHaveProperty("intake-decision-invalid");
  expect(INTAKE_ERROR_STATUSES).not.toHaveProperty(
    "intake-recognition-pending",
  );
  expect(INTAKE_ERROR_STATUSES).not.toHaveProperty("intake-decision-required");

  // IntakeBatch still parses legacy awaiting-confirmation rows for read compatibility
  const autoBatch = {
    ...batch,
    kind: "import",
    state: "collecting",
    confirmation: null,
    folder_ids: [f1, f2],
    file_items: 2,
    recognition: { state: "idle", recognized: 0, total: 2 },
    request: { format: "file", file_name: null },
  };
  expect(parseIntakeBatch(autoBatch)).toMatchObject({
    confirmation: null,
    folder_ids: [f1, f2],
    file_items: 2,
    recognition: { state: "idle", recognized: 0, total: 2 },
  });
  expect(
    parseIntakeBatch({
      ...autoBatch,
      state: "awaiting-confirmation",
      confirmation: "after-recognition",
    }),
  ).toMatchObject({
    state: "awaiting-confirmation",
    confirmation: "after-recognition",
  });
  const { full_text: _ft, estimates: _est, ...autoSummary } = autoBatch;
  void _ft;
  void _est;
  expect(parseIntakeBatchSummary(autoSummary)).toMatchObject({
    file_items: 2,
    recognition: { state: "idle", recognized: 0, total: 2 },
  });
  // Running batch with file_items must have recognition=null
  expect(
    parseIntakeBatch({
      ...autoBatch,
      state: "running",
      confirmed_at: "2026-11-01T00:05:00.000Z",
      recognition: null,
    }),
  ).toMatchObject({ file_items: 2, recognition: null });
  // Invalid file_items / recognition combinations are rejected
  expect(() => parseIntakeBatch({ ...autoBatch, recognition: null })).toThrow();
  expect(() =>
    parseIntakeBatch({
      ...autoBatch,
      recognition: { state: "running", recognized: 3, total: 2 },
    }),
  ).toThrow();
  expect(() =>
    parseIntakeBatch({
      ...autoBatch,
      recognition: { state: "running", recognized: 1, total: 3 },
    }),
  ).toThrow();
  expect(() =>
    parseIntakeBatch({
      ...autoBatch,
      file_items: 0,
      recognition: { state: "idle", recognized: 0, total: 0 },
    }),
  ).toThrow();
  expect(() =>
    parseIntakeBatch({
      ...autoBatch,
      state: "running",
      confirmed_at: "2026-11-01T00:05:00.000Z",
      recognition: { state: "done", recognized: 2, total: 2 },
    }),
  ).toThrow();
  expect(() => parseIntakeBatch({ ...batch, file_items: 1 })).toThrow();
  expect(() => parseIntakeBatch({ ...batch, folder_ids: [f1] })).toThrow();
  expect(() =>
    parseIntakeBatch({ ...autoBatch, folder_ids: [f1, f1] }),
  ).toThrow();

  // List query filters accept states and reject removed needs_decision
  expect(
    parseIntakeBatchQuery({
      operation: "list",
      request: {
        limit: 20,
        states: ["collecting", "running", "collecting"],
      },
    }),
  ).toEqual({
    operation: "list",
    request: {
      limit: 20,
      cursor: null,
      states: ["collecting", "running"],
    },
  });
  expect(
    parseIntakeBatchSummaryQuery({
      operation: "list-summary",
      request: { states: ["finished"] },
    }),
  ).toEqual({
    operation: "list-summary",
    request: { limit: 50, cursor: null, states: ["finished"] },
  });
  expect(parseIntakeBatchListFilters({ states: ["running"] })).toEqual({
    states: ["running"],
  });
  expect(
    parseIntakeBatchListFilters({ kinds: ["topic", "citation", "topic"] }),
  ).toEqual({ kinds: ["topic", "citation"] });
  for (const bad of [
    { states: ["unknown"] },
    { kinds: ["reference"] },
    { states: "running" },
    { needs_decision: true },
    { needs_decision: false },
  ])
    expect(() =>
      parseIntakeBatchQuery({ operation: "list", request: bad }),
    ).toThrow();
});
