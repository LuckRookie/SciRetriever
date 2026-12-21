import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import {
  ARCHIVE_MANAGE_TOOL_SCHEMA,
  ContractValidationError,
  DEFAULT_SIG_DEPTH,
  DEFAULT_SIG_LEN,
  DOCUMENT_READ_TOOL_SCHEMA,
  LIBRARY_QUERY_STUBS,
  SEARCH_CONTEXT_TOOL_SCHEMA,
  parseDocumentLayersRequest,
  parseDocumentLocateRequest,
  parseDocumentReadRequest,
  parseKnowledgeContextRequest,
  parseMaterialContextRequest,
  toJsonSchema,
  toWireSignature,
  type Schema,
} from "../src/index.js";

const ID = "00000000-0000-0000-0000-000000000001";
const ID2 = "00000000-0000-0000-0000-000000000002";
const HASH = "a".repeat(64);
const serverReq = createRequire(
  new URL("../../../apps/server/package.json", import.meta.url),
);
const { Ajv2020 } = serverReq("ajv/dist/2020.js") as {
  Ajv2020: new (o: { strict: boolean; allErrors: boolean }) => {
    compile(schema: Record<string, unknown>): (data: unknown) => boolean;
  };
};

function expectInvalid(fn: () => unknown, path?: string) {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(ContractValidationError);
  expect((caught as ContractValidationError).code).toBe("invalid-contract");
  if (path)
    expect(
      (caught as ContractValidationError).fields.map((f) => f.path),
    ).toContain(path);
}

