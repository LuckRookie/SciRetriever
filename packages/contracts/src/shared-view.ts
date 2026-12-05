import {
  ContractValidationError,
  parseAssetId,
  parseLibrarySearchRequest,
  parseLiteratureId,
  parseUtcTimestamp,
  type LibraryQuery,
  type LibrarySort,
  type LiteratureId,
} from "./index.js";
import { parseIntakeBatchId, type IntakeBatchId } from "./intake.js";
import {
  MARK_LIMITS,
  parseMarkDocumentAnchor,
  parseMarkId,
  parseMarkPdfAnchor,
  type MarkDocumentAnchor,
  type MarkPdfAnchor,
} from "./marks.js";
import { tagInteger, tagRecord } from "./tags.js";

/**
 * Shared view between open Web workbench pages and HTTP MCP Agents
 * (product interface 4.6). Shares object identifiers and reading anchors,
 * never raw document bodies, pixels, or settings form values.
 */
export const SHARED_VIEW_LIMITS = Object.freeze({
  views: 16,
  view_ttl_ms: 3 * 60 * 1000,
  shows: 10,
  show_ttl_ms: 24 * 60 * 60 * 1000,
  request_bytes: 64 * 1024,
  address: 2048,
  selection_literatures: 1000,
  visible_marks: 200,
  quote: MARK_LIMITS.quote,
  context: MARK_LIMITS.context,
  note: 200,
});

export const SHARED_VIEW_PAGES = [
  "lib",
  "archive",
  "dups",
  "tags",
  "snapshots",
  "disc",
  "ins",
  "ask",
  "syn",
  "ext",
  "task",
  "web",
  "agent",
  "stats",
  "set",
  "lab",
  "gallery",
  "reader",
] as const;
export type SharedViewPage = (typeof SHARED_VIEW_PAGES)[number];

export const SHARED_VIEW_SETTINGS_SECTIONS = [
  "appearance",
  "models",
  "acquire",
  "fulltext",
  "agents",
  "network",
  "paths",
  "status",
  "advanced",
] as const;
export type SharedViewSettingsSection =
  (typeof SHARED_VIEW_SETTINGS_SECTIONS)[number];

export const SHARED_VIEW_READING_MATERIALS = ["pdf", "document"] as const;
export type SharedViewReadingMaterial =
  (typeof SHARED_VIEW_READING_MATERIALS)[number];

export const SHARED_VIEW_READING_VIEWS = [
  "pdf",
  "doc",
  "know",
  "edit",
  "results",
] as const;
export type SharedViewReadingView = (typeof SHARED_VIEW_READING_VIEWS)[number];

export const SHARED_VIEW_READING_LAYERS = [
  "map",
  "overview",
  "outline",
  "full",
] as const;
export type SharedViewReadingLayer =
  (typeof SHARED_VIEW_READING_LAYERS)[number];

export const SHARED_VIEW_READING_LANGUAGES = [
  "original",
  "translation",
  "bilingual",
] as const;
export type SharedViewReadingLanguage =
  (typeof SHARED_VIEW_READING_LANGUAGES)[number];

export const SHARED_SHOW_STATUSES = [
  "waiting",
  "opened",
  "dismissed",
  "expired",
] as const;
export type SharedShowStatus = (typeof SHARED_SHOW_STATUSES)[number];

export const SHARED_SHOW_RESOLVE_ACTIONS = ["opened", "dismissed"] as const;
export type SharedShowResolveAction =
  (typeof SHARED_SHOW_RESOLVE_ACTIONS)[number];

export class SharedViewAddressError extends Error {
  readonly code = "shared-view-address-invalid" as const;
  constructor(message = "shared-view-address-invalid") {
    super(message);
    this.name = "SharedViewAddressError";
  }
}

export interface SharedViewLibrarySelection {
  readonly count: number;
  readonly literature_ids: readonly LiteratureId[];
}

