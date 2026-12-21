import {
  arr,
  defaulted,
  discriminatedUnion,
  enumOf,
  int,
  lit,
  nullable,
  obj,
  optional,
  parseSchema,
  refine,
  sha256 as sha256Schema,
  str,
  uuid as uuidSchema,
} from "./schema.js";
import type {
  MaterialContextRequest,
  MaterialContextScope,
  MaterialContextVersions,
} from "./retrieval-context.js";

const utf8 = new TextEncoder();

export const DEFAULT_CONTEXT_BUDGET = Object.freeze({
  max_items: 20,
  max_bytes: 32768,
  token_limit: null,
});

const checkQueryBytes = (v: string) =>
  utf8.encode(v).length > 512
    ? [{ path: "$", reason: "must be non-empty and at most 512 UTF-8 bytes" }]
    : [];
const checkUniqueDocVersionIds = (
  docs: readonly { readonly document_version_id: string }[],
) =>
  new Set(docs.map((d) => d.document_version_id)).size !== docs.length
    ? [
        {
          path: "$",
          reason: "must not contain duplicate document_version_id values",
        },
      ]
    : [];
const checkExplicitDocsInScope = (v: {
  readonly scope: MaterialContextScope;
  readonly versions: MaterialContextVersions;
}) =>
  v.scope.kind === "literatures" &&
  v.versions.kind === "explicit" &&
  v.versions.documents.some(
    (d) =>
      !(
        v.scope as { literature_ids: readonly string[] }
      ).literature_ids.includes(d.literature_id),
  )
    ? [
        {
          path: "versions.documents",
          reason:
            "every document literature_id must be included in scope.literature_ids",
        },
      ]
    : [];
const contextCursor = (max: number) =>
  str({ min: 1, max, pattern: /^[A-Za-z0-9_-]+$/u });
const contextBaseFields = {
  query: refine(str({ trim: true, min: 1 }), checkQueryBytes, {
    description: "1..512 UTF-8 bytes",
  }),
  scope: defaulted(
    discriminatedUnion("kind", [
      obj({
        kind: lit("library"),
        collection_scope: optional(enumOf(["collected", "all"])),
      }),
      obj({
        kind: lit("literatures"),
        literature_ids: arr(uuidSchema(), { min: 1, max: 1000, unique: true }),
      }),
    ]),
    { kind: "library", collection_scope: "collected" },
  ),
};
const versionsAndBudgetFields = {
  versions: defaulted(
    discriminatedUnion("kind", [
      obj({ kind: lit("default") }),
      obj({
        kind: lit("explicit"),
        documents: refine(
          arr(
            obj({
              literature_id: uuidSchema(),
              document_version_id: uuidSchema(),
              representation_sha256: sha256Schema(),
            }),
            { min: 1, max: 1000 },
          ),
          checkUniqueDocVersionIds,
          { description: "unique document_version_id" },
        ),
      }),
    ]),
    { kind: "default" },
  ),
  budget: defaulted(
    obj({
      max_items: defaulted(int({ min: 1, max: 20 }), 20),
      max_bytes: defaulted(int({ min: 1024, max: 262144 }), 32768),
      token_limit: defaulted(
        nullable(
          obj({
            tokenizer: str({
              min: 1,
              max: 64,
              pattern: /^[a-z][a-z0-9._-]{0,63}$/u,
            }),
            max_tokens: int({ min: 1, max: 1_000_000 }),
          }),
        ),
        null,
      ),
    }),
    DEFAULT_CONTEXT_BUDGET,
  ),
};

export const MATERIAL_CONTEXT_REQUEST_SCHEMA = refine(
  obj({
    ...contextBaseFields,
    kinds: defaulted(
      arr(enumOf(["metadata", "document"]), { min: 1, max: 2, unique: true }),
      ["document", "metadata"],
    ),
    ...versionsAndBudgetFields,
    continuation: defaulted(nullable(contextCursor(1024)), null),
  }),
  checkExplicitDocsInScope,
  { description: "explicit docs in scope.literature_ids" },
);
export const KNOWLEDGE_CONTEXT_REQUEST_SCHEMA = refine(
  obj({
    ...contextBaseFields,
    kinds: defaulted(
      arr(enumOf(["metadata", "document", "knowledge"]), {
        min: 1,
        max: 3,
        unique: true,
      }),
      ["document", "metadata", "knowledge"],
    ),
    ...versionsAndBudgetFields,
    continuation: defaulted(nullable(contextCursor(4096)), null),
    schema_version: defaulted(enumOf([3, 4]), 4),
  }),
  checkExplicitDocsInScope,
  { description: "explicit docs in scope.literature_ids" },
);
export const SEARCH_CONTEXT_TOOL_SCHEMA = discriminatedUnion(
  "kind",
  [
    obj({ kind: lit("material"), request: MATERIAL_CONTEXT_REQUEST_SCHEMA }),
    obj({ kind: lit("knowledge"), request: KNOWLEDGE_CONTEXT_REQUEST_SCHEMA }),
  ],
  { wireSignature: { maxLen: 2400, maxDepth: 4 } },
);

export function parseMaterialContextRequest(
  value: unknown,
): MaterialContextRequest {
  return parseSchema(MATERIAL_CONTEXT_REQUEST_SCHEMA, value);
}
