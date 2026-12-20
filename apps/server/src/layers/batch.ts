import {
  LAYERS_PART_CODE_POINTS,
  LAYERS_PART_UNITS,
  type DocumentTranslationGlossaryEntry,
} from "@sciretriever/contracts";
import { filterGlossaryForTexts } from "../translation/service.js";
import {
  combineTranslationUsage,
  type UnitTranslationUsage,
} from "../translation/usage.js";
import {
  layersParts,
  type Dropped,
  type LayersFigure,
  type LayersGroup,
  type LayersParagraph,
  type LayersPlan,
  type MissingAnnotatableUnit,
  type TranslatedParagraph,
} from "./check.js";

const decoder = new TextDecoder("utf-8", { fatal: true });
const codePoints = (s: string) => [...s].length;
const flat = (s: string) => s.replace(/\s+/gu, " ").trim();
const trimmed = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const records = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter(isRecord) : [];

export type Usage = {
  calls: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens?: number | null;
  cache_write_tokens?: number | null;
};

export function addUsage(a: Usage, b: UnitTranslationUsage): void {
  const next = combineTranslationUsage(a, b);
  a.calls = next.calls;
  a.input_tokens = next.input_tokens;
  a.output_tokens = next.output_tokens;
  if (next.cached_input_tokens !== undefined)
    a.cached_input_tokens = next.cached_input_tokens;
  if (next.cache_write_tokens !== undefined)
    a.cache_write_tokens = next.cache_write_tokens;
}

export function halves<T>(items: readonly T[]) {
  const n = Math.ceil(items.length / 2);
  return [items.slice(0, n), items.slice(n)] as const;
}

export function recordUnansweredSlices(
  slices: readonly PackedSectionSlice<LayersParagraph>[],
  dropped: Dropped,
  missing: MissingAnnotatableUnit[],
): void {
  for (const slice of slices) {
    dropped.unanswered += slice.items.length;
    if (slice.part === null) dropped.sections++;
    for (const p of slice.items) {
      if (p.annotatable)
        missing.push({
          unit_id: p.unit_id,
          short: p.short,
          section_id: slice.group.section_id,
          reason: "unanswered",
          start_utf8: p.start_utf8,
        });
    }
  }
}

/** Stable prompt-local id of a section in multi-section calls (`sN`, or `s0` when untitled). */
export function layersSectionKey(
  group: Pick<LayersGroup, "section_id" | "heading">,
): string {
  return group.heading?.short ?? group.section_id ?? "s0";
}

export interface PackedSectionSlice<T> {
  readonly group: LayersGroup;
  readonly items: readonly T[];
  readonly part: { readonly index: number; readonly of: number } | null;
}

/**
 * Pack adjacent non-empty sections into multi-section batches up to
 * `LAYERS_PART_UNITS` (40) and `LAYERS_PART_CODE_POINTS` (12,000). Sections
 * that exceed one part on their own are split into standalone parts via
 * `layersParts`, and empty sections are skipped.
 */
export function packLayersSections<T>(
  entries: readonly {
    readonly group: LayersGroup;
    readonly items: readonly T[];
  }[],
  text: (item: T) => string,
): PackedSectionSlice<T>[][] {
  const batches: PackedSectionSlice<T>[][] = [];
  let open: PackedSectionSlice<T>[] = [];
  let openUnits = 0;
  let openChars = 0;
  const flush = () => {
    if (open.length) {
      batches.push(open);
      open = [];
      openUnits = 0;
      openChars = 0;
    }
  };
  for (const entry of entries) {
    if (!entry.items.length) continue;
    const parts = layersParts(entry.items, text);
    if (parts.length > 1) {
      flush();
      parts.forEach((items, i) => {
        batches.push([
          {
            group: entry.group,
            items,
            part: { index: i + 1, of: parts.length },
          },
        ]);
      });
      continue;
    }
    const items = parts[0]!;
    const nUnits = items.length;
    const nChars = items.reduce((n, p) => n + codePoints(text(p)), 0);
    if (
      open.length &&
      (openUnits + nUnits > LAYERS_PART_UNITS ||
        openChars + nChars > LAYERS_PART_CODE_POINTS)
    ) {
      flush();
    }
    open.push({ group: entry.group, items, part: null });
    openUnits += nUnits;
    openChars += nChars;
  }
  flush();
  return batches;
}

