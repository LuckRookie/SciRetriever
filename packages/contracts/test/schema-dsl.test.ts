import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import {
  ACQUIRE_PDF_PREVIEW_TOOL_SCHEMA,
  COLLECT_LITERATURES_TOOL_SCHEMA,
  ContractValidationError,
  FOLDERS_MANAGE_TOOL_SCHEMA,
  FOLDERS_QUERY_TOOL_SCHEMA,
  LIBRARY_COUNTS_TOOL_SCHEMA,
  LIBRARY_QUERY_STUBS,
  MARKS_MANAGE_TOOL_SCHEMA,
  MARKS_QUERY_TOOL_SCHEMA,
  NOTES_QUERY_TOOL_SCHEMA,
  SEARCH_LIBRARY_TOOL_SCHEMA,
  SHARED_VIEW_SHOW_TOOL_SCHEMA,
  TAGS_QUERY_TOOL_SCHEMA,
  parseFolderOperation,
  parseLibraryQuery,
  parseLibrarySearchRequest,
  parseLiteratureMetadata,
  tagInteger,
  tagText,
} from "../src/index.js";
import { EMPTY_METADATA } from "../src/metadata-fields.js";
import * as s from "../src/schema.js";

const serverReq = createRequire(
  new URL("../../../apps/server/package.json", import.meta.url),
);
const { Ajv2020 } = serverReq("ajv/dist/2020.js") as {
  Ajv2020: new (o: { strict: boolean; allErrors: boolean }) => {
    compile(schema: Record<string, unknown>): (data: unknown) => boolean;
  };
};
type AssertEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const ID = "00000000-0000-0000-0000-000000000001";
const HASH = "a".repeat(64);
const ok = (fn: () => unknown) => {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
};
const fields = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ContractValidationError);
    return (e as ContractValidationError).fields;
  }
  throw new Error("expected ContractValidationError");
};

