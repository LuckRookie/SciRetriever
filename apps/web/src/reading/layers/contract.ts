import {
  LAYERS_NOT_APPLICABLE_REASONS,
  type DocumentLayersState,
  type LayersNotApplicableReason,
} from "@sciretriever/contracts";

/**
 * The reading layers' read (technical 04 §10.7) is parsed by the contracts
 * package: `describe.layers` by the describe parser, the operation `layers`
 * by `parseDocumentLayersResult`. What is left here is the refusal, which
 * arrives as an HTTP 409 body and not as a result, and the overview's new
 * `keywords` field until the contracts package reads it.
 */
export class LayersUnavailable extends Error {
  constructor(
    readonly code: "layers-unavailable" | "translation-unavailable",
    readonly state: DocumentLayersState | null,
    readonly reason: LayersNotApplicableReason | null,
  ) {
    super(code);
  }
}

type Raw = Record<string, unknown>;
const STATES: readonly DocumentLayersState[] = [
  "none",
  "complete",
  "stale",
  "not-applicable",
];
/** A 409 reply's error body, when it is one of the layers' refusals. */
export function layersRefusal(body: unknown): LayersUnavailable | null {
  if (!body || typeof body !== "object") return null;
  const e = (body as Raw).error;
  const r = e && typeof e === "object" ? (e as Raw) : (body as Raw);
  const code = r.code;
  if (code !== "layers-unavailable" && code !== "translation-unavailable")
    return null;
  const details =
    r.details && typeof r.details === "object" ? (r.details as Raw) : r;
  return new LayersUnavailable(
    code,
    STATES.find((s) => s === details.state) ?? null,
    LAYERS_NOT_APPLICABLE_REASONS.find((s) => s === details.reason) ?? null,
  );
}

/** One keyword as the overview shows it: its words, and the translation beside them when there is one. */
export interface OverviewKeyword {
  readonly text: string;
  readonly translation: string | null;
}
/**
 * The overview's keywords (technical 04 §10.7, reading-experience 3.2): the
 * authors' (the units whose structure role is `keywords`) or, when they list
 * none, the ones the model wrote.
 */
export interface OverviewKeywords {
  readonly source: "author" | "machine";
  readonly items: readonly OverviewKeyword[];
}
const KEYWORDS_MAX = 24;
const wordsOf = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? v.trim() : null;
/**
 * Reads the overview's `keywords` field, `{source, items}`: `undefined` when
 * the read has no such field, `null` when it says there are none. In the
 * bilingual read `translation` beside the items gives theirs in order (a
 * list of words or nulls). Read loosely, as the field is new: an item may
 * also be `{text, translation}`, and `translation` may be `{items}`.
 */
export function overviewKeywords(
  value: unknown,
): OverviewKeywords | null | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") return null;
  const r = value as Raw;
  if (
    (r.source !== "author" && r.source !== "machine") ||
    !Array.isArray(r.items)
  )
    return null;
  const beside = Array.isArray(r.translation)
    ? r.translation
    : r.translation && typeof r.translation === "object"
      ? (r.translation as Raw).items
      : undefined;
  const translations: readonly unknown[] = Array.isArray(beside) ? beside : [];
  const items: OverviewKeyword[] = [];
  r.items.slice(0, KEYWORDS_MAX).forEach((item, i) => {
    const o = item && typeof item === "object" ? (item as Raw) : null;
    const text = wordsOf(o ? o.text : item);
    if (!text) return;
    const t = o && "translation" in o ? o.translation : translations[i];
    items.push({
      text,
      translation: wordsOf(t && typeof t === "object" ? (t as Raw).text : t),
    });
  });
  return items.length ? { source: r.source, items } : null;
}
