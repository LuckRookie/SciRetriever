import type { PDFPageProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PageBox, PdfStructure, ReferenceEntry } from "./contract.js";

/**
 * What a link inside the PDF points at (reading-experience 3.5 “认出目标”):
 * publishers' destinations are often imprecise (ACS points every one at the
 * whole page), so the link is read for what it names — the destination's
 * name, then the words it covers — and that is looked up on the page's
 * text and in the structure: a figure without its caption, a table with its
 * notes, one reference entry.
 */

export type TargetKind =
  | "figure"
  | "table"
  | "scheme"
  | "equation"
  | "reference";
export interface Named {
  readonly kind: TargetKind;
  readonly n: number;
}
/** A run of the page's text, its box in 0–1000 page coordinates. */
export interface Run {
  readonly text: string;
  readonly box: PageBox;
}

const NAMES: readonly [TargetKind, RegExp][] = [
  ["figure", /^(?:fig|figure|f)[-_.]?0*(\d{1,4})[a-z]?$/iu],
  ["reference", /^(?:ref|bib|bibr|cr|cit|r)[-_.]?0*(\d{1,4})$/iu],
  ["table", /^(?:tbl|tab|table|t)[-_.]?0*(\d{1,4})$/iu],
  ["scheme", /^(?:sch|scheme|sc)[-_.]?0*(\d{1,4})$/iu],
  ["equation", /^(?:eq|eqn|equ|equation)[-_.]?0*(\d{1,4})$/iu],
];
/** The kind and number a destination's name gives (`fig2`, `mk:fig2`, `CR38`, …). */
export function namedTarget(name: unknown): Named | null {
  if (typeof name !== "string") return null;
  // The part after a publisher's prefix (`mk:`, `#`, `sec-`…).
  const last = name.split(/[:#/]/u).pop() ?? "";
  for (const [kind, pattern] of NAMES) {
    const m = pattern.exec(last.trim());
    if (m) return { kind, n: Number(m[1]) };
  }
  return null;
}
const WORDS: readonly [TargetKind, RegExp][] = [
  ["figure", /(?:\bfig(?:ure)?s?\.?|图)\s*(\d{1,4})/iu],
  ["table", /(?:\btables?|\btab\.|表)\s*(\d{1,4})/iu],
  ["scheme", /(?:\bschemes?|方案)\s*(\d{1,4})/iu],
  ["equation", /(?:\beq(?:uation)?s?\.?|式)\s*\(?(\d{1,4})/iu],
];
/**
 * The kind and number the covered words give: “Figure 2”, “Table 1”; bare
 * digits (a superscript “38”) are a number, a reference where the target
 * page holds the reference list.
 */
export function textTarget(
  text: string,
): Named | { readonly kind: "number"; readonly n: number } | null {
  for (const [kind, pattern] of WORDS) {
    const m = pattern.exec(text);
    if (m) return { kind, n: Number(m[1]) };
  }
  const digits = /^[\s([]*(\d{1,4})[\s)\],;–-]*$/u.exec(text);
  return digits ? { kind: "number", n: Number(digits[1]) } : null;
}
type EntryStyle = "paren" | "bracket" | "dot";
const parseEntry = (
  text: string,
): { readonly n: number; readonly style: EntryStyle } | null => {
  const m = /^\s*(?:\((\d{1,4})\)|\[(\d{1,4})\]|(\d{1,4})\.(?!\d))/u.exec(text);
  if (!m) return null;
  return m[1]
    ? { n: Number(m[1]), style: "paren" }
    : m[2]
      ? { n: Number(m[2]), style: "bracket" }
      : { n: Number(m[3]), style: "dot" };
};
/**
 * How a page's entries are numbered: the style most of its numbered lines
 * share, and the highest number the list has. A line that ends a citation
 * (“2023, 25, 6494.”) and wraps to the column's edge is not an entry.
 */
export interface EntryRule {
  readonly style: EntryStyle | null;
  readonly limit: number;
}
export function entryRule(runs: readonly Run[], limit = 999): EntryRule {
  const counts: Record<EntryStyle, number> = { paren: 0, bracket: 0, dot: 0 };
  for (const r of runs) {
    const e = parseEntry(r.text);
    if (e && e.n >= 1 && e.n <= limit) counts[e.style]++;
  }
  const style = (
    ["paren", "bracket", "dot"] as const
  ).reduce<EntryStyle | null>(
    (best, s) => (counts[s] > (best ? counts[best] : 0) ? s : best),
    null,
  );
  return { style, limit };
}
/** The number a reference entry is printed with: “(38)”, “[38]”, “38.”. */
export function entryNumber(text: string, rule?: EntryRule): number | null {
  const e = parseEntry(text);
  if (!e || e.n < 1) return null;
  if (rule && ((rule.style && e.style !== rule.style) || e.n > rule.limit))
    return null;
  return e.n;
}

type Matrix = readonly number[];
const multiply = (m1: Matrix, m2: Matrix) => [
  m1[0]! * m2[0]! + m1[2]! * m2[1]!,
  m1[1]! * m2[0]! + m1[3]! * m2[1]!,
  m1[0]! * m2[2]! + m1[2]! * m2[3]!,
  m1[1]! * m2[2]! + m1[3]! * m2[3]!,
  m1[0]! * m2[4]! + m1[2]! * m2[5]! + m1[4]!,
  m1[1]! * m2[4]! + m1[3]! * m2[5]! + m1[5]!,
];
/** The page's text as runs with their boxes (horizontal text). */
export async function pageRuns(page: PDFPageProxy): Promise<Run[]> {
  const view = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const out: Run[] = [];
  for (const item of content.items) {
    if (!("str" in item) || !item.str.trim()) continue;
    const t = multiply(view.transform, item.transform);
    const size = Math.hypot(t[2]!, t[3]!) || item.height || 1;
    const left = t[4]!,
      base = t[5]!,
      width = item.width * Math.hypot(view.transform[0]!, view.transform[1]!);
    const box: PageBox = [
      (left / view.width) * 1000,
      ((base - size * 0.8) / view.height) * 1000,
      ((left + width) / view.width) * 1000,
      ((base + size * 0.2) / view.height) * 1000,
    ];
    out.push({ text: item.str, box });
  }
  return out;
}
/** The characters of the runs that lie in a box: the words a link covers. */
export function coveredText(runs: readonly Run[], box: PageBox): string {
  const parts: string[] = [];
  for (const run of runs) {
    const [x0, y0, x1, y1] = run.box;
    if (y1 < box[1] || y0 > box[3] || x1 < box[0] || x0 > box[2]) continue;
    // The run's middle third must lie in the box's height: not the line above.
    const middle = (y0 + y1) / 2;
    if (middle < box[1] - 2 || middle > box[3] + 2) continue;
    const chars = [...run.text],
      step = (x1 - x0) / Math.max(1, chars.length);
    parts.push(
      chars
        .filter((_, i) => {
          const at = x0 + (i + 0.5) * step;
          return at >= box[0] - 1 && at <= box[2] + 1;
        })
        .join(""),
    );
  }
  return parts.join(" ").replace(/\s+/gu, " ").trim();
}
const startsEntry = (text: string, rule: EntryRule, n?: number) => {
  const found = entryNumber(text, rule);
  return found !== null && (n === undefined || found === n);
};
/** The column of an entry or caption: runs that start at most this far right of it. */
const COLUMN = 420;
const inColumn = (run: Run, left: number) =>
  run.box[0] >= left - 15 && run.box[0] < left + COLUMN;
/**
 * One reference entry on a page, from its printed number to the next
 * entry's (or the end of its column).
 */
export function referenceBox(
  runs: readonly Run[],
  n: number,
  rule: EntryRule = entryRule(runs),
): PageBox | null {
  const start = runs
    .filter((r) => startsEntry(r.text, rule, n))
    .sort((a, b) => a.box[1] - b.box[1])[0];
  if (!start) return null;
  return entryExtent(runs, start, rule);
}
function entryExtent(
  runs: readonly Run[],
  start: Run,
  rule: EntryRule | null,
): PageBox {
  const left = start.box[0],
    line = Math.max(4, start.box[3] - start.box[1]);
  const below = runs
    .filter((r) => inColumn(r, left) && r.box[1] >= start.box[1] - 1)
    .sort((a, b) => a.box[1] - b.box[1]);
  let bottom = start.box[3],
    right = start.box[2];
  for (const r of below) {
    if (r === start) continue;
    // The next entry begins at the column's left edge with its number.
    if (
      Math.abs(r.box[0] - left) < 8 &&
      (rule ? startsEntry(r.text, rule) : entryNumber(r.text) !== null) &&
      r.box[1] > start.box[1] + line * 0.5
    )
      break;
    // A gap of more than two lines ends the column.
    if (r.box[1] - bottom > line * 2) break;
    bottom = Math.max(bottom, r.box[3]);
    right = Math.max(right, r.box[2]);
  }
  return [
    Math.max(0, left - 6),
    Math.max(0, start.box[1] - 4),
    Math.min(1000, right + 6),
    Math.min(1000, bottom + 4),
  ];
}
/** The entry under a point of a page of the reference list, by its printed number. */
export function entryAt(
  runs: readonly Run[],
  x: number,
  y: number,
  rule: EntryRule = entryRule(runs),
): { readonly n: number; readonly box: PageBox } | null {
  let best: { n: number; box: PageBox } | null = null;
  // The entries that begin in the point's column.
  const starts = runs.filter(
    (r) =>
      entryNumber(r.text, rule) !== null &&
      x >= r.box[0] - 8 &&
      x <= r.box[0] + COLUMN,
  );
  for (const r of starts) {
    // An entry above the point.
    if (r.box[1] > y + 2) continue;
    const box = entryExtent(runs, r, rule);
    if (y >= box[1] && y <= box[3] && x >= box[0] && x <= box[2])
      if (!best || box[1] > best.box[1])
        best = { n: entryNumber(r.text, rule)!, box };
  }
  if (best) return best;
  // Above the column's first entry: the one carried over from the previous
  // column or page, numbered one less.
  const first = starts
    .filter((r) => r.box[1] > y)
    .sort((a, b) => a.box[1] - b.box[1])[0];
  const n = first ? entryNumber(first.text, rule)! - 1 : 0;
  if (!first || n < 1) return null;
  const left = first.box[0];
  const above = runs.filter(
    (r) =>
      r.box[0] >= left - 15 &&
      r.box[0] < left + COLUMN &&
      r.box[3] <= first.box[1] + 1,
  );
  if (!above.length) return null;
  const box: PageBox = [
    Math.max(0, left - 15),
    Math.max(0, Math.min(...above.map((r) => r.box[1])) - 4),
    Math.min(1000, Math.max(...above.map((r) => r.box[2])) + 6),
    first.box[1] - 1,
  ];
  return y >= box[1] && y <= box[3] && x >= box[0] && x <= box[2]
    ? { n, box }
    : null;
}
const CAPTIONS: Record<"figure" | "table" | "scheme", RegExp> = {
  figure: /^\s*(?:fig(?:ure)?\.?|图)\s*(\d{1,4})(?![\d])/iu,
  table: /^\s*(?:table|tab\.|表)\s*(\d{1,4})(?![\d])/iu,
  scheme: /^\s*(?:scheme|方案)\s*(\d{1,4})(?![\d])/iu,
};
/** The run a caption starts with: “Figure 2.”, “Table 1”, “Scheme 1”. */
export function captionRun(
  runs: readonly Run[],
  kind: "figure" | "table" | "scheme",
  n: number,
): Run | null {
  return (
    runs.find((r) => {
      const m = CAPTIONS[kind].exec(r.text);
      return m && Number(m[1]) === n;
    }) ?? null
  );
}
const union = (boxes: readonly PageBox[]): PageBox | null =>
  boxes.length
    ? [
        Math.min(...boxes.map((b) => b[0])),
        Math.min(...boxes.map((b) => b[1])),
        Math.max(...boxes.map((b) => b[2])),
        Math.max(...boxes.map((b) => b[3])),
      ]
    : null;
/** How far a caption is from a block: its vertical gap, widened where they do not share columns. */
const distance = (caption: PageBox, block: PageBox) => {
  const gap = Math.max(0, block[1] - caption[3], caption[1] - block[3]);
  const overlap =
    Math.min(caption[2], block[2]) - Math.max(caption[0], block[0]);
  return gap + (overlap > 0 ? 0 : 400 - overlap);
};
/**
 * A figure, table or scheme on a page: the structure's block nearest its
 * caption on the page's text, else the n-th one of its kind with a caption.
 * A figure or scheme is its picture alone; a table keeps its caption and
 * notes.
 */
export function figureBox(
  structure: PdfStructure,
  runsOf: (page: number) => readonly Run[] | null,
  page: number,
  kind: "figure" | "table" | "scheme",
  n: number,
): { readonly page: number; readonly region: PageBox } | null {
  const runs = runsOf(page);
  const caption = runs ? captionRun(runs, kind, n) : null;
  const here = structure.figures.filter(
    (f) => f.kind === kind && f.page === page && f.objects.length,
  );
  let chosen =
    caption && here.length
      ? [...here].sort(
          (a, b) =>
            distance(caption.box, union(a.objects)!) -
            distance(caption.box, union(b.objects)!),
        )[0]!
      : null;
  if (!chosen) {
    // By its place among those of its kind that have a caption.
    const all = structure.figures.filter(
      (f) => f.kind === kind && f.captioned && f.objects.length,
    );
    chosen = all[n - 1] ?? null;
  }
  if (!chosen) return null;
  let region = union(chosen.objects)!;
  const words = runsOf(chosen.page);
  const said = words ? captionRun(words, kind, n) : null;
  if (kind === "table") {
    region =
      union([
        region,
        ...chosen.captions,
        ...(said ? [captionBlock(words!, said)] : []),
      ]) ?? region;
  } else if (said) {
    // The picture without its caption: cut where the caption begins.
    const top = said.box[1];
    if (top > region[1] + (region[3] - region[1]) * 0.3 && top < region[3])
      region = [region[0], region[1], region[2], top - 3];
    else if (
      said.box[3] > region[1] &&
      said.box[3] < region[1] + (region[3] - region[1]) * 0.3
    )
      region = [region[0], said.box[3] + 3, region[2], region[3]];
  }
  return { page: chosen.page, region };
}
/** A caption's lines, from its first run down its column. */
function captionBlock(runs: readonly Run[], start: Run): PageBox {
  return entryExtent(runs, start, null);
}
/** A reference entry's place: its printed number on the page, else the structure's. */
export function referencePlace(
  structure: PdfStructure,
  runsOf: (page: number) => readonly Run[] | null,
  pages: readonly number[],
  n: number,
): {
  readonly entry: ReferenceEntry | null;
  readonly place: { readonly page: number; readonly region: PageBox } | null;
} {
  const entry =
    structure.references.find((r) => r.number === n) ??
    structure.references.find((r) => r.index === n - 1) ??
    null;
  const limit = listLimit(structure);
  for (const page of pages) {
    const runs = runsOf(page);
    const box = runs ? referenceBox(runs, n, entryRule(runs, limit)) : null;
    if (box) return { entry, place: { page, region: box } };
  }
  // The structure's own place, when it is this entry's alone.
  const own = entry?.places.find(
    (p) =>
      !structure.references.some(
        (r) =>
          r !== entry &&
          r.places.some(
            (q) => q.page === p.page && q.region.join() === p.region.join(),
          ),
      ),
  );
  return { entry, place: own ?? null };
}

/** The highest number an entry of the list can have: its length, or its own numbers. */
export function listLimit(structure: PdfStructure): number {
  if (!structure.references.length) return 999;
  return (
    Math.max(
      structure.references.length,
      ...structure.references.map((r) => r.number ?? 0),
    ) + 2
  );
}
