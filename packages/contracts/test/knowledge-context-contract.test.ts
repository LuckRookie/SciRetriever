import { expect, it } from "vitest";
import {
  parseKnowledgeContextBundle,
  parseKnowledgeContextRequest,
} from "../src/knowledge-context.js";
const lit = "00000000-0000-0000-0000-000000000001",
  result = "00000000-0000-0000-0000-000000000002",
  hash = "a".repeat(64);
const request = {
  schema_version: 4,
  query: "catalyst",
  scope: { kind: "literatures", literature_ids: [lit] },
  kinds: ["metadata", "document", "knowledge"],
  versions: { kind: "default" },
  budget: { max_items: 5, max_bytes: 4096, token_limit: null },
  continuation: null,
};
function count<T extends { usage: { bytes: number } }>(value: T): T {
  let result = value;
  for (let i = 0; i < 10; i++) {
    const n = Buffer.byteLength(JSON.stringify(result));
    if (n === result.usage.bytes) return result;
    result = { ...result, usage: { ...result.usage, bytes: n } };
  }
  throw new Error("Byte accounting did not converge");
}
const item = {
  kind: "generated-result",
  reference: {
    kind: "result",
    result_id: result,
    content_sha256: hash,
    record_id: "claim-1",
  },
  processor_id: "summary",
  source_literature_ids: [lit],
  freshness: "current",
  freshness_reasons: [],
  text_level: "proofread",
  result_coverage: {
    status: "complete",
    scope: "literature",
    covered_inputs: 1,
    total_inputs: 1,
  },
  fields: [
    {
      key: "method",
      label: "Method",
      value: "XRD",
      missing_reason: null,
    },
    {
      key: "missing",
      label: null,
      value: null,
      missing_reason: "not reported",
    },
  ],
  text: "Method: XRD\nmissing: 缺（not reported）",
  evidence: [],
  rank: 1,
  score: 0,
  gap: null,
};
function bundle(items: unknown[] = [item]) {
  return count({
    schema_version: 4,
    score_rule: "sources-then-current-results-v1",
    items,
    coverage: "complete",
    gaps: [],
    usage: { bytes: 0, items: items.length, tokens: null, tokenizer: null },
    truncated: false,
    continuation: null,
  });
}
it("accepts fixed processor result references, transitional v3 requests, and rejects retired artifact requests", () => {
  const selected = parseKnowledgeContextRequest(request);
  expect(selected.schema_version).toBe(4);
  expect(
    parseKnowledgeContextRequest({ ...request, schema_version: 3 })
      .schema_version,
  ).toBe(3);
  expect(
    parseKnowledgeContextBundle(bundle(), selected).items[0]!.reference,
  ).toEqual(item.reference);
  expect(() =>
    parseKnowledgeContextRequest({
      ...request,
      schema_version: 2,
      knowledge: {
        purposes: ["overview"],
        question: null,
        selection: "all",
        artifact_ids: [],
      },
    }),
  ).toThrow();
  expect(() =>
    parseKnowledgeContextRequest({
      ...request,
      scope: { kind: "artifacts", artifact_ids: [result] },
    }),
  ).toThrow();
  expect(() =>
    parseKnowledgeContextRequest({
      ...request,
      kinds: ["knowledge", "knowledge"],
    }),
  ).toThrow();
});
it.each([
  { ...item, reference: { ...item.reference, result_id: "bad" } },
  { ...item, reference: { ...item.reference, artifact_id: result } },
  { ...item, reference: { ...item.reference, content_sha256: "wrong" } },
  { ...item, source_literature_ids: [result] },
  { ...item, freshness: "unknown" },
  { ...item, freshness: "current", freshness_reasons: ["method-changed"] },
  { ...item, freshness: "stale", freshness_reasons: [] },
  { ...item, text_level: "raw" },
  {
    ...item,
    result_coverage: {
      status: "complete",
      scope: "literature",
      covered_inputs: 0,
      total_inputs: 1,
    },
  },
  { ...item, gap: "context-too-large", text: "", fields: item.fields },
  { ...item, rank: 2 },
  { ...item, evidence: [{ locator: "invented" }] },
  { ...item, text: "x".repeat(6000) },
])(
  "rejects malformed identities, freshness/coverage invariants, out-of-scope content and oversized responses %#",
  (value) => {
    expect(() =>
      parseKnowledgeContextBundle(
        bundle([value]),
        parseKnowledgeContextRequest(request),
      ),
    ).toThrow();
  },
);
it("enforces current-before-stale ordering among generated results and preserves null fields", () => {
  const selected = parseKnowledgeContextRequest(request);
  const staleItem = {
    ...item,
    freshness: "stale" as const,
    freshness_reasons: ["content-version-changed"],
    rank: 2,
  };
  const valid = bundle([item, staleItem]);
  const parsed = parseKnowledgeContextBundle(valid, selected);
  expect(parsed.items[0]!.kind).toBe("generated-result");
  if (parsed.items[0]!.kind === "generated-result") {
    expect(parsed.items[0]!.fields[1]!.value).toBeNull();
  }
  expect(() =>
    parseKnowledgeContextBundle(
      bundle([
        { ...staleItem, rank: 1 },
        { ...item, rank: 2 },
      ]),
      selected,
    ),
  ).toThrow();
});
it("verifies actual response bytes and keeps source kind selection closed", () => {
  const selected = parseKnowledgeContextRequest(request),
    valid = bundle();
  expect(() =>
    parseKnowledgeContextBundle(
      { ...valid, usage: { ...valid.usage, bytes: valid.usage.bytes + 1 } },
      selected,
    ),
  ).toThrow();
  expect(() =>
    parseKnowledgeContextBundle(
      valid,
      parseKnowledgeContextRequest({ ...request, kinds: ["document"] }),
    ),
  ).toThrow();
});