describe("contract schema DSL", () => {
  const years = s.refine(
    s.obj({
      from: s.nullable(s.int({ min: 1, max: 9999 })),
      to: s.nullable(s.int({ min: 1, max: 9999 })),
    }),
    (v) =>
      v.from !== null && v.to !== null && v.from > v.to
        ? [{ path: "from", reason: "from > to" }]
        : [],
  );

  it("validates primitives, exact types, defaults, optional, uKey, and freezes", () => {
    const sc = s.obj({
      id: s.uuid(),
      sha: s.sha256(),
      title: s.str({ min: 1, max: 64, noControl: "tag" }),
      note: s.optional(s.str({ noControl: "multiline", max: 100 })),
      count: s.defaulted(s.int({ min: 0, max: 10 }), 2),
      ratio: s.nullable(s.num({ min: 0, max: 1 })),
      active: s.bool(),
      v: s.lit(2),
      mode: s.enumOf(["fast", "full"]),
      tags: s.arr(s.str({ min: 1 }), { min: 1, max: 3, unique: true }),
      extra: s.jsonValue(),
      pair: s.union([s.int({ min: 1 }), s.lit("auto")]),
    });
    const exactType: AssertEqual<
      s.Infer<typeof sc>,
      {
        readonly id: string;
        readonly sha: string;
        readonly title: string;
        readonly note?: string;
        readonly count: number;
        readonly ratio: number | null;
        readonly active: boolean;
        readonly v: 2;
        readonly mode: "fast" | "full";
        readonly tags: readonly string[];
        readonly extra: unknown;
        readonly pair: number | "auto";
      }
    > = true;
    expect(exactType).toBe(true);

    const out = s.parseSchema(sc, {
      id: ID,
      sha: HASH,
      title: "  cafe\u0301  ",
      ratio: null,
      active: true,
      v: 2,
      mode: "fast",
      tags: ["x", "y"],
      extra: { k: 1 },
      pair: "auto",
    });
    expect([
      out.title,
      out.count,
      "note" in out,
      Object.isFrozen(out),
      Object.isFrozen(out.tags),
    ]).toEqual(["caf\u00e9", 2, false, true, true]);

    const bad = fields(() =>
      s.parseSchema(sc, {
        id: "x",
        sha: "y",
        title: " ",
        ratio: Infinity,
        active: "yes",
        v: 1,
        mode: "slow",
        tags: ["a", "a"],
        extra: null,
        pair: 0,
      }),
    );
    expect(bad.map((f) => f.path)).toEqual([
      "id",
      "sha",
      "title",
      "ratio",
      "active",
      "v",
      "mode",
      "tags[1]",
      "pair",
    ]);

    const nestedArr = s.arr(s.arr(s.str()), { unique: true });
    expect(s.parseSchema(nestedArr, [["a,string:b"], ["a", "b"]])).toEqual([
      ["a,string:b"],
      ["a", "b"],
    ]);
  });

  it("enforces combinator invariants, early array stop, and issue cap", () => {
    expect(() => s.str({ pattern: /abc/g })).toThrow();
    expect(() => s.str({ pattern: new RegExp("^a\\-b$") })).toThrow();
    expect(() => s.optional(s.defaulted(s.int(), 1))).toThrow();
    expect(() => s.defaulted(s.int({ min: 1 }), 0)).toThrow(
      ContractValidationError,
    );
    expect(() =>
      s.discriminatedUnion("op", [
        s.obj({ op: s.optional(s.lit("a")) }),
      ] as never),
    ).toThrow();
    const defObj = s.defaulted(s.obj({ a: s.arr(s.int()) }, { stubKey: "S" }), {
      a: [1],
    });
    expect(Object.isFrozen(s.parseSchema(defObj, undefined).a)).toBe(true);
    expect(
      s.toJsonSchema(s.obj({ x: defObj }), {
        mode: "wire",
        stubs: { S: "See S." },
      }),
    ).toMatchObject({
      properties: {
        x: { type: "object", description: "See S.", default: { a: [1] } },
      },
      required: [],
    });
    const optRef = s.obj({
      n: s.refine(s.optional(s.str({ min: 1 })), () => []),
    });
    expect(s.parseSchema(optRef, {})).toEqual({});
    expect(s.toJsonSchema(optRef).required).toEqual([]);

    let visited = 0;
    const counter = s.refine(s.int(), () => {
      visited++;
      return [];
    });
    expect(
      fields(() => s.parseSchema(s.arr(counter, { max: 2 }), [1, 2, 3])),
    ).toEqual([{ path: "$", reason: "max 2 items" }]);
    expect(visited).toBe(0);
    expect(
      fields(() =>
        s.parseSchema(
          s.arr(s.int()),
          Array.from({ length: 150 }, () => "x"),
        ),
      ),
    ).toHaveLength(100);
  });

  it("uses exact-keys wording, discriminatedUnion paths, and refine prefixing", () => {
    const flat = s.obj({ a: s.str(), b: s.int({ min: 1 }) });
    expect(fields(() => s.parseSchema(flat, null))).toEqual([
      { path: "$", reason: "must be an object" },
    ]);
    expect(fields(() => s.parseSchema(flat, { b: 2, c: 3 }))).toEqual([
      { path: "a", reason: "missing required field" },
      { path: "c", reason: "unexpected field" },
    ]);
    const op = s.discriminatedUnion("operation", [
      s.obj({
        operation: s.lit("create"),
        request: s.obj({ name: s.str({ min: 1 }) }),
      }),
      s.obj({
        operation: s.enumOf(["add", "remove"]),
        request: s.obj({
          folder_id: s.uuid(),
          ids: s.arr(s.uuid(), { min: 1 }),
        }),
      }),
    ]);
    expect(fields(() => s.parseSchema(op, "nope"))).toEqual([
      { path: "$", reason: "must be an object" },
    ]);
    expect(
      fields(() =>
        s.parseSchema(op, {
          operation: "add",
          request: { folder_id: "bad", ids: [] },
        }),
      ).map((f) => f.path),
    ).toEqual(["request.folder_id", "request.ids"]);
    const wrapped = s.obj({ filter: years });
    expect(
      fields(() =>
        s.parseSchema(wrapped, { filter: { from: 2030, to: 2020 } }),
      ),
    ).toEqual([{ path: "filter.from", reason: "from > to" }]);
  });

  it("matches contract text(), tagText, folder name, tagInteger, and year range", () => {
    const samples = [
      "  e\u0301  ",
      "ok",
      "",
      "   ",
      "X\n",
      " X\t",
      "\u0085X",
      "a\nb",
      "a\x00b",
      "a\u200bb",
      "a\ud800",
    ];
    const dslContract = s.str({ min: 1, noControl: "contract" });
    const dslTag = s.str({ min: 1, max: 128, noControl: "tag" });
    const dslFolder = s.str({ min: 1, max: 128, noControl: "folder" });
    for (const v of samples) {
      expect(
        ok(() => s.parseSchema(dslContract, v)),
        `contract:${JSON.stringify(v)}`,
      ).toBe(
        ok(() => parseLiteratureMetadata({ ...EMPTY_METADATA, title: v })),
      );
      expect(
        ok(() => s.parseSchema(dslTag, v)),
        `tag:${JSON.stringify(v)}`,
      ).toBe(ok(() => tagText(v, false, 128)));
      expect(
        ok(() => s.parseSchema(dslFolder, v)),
        `folder:${JSON.stringify(v)}`,
      ).toBe(
        ok(() =>
          parseFolderOperation({ operation: "create", request: { name: v } }),
        ),
      );
    }
    expect(s.parseSchema(dslFolder, "a\ud800")).toBe("a\ud800");
    expect(s.parseSchema(dslContract, "X\n")).toBe("X");
    for (const v of [1, 42, 0, -1, 1.5, NaN, 2 ** 53, "1"])
      expect(
        ok(() => s.parseSchema(s.int({ min: 1 }), v)),
        String(v),
      ).toBe(ok(() => tagInteger(v, 1)));
    for (const [from, to] of [
      [2020, 2024],
      [2025, 2020],
      [0, 2020],
    ] as const)
      expect(ok(() => s.parseSchema(years, { from, to }))).toBe(
        ok(() =>
          parseLibrarySearchRequest({
            query: { publication_year_from: from, publication_year_to: to },
          }),
        ),
      );
  });

  it("satisfies parseSchema accepts => Ajv2020(strict) accepts across all constructs", () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    const normPat = s.str({ pattern: /^[a-z]+$/, trim: true, nfc: true });
    expect(s.toJsonSchema(normPat)).not.toHaveProperty("pattern");
    expect(s.toJsonSchema(s.str({ pattern: /^[a-z]+$/ }))).toHaveProperty(
      "pattern",
      "^[a-z]+$",
    );
    expect(s.toJsonSchema(s.int())).toEqual({
      type: "integer",
      minimum: Number.MIN_SAFE_INTEGER,
      maximum: Number.MAX_SAFE_INTEGER,
    });
    expect(s.toJsonSchema(s.str({ min: 2 })).minLength).toBe(1);
    expect(
      s.toJsonSchema(s.str({ min: 1, max: 3, noControl: "contract" })),
    ).not.toHaveProperty("maxLength");
    const u = s.union([s.int({ min: 1 }), s.num()]);
    expect(s.toJsonSchema(u)).toHaveProperty("anyOf");

    const cases: readonly [s.Schema<unknown>, readonly unknown[]][] = [
      [normPat, ["  abc  ", "cafe\u0301", "123"]],
      [s.str({ min: 2 }), ["\ud83d\ude00", "ab", "a"]],
      [s.str({ min: 1, max: 3, noControl: "contract" }), ["  X\n", "a\nb"]],
      [s.str({ max: 5, noControl: "folder" }), ["a\ud800", "a\u200bb"]],
      [s.str({ max: 5, noControl: "tag" }), ["ok", "a\nb", "a\ud800"]],
      [s.str({ noControl: "multiline" }), ["a\nb\tc", "a\x00b"]],
      [u, [5, 1.5, -2, Infinity, "x"]],
      [s.int(), [0, Number.MAX_SAFE_INTEGER, 2 ** 53, 1.5]],
      [s.num(), [0, -3.5, Infinity, NaN]],
      [
        s.arr(s.str(), { unique: true }),
        [
          ["a", "b"],
          ["a", "a"],
        ],
      ],
      [
        s.obj({ a: s.int(), opt: s.optional(s.str()) }),
        [
          { a: 1 },
          { a: 1, opt: "x" },
          { a: 1, opt: null },
          JSON.parse('{"a":1,"__proto__":{"x":1}}'),
          null,
          [],
        ],
      ],
      [s.obj({ a: s.int() }, { exact: false }), [{ a: 1, extra: true }, "x"]],
      [
        s.obj({ d: s.defaulted(s.nullable(s.int()), null) }),
        [{}, { d: null }, { d: 3 }, { d: "x" }],
      ],
      [
        s.discriminatedUnion("k", [
          s.obj({ k: s.lit("a"), x: s.int() }),
          s.obj({ k: s.lit("b"), y: s.str() }),
        ]),
        [
          { k: "a", x: 1 },
          { k: "a" },
          { k: "a", x: 1, extra: 1 },
          { k: "z" },
          1,
        ],
      ],
    ];
    for (const [schema, inputs] of cases) {
      const validate = ajv.compile(s.toJsonSchema(schema, { mode: "strict" }));
      for (const input of inputs)
        if (ok(() => s.parseSchema(schema, input)))
          expect(validate(input), JSON.stringify(input)).toBe(true);
    }
    const protoSchema = s.obj({ ["__proto__"]: s.obj({ x: s.int() }) });
    const parsedProto = s.parseSchema(
      protoSchema,
      JSON.parse('{"__proto__":{"x":1}}'),
    );
    expect(
      Object.getOwnPropertyDescriptor(parsedProto, "__proto__")?.value,
    ).toEqual({ x: 1 });
    expect(Object.getPrototypeOf(parsedProto)).toBe(Object.prototype);
    expect(
      fields(() =>
        s.parseSchema(
          s.obj({ a: s.int() }),
          JSON.parse('{"a":1,"__proto__":{"x":1}}'),
        ),
      ),
    ).toEqual([{ path: "__proto__", reason: "unexpected field" }]);
  });

  it("preserves parseLibraryQuery valid normalization and invalid rejection parity", () => {
    const {
      subject_terms: _st,
      intake_batch_ids: _ib,
      ...baseQ
    } = parseLibrarySearchRequest({ query: {} }).query;
    void _st;
    void _ib;
    const minimal = parseLibraryQuery(baseQ);
    expect(Object.isFrozen(minimal)).toBe(true);
    expect(minimal.intake_batch_ids).toEqual([]);
    expect(minimal.subject_terms).toEqual([]);
    expect(minimal).not.toHaveProperty("has_primary_pdf");

    const full = parseLibraryQuery({
      ...baseQ,
      text: "  caf\u0065\u0301  ",
      author_orcids: [" 0000-0002-1694-233x "],
      identifiers: [
        { namespace: "isbn", value: "978-0-13-110362-7" },
        { namespace: " DOI ", value: "DOI:10.1234/Test.1" },
      ],
      publication_year_from: 2020,
      publication_year_to: 2024,
      publication_forms: ["journal-article"],
      article_kinds: ["review"],
      version_roles: ["published"],
      statuses: ["READY"],
      missing_steps: ["primary-pdf"],
      needs_manual_pdf: false,
      intake_batch_ids: [ID],
      discovery_run_ids: [ID],
      subject_terms: ["  optics  "],
      collection_scope: "collected",
      min_material_level: "text",
      has_primary_pdf: true,
      needs_metadata: false,
      text_levels: ["proofread", "draft", "draft"],
      has_draft_differences: true,
      has_image_only_pages: false,
      cited_by_results: true,
      has_unfound_citations: false,
      tags: { ids: ["  tag-1  "], mode: "primary" },
      folder: { id: ID, include_descendants: true },
      recently_opened: true,
      deleted: false,
    });
    expect(full.text).toBe("café");
    expect(full.author_orcids).toEqual(["0000-0002-1694-233X"]);
    expect(full.identifiers).toEqual([
      { namespace: "isbn", value: "978-0-13-110362-7" },
      { namespace: "doi", value: "10.1234/test.1" },
    ]);
    expect(full.subject_terms).toEqual(["optics"]);
    expect(full.text_levels).toEqual(["draft", "proofread"]);
    expect(full.tags).toEqual({ ids: ["tag-1"], mode: "primary" });

    const stripped = parseLibraryQuery({
      ...baseQ,
      min_material_level: null,
      has_primary_pdf: null,
      text_levels: [],
      has_draft_differences: null,
      has_image_only_pages: null,
      cited_by_results: null,
      has_unfound_citations: null,
      folder: null,
    });
    for (const k of [
      "min_material_level",
      "has_primary_pdf",
      "text_levels",
      "has_draft_differences",
      "has_image_only_pages",
      "cited_by_results",
      "has_unfound_citations",
    ])
      expect(stripped).not.toHaveProperty(k);
    expect(stripped.folder).toBeNull();

    const FULL_ORACLE =
      '{"collection_scope":"collected","needs_metadata":false,"has_primary_pdf":true,"text":"café","title":null,"author":null,"author_orcids":["0000-0002-1694-233X"],"identifiers":[{"namespace":"isbn","value":"978-0-13-110362-7"},{"namespace":"doi","value":"10.1234/test.1"}],"publication_year_from":2020,"publication_year_to":2024,"venue":null,"publisher":null,"publication_forms":["journal-article"],"article_kinds":["review"],"languages":["en"],"intake_batch_ids":["00000000-0000-0000-0000-000000000001"],"subject_terms":["optics"],"keywords":["k"],"version_roles":["published"],"statuses":["READY"],"missing_steps":["primary-pdf"],"needs_manual_pdf":false,"tags":{"ids":["tag-1"],"mode":"primary"},"folder":{"id":"00000000-0000-0000-0000-000000000001","include_descendants":true},"recently_opened":true,"deleted":false,"discovery_run_ids":["00000000-0000-0000-0000-000000000001"],"min_material_level":"text","text_levels":["draft","proofread"],"has_draft_differences":true,"has_image_only_pages":false,"cited_by_results":true,"has_unfound_citations":false}';
    const STRIPPED_ORACLE =
      '{"collection_scope":"all","needs_metadata":false,"text":"café","title":null,"author":null,"author_orcids":["0000-0002-1694-233X"],"identifiers":[{"namespace":"isbn","value":"978-0-13-110362-7"},{"namespace":"doi","value":"10.1234/test.1"}],"publication_year_from":2020,"publication_year_to":2024,"venue":null,"publisher":null,"publication_forms":["journal-article"],"article_kinds":["review"],"languages":["en"],"intake_batch_ids":["00000000-0000-0000-0000-000000000001"],"subject_terms":["optics"],"keywords":["k"],"version_roles":["published"],"statuses":["READY"],"missing_steps":["primary-pdf"],"needs_manual_pdf":false,"tags":{"ids":["tag-1"],"mode":"primary"},"folder":null,"recently_opened":true,"deleted":false,"discovery_run_ids":["00000000-0000-0000-0000-000000000001"]}';
    const fullInput = {
      ...baseQ,
      text: "  caf\u0065\u0301  ",
      author_orcids: [" 0000-0002-1694-233x "],
      identifiers: [
        { namespace: "isbn", value: "978-0-13-110362-7" },
        { namespace: " DOI ", value: "DOI:10.1234/Test.1" },
      ],
      publication_year_from: 2020,
      publication_year_to: 2024,
      publication_forms: ["journal-article"],
      article_kinds: ["review"],
      languages: ["en"],
      intake_batch_ids: [ID],
      subject_terms: ["  optics  "],
      keywords: ["k"],
      version_roles: ["published"],
      statuses: ["READY"],
      missing_steps: ["primary-pdf"],
      needs_manual_pdf: false,
      discovery_run_ids: [ID],
      collection_scope: "collected",
      min_material_level: "text",
      has_primary_pdf: true,
      needs_metadata: false,
      text_levels: ["proofread", "draft", "draft"],
      has_draft_differences: true,
      has_image_only_pages: false,
      cited_by_results: true,
      has_unfound_citations: false,
      tags: { ids: ["  tag-1  "], mode: "primary" },
      folder: { id: ID, include_descendants: true },
      recently_opened: true,
      deleted: false,
    };
    expect(JSON.stringify(parseLibraryQuery(fullInput))).toBe(FULL_ORACLE);
    expect(
      JSON.stringify(
        parseLibraryQuery({
          ...fullInput,
          collection_scope: "all",
          has_primary_pdf: null,
          min_material_level: null,
          text_levels: [],
          has_draft_differences: null,
          has_image_only_pages: null,
          cited_by_results: null,
          has_unfound_citations: null,
          folder: null,
        }),
      ),
    ).toBe(STRIPPED_ORACLE);

    for (const bad of [
      null,
      [],
      { ...baseQ, extra: 1 },
      { ...baseQ, publication_year_from: 0 },
      { ...baseQ, publication_year_to: 10000 },
      { ...baseQ, publication_year_from: 2025, publication_year_to: 2020 },
      { ...baseQ, collection_scope: null },
      { ...baseQ, needs_metadata: null },
      { ...baseQ, recently_opened: null },
      { ...baseQ, deleted: null },
      { ...baseQ, text_levels: null },
      { ...baseQ, text_levels: ["bad"] },
      { ...baseQ, tags: null },
      { ...baseQ, tags: { ids: Array(65).fill("t"), mode: "any" } },
      { ...baseQ, tags: { ids: ["x".repeat(257)], mode: "any" } },
      { ...baseQ, tags: { ids: ["t"], mode: "bad" } },
      { ...baseQ, author_orcids: ["0000-0002-1825-0090"] },
      { ...baseQ, identifiers: [{ namespace: "doi", value: "bad" }] },
      { ...baseQ, intake_batch_ids: ["bad-uuid"] },
      { ...baseQ, text: "   " },
      { ...baseQ, text: "a\u0000b" },
    ]) {
      let caught: unknown;
      try {
        parseLibraryQuery(bad);
      } catch (e) {
        caught = e;
      }
      expect(caught, JSON.stringify(bad)).toBeInstanceOf(
        ContractValidationError,
      );
      expect((caught as ContractValidationError).code).toBe("invalid-contract");
    }

    // Every migrated MCP tool strict schema compiles under Ajv2020 and accepts valid samples.
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    const toolCases: readonly [s.Schema<unknown>, readonly unknown[]][] = [
      [
        SEARCH_LIBRARY_TOOL_SCHEMA,
        [
          { text: "optics", limit: 20, cursor: null },
          { text: null },
          { query: {} },
          {
            query: {
              identifiers: [{ namespace: "isbn", value: "978-0-13-110362-7" }],
              author_orcids: [" 0000-0002-1694-233x "],
              min_material_level: null,
              text_levels: [],
              folder: null,
            },
            sort: "deleted-desc",
            limit: 100,
          },
        ],
      ],
      [LIBRARY_COUNTS_TOOL_SCHEMA, [{ query: {} }, { query: { text: "a" } }]],
      [
        COLLECT_LITERATURES_TOOL_SCHEMA,
        [
          { selector: { kind: "literatures", literature_ids: [ID, ID] } },
          { selector: { kind: "query", query: {} } },
        ],
      ],
      [
        ACQUIRE_PDF_PREVIEW_TOOL_SCHEMA,
        [
          { selector: { kind: "literatures", literature_ids: [ID, ID] } },
          {
            selector: {
              kind: "query",
              query: {},
              sort: "collected-desc",
              limit: null,
            },
          },
        ],
      ],
      [
        SHARED_VIEW_SHOW_TOOL_SCHEMA,
        [
          {
            target: {
              kind: "literature",
              literature_id: ID,
              location: {
                pdf: { sha256: HASH, page: 1, rects: [[0, 0, 10, 10]] },
              },
            },
            note: "  " + "a".repeat(198) + "  ",
          },
          { target: { kind: "scope", query: {} }, note: "ok" },
          { target: { kind: "address", address: "/?view=lib" }, note: "ok" },
        ],
      ],
    ];
    for (const [schema, samples] of toolCases) {
      const validate = ajv.compile(s.toJsonSchema(schema, { mode: "strict" }));
      for (const sample of samples)
        expect(validate(sample), JSON.stringify(sample)).toBe(true);
    }
    const wireStub = s.toJsonSchema(LIBRARY_COUNTS_TOOL_SCHEMA, {
      mode: "wire",
      stubs: LIBRARY_QUERY_STUBS,
    }) as { properties: { query: Record<string, unknown> } };
    expect(wireStub.properties.query).not.toHaveProperty("properties");
    expect(String(wireStub.properties.query.description)).toContain(
      "search_library.query",
    );
  });

  it("projects compact wire signatures across primitives, unions, truncation, and matches strict branches", () => {
    const sample = s.obj({
      id: s.uuid(),
      h: s.sha256(),
      name: s.str({ min: 1, max: 64, description: "label" }),
      minS: s.str({ min: 2 }),
      maxS: s.str({ max: 9 }),
      anyS: s.str(),
      lim: s.optional(s.int({ min: 1, max: 200 })),
      score: s.defaulted(s.num({ min: 0, max: 1 }), 0.5),
      flag: s.bool(),
      ext: s.jsonValue(),
      ver: s.lit(1),
      mode: s.nullable(s.enumOf(["primary", "any"])),
      vec: s.arr(s.num(), { min: 4, max: 4 }),
      tags: s.arr(s.str(), { min: 1, unique: true }),
    });
    expect(s.toWireSignature(sample)).toBe(
      '{id:uuid,h:sha256,name:str 1..64 "label",minS:str 2..,maxS:str ..9,anyS:str,lim?:int 1..200,score?:num 0..1=0.5,flag:bool,ext:any,ver:1,mode:primary|"any"|null,vec:[num]4,tags:[str]1.. unique}',
    );
    const kindDu = s.discriminatedUnion("kind", [
      s.obj({ kind: s.lit("ids"), ids: s.arr(s.uuid(), { min: 1 }) }),
      s.obj({ kind: s.lit("empty") }),
    ]);
    expect(s.toWireSignature(kindDu)).toBe(
      "{kind:ids,ids:[uuid]1..}|{kind:empty}",
    );
    const optReqEnv = s.discriminatedUnion("operation", [
      s.obj({
        operation: s.lit("a"),
        request: s.optional(s.obj({ x: s.int() })),
      }),
      s.obj({
        operation: s.enumOf(["b", "c"]),
        request: s.obj({ y: s.uuid() }),
      }),
    ]);
    expect(s.toJsonSchema(optReqEnv, { mode: "wire" })).toEqual({
      type: "object",
      properties: {
        operation: { enum: ["a", "b", "c"] },
        request: { type: "object", description: "a{x:int}?|(b|c){y:uuid}" },
      },
      required: ["operation"],
      additionalProperties: false,
    });
    const stubEnv = s.discriminatedUnion("operation", [
      s.obj({
        operation: s.lit("find"),
        request: s.obj({
          query: s.obj({ a: s.str({ max: 2000 }) }, { stubKey: "Big" }),
        }),
      }),
      s.obj({ operation: s.lit("ping"), request: s.obj({}) }),
    ]);
    expect(s.toWireSignature(stubEnv, { stubs: { Big: "See Big." } })).toBe(
      "find{query:See Big.}|ping{}",
    );
    expect(
      s.toJsonSchema(
        s.obj({ items: s.arr(s.int(), { wireSignature: true }) }),
        { mode: "wire" },
      ),
    ).toEqual({
      type: "object",
      properties: { items: { type: "array", description: "[int]" } },
      required: ["items"],
      additionalProperties: false,
    });
    expect(() =>
      s.toJsonSchema(s.obj({ x: s.str({ wireSignature: true }) }), {
        mode: "wire",
      }),
    ).toThrow("object or array");
    const deep = s.obj({
      a: s.obj({ b: s.obj({ c: s.obj({ d: s.int() }) }) }),
    });
    const depthCut = s.toWireSignature(deep, { maxDepth: 3 });
    expect(depthCut).toContain("{…}");
    expect(depthCut.endsWith("…; more_tools({tool})")).toBe(true);
    const threeWay = s.discriminatedUnion("operation", [
      s.obj({
        operation: s.lit("a"),
        request: s.optional(s.obj({ x: s.int() })),
      }),
      s.obj({
        operation: s.enumOf(["b", "c"]),
        request: s.obj({ y: s.uuid() }),
      }),
      s.obj({ operation: s.lit("d"), request: s.obj({ z: s.str() }) }),
    ]);
    const branchCut = s.toWireSignature(threeWay, { maxLen: 31 });
    expect(branchCut).toBe("a{x:int}?…; more_tools({tool})");

    const splitTop = (src: string, sep: string) => {
      const out: string[] = [];
      let d = 0,
        inStr = false,
        start = 0;
      for (let i = 0; i < src.length; i++) {
        const ch = src[i]!;
        if (inStr) {
          if (ch === "\\") i++;
          else if (ch === '"') inStr = false;
        } else if (ch === '"') inStr = true;
        else if (ch === "{" || ch === "[" || ch === "(") d++;
        else if (ch === "}" || ch === "]" || ch === ")") d--;
        else if (ch === sep && d === 0) {
          out.push(src.slice(start, i));
          start = i + 1;
        }
      }
      if (src) out.push(src.slice(start));
      return out;
    };
    const parseSigBranches = (sig: string) => {
      const clean = sig.replace(/…; more_tools\(\{tool\}\)$/u, "");
      const out = new Map<string, { keys: string[]; required: string[] }>();
      for (const part of splitTop(clean, "|")) {
        const open = part.indexOf("{");
        const close = part.lastIndexOf("}");
        const rawTag = part.slice(0, open).replace(/^\(|\)$/gu, "");
        const body = part.slice(open + 1, close);
        const entries = body ? splitTop(body, ",") : [];
        const keys: string[] = [];
        const required: string[] = [];
        for (const e of entries) {
          const m = /^([a-z_][a-z0-9_]*)(\?)?:/u.exec(e)!;
          keys.push(m[1]!);
          if (!m[2]) required.push(m[1]!);
        }
        for (const op of rawTag.split("|")) out.set(op, { keys, required });
      }
      return out;
    };
    for (const [label, schema] of [
      ["tags_query", TAGS_QUERY_TOOL_SCHEMA],
      ["folders_query", FOLDERS_QUERY_TOOL_SCHEMA],
      ["folders_manage", FOLDERS_MANAGE_TOOL_SCHEMA],
      ["marks_query", MARKS_QUERY_TOOL_SCHEMA],
      ["marks_manage", MARKS_MANAGE_TOOL_SCHEMA],
      ["notes_query", NOTES_QUERY_TOOL_SCHEMA],
    ] as const) {
      const sig = s.toWireSignature(schema, { stubs: LIBRARY_QUERY_STUBS });
      expect(
        s.DEFAULT_SIG_LEN - sig.length,
        `${label} headroom`,
      ).toBeGreaterThanOrEqual(100);
      const sigBranches = parseSigBranches(sig);
      const strict = s.toJsonSchema(schema, { mode: "strict" }) as {
        oneOf: {
          properties: {
            operation: { const?: string; enum?: string[] };
            request: {
              properties: Record<string, unknown>;
              required: string[];
            };
          };
        }[];
      };
      const strictOps = new Map<
        string,
        { keys: string[]; required: string[] }
      >();
      for (const b of strict.oneOf) {
        const ops =
          b.properties.operation.const !== undefined
            ? [b.properties.operation.const]
            : b.properties.operation.enum!;
        for (const op of ops)
          strictOps.set(op, {
            keys: Object.keys(b.properties.request.properties),
            required: b.properties.request.required,
          });
      }
      expect(sigBranches, label).toEqual(strictOps);
    }
    expect(
      s.toWireSignature(MARKS_MANAGE_TOOL_SCHEMA, {
        stubs: LIBRARY_QUERY_STUBS,
      }),
    ).toContain('"at least 1 field besides mark_id"');
  });
});
