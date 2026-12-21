import {
  ContractValidationError,
  parseLiteratureId,
  parseUtcTimestamp,
} from "./index.js";
import {
  MARK_COLORS,
  MARK_KINDS,
  MARK_LIMITS,
  MARK_OPERATION_SCHEMA,
  markDocAnchorSchema,
  markPdfAnchorSchema,
  markTargetSchema,
} from "./marks-operation-schema.js";
export {
  MARK_ANCHOR_STUBS,
  MARK_COLORS,
  MARK_KINDS,
  MARK_LIMITS,
  MARKS_MANAGE_TOOL_SCHEMA,
  MARKS_QUERY_TOOL_SCHEMA,
} from "./marks-operation-schema.js";
import { parseSchema, type Infer } from "./schema.js";
import { tagRecord, tagText } from "./tags.js";

/**
 * Reading marks (ADR 0046): a person's highlights, region captures and notes
 * on one paper. They are user data, never literature facts, and each one keeps
 * the quote it was made on so it can be placed again on another material.
 */
export type MarkColor = (typeof MARK_COLORS)[number];
/** Default meanings; the colour itself is what is stored. */
export const MARK_COLOR_LABELS: Readonly<Record<MarkColor, string>> = {
  yellow: "重点",
  blue: "方法",
  green: "结论",
  red: "疑问",
  purple: "待查",
};
export type MarkKind = (typeof MARK_KINDS)[number];
/** Page-relative rectangles in PDF units at scale 1, top-left origin: [x, y, width, height]. */
export type MarkRect = readonly [number, number, number, number];
/** Continuation on the immediately following PDF page (`page === anchor.page + 1`). */
export interface MarkPdfContinuation {
  readonly page: number;
  readonly rects: readonly MarkRect[];
}
export interface MarkPdfAnchor {
  readonly sha256: string;
  readonly page: number;
  readonly rects: readonly MarkRect[];
  readonly continued?: MarkPdfContinuation;
}
export interface MarkDocumentAnchor {
  readonly document_version_id: string;
  readonly start_utf8: number;
  readonly end_utf8: number;
}
export const MARK_LOCATE_METHOD = "mark-locate-v1";
export type MarkTarget =
  | { readonly pdf: MarkPdfAnchor }
  | { readonly document: MarkDocumentAnchor };
export interface MarkPlace {
  readonly target: MarkTarget;
  readonly similarity: number;
  readonly method: string;
  readonly located_at: string;
}
export interface ReadingMark {
  readonly mark_id: string;
  readonly literature_id: string;
  readonly kind: MarkKind;
  readonly color: MarkColor;
  readonly note: string;
  readonly tags: readonly string[];
  readonly quote: string;
  readonly quote_prefix: string;
  readonly quote_suffix: string;
  readonly pdf: MarkPdfAnchor | null;
  readonly document: MarkDocumentAnchor | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
  readonly places: readonly MarkPlace[];
}
export interface MarkContent {
  readonly color: MarkColor;
  readonly note: string;
  readonly quote: string;
  readonly quote_prefix: string;
  readonly quote_suffix: string;
  readonly pdf: MarkPdfAnchor | null;
  readonly document: MarkDocumentAnchor | null;
}
export type MarkOperation =
  | { operation: "list"; request: { literature_id: string } }
  | {
      operation: "export";
      request: { literature_id: string; format: "markdown" | "json" };
    }
  | {
      operation: "create";
      request: MarkContent & {
        literature_id: string;
        kind: MarkKind;
        mark_id: string | null;
        document_version_id?: string | null;
      };
    }
  | {
      operation: "update";
      request: {
        mark_id: string;
        color?: MarkColor;
        note?: string;
        pdf?: MarkPdfAnchor;
        document?: MarkDocumentAnchor;
      };
    }
  | { operation: "delete" | "restore"; request: { mark_id: string } }
  | {
      operation: "place";
      request: {
        mark_id: string;
        target: MarkTarget;
        similarity: number;
        method: string;
      };
    };