export interface SharedViewLibrary {
  readonly query: LibraryQuery | null;
  readonly folder_id: string | null;
  readonly batch_id: IntakeBatchId | null;
  readonly sort: LibrarySort | null;
  readonly focused_literature_id: LiteratureId | null;
  readonly selection: SharedViewLibrarySelection | null;
}

export type SharedViewReadingAnchor =
  | {
      readonly kind: "document";
      readonly document_version_id: string;
      readonly start_utf8: number;
      readonly end_utf8?: number;
      readonly ratio: number;
    }
  | {
      readonly kind: "pdf";
      readonly page: number;
      readonly ratio: number;
      readonly region?: readonly [number, number, number, number] | null;
    };

export interface SharedViewReadingSelection {
  readonly quote: string;
  readonly quote_prefix: string;
  readonly quote_suffix: string;
  readonly pdf: MarkPdfAnchor | null;
  readonly document: MarkDocumentAnchor | null;
}

export interface SharedViewReading {
  readonly literature_id: LiteratureId | null;
  readonly material: SharedViewReadingMaterial | null;
  readonly pdf_sha256: string | null;
  readonly document_version_id: string | null;
  readonly view: SharedViewReadingView | null;
  readonly layer: SharedViewReadingLayer | null;
  readonly language: SharedViewReadingLanguage | null;
  readonly anchor: SharedViewReadingAnchor | null;
  readonly visible: {
    readonly from: SharedViewReadingAnchor;
    readonly to: SharedViewReadingAnchor;
  } | null;
  readonly selection: SharedViewReadingSelection | null;
  readonly focused_mark_id: string | null;
  readonly visible_mark_ids: readonly string[];
}

export interface SharedViewPayload {
  readonly interacted_at: string | null;
  readonly page: SharedViewPage | null;
  readonly address: string | null;
  readonly library: SharedViewLibrary | null;
  readonly reading: SharedViewReading | null;
  readonly settings: SharedViewSettingsSection | null;
}

export interface SharedView {
  readonly view_id: string;
  readonly browser: string | null;
  readonly current: boolean;
  readonly updated_at: string;
  readonly interacted_at: string;
  readonly page: SharedViewPage | null;
  readonly address: string | null;
  readonly library: SharedViewLibrary | null;
  readonly reading: SharedViewReading | null;
  readonly settings: SharedViewSettingsSection | null;
}

export interface SharedViewUpsertRequest {
  readonly view_id: string;
  readonly view: SharedViewPayload;
}

export interface SharedViewCloseRequest {
  readonly view_id: string;
}

export interface SharedViewSettings {
  readonly enabled: boolean;
  readonly last_read_at: string | null;
  readonly last_read_by: string | null;
}

export interface SharedViewSettingsUpdateRequest {
  readonly enabled: boolean;
}

export type SharedShowLiteratureLocation =
  | { readonly mark_id: string }
  | { readonly pdf: MarkPdfAnchor }
  | { readonly document: MarkDocumentAnchor };

export type SharedShowScopeTarget =
  | { readonly kind: "scope"; readonly folder_id: string }
  | { readonly kind: "scope"; readonly batch_id: IntakeBatchId }
  | { readonly kind: "scope"; readonly filter_id: string }
  | { readonly kind: "scope"; readonly query: LibraryQuery };

export type SharedShowTarget =
  | {
      readonly kind: "literature";
      readonly literature_id: LiteratureId;
      readonly location?: SharedShowLiteratureLocation;
    }
  | SharedShowScopeTarget
  | {
      readonly kind: "address";
      readonly address: string;
    };

export interface SharedShowRequest {
  readonly target: SharedShowTarget;
  readonly note: string;
}

export interface SharedShow {
  readonly show_id: string;
  readonly target: SharedShowTarget;
  readonly note: string;
  readonly status: SharedShowStatus;
  readonly created_at: string;
  readonly created_by: string;
  readonly resolved_at: string | null;
  readonly expires_at: string;
}

export interface SharedShowResolveRequest {
  readonly show_id: string;
  readonly action: SharedShowResolveAction;
}

