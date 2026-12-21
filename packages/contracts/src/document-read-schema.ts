import { MARK_LIMITS } from "./marks-operation-schema.js";
import {
  defaulted,
  discriminatedUnion,
  enumOf,
  int,
  lit,
  nullable,
  obj,
  optional,
  refine,
  sha256,
  str,
  uuid,
} from "./schema.js";
import { TRANSLATION_LANGUAGES } from "./translation.js";

export const DOCUMENT_READ_MAX_BYTES = 64 * 1024;
export const DOCUMENT_READ_MAX_ITEMS = 200;
export const DOCUMENT_SLICE_TEXTS = [
  "original",
  "translation",
  "bilingual",
] as const;
export const LAYERS_PARTS = ["overview", "outline"] as const;
export const LAYERS_FORMATS = ["json", "markdown"] as const;
export const LAYERS_OUTLINE_MAX_LIMIT = 50;
export const LAYERS_OUTLINE_DEFAULT_LIMIT = 20;

const TRANSLATION_LANG_CODES = TRANSLATION_LANGUAGES.map((l) => l.code) as [
  (typeof TRANSLATION_LANGUAGES)[number]["code"],
  ...(typeof TRANSLATION_LANGUAGES)[number]["code"][],
];
const tokenSchema = () =>
  str({
    min: 1,
    max: 128,
    pattern: /^[a-z0-9][a-z0-9._:/-]{0,127}$/u,
    description: "a-z0-9 start; . _ : / -",
  });
const cursor1024 = () =>
  str({ min: 1, max: 1024, pattern: /^[A-Za-z0-9_-]+$/u });
const quoteTextSchema = (max: number) =>
  str({ max, noControl: "multiline", nfc: true });
const requiredQuoteSchema = () =>
  refine(
    quoteTextSchema(MARK_LIMITS.quote),
    (v) =>
      !v.trim() ? [{ path: "$", reason: "must be a non-empty string" }] : [],
    { description: "non-blank" },
  );

export const DOCUMENT_SELECTOR_SCHEMA = discriminatedUnion("kind", [
  obj({ kind: lit("section"), section_id: tokenSchema() }),
  obj({ kind: lit("segment"), segment_id: tokenSchema() }),
  obj({ kind: lit("resource-context"), resource_id: tokenSchema() }),
  refine(
    obj({
      kind: lit("range"),
      start_utf8: int({ min: 0 }),
      end_utf8: int({ min: 0 }),
    }),
    (v) =>
      v.end_utf8 <= v.start_utf8
        ? [{ path: "end_utf8", reason: "must be greater than start_utf8" }]
        : [],
    { description: "end_utf8>start_utf8" },
  ),
]);

const checkDocTarget = (v: {
  readonly document_version_id?: string | undefined;
  readonly literature_id?: string | undefined;
}) => {
  const hasDoc = v.document_version_id !== undefined;
  const hasLit = v.literature_id !== undefined;
  if (hasDoc && hasLit)
    return [
      {
        path: "literature_id",
        reason: "cannot specify both literature_id and document_version_id",
      },
    ];
  if (!hasDoc && !hasLit)
    return [
      {
        path: "document_version_id",
        reason: "document_version_id or literature_id is required",
      },
    ];
  return [];
};
const checkLayersCursor = (v: {
  readonly part: (typeof LAYERS_PARTS)[number];
  readonly cursor?: string | null | undefined;
}) =>
  v.part === "overview" && (v.cursor ?? null) !== null
    ? [{ path: "cursor", reason: "must be null when part is overview" }]
    : [];

const targetFields = {
  document_version_id: optional(uuid()),
  literature_id: optional(uuid()),
};
const describeFields = {
  target_language: optional(enumOf(TRANSLATION_LANG_CODES)),
};
const outlineFields = {
  limit: int({ min: 1, max: DOCUMENT_READ_MAX_ITEMS }),
  cursor: nullable(cursor1024()),
  annotation_id: optional(nullable(sha256())),
};
const layersFields = {
  part: enumOf(LAYERS_PARTS),
  text: defaulted(nullable(enumOf(DOCUMENT_SLICE_TEXTS)), "original"),
  format: defaulted(nullable(enumOf(LAYERS_FORMATS)), "json"),
  limit: defaulted(
    nullable(int({ min: 1, max: LAYERS_OUTLINE_MAX_LIMIT })),
    LAYERS_OUTLINE_DEFAULT_LIMIT,
  ),
  cursor: defaulted(nullable(cursor1024()), null),
  target_language: optional(enumOf(TRANSLATION_LANG_CODES)),
  detail: optional(enumOf(["full", "brief"])),
};
const sliceFields = {
  selector: DOCUMENT_SELECTOR_SCHEMA,
  max_bytes: int({ min: 1, max: DOCUMENT_READ_MAX_BYTES }),
  continuation: nullable(cursor1024()),
  text: optional(enumOf(DOCUMENT_SLICE_TEXTS)),
  target_language: optional(enumOf(TRANSLATION_LANG_CODES)),
};
const locateFields = {
  quote: requiredQuoteSchema(),
  prefix: defaulted(quoteTextSchema(MARK_LIMITS.context), ""),
  suffix: defaulted(quoteTextSchema(MARK_LIMITS.context), ""),
};

export const DOCUMENT_DESCRIBE_SCHEMA = obj({
  document_version_id: uuid(),
  ...describeFields,
});
export const DOCUMENT_OUTLINE_SCHEMA = obj({
  document_version_id: uuid(),
  ...outlineFields,
});
export const DOCUMENT_LAYERS_SCHEMA = refine(
  obj({ document_version_id: uuid(), ...layersFields }),
  checkLayersCursor,
);
export const DOCUMENT_SLICE_SCHEMA = obj({
  document_version_id: uuid(),
  ...sliceFields,
});
export const DOCUMENT_LOCATE_SCHEMA = obj({
  document_version_id: uuid(),
  ...locateFields,
});

export const DOCUMENT_READ_TOOL_SCHEMA = discriminatedUnion("operation", [
  obj({
    operation: lit("describe"),
    request: refine(
      obj({ ...targetFields, ...describeFields }),
      checkDocTarget,
      {
        description: "doc_id xor lit_id",
      },
    ),
  }),
  obj({
    operation: lit("outline"),
    request: refine(
      obj({ ...targetFields, ...outlineFields }),
      checkDocTarget,
      {
        description: "doc_id xor lit_id",
      },
    ),
  }),
  obj({
    operation: lit("layers"),
    request: refine(
      obj({ ...targetFields, ...layersFields }),
      (v) => [...checkDocTarget(v), ...checkLayersCursor(v)],
      { description: "doc_id xor lit_id; cursor=null on overview" },
    ),
  }),
  obj({
    operation: lit("slice"),
    request: refine(obj({ ...targetFields, ...sliceFields }), checkDocTarget, {
      description: "doc_id xor lit_id",
    }),
  }),
  obj({
    operation: lit("locate"),
    request: refine(obj({ ...targetFields, ...locateFields }), checkDocTarget, {
      description: "doc_id xor lit_id",
    }),
  }),
]);