/** The headings, indented by level below the highest one (static across all calls of one paper). */
function outline(plan: LayersPlan) {
  const headings = [...plan.headings.values()];
  if (!headings.length) return "";
  const top = Math.min(...headings.map((h) => h.level));
  return headings
    .map((h) => `${"  ".repeat(h.level - top)}[${h.short}] ${h.line}`)
    .join("\n");
}
const kindLine = (p: LayersParagraph) =>
  p.kind === "caption" && p.figure ? `caption of ${p.figure.short}` : p.kind;
export const figureLine = (f: LayersFigure) =>
  `[${f.short}] ${f.kind}: ${f.caption ?? "(no caption)"}`;
const sectionLabel = (group: LayersGroup) =>
  group.heading
    ? `[${group.heading.short}] ${group.heading.line}`
    : `[${layersSectionKey(group)}] (no heading)`;

/** Static paper header placed first so prompt caching matches from byte 0. */
export function layersStaticPrefix(plan: LayersPlan): string {
  return [
    `Title: ${plan.title ?? "(none)"}`,
    ...(plan.language ? [`Document language: ${plan.language}`] : []),
    "",
    "Abstract, for context:",
    plan.abstract || "(none)",
    "",
    "Outline:",
    outline(plan) || "(the document has no headings)",
  ].join("\n");
}

interface SectionInputSlice {
  readonly group: LayersGroup;
  readonly paragraphs: readonly LayersParagraph[];
  readonly part: { readonly index: number; readonly of: number } | null;
}

/** Static prefix + dynamic multi-section body for one section call (spec 10.3). */
export function sectionsInputParts(
  plan: LayersPlan,
  batch: readonly SectionInputSlice[],
): { readonly prefix: string; readonly dynamic: string } {
  const prefix = layersStaticPrefix(plan) + "\n\n";
  const lines: string[] = [
    "Current sections (▶ marks each section in this request):",
    ...batch.map((s) => `▶ ${sectionLabel(s.group)}`),
  ];
  for (const s of batch) {
    lines.push("", `--- Section ${sectionLabel(s.group)} ---`);
    if (s.part)
      lines.push(
        `This is part ${s.part.index} of ${s.part.of} of this section: paragraphs ${s.paragraphs[0]!.short} to ${s.paragraphs.at(-1)!.short}.`,
      );
    lines.push("", "Paragraphs:");
    for (const p of s.paragraphs) {
      // The text as it is, neither split nor numbered (ADR 0074 §4).
      lines.push("", `[${p.short}] ${kindLine(p)}`, flat(p.source));
    }
    if (s.group.figures.length)
      lines.push(
        "",
        `Figures, schemes and tables of section [${layersSectionKey(s.group)}]:`,
        ...s.group.figures.map(figureLine),
      );
  }
  return { prefix, dynamic: lines.join("\n") + "\n" };
}

export const glossaryBlock = (
  glossary: readonly DocumentTranslationGlossaryEntry[] | undefined,
  texts: readonly string[],
): string[] => {
  const matched = filterGlossaryForTexts(glossary, texts);
  return matched.length
    ? [
        "",
        "Glossary (use these exact translations for the listed terms):",
        ...matched.map((g) => `- ${g.source} => ${g.translation}`),
      ]
    : [];
};

/**
 * Static prefix + dynamic body for a section-line call: the notes of a section
 * asked in parts. For the translation part (`heading` given) no original-language
 * prefix is attached.
 */