export interface SharedViewQueryResult {
  readonly enabled: boolean;
  readonly views: readonly SharedView[];
  readonly shows: readonly SharedShow[];
}

export interface SharedViewShowResult {
  readonly show_id: string;
  readonly open_pages: number;
}

function fail(): never {
  throw new ContractValidationError(["shared-view"]);
}

function recordWithAllowed(
  value: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const r = value as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (!allowed.includes(key)) fail();
  }
  return r;
}

function member<T extends string>(value: unknown, choices: readonly T[]): T {
  if (!(choices as readonly unknown[]).includes(value)) fail();
  return value as T;
}

function sha256(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) fail();
  return value;
}

function ratio(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  )
    fail();
  return Math.round(value * 10000) / 10000;
}

function selectionText(value: unknown, max: number, required: boolean): string {
  if (
    typeof value !== "string" ||
    value.length > max ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
  )
    fail();
  const normalized = value.normalize("NFC");
  if (required && !normalized.length) fail();
  return normalized;
}

function parseNote(value: unknown): string {
  if (
    typeof value !== "string" ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/u.test(value)
  )
    fail();
  const trimmed = value.trim().normalize("NFC");
  if (!trimmed.length || trimmed.length > SHARED_VIEW_LIMITS.note) fail();
  return trimmed;
}

const CREDENTIAL_PARAM_PATTERN =
  /^(?:authorization|bearer|token|access[_-]?token|api[_-]?key|apikey|key|password|passwd|secret|credential|auth|csrf|x-workbench-csrf|cookie)$/iu;
const CONNECTION_PARAM_PATTERN = /^client_id$/iu;

function validateRelativeWorkbenchUrl(
  value: unknown,
  mode: "sanitize" | "strict",
): string {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.length > SHARED_VIEW_LIMITS.address ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f\\]/u.test(value) ||
    !value.startsWith("/") ||
    value.startsWith("//")
  )
    throw new SharedViewAddressError();
  let parsed: URL;
  try {
    parsed = new URL(value, "http://sciretriever.local");
  } catch {
    throw new SharedViewAddressError();
  }
  if (
    parsed.origin !== "http://sciretriever.local" ||
    parsed.pathname !== "/" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== ""
  )
    throw new SharedViewAddressError();
  const params = new URLSearchParams();
  for (const [key, val] of parsed.searchParams.entries()) {
    if (CREDENTIAL_PARAM_PATTERN.test(key)) throw new SharedViewAddressError();
    if (/^Bearer\s+/iu.test(val) || /\bsrd1_[A-Za-z0-9_-]+/u.test(val))
      throw new SharedViewAddressError();
    if (CONNECTION_PARAM_PATTERN.test(key)) {
      if (mode === "strict") throw new SharedViewAddressError();
      continue;
    }
    params.append(key, val);
  }
  const search = params.toString();
  const out = search ? `/?${search}` : "/";
  if (out.length > SHARED_VIEW_LIMITS.address)
    throw new SharedViewAddressError();
  return out;
}

/**
 * Sanitize a relative workbench address sent by an open web page: strips the
 * connection param `client_id` while keeping `session` (batch-page param), and
 * rejects external hosts or credentials.
 */
export function sanitizeSharedViewAddress(value: unknown): string {
  return validateRelativeWorkbenchUrl(value, "sanitize");
}

/**
 * Strictly validate an Agent-supplied `SharedShow` address: accepts `session`
 * (batch-page param) and rejects external hosts, `client_id`, or credential
 * material.
 */
export function parseSharedShowAddress(value: unknown): string {
  return validateRelativeWorkbenchUrl(value, "strict");
}