describe("Step 4b schemas byte-for-byte parity (baseline from 9f304fe6)", () => {
  it("matches exact JSON output, defaults, nulls, and error codes", () => {
    expect(
      JSON.stringify(
        parseDocumentReadRequest("describe", {
          document_version_id: ID,
          target_language: "en",
        }),
      ),
    ).toBe(`{"document_version_id":"${ID}","target_language":"en"}`);
    expect(
      JSON.stringify(
        parseDocumentReadRequest("outline", {
          document_version_id: ID,
          limit: 10,
          cursor: null,
          annotation_id: HASH,
        }),
      ),
    ).toBe(
      `{"document_version_id":"${ID}","limit":10,"cursor":null,"annotation_id":"${HASH}"}`,
    );
    expect(
      JSON.stringify(
        parseDocumentLayersRequest({
          document_version_id: ID,
          part: "overview",
        }),
      ),
    ).toBe(
      `{"document_version_id":"${ID}","part":"overview","text":"original","format":"json","limit":20,"cursor":null}`,
    );
    expect(
      JSON.stringify(
        parseDocumentLayersRequest({
          document_version_id: ID,
          part: "outline",
          text: null,
          format: null,
          limit: null,
          cursor: null,
          detail: "brief",
        }),
      ),
    ).toBe(
      `{"document_version_id":"${ID}","part":"outline","text":"original","format":"json","limit":20,"cursor":null,"detail":"brief"}`,
    );
    expectInvalid(
      () =>
        parseDocumentLayersRequest({
          document_version_id: ID,
          part: "overview",
          cursor: "abc",
        }),
      "cursor",
    );
    expect(
      JSON.stringify(
        parseDocumentReadRequest("slice", {
          document_version_id: ID,
          selector: { kind: "range", start_utf8: 0, end_utf8: 5 },
          max_bytes: 1024,
          continuation: null,
          text: "bilingual",
          target_language: "ja",
        }),
      ),
    ).toBe(
      `{"document_version_id":"${ID}","selector":{"kind":"range","start_utf8":0,"end_utf8":5},"max_bytes":1024,"continuation":null,"text":"bilingual","target_language":"ja"}`,
    );
    expectInvalid(
      () =>
        parseDocumentReadRequest("slice", {
          document_version_id: ID,
          selector: { kind: "range", start_utf8: 5, end_utf8: 5 },
          max_bytes: 1024,
          continuation: null,
        }),
      "selector.end_utf8",
    );
    expect(
      JSON.stringify(
        parseDocumentLocateRequest({
          document_version_id: ID,
          quote: "  caf\u0065\u0301  ",
        }),
      ),
    ).toBe(
      `{"document_version_id":"${ID}","quote":"  café  ","prefix":"","suffix":""}`,
    );
    expectInvalid(
      () =>
        parseDocumentLocateRequest({
          document_version_id: ID,
          quote: "   ",
        }),
      "quote",
    );

    expect(
      JSON.stringify(parseMaterialContextRequest({ query: "  optics  " })),
    ).toBe(
      '{"query":"optics","scope":{"kind":"library","collection_scope":"collected"},"kinds":["document","metadata"],"versions":{"kind":"default"},"budget":{"max_items":20,"max_bytes":32768,"token_limit":null},"continuation":null}',
    );
    expect(
      JSON.stringify(
        parseMaterialContextRequest({
          query: "q",
          scope: { kind: "literatures", literature_ids: [ID] },
          kinds: ["document"],
          versions: {
            kind: "explicit",
            documents: [
              {
                literature_id: ID,
                document_version_id: ID2,
                representation_sha256: HASH,
              },
            ],
          },
          budget: { max_items: 5 },
          continuation: "tok_1",
        }),
      ),
    ).toBe(
      `{"query":"q","scope":{"kind":"literatures","literature_ids":["${ID}"]},"kinds":["document"],"versions":{"kind":"explicit","documents":[{"literature_id":"${ID}","document_version_id":"${ID2}","representation_sha256":"${HASH}"}]},"budget":{"max_items":5,"max_bytes":32768,"token_limit":null},"continuation":"tok_1"}`,
    );
    expect(
      JSON.stringify(
        parseMaterialContextRequest({
          query: "q",
          scope: { kind: "library" },
        }),
      ),
    ).toBe(
      '{"query":"q","scope":{"kind":"library"},"kinds":["document","metadata"],"versions":{"kind":"default"},"budget":{"max_items":20,"max_bytes":32768,"token_limit":null},"continuation":null}',
    );
    expect(
      JSON.stringify(
        parseMaterialContextRequest({
          query: "q",
          budget: { token_limit: { tokenizer: "gpt-4o", max_tokens: 100 } },
        }),
      ),
    ).toBe(
      '{"query":"q","scope":{"kind":"library","collection_scope":"collected"},"kinds":["document","metadata"],"versions":{"kind":"default"},"budget":{"max_items":20,"max_bytes":32768,"token_limit":{"tokenizer":"gpt-4o","max_tokens":100}},"continuation":null}',
    );
    expectInvalid(
      () =>
        parseMaterialContextRequest({
          query: "q",
          scope: { kind: "literatures", literature_ids: [ID] },
          versions: {
            kind: "explicit",
            documents: [
              {
                literature_id: ID2,
                document_version_id: ID2,
                representation_sha256: HASH,
              },
            ],
          },
        }),
      "versions.documents",
    );
    expectInvalid(
      () =>
        parseMaterialContextRequest({
          query: "q",
          continuation: "a".repeat(1025),
        }),
      "continuation",
    );
    expect(
      JSON.stringify(parseKnowledgeContextRequest({ query: "  optics  " })),
    ).toBe(
      '{"query":"optics","scope":{"kind":"library","collection_scope":"collected"},"kinds":["document","metadata","knowledge"],"versions":{"kind":"default"},"budget":{"max_items":20,"max_bytes":32768,"token_limit":null},"continuation":null,"schema_version":4}',
    );
    const c4096 = "a".repeat(4096);
    expect(
      JSON.stringify(
        parseKnowledgeContextRequest({
          schema_version: 3,
          query: "q",
          kinds: ["knowledge"],
          continuation: c4096,
        }),
      ),
    ).toBe(
      `{"query":"q","scope":{"kind":"library","collection_scope":"collected"},"kinds":["knowledge"],"versions":{"kind":"default"},"budget":{"max_items":20,"max_bytes":32768,"token_limit":null},"continuation":"${c4096}","schema_version":3}`,
    );
    expectInvalid(
      () =>
        parseKnowledgeContextRequest({
          query: "q",
          continuation: "a".repeat(4097),
        }),
      "continuation",
    );
  });

  it("compiles strict schemas under Ajv2020, accepts valid samples, and keeps signature headroom", () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    const cases: readonly [Schema<unknown>, readonly unknown[]][] = [
      [
        DOCUMENT_READ_TOOL_SCHEMA,
        [
          { operation: "describe", request: { literature_id: ID } },
          {
            operation: "outline",
            request: { document_version_id: ID, limit: 20, cursor: null },
          },
          {
            operation: "layers",
            request: {
              literature_id: ID,
              part: "outline",
              text: null,
              format: null,
              limit: null,
              cursor: null,
              detail: "brief",
            },
          },
          {
            operation: "slice",
            request: {
              document_version_id: ID,
              selector: { kind: "section", section_id: "s1" },
              max_bytes: 4096,
              continuation: null,
            },
          },
          {
            operation: "locate",
            request: { literature_id: ID, quote: "  caf\u0065\u0301  " },
          },
        ],
      ],
      [
        SEARCH_CONTEXT_TOOL_SCHEMA,
        [
          { kind: "material", request: { query: "  optics  " } },
          {
            kind: "material",
            request: {
              query: "q",
              budget: { token_limit: { tokenizer: "gpt-4o", max_tokens: 100 } },
            },
          },
          {
            kind: "knowledge",
            request: {
              query: "q",
              schema_version: 3,
              kinds: ["knowledge"],
              continuation: "a".repeat(4096),
            },
          },
        ],
      ],
      [
        ARCHIVE_MANAGE_TOOL_SCHEMA,
        [
          {
            operation: "build",
            request: {
              schema_version: 2,
              selector: { kind: "literatures", literature_ids: [] },
              mode: "full",
              from_step: null,
              idempotency_key: "k1",
            },
          },
          {
            operation: "build",
            request: {
              schema_version: 2,
              selector: { kind: "query", query: {} },
              mode: "legacy-vlm-markdown",
              from_step: "proofread",
              idempotency_key: "k2",
            },
          },
          { operation: "resume", request: { literature_id: ID } },
          {
            operation: "resolve",
            request: { issue_ids: ["i1"], resolution: "acknowledge" },
          },
        ],
      ],
    ];
    for (const [schema, samples] of cases) {
      const validate = ajv.compile(toJsonSchema(schema, { mode: "strict" }));
      for (const sample of samples)
        expect(validate(sample), JSON.stringify(sample)).toBe(true);
      const ws = schema._meta?.wireSignature;
      const cap =
        typeof ws === "object"
          ? (ws.maxLen ?? DEFAULT_SIG_LEN)
          : DEFAULT_SIG_LEN;
      const maxDepth =
        typeof ws === "object"
          ? (ws.maxDepth ?? DEFAULT_SIG_DEPTH)
          : DEFAULT_SIG_DEPTH;
      const sig = toWireSignature(schema, {
        maxLen: cap,
        maxDepth,
        stubs: LIBRARY_QUERY_STUBS,
      });
      expect(
        cap - sig.length,
        `${cap}:${sig.slice(0, 20)}`,
      ).toBeGreaterThanOrEqual(100);
    }
    const buildValidate = ajv.compile(
      toJsonSchema(ARCHIVE_MANAGE_TOOL_SCHEMA, { mode: "strict" }),
    );
    expect(
      buildValidate({
        operation: "build",
        request: {
          schema_version: 1,
          selector: { kind: "literatures", literature_ids: [ID] },
          mode: "full",
          from_step: null,
          idempotency_key: "k",
        },
      }),
    ).toBe(false);
    const docSig = toWireSignature(DOCUMENT_READ_TOOL_SCHEMA, {
      stubs: LIBRARY_QUERY_STUBS,
    });
    expect(docSig).toContain("end_utf8>start_utf8");
    expect(docSig).toContain("a-z0-9 start; . _ : / -");
  });
});
