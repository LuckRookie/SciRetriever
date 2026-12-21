import {
  arr,
  bool,
  discriminatedUnion,
  enumOf,
  int,
  jsonValue,
  lit,
  nullable,
  obj,
  optional,
  parseSchema,
  refine,
  str,
  type Infer,
} from "./schema.js";

export const TAG_QUERY_OPERATIONS = Object.freeze([
  "list",
  "search",
  "show",
  "state",
  "changes",
  "assignment",
  "assignment-detail",
  "backfill-preview",
  "undo-preview",
] as const);

const tagQueryText = () => str({ min: 1, max: 4096, noControl: "tag" });
const ignoredUnlessString = () =>
  optional(
    refine(jsonValue(), () => [], {
      description: "String; non-strings ignored.",
    }),
  );
// Note: list/search runtime validation still runs in apps/server/src/entry/tag-operations.ts
// to preserve TagError("tags-invalid") and silent ignoring of non-string filters;
// the list/search branch here generates the MCP schema only.
export const TAGS_QUERY_TOOL_SCHEMA = discriminatedUnion("operation", [
  obj({
    operation: enumOf(["list", "search"]),
    request: obj({
      query: ignoredUnlessString(),
      limit: optional(nullable(int({ min: 1 }))),
      offset: optional(nullable(int({ min: 0 }))),
      status: ignoredUnlessString(),
      parent_id: ignoredUnlessString(),
      category: ignoredUnlessString(),
      controlled: optional(bool()),
    }),
  }),
  obj({
    operation: lit("undo-preview"),
    request: obj({ change_version: int({ min: 1 }) }),
  }),
  obj({ operation: lit("state"), request: obj({}) }),
  obj({ operation: lit("show"), request: obj({ tag_id: tagQueryText() }) }),
  obj({
    operation: lit("changes"),
    request: obj({ since: int({ min: 0 }), limit: int({ min: 1 }) }),
  }),
  obj({
    operation: enumOf(["assignment", "assignment-detail"]),
    request: obj({ literature_id: tagQueryText() }),
  }),
  obj({
    operation: lit("backfill-preview"),
    request: obj({ tag_ids: arr(tagQueryText()) }),
  }),
]);
export type TagQueryOperation = Infer<typeof TAGS_QUERY_TOOL_SCHEMA>;
export function parseTagQueryOperation(value: unknown): TagQueryOperation {
  return parseSchema(TAGS_QUERY_TOOL_SCHEMA, value);
}