function parseReadingAnchor(value: unknown): SharedViewReadingAnchor {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const kind = (value as Record<string, unknown>).kind;
  if (kind === "document") {
    const r = recordWithAllowed(value, [
      "kind",
      "document_version_id",
      "start_utf8",
      "end_utf8",
      "ratio",
    ]);
    if (
      !("document_version_id" in r) ||
      !("start_utf8" in r) ||
      !("ratio" in r)
    )
      fail();
    const start_utf8 = tagInteger(r.start_utf8);
    let end_utf8: number | undefined;
    if (r.end_utf8 !== undefined) {
      end_utf8 = tagInteger(r.end_utf8, 1);
      if (end_utf8 <= start_utf8) fail();
    }
    return Object.freeze({
      kind: "document" as const,
      document_version_id: parseAssetId(r.document_version_id),
      start_utf8,
      ...(end_utf8 === undefined ? {} : { end_utf8 }),
      ratio: ratio(r.ratio),
    });
  }
  if (kind === "pdf") {
    const r = recordWithAllowed(value, ["kind", "page", "ratio", "region"]);
    if (!("page" in r) || !("ratio" in r)) fail();
    let region: readonly [number, number, number, number] | null | undefined;
    if (r.region !== undefined) {
      if (r.region === null) {
        region = null;
      } else {
        if (!Array.isArray(r.region) || r.region.length !== 4) fail();
        const coords = r.region.map((v) => {
          if (
            typeof v !== "number" ||
            !Number.isFinite(v) ||
            v < -10 ||
            v > MARK_LIMITS.coordinate
          )
            fail();
          return Math.round(v * 100) / 100;
        });
        region = Object.freeze([
          coords[0]!,
          coords[1]!,
          coords[2]!,
          coords[3]!,
        ] as const);
      }
    }
    return Object.freeze({
      kind: "pdf" as const,
      page: tagInteger(r.page, 1),
      ratio: ratio(r.ratio),
      ...(region === undefined ? {} : { region }),
    });
  }
  fail();
}

function parseSharedViewLibrary(value: unknown): SharedViewLibrary {
  const r = recordWithAllowed(value, [
    "query",
    "folder_id",
    "batch_id",
    "sort",
    "focused_literature_id",
    "selection",
  ]);
  const query =
    r.query === undefined || r.query === null
      ? null
      : parseLibrarySearchRequest({ query: r.query }).query;
  const folder_id =
    r.folder_id === undefined || r.folder_id === null
      ? null
      : parseAssetId(r.folder_id);
  const batch_id =
    r.batch_id === undefined || r.batch_id === null
      ? null
      : parseIntakeBatchId(r.batch_id);
  const sort =
    r.sort === undefined || r.sort === null
      ? null
      : parseLibrarySearchRequest({ query: {}, sort: r.sort }).sort;
  const focused_literature_id =
    r.focused_literature_id === undefined || r.focused_literature_id === null
      ? null
      : parseLiteratureId(r.focused_literature_id);
  let selection: SharedViewLibrarySelection | null = null;
  if (r.selection !== undefined && r.selection !== null) {
    const s = tagRecord(r.selection, ["count", "literature_ids"]);
    const count = tagInteger(s.count);
    if (
      !Array.isArray(s.literature_ids) ||
      s.literature_ids.length > SHARED_VIEW_LIMITS.selection_literatures
    )
      fail();
    const ids = s.literature_ids.map(parseLiteratureId);
    if (new Set(ids).size !== ids.length || ids.length > count) fail();
    selection = Object.freeze({ count, literature_ids: Object.freeze(ids) });
  }
  return Object.freeze({
    query,
    folder_id,
    batch_id,
    sort,
    focused_literature_id,
    selection,
  });
}

