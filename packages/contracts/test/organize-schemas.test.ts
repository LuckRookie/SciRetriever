import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import {
  ContractValidationError,
  FOLDERS_MANAGE_TOOL_SCHEMA,
  FOLDERS_QUERY_TOOL_SCHEMA,
  MARKS_MANAGE_TOOL_SCHEMA,
  MARKS_QUERY_TOOL_SCHEMA,
  NOTES_QUERY_TOOL_SCHEMA,
  TAGS_QUERY_TOOL_SCHEMA,
  parseFolderOperation,
  parseMarkOperation,
  parseMarkPdfAnchor,
  parseMarkTarget,
  parseNoteOperation,
  parseTagQueryOperation,
  toJsonSchema,
  type Schema,
} from "../src/index.js";

const ID = "00000000-0000-0000-0000-000000000001";
const ID2 = "00000000-0000-0000-0000-000000000002";
const HASH = "a".repeat(64);
const serverReq = createRequire(
  new URL("../../../apps/server/package.json", import.meta.url),
);
export const { Ajv2020 } = serverReq("ajv/dist/2020.js") as {
  Ajv2020: new (o: { strict: boolean; allErrors: boolean }) => {
    compile(schema: Record<string, unknown>): (data: unknown) => boolean;
  };
};

function expectInvalid(fn: () => unknown, label: string) {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught, label).toBeInstanceOf(ContractValidationError);
  expect((caught as ContractValidationError).code, label).toBe(
    "invalid-contract",
  );
}