it("rejects inconsistent continuation, truncation and coverage even with correct byte accounting", () => {
  const selected = parseKnowledgeContextRequest(request);
  for (const patch of [
    { truncated: true },
    { continuation: "cursor" },
    { coverage: "partial" },
    { gaps: [{ code: "missing", literature_id: null }] },
  ])
    expect(() =>
      parseKnowledgeContextBundle(count({ ...bundle(), ...patch }), selected),
    ).toThrow();
});

it("accepts stale mixed source/result hits and continuation without relaxing byte, gap or coverage validation", () => {
  const selected = parseKnowledgeContextRequest(request);
  const metadata = {
    kind: "metadata",
    literature_id: lit,
    meta_literature_id: lit,
    reference: {
      kind: "metadata",
      literature_id: lit,
      metadata_revision: 1,
      metadata_sha256: hash,
    },
    section_title: null,
    text: "A reported catalyst.",
    evidence: [],
    rank: 1,
    score: -1,
    gap: null,
  };
  for (const continuation of [null, "opaque_cursor"])
    for (const items of [[item], [metadata, { ...item, rank: 2 }]]) {
      const value = count({
        ...bundle(items),
        coverage: "index-stale",
        gaps: [
          { code: "material-index-stale", literature_id: null },
          { code: "index-stale", literature_id: lit },
        ],
        continuation,
        truncated: continuation !== null,
      });
      expect(parseKnowledgeContextBundle(value, selected)).toEqual(value);
      for (const change of [
        { coverage: "complete" },
        { coverage: "partial" },
        { gaps: [] },
        { truncated: continuation === null },
        { gaps: Array.from({ length: 33 }, () => value.gaps[0]) },
        { usage: { ...value.usage, bytes: 0 } },
      ])
        expect(() =>
          parseKnowledgeContextBundle(
            "usage" in change
              ? { ...value, ...change }
              : count({ ...value, ...change }),
            selected,
          ),
        ).toThrow();
    }
  expect(() =>
    parseKnowledgeContextBundle(
      count({
        ...bundle(),
        coverage: "index-stale",
        gaps: [{ code: "material-index-stale", literature_id: null }],
      }),
      parseKnowledgeContextRequest({ ...request, kinds: ["knowledge"] }),
    ),
  ).toThrow();
});