function parseSharedViewReading(value: unknown): SharedViewReading {
  const r = recordWithAllowed(value, [
    "literature_id",
    "material",
    "pdf_sha256",
    "document_version_id",
    "view",
    "layer",
    "language",
    "anchor",
    "visible",
    "selection",
    "focused_mark_id",
    "visible_mark_ids",
  ]);
  const literature_id =
    r.literature_id === undefined || r.literature_id === null
      ? null
      : parseLiteratureId(r.literature_id);
  const material =
    r.material === undefined || r.material === null
      ? null
      : member(r.material, SHARED_VIEW_READING_MATERIALS);
  const pdf_sha256 =
    r.pdf_sha256 === undefined || r.pdf_sha256 === null
      ? null
      : sha256(r.pdf_sha256);
  const document_version_id =
    r.document_version_id === undefined || r.document_version_id === null
      ? null
      : parseAssetId(r.document_version_id);
  const view =
    r.view === undefined || r.view === null
      ? null
      : member(r.view, SHARED_VIEW_READING_VIEWS);
  const layer =
    r.layer === undefined || r.layer === null
      ? null
      : member(r.layer, SHARED_VIEW_READING_LAYERS);
  const language =
    r.language === undefined || r.language === null
      ? null
      : member(r.language, SHARED_VIEW_READING_LANGUAGES);
  const anchor =
    r.anchor === undefined || r.anchor === null
      ? null
      : parseReadingAnchor(r.anchor);
  let visible: SharedViewReading["visible"] = null;
  if (r.visible !== undefined && r.visible !== null) {
    const v = tagRecord(r.visible, ["from", "to"]);
    visible = Object.freeze({
      from: parseReadingAnchor(v.from),
      to: parseReadingAnchor(v.to),
    });
  }
  let selection: SharedViewReadingSelection | null = null;
  if (r.selection !== undefined && r.selection !== null) {
    const s = recordWithAllowed(r.selection, [
      "quote",
      "quote_prefix",
      "quote_suffix",
      "pdf",
      "document",
    ]);
    if (!("quote" in s)) fail();
    selection = Object.freeze({
      quote: selectionText(s.quote, SHARED_VIEW_LIMITS.quote, true),
      quote_prefix:
        s.quote_prefix === undefined || s.quote_prefix === null
          ? ""
          : selectionText(s.quote_prefix, SHARED_VIEW_LIMITS.context, false),
      quote_suffix:
        s.quote_suffix === undefined || s.quote_suffix === null
          ? ""
          : selectionText(s.quote_suffix, SHARED_VIEW_LIMITS.context, false),
      pdf:
        s.pdf === undefined || s.pdf === null
          ? null
          : parseMarkPdfAnchor(s.pdf),
      document:
        s.document === undefined || s.document === null
          ? null
          : parseMarkDocumentAnchor(s.document),
    });
  }
  const focused_mark_id =
    r.focused_mark_id === undefined || r.focused_mark_id === null
      ? null
      : parseMarkId(r.focused_mark_id);
  let visible_mark_ids: readonly string[] = [];
  if (r.visible_mark_ids !== undefined && r.visible_mark_ids !== null) {
    if (
      !Array.isArray(r.visible_mark_ids) ||
      r.visible_mark_ids.length > SHARED_VIEW_LIMITS.visible_marks
    )
      fail();
    const ids = r.visible_mark_ids.map(parseMarkId);
    if (new Set(ids).size !== ids.length) fail();
    visible_mark_ids = Object.freeze(ids);
  }
  return Object.freeze({
    literature_id,
    material,
    pdf_sha256,
    document_version_id,
    view,
    layer,
    language,
    anchor,
    visible,
    selection,
    focused_mark_id,
    visible_mark_ids,
  });
}

export function parseSharedViewPayload(value: unknown): SharedViewPayload {
  const r = recordWithAllowed(value, [
    "interacted_at",
    "page",
    "address",
    "library",
    "reading",
    "settings",
  ]);
  const interacted_at =
    r.interacted_at === undefined || r.interacted_at === null
      ? null
      : parseUtcTimestamp(r.interacted_at);
  const page =
    r.page === undefined || r.page === null
      ? null
      : member(r.page, SHARED_VIEW_PAGES);
  const address =
    r.address === undefined || r.address === null
      ? null
      : sanitizeSharedViewAddress(r.address);
  const library =
    r.library === undefined || r.library === null
      ? null
      : parseSharedViewLibrary(r.library);
  const reading =
    r.reading === undefined || r.reading === null
      ? null
      : parseSharedViewReading(r.reading);
  const settings =
    r.settings === undefined || r.settings === null
      ? null
      : member(r.settings, SHARED_VIEW_SETTINGS_SECTIONS);
  return Object.freeze({
    interacted_at,
    page,
    address,
    library,
    reading,
    settings,
  });
}