describe("organize core tool schemas byte-for-byte parity (baseline from 5b62d814)", () => {
  it("matches exact JSON output and error codes for folders, marks, and notes", () => {
    const folderCases: readonly [unknown, string][] = [
      [
        {
          operation: "list",
          request: { name: "  caf\u0065\u0301  ", limit: 20, cursor: null },
        },
        '{"operation":"list","request":{"name":"café","limit":20,"cursor":null}}',
      ],
      [
        { operation: "export", request: { cursor: null, limit: 100 } },
        '{"operation":"export","request":{"cursor":null,"limit":100}}',
      ],
      [
        { operation: "create", request: { name: "  Inbox  " } },
        '{"operation":"create","request":{"name":"Inbox","parent_id":null,"position":null}}',
      ],
      [
        {
          operation: "create",
          request: { name: "A", parent_id: null, position: null },
        },
        '{"operation":"create","request":{"name":"A","parent_id":null,"position":null}}',
      ],
      [
        { operation: "rename", request: { folder_id: ID, name: "New" } },
        `{"operation":"rename","request":{"folder_id":"${ID}","name":"New"}}`,
      ],
      [
        {
          operation: "move",
          request: { folder_id: ID, parent_id: null, position: 2 },
        },
        `{"operation":"move","request":{"folder_id":"${ID}","parent_id":null,"position":2}}`,
      ],
      [
        { operation: "delete", request: { folder_id: ID } },
        `{"operation":"delete","request":{"folder_id":"${ID}"}}`,
      ],
      [
        { operation: "delete-preview", request: { folder_id: ID } },
        `{"operation":"delete-preview","request":{"folder_id":"${ID}"}}`,
      ],
      [
        {
          operation: "add",
          request: { folder_id: ID, literature_ids: [ID, ID2, ID] },
        },
        `{"operation":"add","request":{"folder_id":"${ID}","literature_ids":["${ID}","${ID2}"]}}`,
      ],
    ];
    for (const [input, oracle] of folderCases)
      expect(JSON.stringify(parseFolderOperation(input))).toBe(oracle);

    const markCases: readonly [
      unknown,
      { allowQuoteOnly?: boolean } | undefined,
      string,
    ][] = [
      [
        { operation: "list", request: { literature_id: ID } },
        undefined,
        `{"operation":"list","request":{"literature_id":"${ID}"}}`,
      ],
      [
        { operation: "export", request: { literature_id: ID, format: "json" } },
        undefined,
        `{"operation":"export","request":{"literature_id":"${ID}","format":"json"}}`,
      ],
      [
        {
          operation: "create",
          request: {
            literature_id: ID,
            kind: "highlight",
            color: "yellow",
            quote: "  caf\u0065\u0301  ",
            prefix: "pre",
            suffix: "suf",
            document_version_id: ID2,
          },
        },
        { allowQuoteOnly: true },
        `{"operation":"create","request":{"literature_id":"${ID}","kind":"highlight","color":"yellow","note":"","quote":"  café  ","quote_prefix":"pre","quote_suffix":"suf","pdf":null,"document":null,"document_version_id":"${ID2}","mark_id":null}}`,
      ],
      [
        {
          operation: "create",
          request: {
            literature_id: ID,
            kind: "region",
            color: "blue",
            note: "n\n",
            pdf: { sha256: HASH, page: 1, rects: [[1.234, 2, 10.567, 5]] },
            mark_id: ID2,
          },
        },
        undefined,
        `{"operation":"create","request":{"literature_id":"${ID}","kind":"region","color":"blue","note":"n\\n","quote":"","quote_prefix":"","quote_suffix":"","pdf":{"sha256":"${HASH}","page":1,"rects":[[1.23,2,10.57,5]]},"document":null,"mark_id":"${ID2}"}}`,
      ],
      [
        {
          operation: "create",
          request: {
            literature_id: ID,
            kind: "highlight",
            color: "green",
            quote: "q",
            quote_prefix: "p",
            quote_suffix: "s",
            document: { document_version_id: ID2, start_utf8: 0, end_utf8: 5 },
            pdf: null,
            document_version_id: ID2,
          },
        },
        undefined,
        `{"operation":"create","request":{"literature_id":"${ID}","kind":"highlight","color":"green","note":"","quote":"q","quote_prefix":"p","quote_suffix":"s","pdf":null,"document":{"document_version_id":"${ID2}","start_utf8":0,"end_utf8":5},"document_version_id":"${ID2}","mark_id":null}}`,
      ],
      [
        {
          operation: "update",
          request: { mark_id: ID, color: "red", note: "x" },
        },
        undefined,
        `{"operation":"update","request":{"mark_id":"${ID}","color":"red","note":"x"}}`,
      ],
      [
        { operation: "delete", request: { mark_id: ID } },
        undefined,
        `{"operation":"delete","request":{"mark_id":"${ID}"}}`,
      ],
      [
        { operation: "restore", request: { mark_id: ID } },
        undefined,
        `{"operation":"restore","request":{"mark_id":"${ID}"}}`,
      ],
      [
        {
          operation: "place",
          request: {
            mark_id: ID,
            target: {
              pdf: {
                sha256: HASH,
                page: 1,
                rects: [[0, 0, 10, 10]],
                continued: { page: 2, rects: [[0, 0, 5, 5]] },
              },
            },
            similarity: 0.85,
            method: "mark-locate-v1",
          },
        },
        undefined,
        `{"operation":"place","request":{"mark_id":"${ID}","target":{"pdf":{"sha256":"${HASH}","page":1,"rects":[[0,0,10,10]],"continued":{"page":2,"rects":[[0,0,5,5]]}}},"similarity":0.85,"method":"mark-locate-v1"}}`,
      ],
      ...(
        ["note", "quote_prefix", "quote_suffix", "prefix", "suffix"] as const
      ).map((f): [unknown, undefined, string] => [
        {
          operation: "create",
          request: {
            literature_id: ID,
            kind: "highlight",
            color: "yellow",
            quote: "q",
            [f]: null,
            document: { document_version_id: ID2, start_utf8: 0, end_utf8: 5 },
          },
        },
        undefined,
        `{"operation":"create","request":{"literature_id":"${ID}","kind":"highlight","color":"yellow","note":"","quote":"q","quote_prefix":"","quote_suffix":"","pdf":null,"document":{"document_version_id":"${ID2}","start_utf8":0,"end_utf8":5},"mark_id":null}}`,
      ]),
      [
        {
          operation: "create",
          request: {
            literature_id: ID,
            kind: "region",
            color: "yellow",
            note: null,
            quote: null,
            quote_prefix: null,
            quote_suffix: null,
            prefix: null,
            suffix: null,
            pdf: { sha256: HASH, page: 1, rects: [[0, 0, 10, 10]] },
          },
        },
        undefined,
        `{"operation":"create","request":{"literature_id":"${ID}","kind":"region","color":"yellow","note":"","quote":"","quote_prefix":"","quote_suffix":"","pdf":{"sha256":"${HASH}","page":1,"rects":[[0,0,10,10]]},"document":null,"mark_id":null}}`,
      ],
      [
        {
          operation: "create",
          request: {
            literature_id: ID,
            kind: "highlight",
            color: "yellow",
            quote: "q",
            prefix: null,
            quote_prefix: "",
            document: { document_version_id: ID2, start_utf8: 0, end_utf8: 5 },
          },
        },
        undefined,
        `{"operation":"create","request":{"literature_id":"${ID}","kind":"highlight","color":"yellow","note":"","quote":"q","quote_prefix":"","quote_suffix":"","pdf":null,"document":{"document_version_id":"${ID2}","start_utf8":0,"end_utf8":5},"mark_id":null}}`,
      ],
      [
        {
          operation: "create",
          request: {
            literature_id: ID,
            kind: "highlight",
            color: "yellow",
            quote: "q",
            quote_prefix: "same",
            prefix: "same",
            document: { document_version_id: ID2, start_utf8: 0, end_utf8: 5 },
          },
        },
        undefined,
        `{"operation":"create","request":{"literature_id":"${ID}","kind":"highlight","color":"yellow","note":"","quote":"q","quote_prefix":"same","quote_suffix":"","pdf":null,"document":{"document_version_id":"${ID2}","start_utf8":0,"end_utf8":5},"mark_id":null}}`,
      ],
      [
        {
          operation: "create",
          request: {
            literature_id: ID,
            kind: "region",
            color: "blue",
            pdf: {
              sha256: HASH,
              page: 1,
              rects: [[10.006, 0.004, 10.006, 5.004]],
            },
          },
        },
        undefined,
        `{"operation":"create","request":{"literature_id":"${ID}","kind":"region","color":"blue","note":"","quote":"","quote_prefix":"","quote_suffix":"","pdf":{"sha256":"${HASH}","page":1,"rects":[[10.01,0,10.01,5]]},"document":null,"mark_id":null}}`,
      ],
      [
        {
          operation: "place",
          request: {
            mark_id: ID,
            target: {
              document: {
                document_version_id: ID2,
                start_utf8: 2,
                end_utf8: 9,
              },
            },
            similarity: 0.9,
            method: "mark-locate-v1",
          },
        },
        undefined,
        `{"operation":"place","request":{"mark_id":"${ID}","target":{"document":{"document_version_id":"${ID2}","start_utf8":2,"end_utf8":9}},"similarity":0.9,"method":"mark-locate-v1"}}`,
      ],
    ];
    for (const [input, opts, oracle] of markCases)
      expect(JSON.stringify(parseMarkOperation(input, opts))).toBe(oracle);

    const noteCases: readonly [unknown, string][] = [
      [
        {
          operation: "list",
          request: { literature_id: ID, include_removed: true },
        },
        `{"operation":"list","request":{"literature_id":"${ID}","include_removed":true}}`,
      ],
      [
        { operation: "list", request: { literature_id: ID } },
        `{"operation":"list","request":{"literature_id":"${ID}"}}`,
      ],
      [
        { operation: "read", request: { note_id: ID } },
        `{"operation":"read","request":{"note_id":"${ID}"}}`,
      ],
      [
        {
          operation: "export",
          request: { literature_id: ID, format: "markdown" },
        },
        `{"operation":"export","request":{"literature_id":"${ID}","format":"markdown"}}`,
      ],
      [
        { operation: "export-all", request: {} },
        '{"operation":"export-all","request":{"cursor":null,"limit":100}}',
      ],
      [
        { operation: "export-all", request: { cursor: "c1", limit: 50 } },
        '{"operation":"export-all","request":{"cursor":"c1","limit":50}}',
      ],
      [
        {
          operation: "create",
          request: { literature_id: ID, title: null, body: "hi" },
        },
        `{"operation":"create","request":{"literature_id":"${ID}","title":null,"body":"hi"}}`,
      ],
      [
        {
          operation: "update",
          request: { note_id: ID, expected_revision: 1, body: "u" },
        },
        `{"operation":"update","request":{"note_id":"${ID}","expected_revision":1,"body":"u"}}`,
      ],
      [
        { operation: "remove", request: { note_id: ID } },
        `{"operation":"remove","request":{"note_id":"${ID}"}}`,
      ],
    ];
    for (const [input, oracle] of noteCases)
      expect(JSON.stringify(parseNoteOperation(input))).toBe(oracle);

    for (const bad of [
      null,
      { operation: "nope", request: {} },
      { operation: "list", request: { extra: 1 } },
      { operation: "create", request: { name: "   " } },
      { operation: "add", request: { folder_id: ID, literature_ids: [] } },
      { operation: "export", request: { cursor: null, limit: 1001 } },
    ])
      expectInvalid(
        () => parseFolderOperation(bad),
        `folder:${JSON.stringify(bad)}`,
      );

    for (const bad of [
      null,
      { operation: "nope", request: {} },
      {
        operation: "create",
        request: {
          literature_id: ID,
          kind: "highlight",
          color: "yellow",
          quote: "q",
        },
      },
      {
        operation: "create",
        request: {
          literature_id: ID,
          kind: "highlight",
          color: "yellow",
          quote: "q",
          quote_prefix: "a",
          prefix: "b",
          document: { document_version_id: ID2, start_utf8: 0, end_utf8: 5 },
        },
      },
      {
        operation: "create",
        request: {
          literature_id: ID,
          kind: "highlight",
          color: "yellow",
          quote: null,
          document: { document_version_id: ID2, start_utf8: 0, end_utf8: 5 },
        },
      },
      {
        operation: "create",
        request: {
          literature_id: ID,
          kind: "highlight",
          color: "yellow",
          quote: "q",
          prefix: null,
          quote_prefix: "x",
          document: { document_version_id: ID2, start_utf8: 0, end_utf8: 5 },
        },
      },
      {
        operation: "create",
        request: {
          literature_id: ID,
          kind: "highlight",
          color: "yellow",
          quote: "q",
          suffix: null,
          quote_suffix: "x",
          document: { document_version_id: ID2, start_utf8: 0, end_utf8: 5 },
        },
      },
      {
        operation: "create",
        request: {
          literature_id: ID,
          kind: "highlight",
          color: "yellow",
          quote: "q",
          quote_suffix: "a",
          suffix: "b",
          document: { document_version_id: ID2, start_utf8: 0, end_utf8: 5 },
        },
      },
      {
        operation: "create",
        request: {
          literature_id: ID,
          kind: "region",
          color: "blue",
          pdf: { sha256: HASH, page: 1, rects: [[0, 0, 0.004, 5]] },
        },
      },
      { operation: "update", request: { mark_id: ID } },
      {
        operation: "place",
        request: {
          mark_id: ID,
          target: {
            pdf: {
              sha256: HASH,
              page: 1,
              rects: [[0, 0, 10, 10]],
              continued: { page: 3, rects: [[0, 0, 5, 5]] },
            },
          },
          similarity: 0.85,
          method: "m",
        },
      },
    ])
      expectInvalid(
        () => parseMarkOperation(bad),
        `mark:${JSON.stringify(bad)}`,
      );

    expect(
      JSON.stringify(
        parseMarkPdfAnchor({
          sha256: HASH,
          page: 1,
          rects: [[0, 0, 10, 10]],
          continued: undefined,
        }),
      ),
    ).toBe(`{"sha256":"${HASH}","page":1,"rects":[[0,0,10,10]]}`);
    expectInvalid(
      () =>
        parseMarkPdfAnchor({
          sha256: HASH,
          page: 1,
          rects: [[0, 0, 10, 10]],
          extra: 1,
        }),
      "pdfAnchor:extra",
    );
    expectInvalid(
      () =>
        parseMarkTarget({
          pdf: { sha256: HASH, page: 1, rects: [[0, 0, 10, 10]] },
          document: { document_version_id: ID2, start_utf8: 0, end_utf8: 5 },
        }),
      "target:both",
    );
    expectInvalid(() => parseMarkTarget({}), "target:empty");

    for (const bad of [
      null,
      { operation: "nope", request: {} },
      { operation: "export-all", request: { limit: 1001 } },
      { operation: "update", request: { note_id: ID, expected_revision: 1 } },
      { operation: "create", request: { literature_id: ID, body: 123 } },
    ])
      expectInvalid(
        () => parseNoteOperation(bad),
        `note:${JSON.stringify(bad)}`,
      );
  });

  it("compiles all 6 strict schemas under Ajv2020, preserves accepts => Ajv accepts, and reports branch paths", () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    const cases: readonly [Schema<unknown>, readonly unknown[]][] = [
      [
        TAGS_QUERY_TOOL_SCHEMA,
        [
          { operation: "list", request: { query: "opt", controlled: true } },
          {
            operation: "list",
            request: {
              query: 123,
              status: false,
              parent_id: [],
              category: { a: 1 },
            },
          },
          {
            operation: "search",
            request: {
              limit: 250,
              query: null,
              status: 0,
              parent_id: true,
              category: null,
            },
          },
          { operation: "state", request: {} },
          { operation: "show", request: { tag_id: ID } },
          { operation: "changes", request: { since: 0, limit: 10 } },
          { operation: "assignment", request: { literature_id: ID } },
          { operation: "assignment-detail", request: { literature_id: ID } },
          { operation: "backfill-preview", request: { tag_ids: [ID] } },
          { operation: "undo-preview", request: { change_version: 1 } },
        ],
      ],
      [
        FOLDERS_QUERY_TOOL_SCHEMA,
        [
          { operation: "list", request: {} },
          { operation: "delete-preview", request: { folder_id: ID } },
          { operation: "export", request: { cursor: null, limit: 10 } },
        ],
      ],
      [
        FOLDERS_MANAGE_TOOL_SCHEMA,
        [
          { operation: "create", request: { name: "Inbox" } },
          { operation: "rename", request: { folder_id: ID, name: "New" } },
          {
            operation: "move",
            request: { folder_id: ID, parent_id: null, position: 0 },
          },
          { operation: "delete", request: { folder_id: ID } },
          {
            operation: "add",
            request: { folder_id: ID, literature_ids: [ID, ID] },
          },
        ],
      ],
      [
        MARKS_QUERY_TOOL_SCHEMA,
        [
          { operation: "list", request: { literature_id: ID } },
          {
            operation: "export",
            request: { literature_id: ID, format: "markdown" },
          },
        ],
      ],
      [
        MARKS_MANAGE_TOOL_SCHEMA,
        [
          {
            operation: "create",
            request: {
              literature_id: ID,
              kind: "highlight",
              color: "yellow",
              quote: "q",
              prefix: "p",
              suffix: "s",
              document_version_id: ID2,
            },
          },
          {
            operation: "create",
            request: {
              literature_id: ID,
              kind: "highlight",
              color: "yellow",
              quote: "q",
              note: null,
              quote_prefix: null,
              quote_suffix: null,
              prefix: null,
              suffix: null,
              document_version_id: ID2,
            },
          },
          {
            operation: "create",
            request: {
              literature_id: ID,
              kind: "region",
              color: "blue",
              note: null,
              quote: null,
              quote_prefix: null,
              quote_suffix: null,
              prefix: null,
              suffix: null,
              pdf: {
                sha256: HASH,
                page: 1,
                rects: [[10.006, 0.004, 10.006, 5.004]],
              },
            },
          },
          {
            operation: "create",
            request: {
              literature_id: ID,
              kind: "highlight",
              color: "yellow",
              quote: "q",
              prefix: null,
              quote_prefix: "",
              document_version_id: ID2,
            },
          },
          { operation: "update", request: { mark_id: ID, note: "n" } },
          { operation: "delete", request: { mark_id: ID } },
          { operation: "restore", request: { mark_id: ID } },
          {
            operation: "place",
            request: {
              mark_id: ID,
              target: {
                document: {
                  document_version_id: ID2,
                  start_utf8: 0,
                  end_utf8: 4,
                },
              },
              similarity: 0.9,
              method: "mark-locate-v1",
            },
          },
        ],
      ],
      [
        NOTES_QUERY_TOOL_SCHEMA,
        [
          {
            operation: "list",
            request: { literature_id: ID, include_removed: false },
          },
          { operation: "read", request: { note_id: ID } },
          {
            operation: "export",
            request: { literature_id: ID, format: "json" },
          },
          { operation: "export-all", request: {} },
        ],
      ],
    ];
    for (const [schema, samples] of cases) {
      const validate = ajv.compile(toJsonSchema(schema, { mode: "strict" }));
      for (const sample of samples)
        expect(validate(sample), JSON.stringify(sample)).toBe(true);
    }

    const branchErrors: readonly [() => unknown, string][] = [
      [
        () => parseTagQueryOperation({ operation: "changes", request: {} }),
        "request.since",
      ],
      [
        () => parseFolderOperation({ operation: "rename", request: {} }),
        "request.folder_id",
      ],
      [
        () =>
          parseMarkOperation({
            operation: "update",
            request: { mark_id: "bad", color: "red" },
          }),
        "request.mark_id",
      ],
      [
        () =>
          parseNoteOperation({
            operation: "export",
            request: { literature_id: ID, format: "txt" },
          }),
        "request.format",
      ],
    ];
    for (const [fn, expectedPath] of branchErrors) {
      let caught: unknown;
      try {
        fn();
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ContractValidationError);
      expect(
        (caught as ContractValidationError).fields.map((f) => f.path),
      ).toContain(expectedPath);
    }
  });
});
