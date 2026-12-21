import {
  arr,
  defaulted,
  discriminatedUnion,
  enumOf,
  int,
  lit,
  nullable,
  num,
  obj,
  optional,
  refine,
  sha256,
  str,
  union,
  uuid,
} from "./schema.js";

export const MARK_COLORS = [
  "yellow",
  "blue",
  "green",
  "red",
  "purple",
] as const;
export const MARK_KINDS = ["highlight", "region"] as const;
export const MARK_LIMITS = Object.freeze({
  quote: 4000,
  context: 200,
  note: 20000,
  rects: 400,
  coordinate: 20000,
});

export const MARK_ANCHOR_STUBS: Readonly<Record<string, string>> =
  Object.freeze({
    MarkPdfAnchor: "{sha256,page,rects,continued?}; more_tools({tool}).",
    MarkDocAnchor:
      "{document_version_id,start_utf8,end_utf8}; more_tools({tool}).",
    MarkPlaceTarget: "{pdf}|{document}; more_tools({tool}).",
  });

const markTextSchema = (max: number) =>
  str({ max, noControl: "multiline", nfc: true });
const markRectsSchema = arr(
  arr(num({ min: -10, max: MARK_LIMITS.coordinate }), { min: 4, max: 4 }),
  { min: 1, max: MARK_LIMITS.rects },
);
export const markPdfAnchorSchema = refine(
  obj(
    {
      sha256: sha256(),
      page: int({ min: 1 }),
      rects: markRectsSchema,
      continued: optional(
        obj({ page: int({ min: 1 }), rects: markRectsSchema }),
      ),
    },
    { stubKey: "MarkPdfAnchor" },
  ),
  (v) =>
    v.continued && v.continued.page !== v.page + 1
      ? [{ path: "continued.page", reason: "must be page + 1" }]
      : [],
);
export const markDocAnchorSchema = refine(
  obj(
    {
      document_version_id: uuid(),
      start_utf8: int({ min: 0 }),
      end_utf8: int({ min: 1 }),
    },
    { stubKey: "MarkDocAnchor" },
  ),
  (v) =>
    v.end_utf8 <= v.start_utf8
      ? [{ path: "end_utf8", reason: "must be greater than start_utf8" }]
      : [],
);
export const markTargetSchema = union(
  [obj({ pdf: markPdfAnchorSchema }), obj({ document: markDocAnchorSchema })],
  { stubKey: "MarkPlaceTarget" },
);
const markListBranch = obj({
  operation: lit("list"),
  request: obj({ literature_id: uuid() }),
});
const markExportBranch = obj({
  operation: lit("export"),
  request: obj({ literature_id: uuid(), format: enumOf(["markdown", "json"]) }),
});
const markCreateBranch = obj({
  operation: lit("create"),
  request: obj({
    literature_id: uuid(),
    kind: enumOf(MARK_KINDS),
    color: enumOf(MARK_COLORS),
    note: defaulted(nullable(markTextSchema(MARK_LIMITS.note)), ""),
    quote: defaulted(nullable(markTextSchema(MARK_LIMITS.quote)), ""),
    quote_prefix: optional(nullable(markTextSchema(MARK_LIMITS.context))),
    quote_suffix: optional(nullable(markTextSchema(MARK_LIMITS.context))),
    prefix: optional(nullable(markTextSchema(MARK_LIMITS.context))),
    suffix: optional(nullable(markTextSchema(MARK_LIMITS.context))),
    pdf: defaulted(nullable(markPdfAnchorSchema), null),
    document: defaulted(nullable(markDocAnchorSchema), null),
    document_version_id: optional(nullable(uuid())),
    mark_id: defaulted(nullable(uuid()), null),
  }),
});
const markUpdateBranch = obj({
  operation: lit("update"),
  request: refine(
    obj({
      mark_id: uuid(),
      color: optional(enumOf(MARK_COLORS)),
      note: optional(markTextSchema(MARK_LIMITS.note)),
      pdf: optional(markPdfAnchorSchema),
      document: optional(markDocAnchorSchema),
    }),
    (v) =>
      Object.keys(v).length < 2
        ? [{ path: "$", reason: "at least one field to update is required" }]
        : [],
  ),
});
const markIdBranch = obj({
  operation: enumOf(["delete", "restore"]),
  request: obj({ mark_id: uuid() }),
});
const markPlaceBranch = obj({
  operation: lit("place"),
  request: obj({
    mark_id: uuid(),
    target: markTargetSchema,
    similarity: num({ min: 0.7, max: 1 }),
    method: str({ min: 1, max: 4096, noControl: "tag" }),
  }),
});
export const MARKS_QUERY_TOOL_SCHEMA = discriminatedUnion("operation", [
  markListBranch,
  markExportBranch,
]);
export const MARKS_MANAGE_TOOL_SCHEMA = discriminatedUnion("operation", [
  markCreateBranch,
  markUpdateBranch,
  markIdBranch,
  markPlaceBranch,
]);
export const MARK_OPERATION_SCHEMA = discriminatedUnion("operation", [
  markListBranch,
  markExportBranch,
  markCreateBranch,
  markUpdateBranch,
  markIdBranch,
  markPlaceBranch,
]);