export function parseSharedViewUpsertRequest(
  value: unknown,
): SharedViewUpsertRequest {
  const r = tagRecord(value, ["view_id", "view"]);
  return Object.freeze({
    view_id: parseAssetId(r.view_id),
    view: parseSharedViewPayload(r.view),
  });
}

export function parseSharedViewCloseRequest(
  value: unknown,
): SharedViewCloseRequest {
  const r = tagRecord(value, ["view_id"]);
  return Object.freeze({ view_id: parseAssetId(r.view_id) });
}

export function parseSharedViewSettingsUpdateRequest(
  value: unknown,
): SharedViewSettingsUpdateRequest {
  const r = tagRecord(value, ["enabled"]);
  if (typeof r.enabled !== "boolean") fail();
  return Object.freeze({ enabled: r.enabled });
}

export function parseSharedViewSettings(value: unknown): SharedViewSettings {
  const r = tagRecord(value, ["enabled", "last_read_at", "last_read_by"]);
  if (typeof r.enabled !== "boolean") fail();
  const last_read_at =
    r.last_read_at === null ? null : parseUtcTimestamp(r.last_read_at);
  let last_read_by: string | null = null;
  if (r.last_read_by !== null) {
    if (
      typeof r.last_read_by !== "string" ||
      !r.last_read_by.trim() ||
      r.last_read_by.length > 128 ||
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f]/u.test(r.last_read_by)
    )
      fail();
    last_read_by = r.last_read_by.trim();
  }
  return Object.freeze({ enabled: r.enabled, last_read_at, last_read_by });
}

export function parseSharedView(value: unknown): SharedView {
  const r = tagRecord(value, [
    "view_id",
    "browser",
    "current",
    "updated_at",
    "interacted_at",
    "page",
    "address",
    "library",
    "reading",
    "settings",
  ]);
  if (typeof r.current !== "boolean") fail();
  let browser: string | null = null;
  if (r.browser !== null) {
    if (
      typeof r.browser !== "string" ||
      !r.browser.trim() ||
      r.browser.length > 80 ||
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f]/u.test(r.browser)
    )
      fail();
    browser = r.browser;
  }
  const payload = parseSharedViewPayload({
    interacted_at: r.interacted_at,
    page: r.page,
    address: r.address,
    library: r.library,
    reading: r.reading,
    settings: r.settings,
  });
  if (payload.interacted_at === null) fail();
  return Object.freeze({
    view_id: parseAssetId(r.view_id),
    browser,
    current: r.current,
    updated_at: parseUtcTimestamp(r.updated_at),
    interacted_at: payload.interacted_at,
    page: payload.page,
    address: payload.address,
    library: payload.library,
    reading: payload.reading,
    settings: payload.settings,
  });
}

function parseSharedShowLiteratureLocation(
  value: unknown,
): SharedShowLiteratureLocation {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const keys = Object.keys(value);
  if (keys.length !== 1) fail();
  const r = value as Record<string, unknown>;
  if ("mark_id" in r) return Object.freeze({ mark_id: parseMarkId(r.mark_id) });
  if ("pdf" in r) return Object.freeze({ pdf: parseMarkPdfAnchor(r.pdf) });
  if ("document" in r)
    return Object.freeze({ document: parseMarkDocumentAnchor(r.document) });
  fail();
}