function fail(): never {
  throw new ContractValidationError();
}
const MARK_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export function parseMarkId(value: unknown): string {
  if (typeof value !== "string" || !MARK_ID.test(value)) fail();
  return value;
}
function color(value: unknown): MarkColor {
  if (!(MARK_COLORS as readonly unknown[]).includes(value)) fail();
  return value as MarkColor;
}
function kind(value: unknown): MarkKind {
  if (!(MARK_KINDS as readonly unknown[]).includes(value)) fail();
  return value as MarkKind;
}
/** Text from the reader: control characters other than line breaks and tabs are refused. */
function text(value: unknown, max: number): string {
  if (
    typeof value !== "string" ||
    value.length > max ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
  )
    fail();
  return value.normalize("NFC");
}
function coordinate(value: unknown, min: number): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < min ||
    value > MARK_LIMITS.coordinate
  )
    fail();
  return Math.round(value * 100) / 100;
}
export function parseMarkPdfAnchor(value: unknown): MarkPdfAnchor {
  return roundPdf(parseSchema(markPdfAnchorSchema, value));
}
export function parseMarkDocumentAnchor(value: unknown): MarkDocumentAnchor {
  return parseSchema(markDocAnchorSchema, value);
}
export function parseMarkTarget(value: unknown): MarkTarget {
  const parsed = parseSchema(markTargetSchema, value);
  return "pdf" in parsed ? { pdf: roundPdf(parsed.pdf) } : parsed;
}
function similarity(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0.7 ||
    value > 1
  )
    fail();
  return value;
}
export function parseMarkPlace(value: unknown): MarkPlace {
  const r = tagRecord(value, ["target", "similarity", "method", "located_at"]);
  return Object.freeze({
    target: parseMarkTarget(r.target),
    similarity: similarity(r.similarity),
    method: tagText(r.method),
    located_at: parseUtcTimestamp(r.located_at),
  });
}
/** `#标签` words in a note, in order of first use. */
export function markTags(note: string): string[] {
  return [
    ...new Set(
      [...note.matchAll(/#([\p{L}\p{N}_-]{1,40})/gu)].map((m) => m[1]!),
    ),
  ];
}
function assertValidMarkAnchors(
  markKind: MarkKind,
  quote: string,
  pdf: MarkPdfAnchor | null,
  document: MarkDocumentAnchor | null,
  allowQuoteOnly = false,
): void {
  // A region lives on a single PDF page; a highlight needs its words and a place
  // (or quote-only when server-side positioning will resolve the document anchor).
  if (
    markKind === "region"
      ? !pdf || pdf.continued !== undefined
      : !quote.trim() || (!allowQuoteOnly && !pdf && !document)
  )
    fail();
}

const roundRects = (rects: readonly (readonly number[])[]) =>
  Object.freeze(
    rects.map(([x, y, w, h]) => {
      const width = coordinate(w, 0);
      const height = coordinate(h, 0);
      if (width <= 0 || height <= 0) fail();
      return Object.freeze([
        coordinate(x, -10),
        coordinate(y, -10),
        width,
        height,
      ] as const);
    }),
  );
const roundPdf = (anchor: {
  readonly sha256: string;
  readonly page: number;
  readonly rects: readonly (readonly number[])[];
  readonly continued?: {
    readonly page: number;
    readonly rects: readonly (readonly number[])[];
  };
}): MarkPdfAnchor =>
  anchor.continued
    ? Object.freeze({
        sha256: anchor.sha256,
        page: anchor.page,
        rects: roundRects(anchor.rects),
        continued: Object.freeze({
          page: anchor.continued.page,
          rects: roundRects(anchor.continued.rects),
        }),
      })
    : Object.freeze({
        sha256: anchor.sha256,
        page: anchor.page,
        rects: roundRects(anchor.rects),
      });

type ParsedMarkOperation = Infer<typeof MARK_OPERATION_SCHEMA>;
type ParsedMarkCreate = Extract<ParsedMarkOperation, { operation: "create" }>;

export function parseMarkOperation(
  value: unknown,
  options?: { readonly allowQuoteOnly?: boolean },
): MarkOperation {
  const parsed: ParsedMarkOperation = parseSchema(MARK_OPERATION_SCHEMA, value);
  switch (parsed.operation) {
    case "list":
    case "export":
    case "delete":
    case "restore":
      return parsed;
    case "place": {
      const t = parsed.request.target;
      return {
        operation: "place",
        request: {
          ...parsed.request,
          target: "pdf" in t ? { pdf: roundPdf(t.pdf) } : t,
        },
      };
    }
    case "update": {
      const r = parsed.request;
      return {
        operation: "update",
        request: {
          mark_id: r.mark_id,
          ...(r.color === undefined ? {} : { color: r.color }),
          ...(r.note === undefined ? {} : { note: r.note }),
          ...(r.pdf === undefined ? {} : { pdf: roundPdf(r.pdf) }),
          ...(r.document === undefined ? {} : { document: r.document }),
        },
      };
    }
    case "create": {
      const r: ParsedMarkCreate["request"] = parsed.request;
      const note = r.note ?? "";
      const quote = r.quote ?? "";
      const pdf = r.pdf === null ? null : roundPdf(r.pdf);
      assertValidMarkAnchors(
        r.kind,
        quote,
        pdf,
        r.document,
        options?.allowQuoteOnly === true,
      );
      // Presence follows `!== undefined` so explicit null conflicts with non-empty alias.
      const quotePrefix =
        r.quote_prefix === undefined ? undefined : (r.quote_prefix ?? "");
      const prefix = r.prefix === undefined ? undefined : (r.prefix ?? "");
      const quoteSuffix =
        r.quote_suffix === undefined ? undefined : (r.quote_suffix ?? "");
      const suffix = r.suffix === undefined ? undefined : (r.suffix ?? "");
      if (
        quotePrefix !== undefined &&
        prefix !== undefined &&
        quotePrefix !== prefix
      )
        fail();
      if (
        quoteSuffix !== undefined &&
        suffix !== undefined &&
        quoteSuffix !== suffix
      )
        fail();
      const docVersionId = r.document_version_id ?? null;
      if (
        docVersionId !== null &&
        (r.kind === "region" ||
          pdf !== null ||
          (r.document !== null &&
            r.document.document_version_id !== docVersionId))
      )
        fail();
      return {
        operation: "create",
        request: {
          literature_id: r.literature_id,
          kind: r.kind,
          color: r.color,
          note,
          quote,
          quote_prefix: prefix ?? quotePrefix ?? "",
          quote_suffix: suffix ?? quoteSuffix ?? "",
          pdf,
          document: r.document,
          ...(docVersionId !== null
            ? { document_version_id: docVersionId }
            : {}),
          mark_id: r.mark_id,
        },
      };
    }
  }
}
export function parseReadingMark(value: unknown): ReadingMark {
  const r = tagRecord(value, [
    "mark_id",
    "literature_id",
    "kind",
    "color",
    "note",
    "tags",
    "quote",
    "quote_prefix",
    "quote_suffix",
    "pdf",
    "document",
    "created_at",
    "updated_at",
    "deleted_at",
    "places",
  ]);
  if (!Array.isArray(r.places)) fail();
  const note = text(r.note, MARK_LIMITS.note);
  if (
    !Array.isArray(r.tags) ||
    JSON.stringify(r.tags) !== JSON.stringify(markTags(note))
  )
    fail();
  const markKind = kind(r.kind);
  const quote = text(r.quote, MARK_LIMITS.quote);
  const pdf = r.pdf === null ? null : parseMarkPdfAnchor(r.pdf);
  const document =
    r.document === null ? null : parseMarkDocumentAnchor(r.document);
  assertValidMarkAnchors(markKind, quote, pdf, document);
  return Object.freeze({
    mark_id: parseMarkId(r.mark_id),
    literature_id: parseLiteratureId(r.literature_id),
    kind: markKind,
    color: color(r.color),
    note,
    tags: Object.freeze(markTags(note)),
    quote,
    quote_prefix: text(r.quote_prefix, MARK_LIMITS.context),
    quote_suffix: text(r.quote_suffix, MARK_LIMITS.context),
    pdf,
    document,
    created_at: parseUtcTimestamp(r.created_at),
    updated_at: parseUtcTimestamp(r.updated_at),
    deleted_at: r.deleted_at === null ? null : parseUtcTimestamp(r.deleted_at),
    places: Object.freeze(r.places.map(parseMarkPlace)),
  });
}
export interface MarkExportPaper {
  readonly title: string;
  readonly byline: string;
}
/** Reading order: page, then top to bottom; marks only on the full text come last. */
export function sortMarks(marks: readonly ReadingMark[]): ReadingMark[] {
  return [...marks].sort(
    (a, b) =>
      (a.pdf?.page ?? Number.MAX_SAFE_INTEGER) -
        (b.pdf?.page ?? Number.MAX_SAFE_INTEGER) ||
      (a.pdf?.rects[0]?.[1] ?? 0) - (b.pdf?.rects[0]?.[1] ?? 0) ||
      (a.document?.start_utf8 ?? 0) - (b.document?.start_utf8 ?? 0) ||
      a.created_at.localeCompare(b.created_at),
  );
}
/** Markdown that pastes into a notes app: grouped by page, quotes kept with their meaning. */
export function marksMarkdown(
  paper: MarkExportPaper,
  marks: readonly ReadingMark[],
): string {
  const lines = [`# ${paper.title}`, "", paper.byline];
  let group: string | null = null;
  for (const mark of sortMarks(marks)) {
    const heading = mark.pdf ? `第 ${mark.pdf.page} 页` : "全文";
    if (heading !== group) {
      group = heading;
      lines.push("", `## ${heading}`, "");
    }
    const label = MARK_COLOR_LABELS[mark.color];
    const pages = mark.pdf?.continued
      ? `（第 ${mark.pdf.page}–${mark.pdf.continued.page} 页）`
      : "";
    lines.push(
      mark.kind === "region"
        ? `- **${label}** 框选区域${mark.pdf ? `（第 ${mark.pdf.page} 页）` : ""}`
        : `- **${label}**${pages} > ${mark.quote.replace(/\s+/gu, " ").trim()}`,
    );
    for (const line of mark.note.trim() ? mark.note.trim().split("\n") : [])
      lines.push(`  ${line}`);
  }
  return `${lines.join("\n")}\n`;
}