export function sectionLineInputParts(
  plan: LayersPlan,
  group: LayersGroup,
  notes: readonly { readonly short: string; readonly statement: string }[],
  heading?: string | null,
  originalLine?: string | null,
  glossary?: readonly DocumentTranslationGlossaryEntry[],
): { readonly prefix?: string; readonly dynamic: string } {
  if (heading === undefined) {
    return {
      prefix: layersStaticPrefix(plan) + "\n\n",
      dynamic:
        [
          `▶ This section: ${sectionLabel(group)}`,
          "",
          "Notes of its paragraphs:",
          ...notes.map((n) => `[${n.short}] ${n.statement}`),
        ].join("\n") + "\n",
    };
  }
  return {
    dynamic:
      [
        `Title: ${plan.title ?? "(none)"}`,
        "",
        `This section: ${heading ?? "(no heading)"}`,
        ...(originalLine
          ? ["", "Original section line:", flat(originalLine)]
          : []),
        ...glossaryBlock(glossary, [
          plan.title ?? "",
          group.heading?.line ?? "",
          originalLine ?? "",
          ...group.paragraphs.map((p) => p.source),
        ]),
        "",
        "Notes of its paragraphs:",
        ...notes.map((n) => `[${n.short}] ${n.statement}`),
      ].join("\n") + "\n",
  };
}

export function parseUnitEntries(
  value: unknown,
  asked: readonly LayersParagraph[],
): Map<LayersParagraph, Record<string, unknown>> | null {
  if (!isRecord(value) || !Array.isArray(value.units)) return null;
  const byShort = new Map(asked.map((p) => [p.short, p]));
  const out = new Map<LayersParagraph, Record<string, unknown>>();
  for (const raw of value.units) {
    if (!isRecord(raw) || typeof raw.statement !== "string") return null;
    const p = byShort.get(trimmed(raw.id).toLowerCase());
    if (p && !out.has(p)) out.set(p, raw);
  }
  return out;
}

export function sectionRecordsById(
  value: unknown,
): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  if (!isRecord(value)) return out;
  for (const raw of records(value.sections)) {
    const id = trimmed(raw.section_id).toLowerCase();
    if (id && !out.has(id)) out.set(id, raw);
  }
  return out;
}

interface TranslationSectionSlice {
  readonly group: LayersGroup;
  readonly heading: string | null;
  readonly paragraphs: readonly TranslatedParagraph[];
  readonly part: { readonly index: number; readonly of: number } | null;
  readonly originalLine: string | null;
}

/** The JSON input of a multi-section (or single-section) translation call (spec 10.5). */
export function translationSectionsInput(
  plan: LayersPlan,
  batch: readonly TranslationSectionSlice[],
  markdown: Uint8Array,
  glossary?: readonly DocumentTranslationGlossaryEntry[],
): string {
  const glossaryTexts: string[] = [plan.title ?? ""];
  for (const slice of batch) {
    if (slice.group.heading?.line) glossaryTexts.push(slice.group.heading.line);
    if (slice.originalLine) glossaryTexts.push(slice.originalLine);
    for (const t of slice.paragraphs) {
      glossaryTexts.push(
        t.paragraph.source,
        t.point.statement,
        t.point.reason ?? "",
      );
    }
  }
  const matchedGlossary = filterGlossaryForTexts(glossary, glossaryTexts);
  return JSON.stringify({
    title: plan.title,
    ...(matchedGlossary.length ? { glossary: matchedGlossary } : {}),
    sections: batch.map((slice) => ({
      section_id: layersSectionKey(slice.group),
      section: slice.heading,
      ...(slice.part === null && slice.originalLine
        ? { original_section_line: flat(slice.originalLine) }
        : {}),
      part: slice.part,
      paragraphs: slice.paragraphs.map((t) => ({
        id: t.paragraph.short,
        kind: t.point.kind,
        text: flat(t.translation),
        original_note: {
          statement: flat(t.point.statement),
          reason: t.point.reason ? flat(t.point.reason) : null,
        },
        evidence: t.evidence.map((index, k) => {
          const e = t.point.evidence[index]!;
          return {
            id: `e${k + 1}`,
            original:
              e.kind === "sentence"
                ? flat(
                    decoder.decode(markdown.subarray(e.start_utf8, e.end_utf8)),
                  )
                : "",
          };
        }),
      })),
    })),
  });
}