export function parseSharedShowTarget(value: unknown): SharedShowTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const kind = (value as Record<string, unknown>).kind;
  if (kind === "literature") {
    const r = recordWithAllowed(value, ["kind", "literature_id", "location"]);
    if (!("literature_id" in r)) fail();
    const location =
      r.location === undefined
        ? undefined
        : parseSharedShowLiteratureLocation(r.location);
    return Object.freeze({
      kind: "literature" as const,
      literature_id: parseLiteratureId(r.literature_id),
      ...(location === undefined ? {} : { location }),
    });
  }
  if (kind === "scope") {
    const r = recordWithAllowed(value, [
      "kind",
      "folder_id",
      "batch_id",
      "filter_id",
      "query",
    ]);
    const specifiers = Object.keys(r).filter((k) => k !== "kind");
    if (specifiers.length !== 1) fail();
    const key = specifiers[0]!;
    if (key === "folder_id")
      return Object.freeze({
        kind: "scope" as const,
        folder_id: parseAssetId(r.folder_id),
      });
    if (key === "batch_id")
      return Object.freeze({
        kind: "scope" as const,
        batch_id: parseIntakeBatchId(r.batch_id),
      });
    if (key === "filter_id")
      return Object.freeze({
        kind: "scope" as const,
        filter_id: parseAssetId(r.filter_id),
      });
    return Object.freeze({
      kind: "scope" as const,
      query: parseLibrarySearchRequest({ query: r.query }).query,
    });
  }
  if (kind === "address") {
    const r = tagRecord(value, ["kind", "address"]);
    return Object.freeze({
      kind: "address" as const,
      address: parseSharedShowAddress(r.address),
    });
  }
  fail();
}

export function parseSharedShowRequest(value: unknown): SharedShowRequest {
  const r = tagRecord(value, ["target", "note"]);
  return Object.freeze({
    target: parseSharedShowTarget(r.target),
    note: parseNote(r.note),
  });
}

export function parseSharedShow(value: unknown): SharedShow {
  const r = tagRecord(value, [
    "show_id",
    "target",
    "note",
    "status",
    "created_at",
    "created_by",
    "resolved_at",
    "expires_at",
  ]);
  if (
    typeof r.created_by !== "string" ||
    !r.created_by.trim() ||
    r.created_by.length > 128 ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/u.test(r.created_by)
  )
    fail();
  return Object.freeze({
    show_id: parseAssetId(r.show_id),
    target: parseSharedShowTarget(r.target),
    note: parseNote(r.note),
    status: member(r.status, SHARED_SHOW_STATUSES),
    created_at: parseUtcTimestamp(r.created_at),
    created_by: r.created_by,
    resolved_at:
      r.resolved_at === null ? null : parseUtcTimestamp(r.resolved_at),
    expires_at: parseUtcTimestamp(r.expires_at),
  });
}

export function parseSharedShowResolveRequest(
  value: unknown,
): SharedShowResolveRequest {
  const r = tagRecord(value, ["show_id", "action"]);
  return Object.freeze({
    show_id: parseAssetId(r.show_id),
    action: member(r.action, SHARED_SHOW_RESOLVE_ACTIONS),
  });
}

export function parseSharedViewQueryRequest(
  value: unknown,
): Record<string, never> {
  return tagRecord(value, []) as Record<string, never>;
}

export function parseSharedViewQueryResult(
  value: unknown,
): SharedViewQueryResult {
  const r = tagRecord(value, ["enabled", "views", "shows"]);
  if (
    typeof r.enabled !== "boolean" ||
    !Array.isArray(r.views) ||
    r.views.length > SHARED_VIEW_LIMITS.views ||
    !Array.isArray(r.shows) ||
    r.shows.length > SHARED_VIEW_LIMITS.shows
  )
    fail();
  const views = r.views.map(parseSharedView);
  const currentCount = views.filter((v) => v.current).length;
  if (views.length > 0 && currentCount !== 1) fail();
  if (!r.enabled && views.length > 0) fail();
  return Object.freeze({
    enabled: r.enabled,
    views: Object.freeze(views),
    shows: Object.freeze(r.shows.map(parseSharedShow)),
  });
}

export function parseSharedViewShowResult(
  value: unknown,
): SharedViewShowResult {
  const r = tagRecord(value, ["show_id", "open_pages"]);
  return Object.freeze({
    show_id: parseAssetId(r.show_id),
    open_pages: tagInteger(r.open_pages),
  });
}
