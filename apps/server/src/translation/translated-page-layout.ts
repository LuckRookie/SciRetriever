import {
  TRANSLATION_FIGURE_WORDS,
  formulaSpans,
  type TranslatedPageAlign,
  type TranslatedPageBox,
  type TranslatedPageColorRun,
  type TranslatedPageGroup,
  type TranslatedPageItem,
  type TranslatedPageTrailing,
} from "@sciretriever/contracts";
import { reviewNormalize, reviewTokens } from "../proofread/page-review.js";
import { splitTranslation } from "./fulltext.js";
import type {
  ExtractedPdfChar,
  ExtractedPdfLine,
  ExtractedPdfPage,
  MarkerInkProbe,
} from "./translated-page-mupdf.js";

/** Initial matching and clearance constants from document spec 9.10. */
const REGION_PAD_X_RATIO = 0.02;
const REGION_PAD_Y_RATIO = 0.03;
const MATCH_COVERAGE_THRESHOLD = 0.9;
const REDACT_CLEARANCE_PT = 0.25;

export interface TranslatedPageSourceBlock {
  readonly leaf_id: string;
  readonly type: string;
  readonly role: string;
  /** 0–1000 page coordinates [x0, y0, x1, y1], or null. */
  readonly region: readonly [number, number, number, number] | null;
  readonly source: string;
  /** True when this block has a translation and its original glyphs should be removed. */
  readonly translated: boolean;
  /** This leaf's translated text (used only when split across multiple separated line clusters on the page). */
  readonly translation?: string | null;
  /** Previous leaf_id on the same page that this leaf continues (same unit or paragraph-break merge). */
  readonly continues?: string | null;
}

export interface ColumnBand {
  readonly y0: number;
  readonly y1: number;
  readonly gutters: readonly (readonly [number, number])[];
}

export interface VisualLine {
  readonly idx: number;
  readonly lines: readonly ExtractedPdfLine[];
  readonly chars: readonly ExtractedPdfChar[];
  readonly tight: TranslatedPageBox;
  readonly baseline_y: number;
  readonly text: string;
  readonly non_space_count: number;
  readonly font_size: number;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly serif: boolean;
  readonly color: string;
  readonly math_ratio: number;
  readonly trailing: TranslatedPageTrailing | null;
  readonly main_right: number;
}

export interface PageLayoutPlan {
  readonly page_index: number;
  readonly size: readonly [number, number];
  readonly body_font_size: number;
  readonly groups: readonly TranslatedPageGroup[];
  readonly unplaced: readonly string[];
  readonly redact_rects: readonly TranslatedPageBox[];
  readonly marker_probes: readonly MarkerInkProbe[];
  readonly matched_leaves: number;
  readonly total_translated_leaves: number;
  readonly ownership_rejected: number;
}

const round2 = (v: number): number => Math.round(v * 100) / 100;
const round1 = (v: number): number => Math.round(v * 10) / 10;

function rectOverlapY(a: TranslatedPageBox, b: TranslatedPageBox): number {
  return Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
}
function rectOverlapX(a: TranslatedPageBox, b: TranslatedPageBox): number {
  return Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
}
function unionBoxes(boxes: readonly TranslatedPageBox[]): TranslatedPageBox {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const b of boxes) {
    if (b[0] < x0) x0 = b[0];
    if (b[1] < y0) y0 = b[1];
    if (b[2] > x1) x1 = b[2];
    if (b[3] > y1) y1 = b[3];
  }
  return [round2(x0), round2(y0), round2(x1), round2(y1)];
}

function median(values: readonly number[], fallback = 0): number {
  if (!values.length) return fallback;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function modeNumber(values: readonly number[], fallback = 0): number {
  if (!values.length) return fallback;
  const counts = new Map<number, number>();
  for (const v of values) {
    const q = round1(v);
    counts.set(q, (counts.get(q) ?? 0) + 1);
  }
  let best = fallback;
  let bestCount = -1;
  for (const [val, cnt] of counts) {
    if (cnt > bestCount || (cnt === bestCount && val > best)) {
      bestCount = cnt;
      best = val;
    }
  }
  return best;
}

function modeString(values: readonly string[], fallback = "#000000"): string {
  if (!values.length) return fallback;
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best = fallback;
  let bestCount = -1;
  for (const [val, cnt] of counts) {
    if (cnt > bestCount) {
      bestCount = cnt;
      best = val;
    }
  }
  return best;
}

function regionToPdfBox(
  region: readonly [number, number, number, number],
  bounds: TranslatedPageBox,
): TranslatedPageBox {
  const [ox, oy, rx1, ry1] = bounds;
  const w = rx1 - ox;
  const h = ry1 - oy;
  return [
    ox + (region[0] / 1000) * w,
    oy + (region[1] / 1000) * h,
    ox + (region[2] / 1000) * w,
    oy + (region[3] / 1000) * h,
  ];
}

function isEqNumberText(text: string): boolean {
  return /^\(\d{1,4}[a-z]?\)$/u.test(text.trim());
}

function isTrailingNumberText(text: string): boolean {
  return /^(?:\d{1,4}|\(\d{1,4}[a-z]?\))$/u.test(text.trim());
}

/**
 * Detect vertical column gutters within one vertical slice of horizontal lines.
 * Combines same-baseline pairs and vertically overlapping left/right populations
 * so staggered baselines (e.g. mixed font sizes across columns) still split.
 */
function detectGuttersInLines(
  lines: readonly ExtractedPdfLine[],
  bounds: TranslatedPageBox,
): readonly (readonly [number, number])[] {
  const [ox, , rx1] = bounds;
  const W = rx1 - ox;
  if (W < 200 || lines.length < 4) return [];

  const narrow = lines.filter(
    (l) =>
      l.horizontal !== false &&
      l.non_space_count >= 2 &&
      l.tight[2] - l.tight[0] < W * 0.56 &&
      !isTrailingNumberText(l.text),
  );
  if (narrow.length < 4) return [];

  const binSize = 2;
  const numBins = Math.ceil(W / binSize);
  const gapHits = new Uint32Array(numBins);
  const coverHits = new Uint32Array(numBins);

  for (const l of narrow) {
    // Only substantial lines count against a gutter (ignore tiny 1-2 char symbols).
    if (l.non_space_count < 3 && l.tight[2] - l.tight[0] < 12) continue;
    const b0 = Math.max(0, Math.floor((l.tight[0] - ox) / binSize));
    const b1 = Math.min(numBins - 1, Math.floor((l.tight[2] - ox) / binSize));
    for (let b = b0; b <= b1; b++) coverHits[b]!++;
  }

  for (let i = 0; i < narrow.length; i++) {
    const a = narrow[i]!;
    const ah = Math.max(1, a.tight[3] - a.tight[1]);
    for (let j = i + 1; j < narrow.length; j++) {
      const b = narrow[j]!;
      const bh = Math.max(1, b.tight[3] - b.tight[1]);
      const ovY = rectOverlapY(a.tight, b.tight);
      if (ovY / Math.min(ah, bh) < 0.3) continue;
      const left = a.tight[0] <= b.tight[0] ? a : b;
      const right = left === a ? b : a;
      const gap = right.tight[0] - left.tight[2];
      if (gap < 6.5) continue;
      if (
        left.tight[2] - left.tight[0] < W * 0.12 ||
        right.tight[2] - right.tight[0] < W * 0.12
      )
        continue;
      const g0 = Math.max(0, Math.floor((left.tight[2] - ox) / binSize));
      const g1 = Math.min(
        numBins - 1,
        Math.floor((right.tight[0] - ox) / binSize),
      );
      for (let k = g0; k <= g1; k++) gapHits[k]!++;
    }
  }

  const minBin = Math.floor((W * 0.2) / binSize);
  const maxBin = Math.ceil((W * 0.8) / binSize);

  // Secondary check for staggered baselines: a bin with zero/low cover that
  // separates >= 2 substantial lines on the left and >= 2 on the right with
  // overlapping vertical spans.
  const staggeredSupport = new Uint32Array(numBins);
  for (let b = minBin; b <= maxBin; b++) {
    if (coverHits[b]! > 1) continue;
    const x = ox + b * binSize;
    let leftCount = 0;
    let rightCount = 0;
    let lMinY = Infinity;
    let lMaxY = -Infinity;
    let rMinY = Infinity;
    let rMaxY = -Infinity;
    for (const l of narrow) {
      const lw = l.tight[2] - l.tight[0];
      if (lw < W * 0.12) continue;
      if (l.tight[2] <= x) {
        leftCount++;
        if (l.tight[1] < lMinY) lMinY = l.tight[1];
        if (l.tight[3] > lMaxY) lMaxY = l.tight[3];
      } else if (l.tight[0] >= x + binSize) {
        rightCount++;
        if (l.tight[1] < rMinY) rMinY = l.tight[1];
        if (l.tight[3] > rMaxY) rMaxY = l.tight[3];
      }
    }
    if (
      leftCount >= 2 &&
      rightCount >= 2 &&
      Math.min(lMaxY, rMaxY) - Math.max(lMinY, rMinY) >= 12
    ) {
      staggeredSupport[b] = Math.min(leftCount, rightCount);
    }
  }

  const gutters: [number, number][] = [];
  let runStart = -1;
  let runMaxSupport = 0;
  const pushGutter = (startBin: number, endBin: number, maxSup: number) => {
    const binX0 = ox + startBin * binSize;
    const binX1 = ox + endBin * binSize;
    const mid = (binX0 + binX1) / 2;
    // Refine quantized bin edges to the exact horizontal gap between adjacent
    // non-crossing columns so a narrow 7-8pt minipage/caption gutter is not
    // lost to 2pt bin rounding.
    let exactX0 = binX0 - binSize;
    let exactX1 = binX1 + binSize;
    let sawLeft = false;
    let sawRight = false;
    for (const l of narrow) {
      if (l.non_space_count < 3 && l.tight[2] - l.tight[0] < 12) continue;
      if (l.tight[2] <= mid) {
        if (!sawLeft || l.tight[2] > exactX0) {
          exactX0 = l.tight[2];
          sawLeft = true;
        }
      } else if (l.tight[0] >= mid) {
        if (!sawRight || l.tight[0] < exactX1) {
          exactX1 = l.tight[0];
          sawRight = true;
        }
      }
    }
    const x0 = sawLeft ? Math.max(binX0 - binSize, exactX0) : binX0;
    const x1 = sawRight ? Math.min(binX1 + binSize, exactX1) : binX1;
    if (x1 - x0 < 6.5) return;
    // Do not treat a narrow wrapped side-float (e.g. a 2-line wraptable caption
    // occupying < 22% of page width) as a multi-column gutter.
    if (maxSup < 4) {
      const refinedMid = (x0 + x1) / 2;
      let leftMaxW = 0;
      let rightMaxW = 0;
      for (const l of narrow) {
        const lw = l.tight[2] - l.tight[0];
        if (l.tight[2] <= refinedMid + 2 && lw > leftMaxW) leftMaxW = lw;
        else if (l.tight[0] >= refinedMid - 2 && lw > rightMaxW) rightMaxW = lw;
      }
      if (Math.min(leftMaxW, rightMaxW) < W * 0.22) return;
    }
    gutters.push([round2(x0), round2(x1)]);
  };
  for (let b = minBin; b <= maxBin; b++) {
    const support = Math.max(gapHits[b]!, staggeredSupport[b]!);
    const maxCover = support >= 5 ? Math.min(2, Math.floor(support * 0.15)) : 0;
    const isGutterBin = support >= 2 && coverHits[b]! <= maxCover;
    if (isGutterBin) {
      if (runStart < 0) {
        runStart = b;
        runMaxSupport = support;
      } else if (support > runMaxSupport) {
        runMaxSupport = support;
      }
    } else if (runStart >= 0) {
      pushGutter(runStart, b, runMaxSupport);
      runStart = -1;
      runMaxSupport = 0;
    }
  }
  if (runStart >= 0) {
    pushGutter(runStart, maxBin, runMaxSupport);
  }
  return gutters;
}

/**
 * Partition the page vertically at full-width spanning content (titles,
 * abstracts, wide figures/tables, wide horizontal rules) and detect column
 * gutters independently per vertical band (spec 9.10 v2).
 */
export function detectColumnBands(
  horizLines: readonly ExtractedPdfLine[],
  page: Pick<ExtractedPdfPage, "bounds" | "width" | "images" | "rules">,
  keptBoxes: readonly TranslatedPageBox[] = [],
): readonly ColumnBand[] {
  const [, oy, , py1] = page.bounds;
  const W = page.width;
  if (W < 200) return [{ y0: oy, y1: py1, gutters: [] }];

  // A horizontal line counts as a full-width spanning divider when it spans
  // >= 62% of the page, OR spans >= 50% with no sibling horizontal line sitting
  // cleanly beside it (distinguishes natcomms's 58% solo abstract from Wiley's
  // 52% left abstract column that sits next to a right column).
  const hasHorizontalSibling = (line: ExtractedPdfLine): boolean => {
    const lh = Math.max(1, line.tight[3] - line.tight[1]);
    for (const other of horizLines) {
      if (other === line || other.non_space_count < 3) continue;
      const oh = Math.max(1, other.tight[3] - other.tight[1]);
      if (rectOverlapY(line.tight, other.tight) / Math.min(lh, oh) < 0.3)
        continue;
      const gap = Math.max(
        other.tight[0] - line.tight[2],
        line.tight[0] - other.tight[2],
      );
      if (gap >= 8 && other.tight[2] - other.tight[0] >= W * 0.12) return true;
    }
    return false;
  };

  // Collect y-intervals of wide spanning items (full-width lines, figures, tables).
  const wideRanges: [number, number][] = [];
  for (const l of horizLines) {
    if (l.non_space_count < 4 || isTrailingNumberText(l.text)) continue;
    const lw = l.tight[2] - l.tight[0];
    if (lw >= W * 0.62 || (lw >= W * 0.5 && !hasHorizontalSibling(l))) {
      wideRanges.push([l.tight[1], l.tight[3]]);
    }
  }
  for (const img of page.images) {
    if (img[2] - img[0] >= W * 0.55 && img[3] - img[1] >= 14) {
      wideRanges.push([img[1], img[3]]);
    }
  }
  for (const kb of keptBoxes) {
    if (kb[2] - kb[0] >= W * 0.55 && kb[3] - kb[1] >= 14) {
      wideRanges.push([kb[1], kb[3]]);
    }
  }

  wideRanges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const mergedWide: [number, number][] = [];
  for (const [wy0, wy1] of wideRanges) {
    const prev = mergedWide.at(-1);
    if (prev && wy0 <= prev[1] + 14) {
      prev[1] = Math.max(prev[1], wy1);
    } else {
      mergedWide.push([wy0, wy1]);
    }
  }

  // Wide horizontal rules can separate bands whose column geometry changes
  // (e.g. an asymmetric top abstract+column above a symmetric 2-column body).
  const ruleSplits = page.rules
    .filter((r) => r[2] - r[0] >= W * 0.45)
    .map((r) => (r[1] + r[3]) / 2)
    .sort((a, b) => a - b);

  // Build alternating spanning (no gutters) and narrow (gutter-detected) bands.
  const rawBands: ColumnBand[] = [];
  let cursor = oy;

  const pushNarrowRegion = (y0: number, y1: number) => {
    if (y1 - y0 < 8) return;
    const bandLines = horizLines.filter((l) => {
      const cy = (l.tight[1] + l.tight[3]) / 2;
      return cy >= y0 && cy <= y1;
    });
    const gutters = detectGuttersInLines(bandLines, page.bounds);
    if (gutters.length > 0 || y1 - y0 < 100 || bandLines.length < 10) {
      rawBands.push({ y0: round2(y0), y1: round2(y1), gutters });
      return;
    }

    // No single gutter fits the entire tall band: try splitting at any wide
    // horizontal rule or vertical layout-shift boundary inside [y0, y1].
    const splitCandidates = new Set<number>();
    for (const ry of ruleSplits) {
      if (ry > y0 + 24 && ry < y1 - 24) splitCandidates.add(round2(ry));
    }
    // Also add candidate split points where a vertical gap >= 10pt exists
    // between sorted line intervals or at quantile boundaries of line y-centers.
    const ys = [...bandLines]
      .map((l) => [l.tight[1], l.tight[3]] as const)
      .sort((a, b) => a[0] - b[0]);
    let maxY = ys[0]![1];
    for (let i = 1; i < ys.length; i++) {
      if (ys[i]![0] - maxY >= 10) {
        const mid = (maxY + ys[i]![0]) / 2;
        if (mid > y0 + 24 && mid < y1 - 24) splitCandidates.add(round2(mid));
      }
      if (ys[i]![1] > maxY) maxY = ys[i]![1];
    }
    // Probe coarse vertical checkpoints if text columns are staggered with no full-width y gap.
    for (const frac of [0.25, 0.35, 0.45, 0.55, 0.65, 0.75]) {
      const probeY = round2(y0 + (y1 - y0) * frac);
      if (probeY > y0 + 24 && probeY < y1 - 24) splitCandidates.add(probeY);
    }

    let bestSplit: {
      y: number;
      topG: readonly (readonly [number, number])[];
      botG: readonly (readonly [number, number])[];
      score: number;
    } | null = null;
    for (const sy of splitCandidates) {
      const topLines = bandLines.filter(
        (l) => (l.tight[1] + l.tight[3]) / 2 < sy,
      );
      const botLines = bandLines.filter(
        (l) => (l.tight[1] + l.tight[3]) / 2 >= sy,
      );
      if (topLines.length < 4 || botLines.length < 4) continue;
      const topG = detectGuttersInLines(topLines, page.bounds);
      const botG = detectGuttersInLines(botLines, page.bounds);
      if (!topG.length && !botG.length) continue;
      const score =
        (topG.length ? topLines.length : 0) +
        (botG.length ? botLines.length : 0) +
        (topG.length && botG.length ? 100 : 0);
      if (!bestSplit || score > bestSplit.score) {
        bestSplit = { y: sy, topG, botG, score };
      }
    }

    if (bestSplit) {
      // Refine split y to the exact boundary between lines that cross topG vs botG.
      let refinedY = bestSplit.y;
      if (bestSplit.topG.length && bestSplit.botG.length) {
        const topMid = (bestSplit.topG[0]![0] + bestSplit.topG[0]![1]) / 2;
        const botMid = (bestSplit.botG[0]![0] + bestSplit.botG[0]![1]) / 2;
        if (Math.abs(topMid - botMid) > 8) {
          // Find the lowest line crossing botMid (belongs to top layout) and
          // highest line crossing topMid (belongs to bottom layout).
          let lastTopLayoutY = y0;
          let firstBotLayoutY = y1;
          for (const l of bandLines) {
            if (l.non_space_count < 3) continue;
            const cy = (l.tight[1] + l.tight[3]) / 2;
            const crossesBot =
              l.tight[0] < botMid - 2 && l.tight[2] > botMid + 2;
            const crossesTop =
              l.tight[0] < topMid - 2 && l.tight[2] > topMid + 2;
            if (crossesBot && !crossesTop && cy <= refinedY + 80) {
              if (l.tight[3] > lastTopLayoutY) lastTopLayoutY = l.tight[3];
            } else if (crossesTop && !crossesBot && cy >= refinedY - 80) {
              if (l.tight[1] < firstBotLayoutY) firstBotLayoutY = l.tight[1];
            }
          }
          if (
            lastTopLayoutY > y0 &&
            firstBotLayoutY < y1 &&
            lastTopLayoutY <= firstBotLayoutY + 4
          ) {
            refinedY = round2((lastTopLayoutY + firstBotLayoutY) / 2);
          }
        }
      }
      const topLines = bandLines.filter(
        (l) => (l.tight[1] + l.tight[3]) / 2 < refinedY,
      );
      const botLines = bandLines.filter(
        (l) => (l.tight[1] + l.tight[3]) / 2 >= refinedY,
      );
      rawBands.push({
        y0: round2(y0),
        y1: refinedY,
        gutters: detectGuttersInLines(topLines, page.bounds),
      });
      rawBands.push({
        y0: refinedY,
        y1: round2(y1),
        gutters: detectGuttersInLines(botLines, page.bounds),
      });
    } else {
      rawBands.push({ y0: round2(y0), y1: round2(y1), gutters: [] });
    }
  };

  for (const [wy0, wy1] of mergedWide) {
    if (wy0 > cursor + 2) pushNarrowRegion(cursor, wy0);
    rawBands.push({
      y0: round2(Math.max(cursor, wy0)),
      y1: round2(wy1),
      gutters: [],
    });
    cursor = Math.max(cursor, wy1);
  }
  if (py1 > cursor + 2) pushNarrowRegion(cursor, py1);

  if (!rawBands.length) return [{ y0: oy, y1: py1, gutters: [] }];

  // Merge adjacent bands that both have no column gutters so single-column
  // pages (like FEAT) stay in one continuous band rather than splitting groups.
  const mergedBands: ColumnBand[] = [];
  for (const band of rawBands) {
    const prev = mergedBands.at(-1);
    if (prev && prev.gutters.length === 0 && band.gutters.length === 0) {
      mergedBands[mergedBands.length - 1] = {
        y0: prev.y0,
        y1: band.y1,
        gutters: [],
      };
    } else {
      mergedBands.push(band);
    }
  }
  return mergedBands;
}

function bandIndexAtY(y: number, bands: readonly ColumnBand[]): number {
  for (let i = 0; i < bands.length; i++) {
    const b = bands[i]!;
    if (y >= b.y0 - 0.5 && y <= b.y1 + 0.5) return i;
  }
  // Nearest band fallback
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < bands.length; i++) {
    const b = bands[i]!;
    const d = y < b.y0 ? b.y0 - y : y > b.y1 ? y - b.y1 : 0;
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

function guttersAtY(
  y: number,
  bands: readonly ColumnBand[],
): readonly (readonly [number, number])[] {
  if (!bands.length) return [];
  return bands[bandIndexAtY(y, bands)]!.gutters;
}

function crossesBandGutter(
  a: TranslatedPageBox,
  b: TranslatedPageBox,
  bands: readonly ColumnBand[],
): boolean {
  const cy = (Math.min(a[1], b[1]) + Math.max(a[3], b[3])) / 2;
  const gutters = guttersAtY(cy, bands);
  if (!gutters.length) return false;
  const left = a[0] <= b[0] ? a : b;
  const right = left === a ? b : a;
  for (const [gx0, gx1] of gutters) {
    const mid = (gx0 + gx1) / 2;
    if (left[2] <= mid + 2 && right[0] >= mid - 2) return true;
  }
  return false;
}

function detectTrailingOnChars(
  chars: readonly ExtractedPdfChar[],
  fontSize: number,
): { trailing: TranslatedPageTrailing | null; mainRight: number } {
  const nonSpace = chars.filter((ch) => ch.c.trim().length > 0);
  if (nonSpace.length < 3) {
    return {
      trailing: null,
      mainRight: nonSpace.length ? round2(nonSpace.at(-1)!.box[2]) : 0,
    };
  }
  const sorted = [...nonSpace].sort((a, b) => a.box[0] - b.box[0]);

  // Walk from right to collect the last contiguous token (small inter-char gaps).
  let endTokenStart = sorted.length - 1;
  const maxIntraTokenGap = Math.max(2.5, fontSize * 0.45);
  while (endTokenStart > 0) {
    const gap =
      sorted[endTokenStart]!.box[0] - sorted[endTokenStart - 1]!.box[2];
    if (gap > maxIntraTokenGap) break;
    endTokenStart--;
  }
  if (endTokenStart === 0) {
    return { trailing: null, mainRight: round2(sorted.at(-1)!.box[2]) };
  }

  const trailingChars = sorted.slice(endTokenStart);
  const trailingText = trailingChars.map((ch) => ch.c).join("");
  if (!isTrailingNumberText(trailingText)) {
    return { trailing: null, mainRight: round2(sorted.at(-1)!.box[2]) };
  }

  const trailingLeft = trailingChars[0]!.box[0];
  const trailingRight = round2(trailingChars.at(-1)!.box[2]);

  // Inspect preceding chars for dot leaders (e.g. ". . . . ." or ".....").
  let idx = endTokenStart - 1;
  let dotCount = 0;
  let firstDotX = trailingLeft;
  while (idx >= 0 && (sorted[idx]!.c === "." || sorted[idx]!.c === "·")) {
    dotCount++;
    firstDotX = sorted[idx]!.box[0];
    idx--;
  }

  if (idx < 0) {
    return { trailing: null, mainRight: trailingRight };
  }

  const mainRight = round2(sorted[idx]!.box[2]);
  const leaderSpan = trailingLeft - firstDotX;
  if (dotCount >= 3 && leaderSpan >= 10) {
    return {
      trailing: { text: trailingText, right: trailingRight, leader: true },
      mainRight,
    };
  }

  const gap = trailingLeft - sorted[endTokenStart - 1]!.box[2];
  if (gap >= Math.max(16, fontSize * 1.8)) {
    return {
      trailing: { text: trailingText, right: trailingRight, leader: false },
      mainRight: round2(sorted[endTokenStart - 1]!.box[2]),
    };
  }

  return { trailing: null, mainRight: trailingRight };
}

function medianWordGap(
  chars: readonly ExtractedPdfChar[],
  fontSize: number,
): number {
  const nonSpace = chars
    .filter((ch) => ch.c.trim().length > 0)
    .sort((a, b) => a.box[0] - b.box[0]);
  const gaps: number[] = [];
  const wideJustifiedGaps: number[] = [];
  const minWordGap = Math.max(1.0, fontSize * 0.14);
  const maxNormalWordGap = Math.max(4.5, fontSize * 1.15);
  const maxJustifiedWordGap = Math.max(9.0, fontSize * 2.5);
  for (let i = 1; i < nonSpace.length; i++) {
    const g = nonSpace[i]!.box[0] - nonSpace[i - 1]!.box[2];
    if (g > minWordGap && g < maxNormalWordGap) gaps.push(g);
    else if (g >= maxNormalWordGap && g < maxJustifiedWordGap)
      wideJustifiedGaps.push(g);
  }
  if (gaps.length) return median(gaps);
  // A justified line whose word spaces are all stretched beyond 1.15x font size
  // (e.g. narrow 2-column chemistry prose) still has its own median word gap.
  if (wideJustifiedGaps.length) return median(wideJustifiedGaps);
  return fontSize * 0.25;
}

function isLeadingShortMarker(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 6 || /\s/u.test(t)) return false;
  return /^(?:[•·▪▫◦\-–—*]|\(?[A-Za-z0-9]{1,3}\)?|[A-Za-z0-9]{1,3}[.)]|[A-Z](?:\.\d+)*|\d+(?:\.\d+)*)$/u.test(
    t,
  );
}

function buildExtractedLineFromChars(
  chars: readonly ExtractedPdfChar[],
  horizontal: boolean,
): ExtractedPdfLine | null {
  const nonSpace = chars.filter((ch) => ch.c.trim().length > 0);
  if (!nonSpace.length) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  let sizeSum = 0;
  let boldCount = 0;
  let italicCount = 0;
  let mathCount = 0;
  const colorCounts = new Map<string, number>();
  for (const ch of nonSpace) {
    if (ch.box[0] < x0) x0 = ch.box[0];
    if (ch.box[1] < y0) y0 = ch.box[1];
    if (ch.box[2] > x1) x1 = ch.box[2];
    if (ch.box[3] > y1) y1 = ch.box[3];
    sizeSum += ch.size;
    if (ch.bold) boldCount++;
    if (ch.italic) italicCount++;
    if (ch.math) mathCount++;
    colorCounts.set(ch.color, (colorCounts.get(ch.color) ?? 0) + 1);
  }
  let domColor = "#000000";
  let maxColor = -1;
  for (const [hex, cnt] of colorCounts) {
    if (cnt > maxColor) {
      maxColor = cnt;
      domColor = hex;
    }
  }
  const tight: TranslatedPageBox = [
    round2(x0),
    round2(y0),
    round2(x1),
    round2(y1),
  ];
  const denom = nonSpace.length || 1;
  return {
    bbox: tight,
    tight,
    text: chars.map((ch) => ch.c).join(""),
    chars,
    non_space_count: nonSpace.length,
    avg_size: round2(sizeSum / denom),
    bold_ratio: boldCount / denom,
    italic_ratio: italicCount / denom,
    math_ratio: mathCount / denom,
    dom_color: domColor,
    horizontal,
  };
}

type JustifiedSpanChecker = (
  spanX0: number,
  spanX1: number,
  gapX0: number,
  gapX1: number,
  cy: number,
  fontSize: number,
) => boolean;

/**
 * Split a single MuPDF horizontal line whenever two adjacent glyphs have a gap
 * clearly wider than normal word spacing (> 1x font size AND > 4x median word
 * spacing, spec 9.10 v3). Preserves TOC trailing page numbers/dot leaders,
 * short leading section/list markers, and stretched justified body lines whose
 * left and right edges align with neighboring lines in the same column.
 */
function splitWideGapLine(
  line: ExtractedPdfLine,
  rightMarginX: number,
  isJustifiedColumnGap?: JustifiedSpanChecker,
): readonly ExtractedPdfLine[] {
  if (line.horizontal === false || line.non_space_count < 2) return [line];
  const wordSpace = medianWordGap(line.chars, line.avg_size);

  // Map non-space indices in original char order (sorted left-to-right if needed).
  const indexed = line.chars
    .map((ch, idx) => ({ ch, idx }))
    .filter((e) => e.ch.c.trim().length > 0)
    .sort((a, b) => a.ch.box[0] - b.ch.box[0]);
  if (indexed.length < 2) return [line];

  const lineCy = (line.tight[1] + line.tight[3]) / 2;
  const splitAtNonSpace: number[] = [];
  for (let i = 1; i < indexed.length; i++) {
    const prev = indexed[i - 1]!.ch;
    const next = indexed[i]!.ch;
    const gap = next.box[0] - prev.box[2];
    const minSize = Math.min(prev.size, next.size, line.avg_size);
    if (!(gap > minSize && gap > wordSpace * 4)) continue;

    // Keep stretched inter-word spaces on a full-column justified body line.
    if (
      isJustifiedColumnGap &&
      isJustifiedColumnGap(
        line.tight[0],
        line.tight[2],
        prev.box[2],
        next.box[0],
        lineCy,
        line.avg_size,
      )
    ) {
      continue;
    }

    // Keep trailing standalone number / dot leader attached to the line.
    const restText = indexed
      .slice(i)
      .map((e) => e.ch.c)
      .join("")
      .trim();
    if (
      (isTrailingNumberText(restText) && next.box[0] > rightMarginX * 0.7) ||
      /^[.·\s]+(?:\d{1,4}|\(\d{1,4}[a-z]?\))?$/u.test(restText)
    ) {
      continue;
    }

    // Keep short leading section/list marker (e.g. "A  Algorithm", "4  Experiments").
    const segStart = splitAtNonSpace.length ? splitAtNonSpace.at(-1)! : 0;
    const prefixText = indexed
      .slice(segStart, i)
      .map((e) => e.ch.c)
      .join("")
      .trim();
    if (
      segStart === 0 &&
      isLeadingShortMarker(prefixText) &&
      gap <= Math.max(prev.size, next.size, line.avg_size) * 2.2
    ) {
      continue;
    }

    splitAtNonSpace.push(i);
  }

  if (!splitAtNonSpace.length) return [line];

  const out: ExtractedPdfLine[] = [];
  let startNs = 0;
  const boundaries = [...splitAtNonSpace, indexed.length];
  for (const endNs of boundaries) {
    const slice = indexed.slice(startNs, endNs);
    const minOrigIdx = Math.min(...slice.map((e) => e.idx));
    const maxOrigIdx = Math.max(...slice.map((e) => e.idx));
    // Reconstruct segment chars including internal spaces in x order.
    const segChars = line.chars.filter(
      (ch, idx) =>
        idx >= minOrigIdx &&
        idx <= maxOrigIdx &&
        (ch.c.trim().length === 0 ||
          (ch.box[0] >= slice[0]!.ch.box[0] - 0.5 &&
            ch.box[2] <= slice.at(-1)!.ch.box[2] + 0.5)),
    );
    const built = buildExtractedLineFromChars(
      segChars.length ? segChars : slice.map((e) => e.ch),
      true,
    );
    if (built) out.push(built);
    startNs = endNs;
  }
  return out.length ? out : [line];
}

function clusterCharMetrics(lines: readonly ExtractedPdfLine[]): {
  chars: ExtractedPdfChar[];
  fontSize: number;
  baselineY: number;
  text: string;
} {
  const chars: ExtractedPdfChar[] = [];
  const sortedLines = [...lines].sort((a, b) => a.tight[0] - b.tight[0]);
  for (const l of sortedLines) {
    for (const ch of l.chars) chars.push(ch);
  }
  const nonSpace = chars.filter((ch) => ch.c.trim().length > 0);
  const fontSize = modeNumber(
    nonSpace.map((ch) => ch.size),
    sortedLines[0]?.avg_size ?? 10,
  );
  const baselineY = median(
    nonSpace.map((ch) => ch.oy),
    sortedLines[0]?.tight[3] ?? 0,
  );
  const text = sortedLines
    .map((l) => l.text.trim())
    .filter(Boolean)
    .join(" ");
  return { chars, fontSize, baselineY, text };
}

function blocksWideGapHorizontalMerge(
  leftLines: readonly ExtractedPdfLine[],
  rightLines: readonly ExtractedPdfLine[],
  gapX: number,
  isRightAnchor: boolean,
  isDotLeader: boolean,
  isJustifiedColumnGap?: JustifiedSpanChecker,
): boolean {
  if (isRightAnchor || isDotLeader) return false;
  const left = clusterCharMetrics(leftLines);
  const right = clusterCharMetrics(rightLines);
  const minSize = Math.min(left.fontSize, right.fontSize);
  const maxSize = Math.max(left.fontSize, right.fontSize);
  const baselineDiff = Math.abs(left.baselineY - right.baselineY);

  // Short leading section/list marker on the same baseline stays attached.
  if (
    isLeadingShortMarker(left.text) &&
    baselineDiff <= Math.max(2.0, minSize * 0.25) &&
    gapX <= maxSize * 2.2
  ) {
    return false;
  }

  // Two segments on the exact same baseline and matching font size whose
  // combined span aligns with both left (or first-line indent) and right
  // column margins of neighboring lines belong to one stretched justified line.
  if (
    isJustifiedColumnGap &&
    baselineDiff <= 1.5 &&
    minSize >= maxSize * 0.85
  ) {
    const leftBox = unionBoxes(leftLines.map((l) => l.tight));
    const rightBox = unionBoxes(rightLines.map((l) => l.tight));
    const cy =
      (Math.min(leftBox[1], rightBox[1]) + Math.max(leftBox[3], rightBox[3])) /
      2;
    if (
      isJustifiedColumnGap(
        leftBox[0],
        rightBox[2],
        leftBox[2],
        rightBox[0],
        cy,
        maxSize,
      )
    ) {
      return false;
    }
  }

  // Wide gap clearly larger than word spacing (> 1x font size AND > 3.8x median
  // word spacing of the line) separates wrapped body text from adjacent
  // tables/captions and prevents cross-column merges. When one side is a tiny
  // subscripted inline token (e.g. `Φdeg,` at the end of a justified line),
  // compare against the main line's font size and actual justified word gaps.
  const leftNs = left.chars.filter((c) => c.c.trim().length > 0);
  const rightNs = right.chars.filter((c) => c.c.trim().length > 0);
  // Two full-length multi-word lines separated by > 1.45x font size are
  // separate columns/wraps even when justified word spaces are wide.
  if (leftNs.length >= 15 && rightNs.length >= 15 && gapX > minSize * 1.45) {
    return true;
  }
  const effSize =
    (leftNs.length <= 6 || rightNs.length <= 6) &&
    baselineDiff <= Math.max(1.8, maxSize * 0.22)
      ? maxSize
      : minSize;
  const wordSpace = medianWordGap([...left.chars, ...right.chars], effSize);
  if (gapX > effSize && gapX > wordSpace * 3.8) return true;

  // Two distinct text runs separated horizontally (>= 0.75x font size) whose
  // baselines do not align (> 1.8pt / 0.22x font size) are not on the same line
  // (e.g. a wrapped table caption slightly shifted vertically beside body text).
  if (
    gapX >= minSize * 0.75 &&
    baselineDiff > Math.max(1.8, minSize * 0.22) &&
    left.chars.filter((c) => c.c.trim().length > 0).length >= 3 &&
    right.chars.filter((c) => c.c.trim().length > 0).length >= 3
  ) {
    return true;
  }

  return false;
}

/**
 * Group horizontal MuPDF structured lines into visual lines by vertical overlap
 * while respecting per-band column gutters, wide horizontal gaps (spec 9.10 v3),
 * and keeping subscripts/superscripts attached. Non-horizontal lines are excluded.
 */
export function buildVisualLines(
  page: ExtractedPdfPage,
  bands: readonly ColumnBand[],
): readonly VisualLine[] {
  const primary: ExtractedPdfLine[] = [];
  const small: ExtractedPdfLine[] = [];
  const W = page.width;
  const rightMarginX = page.bounds[0] + W * 0.72;

  // Pre-index raw horizontal lines per (band, col) so wide-gap checks can tell
  // a stretched justified body line (flush with neighboring column margins and
  // crossed by adjacent lines) from a side-float/table wrap.
  const rawHorizByCol = new Map<
    string,
    { tight: TranslatedPageBox; cy: number; fontSize: number }[]
  >();
  for (const rawLine of page.lines) {
    if (rawLine.horizontal === false || rawLine.non_space_count < 2) continue;
    const bc = bandColumnOfBox(rawLine.tight, bands);
    const key = bandColumnKey(bc);
    const list = rawHorizByCol.get(key);
    const item = {
      tight: rawLine.tight,
      cy: (rawLine.tight[1] + rawLine.tight[3]) / 2,
      fontSize: rawLine.avg_size,
    };
    if (list) list.push(item);
    else rawHorizByCol.set(key, [item]);
  }

  const isJustifiedColumnGap: JustifiedSpanChecker = (
    spanX0,
    spanX1,
    gapX0,
    gapX1,
    cy,
    fontSize,
  ) => {
    const probeBox: TranslatedPageBox = [
      spanX0,
      cy - fontSize * 0.4,
      spanX1,
      cy + fontSize * 0.4,
    ];
    const bc = bandColumnOfBox(probeBox, bands);
    const colLines = rawHorizByCol.get(bandColumnKey(bc));
    if (!colLines || colLines.length < 3) return false;

    // Expand to the full same-baseline, same-font-size row extent in this column
    // so a justified line that MuPDF already broke into 3+ fragments (e.g. wide
    // stretched word spaces) is evaluated against its true left/right row edges.
    let rowX0 = spanX0;
    let rowX1 = spanX1;
    const sameRowTolY = Math.max(2.0, fontSize * 0.25);
    for (const other of colLines) {
      if (Math.abs(other.cy - cy) > sameRowTolY) continue;
      const minFs = Math.min(other.fontSize, fontSize);
      const maxFs = Math.max(other.fontSize, fontSize);
      if (minFs < maxFs * 0.85) continue;
      if (other.tight[0] < rowX0) rowX0 = other.tight[0];
      if (other.tight[2] > rowX1) rowX1 = other.tight[2];
    }
    if (rowX1 - rowX0 < fontSize * 8) return false;

    let flushMarginNeighbors = 0;
    let crossingNeighbor = false;
    const maxIndent = Math.max(14, fontSize * 2.5);
    const seamTol = 4;

    for (const other of colLines) {
      const dy = Math.abs(other.cy - cy);
      if (dy <= Math.max(3, fontSize * 0.45) || dy > 80) continue;
      const rightMatch = Math.abs(other.tight[2] - rowX1) <= 4;
      const leftDiff = rowX0 - other.tight[0];
      const leftMatch =
        Math.abs(leftDiff) <= 4 || (leftDiff > 0 && leftDiff <= maxIndent);
      if (rightMatch && leftMatch) flushMarginNeighbors++;
      if (
        dy <= 60 &&
        other.tight[0] <= gapX0 - 2 &&
        other.tight[2] >= gapX1 + 2
      ) {
        crossingNeighbor = true;
      }
      // If a closely adjacent line starts a separate right-side block aligned
      // at `gapX1`, this gap is a vertical side-float/table seam, not justification.
      if (
        dy <= Math.max(24, fontSize * 3.5) &&
        other.tight[0] > rowX0 + fontSize * 3 &&
        Math.abs(other.tight[0] - gapX1) <= seamTol
      ) {
        return false;
      }
    }
    return flushMarginNeighbors >= 2 && crossingNeighbor;
  };

  for (const rawLine of page.lines) {
    if (rawLine.horizontal === false) continue;
    for (const line of splitWideGapLine(
      rawLine,
      rightMarginX,
      isJustifiedColumnGap,
    )) {
      const h = line.tight[3] - line.tight[1];
      const isSmallMath =
        h <= 7.5 &&
        line.avg_size <= 7.5 &&
        line.non_space_count <= 3 &&
        line.math_ratio >= 0.8;
      const isRightEqNum =
        isEqNumberText(line.text) && line.tight[0] > rightMarginX;
      if (isSmallMath && !isRightEqNum) small.push(line);
      else primary.push(line);
    }
  }

  primary.sort((a, b) => a.tight[1] - b.tight[1] || a.tight[0] - b.tight[0]);

  const clusters: { lines: ExtractedPdfLine[]; tight: TranslatedPageBox }[] =
    [];
  for (const line of primary) {
    const lh = Math.max(1, line.tight[3] - line.tight[1]);
    let best: (typeof clusters)[number] | null = null;
    let bestScore = -Infinity;

    for (const cl of clusters) {
      const ch = Math.max(1, cl.tight[3] - cl.tight[1]);
      const ovY = rectOverlapY(line.tight, cl.tight);
      const ratioY = ovY / Math.min(lh, ch);
      const cyDiff = Math.abs(
        (line.tight[1] + line.tight[3]) / 2 - (cl.tight[1] + cl.tight[3]) / 2,
      );
      if (!(ratioY >= 0.45 || (cyDiff <= 3.0 && ovY > 0))) continue;
      // Avoid merging a tall ornament/drop-cap box across two separate text lines.
      if (Math.max(lh, ch) > Math.min(lh, ch) * 2.2 && cyDiff > 4.5) continue;

      const isRightAnchor =
        isTrailingNumberText(line.text) && line.tight[0] > rightMarginX;
      const isDotLeader =
        /^[.·\s]+$/u.test(line.text.trim()) && /[.·]/u.test(line.text);

      if (
        !isRightAnchor &&
        !isDotLeader &&
        crossesBandGutter(cl.tight, line.tight, bands)
      )
        continue;

      const gapX = Math.max(
        0,
        Math.max(line.tight[0] - cl.tight[2], cl.tight[0] - line.tight[2]),
      );
      const leftLines = cl.tight[0] <= line.tight[0] ? cl.lines : [line];
      const rightLines = cl.tight[0] <= line.tight[0] ? [line] : cl.lines;
      const maxGap = Math.max(20, Math.min(line.avg_size, ch) * 2.2);
      if (gapX > maxGap && !isRightAnchor && !isDotLeader) {
        const leftBox = unionBoxes(leftLines.map((l) => l.tight));
        const rightBox = unionBoxes(rightLines.map((l) => l.tight));
        const pairCy =
          (Math.min(leftBox[1], rightBox[1]) +
            Math.max(leftBox[3], rightBox[3])) /
          2;
        const maxJustifiedGap = Math.max(36, line.avg_size * 4.5);
        if (
          gapX > maxJustifiedGap ||
          !isJustifiedColumnGap(
            leftBox[0],
            rightBox[2],
            leftBox[2],
            rightBox[0],
            pairCy,
            line.avg_size,
          )
        ) {
          continue;
        }
      }
      if (
        gapX > 0 &&
        blocksWideGapHorizontalMerge(
          leftLines,
          rightLines,
          gapX,
          isRightAnchor,
          isDotLeader,
          isJustifiedColumnGap,
        )
      )
        continue;

      const score = ratioY - cyDiff * 0.05 - gapX * 0.002;
      if (score > bestScore) {
        bestScore = score;
        best = cl;
      }
    }

    if (best) {
      best.lines.push(line);
      best.tight = unionBoxes([best.tight, line.tight]);
    } else {
      clusters.push({ lines: [line], tight: [...line.tight] });
    }
  }

  // Transitive cluster merge: a middle segment may bridge left and right
  // clusters that started out far apart when sorted by top y (e.g. inline
  // over-arrows raising the top y of a right-side fragment).
  let mergedAny = true;
  while (mergedAny) {
    mergedAny = false;
    for (let i = 0; i < clusters.length && !mergedAny; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i]!;
        const b = clusters[j]!;
        const ah = Math.max(1, a.tight[3] - a.tight[1]);
        const bh = Math.max(1, b.tight[3] - b.tight[1]);
        const ovY = rectOverlapY(a.tight, b.tight);
        const ratioY = ovY / Math.min(ah, bh);
        const cyDiff = Math.abs(
          (a.tight[1] + a.tight[3]) / 2 - (b.tight[1] + b.tight[3]) / 2,
        );
        if (!(ratioY >= 0.45 || (cyDiff <= 3.0 && ovY > 0))) continue;
        if (Math.max(ah, bh) > Math.min(ah, bh) * 2.2 && cyDiff > 4.5) continue;
        if (crossesBandGutter(a.tight, b.tight, bands)) continue;
        const gapX = Math.max(
          0,
          Math.max(b.tight[0] - a.tight[2], a.tight[0] - b.tight[2]),
        );
        const leftLines = a.tight[0] <= b.tight[0] ? a.lines : b.lines;
        const rightLines = a.tight[0] <= b.tight[0] ? b.lines : a.lines;
        const maxGap = Math.max(20, Math.min(ah, bh) * 2.2);
        if (gapX > maxGap) {
          const leftBox = unionBoxes(leftLines.map((l) => l.tight));
          const rightBox = unionBoxes(rightLines.map((l) => l.tight));
          const pairCy =
            (Math.min(leftBox[1], rightBox[1]) +
              Math.max(leftBox[3], rightBox[3])) /
            2;
          const pairFs = Math.max(
            leftLines[0]?.avg_size ?? 10,
            rightLines[0]?.avg_size ?? 10,
          );
          const maxJustifiedGap = Math.max(36, pairFs * 4.5);
          if (
            gapX > maxJustifiedGap ||
            !isJustifiedColumnGap(
              leftBox[0],
              rightBox[2],
              leftBox[2],
              rightBox[0],
              pairCy,
              pairFs,
            )
          ) {
            continue;
          }
        }
        if (
          gapX > 0 &&
          blocksWideGapHorizontalMerge(
            leftLines,
            rightLines,
            gapX,
            false,
            false,
            isJustifiedColumnGap,
          )
        )
          continue;
        a.lines.push(...b.lines);
        a.tight = unionBoxes([a.tight, b.tight]);
        clusters.splice(j, 1);
        mergedAny = true;
        break;
      }
    }
  }

  // Attach small subscripts/superscripts/accents to their nearest base line.
  const orphanSmall: ExtractedPdfLine[] = [];
  for (const line of small) {
    let best: (typeof clusters)[number] | null = null;
    let bestDist = Infinity;
    const cy = (line.tight[1] + line.tight[3]) / 2;
    for (const cl of clusters) {
      const gapX = Math.max(
        0,
        Math.max(line.tight[0] - cl.tight[2], cl.tight[0] - line.tight[2]),
      );
      if (gapX > 4.5) continue;
      const gapY = Math.max(
        0,
        Math.max(line.tight[1] - cl.tight[3], cl.tight[1] - line.tight[3]),
      );
      if (gapY > 2.2) continue;
      const dist =
        gapY * 3 +
        Math.abs(cy - (cl.tight[1] + cl.tight[3]) / 2) * 0.2 +
        gapX * 0.5;
      if (dist < bestDist) {
        bestDist = dist;
        best = cl;
      }
    }
    if (best) {
      best.lines.push(line);
      best.tight = unionBoxes([best.tight, line.tight]);
    } else {
      orphanSmall.push(line);
    }
  }
  for (const line of orphanSmall) {
    clusters.push({ lines: [line], tight: [...line.tight] });
  }

  clusters.sort((a, b) => a.tight[1] - b.tight[1] || a.tight[0] - b.tight[0]);

  return clusters.map((cl, idx): VisualLine => {
    cl.lines.sort((a, b) => a.tight[0] - b.tight[0]);
    const chars: ExtractedPdfChar[] = [];
    for (const l of cl.lines) {
      for (const ch of l.chars) chars.push(ch);
    }
    const nonSpace = chars.filter((ch) => ch.c.trim().length > 0);
    const nonSpaceCount = nonSpace.length;
    const fontSize = modeNumber(
      nonSpace.map((ch) => ch.size),
      10,
    );
    const boldCount = nonSpace.filter((ch) => ch.bold).length;
    const italicCount = nonSpace.filter((ch) => ch.italic).length;
    const mathCount = nonSpace.filter((ch) => ch.math).length;
    const serifPool = nonSpace.filter((ch) => !ch.math);
    const serifSource = serifPool.length ? serifPool : nonSpace;
    const serifCount = serifSource.filter((ch) => ch.serif !== false).length;
    // Letters decide the colour: leader dots and page numbers are often
    // printed in another colour than the entry they follow.
    const letters = nonSpace.filter((ch) => /\p{L}/u.test(ch.c));
    const color = modeString(
      (letters.length ? letters : nonSpace).map((ch) => ch.color),
      "#000000",
    );
    const baselineY = round2(
      median(
        nonSpace.map((ch) => ch.oy),
        cl.tight[3],
      ),
    );
    const text = cl.lines
      .map((l) => l.text.trim())
      .filter(Boolean)
      .join(" ");
    const { trailing, mainRight } = detectTrailingOnChars(chars, fontSize);

    return {
      idx,
      lines: cl.lines,
      chars,
      tight: cl.tight,
      baseline_y: baselineY,
      text,
      non_space_count: nonSpaceCount,
      font_size: fontSize,
      bold: nonSpaceCount > 0 && boldCount / nonSpaceCount >= 0.5,
      italic: nonSpaceCount > 0 && italicCount / nonSpaceCount >= 0.5,
      serif: serifSource.length === 0 || serifCount / serifSource.length >= 0.5,
      color,
      math_ratio: nonSpaceCount > 0 ? mathCount / nonSpaceCount : 0,
      trailing,
      main_right: mainRight,
    };
  });
}

/**
 * Normalize text using 04 §6.3 `reviewNormalize`, strip whitespace and fold
 * case. Dot-leaders in PDF lines are removed when `stripLeaders` is true.
 */
export function compactNormalizedText(
  text: string,
  layer: boolean,
  stripLeaders = false,
): string {
  let s = reviewNormalize(text, layer).toLowerCase();
  if (stripLeaders) s = s.replace(/(?:\.\s*){3,}|(?:·\s*){3,}/gu, "");
  return s.replace(/\s+/gu, "");
}

function compactAlnumText(text: string, layer: boolean): string {
  return reviewTokens(text, layer).join("").toLowerCase();
}

/**
 * Fast ordered anchor-sync alignment between a normalized leaf string `needle`
 * and a candidate span string `haystack`. Returns both the number of matched
 * characters and the furthest index reached in `needle` (for tail extension).
 */
function orderedMatchDetail(
  needle: string,
  haystack: string,
): { matched: number; needleEnd: number } {
  if (!needle.length || !haystack.length) return { matched: 0, needleEnd: 0 };
  let i = 0;
  let j = 0;
  let matched = 0;
  let needleEnd = 0;
  const maxLook = 48;

  while (i < needle.length && j < haystack.length) {
    if (needle[i] === haystack[j]) {
      matched++;
      i++;
      j++;
      needleEnd = i;
      continue;
    }

    // Search for the nearest resync anchor of length >= 2 (or 1 at the very end).
    const anchorLen = Math.min(3, needle.length - i, haystack.length - j);
    const reqLen = anchorLen >= 2 ? 2 : 1;
    let bestDi = -1;
    let bestDj = -1;
    let bestCost = Infinity;

    const maxDi = Math.min(maxLook, needle.length - i - reqLen);
    const maxDj = Math.min(maxLook, haystack.length - j - reqLen);

    for (let di = 0; di <= maxDi; di++) {
      if (di >= bestCost) break;
      const key = needle.slice(i + di, i + di + reqLen);
      const found = haystack.indexOf(key, j);
      if (found < 0) continue;
      const dj = found - j;
      if (dj > maxDj) continue;
      const cost = di + dj;
      if (cost < bestCost) {
        bestCost = cost;
        bestDi = di;
        bestDj = dj;
      }
    }

    if (bestDi >= 0) {
      i += bestDi;
      j += bestDj;
    } else {
      // No anchor within window; try skipping a bit further on the longer side.
      if (needle.length - i > haystack.length - j) i++;
      else j++;
    }
  }
  return { matched, needleEnd };
}

export function orderedMatchCount(needle: string, haystack: string): number {
  return orderedMatchDetail(needle, haystack).matched;
}

function spanCoverageAndPrecisionCompact(
  leafCompact: string,
  leafAlnum: string,
  spanCompact: string,
  spanAlnum: string,
): { coverage: number; precision: number; matched: number } {
  if (!leafCompact.length || !spanCompact.length) {
    return { coverage: 0, precision: 0, matched: 0 };
  }
  const mCompact = orderedMatchCount(leafCompact, spanCompact);
  const covCompact = mCompact / leafCompact.length;
  const precCompact = mCompact / spanCompact.length;

  if (!leafAlnum.length || !spanAlnum.length) {
    return { coverage: covCompact, precision: precCompact, matched: mCompact };
  }
  const mAlnum = orderedMatchCount(leafAlnum, spanAlnum);
  const covAlnum = mAlnum / leafAlnum.length;
  const precAlnum = mAlnum / spanAlnum.length;

  // Prefer §6.3 compact score, allowing alnum score when inline math symbols
  // or punctuation notation differ slightly between LaTeX source and PDF glyphs.
  if (
    covAlnum > covCompact &&
    (covCompact >= 0.72 || (leafAlnum.length >= 6 && precAlnum >= 0.72))
  ) {
    return { coverage: covAlnum, precision: precAlnum, matched: mAlnum };
  }
  return { coverage: covCompact, precision: precCompact, matched: mCompact };
}

function appendCompactLine(
  acc: string,
  nextCompact: string,
  prevEndedHyphen: boolean,
  nextStartsLower: boolean,
): string {
  if (!acc) return nextCompact;
  if (prevEndedHyphen && nextStartsLower && acc.endsWith("-")) {
    return `${acc.slice(0, -1)}${nextCompact}`;
  }
  return `${acc}${nextCompact}`;
}

interface BandColumn {
  readonly band: number;
  readonly col: number; // -1 when spanning across a gutter in this band
}

function bandColumnOfBox(
  box: TranslatedPageBox,
  bands: readonly ColumnBand[],
): BandColumn {
  if (!bands.length) return { band: 0, col: 0 };
  const cy = (box[1] + box[3]) / 2;
  const band = bandIndexAtY(cy, bands);
  const gutters = bands[band]!.gutters;
  if (!gutters.length) return { band, col: 0 };
  for (const [gx0, gx1] of gutters) {
    const mid = (gx0 + gx1) / 2;
    if (box[0] < mid - 12 && box[2] > mid + 12) return { band, col: -1 };
  }
  const cx = (box[0] + box[2]) / 2;
  let col = 0;
  for (const [gx0, gx1] of gutters) {
    if (cx > (gx0 + gx1) / 2) col++;
  }
  return { band, col };
}

function bandColumnKey(bc: BandColumn): string {
  return `${bc.band}:${bc.col}`;
}

function sortLinesReadingOrder(
  lines: readonly VisualLine[],
  bands: readonly ColumnBand[],
): VisualLine[] {
  return [...lines].sort((a, b) => {
    const ba = bandColumnOfBox(a.tight, bands);
    const bb = bandColumnOfBox(b.tight, bands);
    if (ba.band !== bb.band) return ba.band - bb.band;
    if (ba.col === -1 || bb.col === -1 || ba.col === bb.col) {
      return a.tight[1] - b.tight[1] || a.tight[0] - b.tight[0];
    }
    return ba.col - bb.col || a.tight[1] - b.tight[1];
  });
}

function buildLineRedactRects(
  vl: VisualLine,
  keepCharBoxes: readonly TranslatedPageBox[],
): TranslatedPageBox[] {
  const clampBox = (box: TranslatedPageBox): TranslatedPageBox | null => {
    let [x0, y0, x1, y1] = box;
    const m = REDACT_CLEARANCE_PT;
    for (const kb of keepCharBoxes) {
      if (
        kb[2] <= x0 - m ||
        kb[0] >= x1 + m ||
        kb[3] <= y0 - m ||
        kb[1] >= y1 + m
      )
        continue;
      const ovX = Math.min(x1, kb[2]) - Math.max(x0, kb[0]);
      const ovY = Math.min(y1, kb[3]) - Math.max(y0, kb[1]);
      const kcx = (kb[0] + kb[2]) / 2;
      const kcy = (kb[1] + kb[3]) / 2;
      const lcx = (x0 + x1) / 2;
      const lcy = (y0 + y1) / 2;

      if (ovY > ovX && Math.abs(kcx - lcx) > Math.abs(kcy - lcy)) {
        if (kcx < lcx) x0 = Math.max(x0, Math.min(x1, kb[2] + m));
        else x1 = Math.min(x1, Math.max(x0, kb[0] - m));
      } else {
        if (kcy < lcy) y0 = Math.max(y0, Math.min(y1, kb[3] + m));
        else y1 = Math.min(y1, Math.max(y0, kb[1] - m));
      }
    }
    if (x1 <= x0 + 0.25 || y1 <= y0 + 0.25) return null;
    return [round2(x0), round2(y0), round2(x1), round2(y1)];
  };

  const single = clampBox(vl.tight);
  const nonSpace = vl.chars.filter((ch) => ch.c.trim().length > 0);
  const allInside = (rect: TranslatedPageBox | null): boolean => {
    if (!rect) return false;
    for (const ch of nonSpace) {
      const cx = (ch.box[0] + ch.box[2]) / 2;
      const cy = (ch.box[1] + ch.box[3]) / 2;
      if (cx < rect[0] || cx > rect[2] || cy < rect[1] || cy > rect[3])
        return false;
    }
    return true;
  };

  if (single && allInside(single)) return [single];

  // If a tall KEEP glyph intrudes into part of the line's horizontal span,
  // clamp per MuPDF sub-line (or per char) so every redacted char stays inside
  // while every KEEP char keeps its 0.25pt clearance.
  const subRects: TranslatedPageBox[] = [];
  for (const ml of vl.lines) {
    const mlClamped = clampBox(ml.tight);
    const mlNonSpace = ml.chars.filter((ch) => ch.c.trim().length > 0);
    const mlOk =
      mlClamped !== null &&
      mlNonSpace.every((ch) => {
        const cx = (ch.box[0] + ch.box[2]) / 2;
        const cy = (ch.box[1] + ch.box[3]) / 2;
        return (
          cx >= mlClamped[0] &&
          cx <= mlClamped[2] &&
          cy >= mlClamped[1] &&
          cy <= mlClamped[3]
        );
      });
    if (mlOk && mlClamped) {
      subRects.push(mlClamped);
    } else {
      for (const ch of mlNonSpace) {
        const cRect = clampBox(ch.box);
        if (cRect) subRects.push(cRect);
      }
    }
  }
  return subRects.length ? subRects : single ? [single] : [];
}

const HANGING_BULLET_RE = /^[•·▪▫◦‣○■□●◆◇▸▹❖\-–—*]$/u;
const HANGING_ENUM_RE =
  /^(?:\d{1,3}(?:\.\d{1,2})*[.)]?|[A-Za-z][.)]|[ivxlcdmIVXLCDM]{1,4}[.)]|\([A-Za-z0-9]{1,4}\)|\[[A-Za-z0-9]{1,4}\]|[†‡§¶*]{1,2})$/u;
const SINGLE_LINE_MARKER_PREFIX_RE =
  /^([•·▪▫◦‣○■□●◆◇▸▹❖\-–—*]|\([A-Za-z0-9]{1,4}\)|\[[A-Za-z0-9]{1,4}\]|\d{1,3}(?:\.\d{1,2})*[.)]|[A-Za-z][.)]|[ivxlcdmIVXLCDM]{1,4}[.)]|[A-Z]\.\d+(?:\.\d+)*)\s+/u;

function detectSingleLineHangX(vl: VisualLine, type: string): number {
  const firstX = vl.tight[0];
  const trimText = vl.text.trim();
  const bulletMatch = SINGLE_LINE_MARKER_PREFIX_RE.exec(trimText);
  const leadingSymbol =
    !bulletMatch && trimText.length >= 2 && HANGING_BULLET_RE.test(trimText[0]!)
      ? trimText[0]!
      : null;
  if (type !== "list" && !bulletMatch && !leadingSymbol) return firstX;
  const markerLen = bulletMatch ? [...bulletMatch[1]!].length : 1;
  const sorted = [...vl.chars].sort((a, b) => a.box[0] - b.box[0]);
  let nonSpaceSeen = 0;
  let pastMarker = false;
  let prevX1 = firstX;
  for (const ch of sorted) {
    if (ch.c.trim().length > 0) {
      if (
        pastMarker ||
        (nonSpaceSeen >= markerLen && ch.box[0] - prevX1 > 1.5)
      ) {
        return round2(ch.box[0]);
      }
      nonSpaceSeen++;
      prevX1 = ch.box[2];
    } else if (nonSpaceSeen >= markerLen) {
      pastMarker = true;
    }
  }
  return firstX;
}

interface ExtractedHangingMarker {
  readonly text: string;
  readonly color: string | null;
  /** Non-null only for single-symbol bullet markers (`HANGING_BULLET_RE`). */
  readonly ink_probe: {
    readonly box: TranslatedPageBox;
    readonly body_y: readonly [number, number];
    readonly max_x: number;
  } | null;
}

/**
 * Extract a short (<= 6 char) hanging bullet or enumerator from the first line
 * strictly to the left of `hangX` with a horizontal gap before the body text,
 * along with its dominant glyph color (when differing from `itemColor`) and an
 * ink-measurement probe for single-symbol bullet markers (`HANGING_BULLET_RE`).
 * First-line-indented body paragraphs (`firstX >= hangX`) always return null.
 */
function extractHangingMarker(
  firstVl: VisualLine,
  firstX: number,
  hangX: number,
  itemColor: string,
): ExtractedHangingMarker | null {
  if (hangX - firstX < 1.5) return null;
  const nonSpace = firstVl.chars
    .filter((ch) => ch.c.trim().length > 0)
    .sort((a, b) => a.box[0] - b.box[0]);
  if (nonSpace.length < 2) return null;

  const leftChars: ExtractedPdfChar[] = [];
  let firstBodyChar: ExtractedPdfChar | null = null;
  for (const ch of nonSpace) {
    if (ch.box[2] <= hangX - 0.5) {
      leftChars.push(ch);
    } else if (!firstBodyChar) {
      firstBodyChar = ch;
      break;
    }
  }
  if (!leftChars.length || !firstBodyChar) return null;

  // Require every marker glyph to sit left of hangX and leave a clear gap
  // before the body text (not a word split across hangX).
  const markerRight = Math.max(...leftChars.map((ch) => ch.box[2]));
  const minGap = Math.max(1.5, firstVl.font_size * 0.15);
  if (firstBodyChar.box[0] - markerRight < minGap) return null;

  const rawMarker = leftChars
    .map((ch) => ch.c)
    .join("")
    .trim();
  if (!rawMarker || [...rawMarker].length > 6) return null;

  const isBullet = HANGING_BULLET_RE.test(rawMarker);
  const isMarker =
    isBullet ||
    HANGING_ENUM_RE.test(rawMarker) ||
    // Superscript single-letter footnote marker (e.g. `a  Note...`) hanging left of hangX.
    (/^[a-z]$/u.test(rawMarker) &&
      leftChars.length === 1 &&
      leftChars[0]!.size < firstVl.font_size * 0.85);
  if (!isMarker) return null;

  const rawMarkerColor = modeString(
    leftChars.map((ch) => ch.color),
    itemColor,
  );

  let inkProbe: ExtractedHangingMarker["ink_probe"] = null;
  if (isBullet) {
    const bodyChars = nonSpace.filter(
      (ch) => ch.box[0] >= firstBodyChar.box[0] - 0.5,
    );
    const bodyY0 = bodyChars.length
      ? round2(Math.min(...bodyChars.map((ch) => ch.box[1])))
      : firstVl.tight[1];
    const bodyY1 = bodyChars.length
      ? round2(Math.max(...bodyChars.map((ch) => ch.box[3])))
      : firstVl.tight[3];
    inkProbe = {
      box: unionBoxes(leftChars.map((ch) => ch.box)),
      body_y: [bodyY0, bodyY1],
      max_x: round2((markerRight + firstBodyChar.box[0]) / 2),
    };
  }

  return {
    text: rawMarker,
    color: rawMarkerColor !== itemColor ? rawMarkerColor : null,
    ink_probe: inkProbe,
  };
}

function foldWord(word: string): string {
  return word
    .normalize("NFKD")
    .replace(/[\p{M}\u02c6\u02dc\u00af\u02d9\u02da\u02dd]/gu, "")
    .toLowerCase();
}

function ocrFold(s: string): string {
  return s.replace(/[il]/gu, "1").replace(/o/gu, "0");
}

function isOneEditAway(a: string, b: string): boolean {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < la && j < lb) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    edits++;
    if (edits > 1) return false;
    if (la === lb) {
      i++;
      j++;
    } else if (la > lb) {
      i++;
    } else {
      j++;
    }
  }
  return edits + (la - i) + (lb - j) <= 1;
}

const LIGATURES = ["f", "ff", "fi", "fl", "ffi", "ffl"] as const;

function textInsideRect(
  rect: TranslatedPageBox,
  pageLines: readonly ExtractedPdfLine[],
): string {
  const parts: string[] = [];
  for (const line of pageLines) {
    if (
      line.tight[2] < rect[0] ||
      line.tight[0] > rect[2] ||
      line.tight[3] < rect[1] ||
      line.tight[1] > rect[3]
    )
      continue;
    const lineNonSpace = line.chars.filter((ch) => ch.c.trim().length > 0);
    const lineBodySize = modeNumber(
      lineNonSpace.map((ch) => ch.size),
      line.avg_size,
    );
    const lineBaseline = median(
      lineNonSpace
        .filter((ch) => ch.size >= lineBodySize * 0.85)
        .map((ch) => ch.oy),
      line.tight[3],
    );
    const hasNormalBodyText = lineNonSpace.some(
      (ch) => ch.size >= lineBodySize * 0.85 && /\p{L}/u.test(ch.c),
    );
    let buf = "";
    for (const ch of line.chars) {
      if (!ch.c.trim()) {
        if (buf.length > 0 && !buf.endsWith(" ")) buf += " ";
        continue;
      }
      const cx = (ch.box[0] + ch.box[2]) / 2;
      const cy = (ch.box[1] + ch.box[3]) / 2;
      if (cx >= rect[0] && cx <= rect[2] && cy >= rect[1] && cy <= rect[3]) {
        // Ignore tiny raised superscript citation digits (e.g. `Å.102,103`) on
        // a normal prose line that OCR/layout parsing may have dropped.
        if (
          hasNormalBodyText &&
          ch.size < lineBodySize * 0.82 &&
          ch.oy < lineBaseline - 1.5 &&
          /^[0-9,\-–—]$/u.test(ch.c)
        ) {
          continue;
        }
        buf += ch.c;
      } else if (buf.length > 0 && !buf.endsWith(" ")) {
        buf += " ";
      }
    }
    const trimmed = buf.trim();
    if (trimmed) parts.push(trimmed);
  }
  return parts.join(" ");
}

/**
 * Spec 9.10 v3 redaction check #3 (删除框归属): verify every normalized word
 * whose glyphs fall inside `rect` belongs to `leafSource`. Any foreign word
 * (e.g. a table number or unrelated text sharing the same y) fails the check.
 */
export function redactionBoxBelongsToLeaf(
  rect: TranslatedPageBox,
  pageLines: readonly ExtractedPdfLine[],
  leafSource: string,
): boolean {
  let boxText = textInsideRect(rect, pageLines);
  // Legacy publisher math fonts (e.g. Elsevier AdvMath) encode `=` as `¼`
  // (U+00BC). Normalize before NFKD tokenization so `¼` does not expand into
  // phantom digits `1` and `4` when the leaf itself contains `=`, not `¼`.
  if (
    boxText.includes("¼") &&
    leafSource.includes("=") &&
    !leafSource.includes("¼") &&
    !leafSource.includes("1/4")
  ) {
    boxText = boxText.replace(/¼/gu, "=");
  }
  const boxWords = reviewTokens(boxText, true).map(foldWord).filter(Boolean);
  if (!boxWords.length) return true;

  const leafTokens = reviewTokens(leafSource, false)
    .map(foldWord)
    .filter(Boolean);
  // Also preserve raw alphanumeric tokens (e.g. LaTeX operators `\exp`, `\log`,
  // `\eta` that reviewNormalize strips when not in its GREEK map).
  const rawTokens = foldWord(leafSource).match(/[\p{L}\p{N}]+/gu) ?? [];
  const leafTokenSet = new Set([...leafTokens, ...rawTokens]);
  const leafCompact = leafTokens.join("");
  const rawCompact = rawTokens.join("");
  const leafCompactOcr = ocrFold(leafCompact);
  const rawCompactOcr = ocrFold(rawCompact);
  const hasMath = leafSource.includes("$") || leafSource.includes("\\");
  if (!leafCompact.length && !rawCompact.length) return false;

  const wordOwned = (w: string, wi: number): boolean => {
    if (!w) return true;
    if (leafTokenSet.has(w)) return true;
    if (leafCompact.includes(w) || rawCompact.includes(w)) return true;
    if (w.length >= 2 && !/^\d+$/u.test(w)) {
      const wOcr = ocrFold(w);
      if (leafCompactOcr.includes(wOcr) || rawCompactOcr.includes(wOcr))
        return true;
    }
    // Single character in a math-bearing leaf (e.g. variable or Greek glyph).
    if (w.length === 1 && hasMath && !/\d/u.test(w)) return true;
    // Inline math symbols glued to a variable or reordered sub/superscripts
    // (e.g. `ηlr`, `uψ`, `LDSM` from `\mathcal{L}_U^{\mathrm{DSM}}`).
    if (hasMath) {
      if (/[^a-z0-9]/u.test(w)) {
        const asciiParts = w.match(/[a-z0-9]+/gu) ?? [];
        if (
          asciiParts.every(
            (p) =>
              p.length === 1 ||
              leafCompact.includes(p) ||
              rawCompact.includes(p),
          )
        ) {
          return true;
        }
      }
      if (w.length >= 2 && w.length <= 8 && /^[a-z0-9]+$/u.test(w)) {
        for (let k = 1; k < w.length; k++) {
          const left = w.slice(0, k);
          const right = w.slice(k);
          if (
            (leafCompact.includes(left) || rawCompact.includes(left)) &&
            (leafCompact.includes(right) || rawCompact.includes(right)) &&
            (left.length >= 2 || right.length >= 2)
          ) {
            return true;
          }
        }
      }
    }
    // PDF Type1/CFF fonts occasionally drop ff/fi/fl ligatures into split halves.
    const prev = wi > 0 ? boxWords[wi - 1]! : "";
    const next = wi + 1 < boxWords.length ? boxWords[wi + 1]! : "";
    if (
      /^[a-z]+$/u.test(w) &&
      LIGATURES.some(
        (lig) =>
          (prev && leafCompact.includes(`${prev}${lig}${w}`)) ||
          (next && leafCompact.includes(`${w}${lig}${next}`)) ||
          leafCompact.includes(`${lig}${w}`) ||
          leafCompact.includes(`${w}${lig}`),
      )
    ) {
      return true;
    }
    // Allow 1-character alphabetic typo/encoding quirk on >= 3-letter words,
    // never on pure numbers.
    if (w.length >= 3 && /^[a-z]+$/u.test(w)) {
      if (
        leafTokens.some(
          (t) =>
            t.length >= 3 &&
            Math.abs(t.length - w.length) <= 1 &&
            isOneEditAway(w, t),
        )
      ) {
        return true;
      }
    }
    // Single font-encoded symbol/dash letter inserted between two contiguous
    // pieces of the leaf (e.g. Elsevier en-dash encoded as `e` in `[9e12]`,
    // `300e400`, `UVevis`, `Ultravioletevisible`, `densityevoltage`, or `CHvN`
    // for `CH=N`). Purely numeric foreign tokens have no interior letter and
    // numeric ranges additionally require both endpoint tokens in leafTokenSet.
    if (w.length >= 3 && /^[\p{L}\p{N}]+$/u.test(w)) {
      const hasDigit = /\d/u.test(w);
      for (let k = 1; k < w.length - 1; k++) {
        if (!/[a-z]/u.test(w[k]!)) continue;
        const left = w.slice(0, k);
        const right = w.slice(k + 1);
        const withoutOne = `${left}${right}`;
        if (hasDigit) {
          if (
            leafTokenSet.has(left) &&
            leafTokenSet.has(right) &&
            (leafCompact.includes(withoutOne) ||
              rawCompact.includes(withoutOne))
          ) {
            return true;
          }
        } else if (
          withoutOne.length >= 3 &&
          (leafCompact.includes(withoutOne) || rawCompact.includes(withoutOne))
        ) {
          return true;
        }
      }
    }
    return false;
  };

  let unknownShort = 0;
  let ownedCount = 0;
  for (let wi = 0; wi < boxWords.length; wi++) {
    const w = boxWords[wi]!;
    if (wordOwned(w, wi)) {
      ownedCount++;
      continue;
    }
    // Any multi-digit number or >= 4-letter real word not in the leaf is foreign.
    if (/\d{2,}/u.test(w) || w.length >= 4) return false;
    // Allow at most 1 short (<= 3 char, non-numeric) custom-font glyph quirk
    // (e.g. `ev` for `\tilde{\nu}` in symbol fonts) inside a line that clearly
    // belongs to this leaf; reject any standalone or repeated foreign tokens.
    if (/\d/u.test(w) && !hasMath) return false;
    unknownShort++;
    if (unknownShort > 1) return false;
  }
  if (unknownShort > 0 && ownedCount < 3) return false;
  return true;
}

/**
 * Extract contiguous text runs whose glyph color differs from the item's
 * dominant color (spec 9.10 v3 `color_runs`: citations, links, emphasis).
 */
function extractColorRuns(
  vls: readonly VisualLine[],
  mainColor: string,
): readonly TranslatedPageColorRun[] {
  const runs: TranslatedPageColorRun[] = [];
  const seen = new Set<string>();
  let curColor = "";
  let curText = "";

  const flush = () => {
    if (!curColor || !curText) {
      curColor = "";
      curText = "";
      return;
    }
    const cleaned = curText.replace(/\s+/gu, " ").trim();
    if (
      cleaned.length > 0 &&
      cleaned.length <= 256 &&
      /[\p{L}\p{N}]/u.test(cleaned)
    ) {
      const key = `${curColor}\0${cleaned}`;
      if (!seen.has(key)) {
        seen.add(key);
        runs.push({ text: cleaned, color: curColor });
      }
    }
    curColor = "";
    curText = "";
  };

  for (let vi = 0; vi < vls.length; vi++) {
    const vl = vls[vi]!;
    if (vi > 0 && curColor) {
      if (curText.endsWith("-")) {
        curText = curText.slice(0, -1);
      } else {
        curText += " ";
      }
    }
    for (const ml of vl.lines) {
      for (const ch of ml.chars) {
        if (!ch.c.trim()) {
          if (curColor) curText += " ";
          continue;
        }
        if (ch.color !== mainColor) {
          if (ch.color === curColor) {
            curText += ch.c;
          } else {
            flush();
            curColor = ch.color;
            curText = ch.c;
          }
        } else {
          flush();
        }
      }
    }
  }
  flush();
  return runs;
}

function collectGroupObstacles(
  groupBox: TranslatedPageBox,
  itemLines: readonly TranslatedPageBox[],
  keepAnchors: readonly TranslatedPageBox[],
  siblingBoxes: readonly TranslatedPageBox[],
): readonly TranslatedPageBox[] {
  const overlapsItemLine = (box: TranslatedPageBox, pad = 0): boolean =>
    itemLines.some(
      (lb) =>
        lb[0] < box[2] + pad &&
        lb[2] > box[0] - pad &&
        lb[1] < box[3] + pad &&
        lb[3] > box[1] - pad,
    );

  const raw: TranslatedPageBox[] = [];
  const consider = (a: TranslatedPageBox) => {
    // Must lie strictly inside the group box (not merely bordering its top/bottom edge).
    if (a[1] >= groupBox[3] - 1 || a[3] <= groupBox[1] + 1) return;
    const ovX = rectOverlapX(a, groupBox);
    const ovY = rectOverlapY(a, groupBox);
    if (ovX < 4 || ovY < 2) return;
    // Clip to groupBox and verify it does not cover the group's own deleted lines.
    const clipped: TranslatedPageBox = [
      round2(Math.max(groupBox[0], a[0])),
      round2(Math.max(groupBox[1], a[1])),
      round2(Math.min(groupBox[2], a[2])),
      round2(Math.min(groupBox[3], a[3])),
    ];
    if (clipped[2] - clipped[0] < 4 || clipped[3] - clipped[1] < 2) return;
    if (overlapsItemLine(clipped, 0)) return;
    raw.push(clipped);
  };

  for (const a of keepAnchors) consider(a);
  for (const sb of siblingBoxes) consider(sb);
  if (!raw.length) return [];

  // Merge nearby obstacle fragments (e.g. table cells + horizontal rules +
  // side caption) into coherent wrap boxes without overlapping placed lines.
  const merged: TranslatedPageBox[] = raw.map((b) => [...b]);
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < merged.length && !changed; i++) {
      for (let j = i + 1; j < merged.length; j++) {
        const a = merged[i]!;
        const b = merged[j]!;
        const gapX = Math.max(0, Math.max(b[0] - a[2], a[0] - b[2]));
        const gapY = Math.max(0, Math.max(b[1] - a[3], a[1] - b[3]));
        const maxMergeGapX = gapY === 0 && rectOverlapY(a, b) >= 24 ? 24 : 14;
        if (gapX > maxMergeGapX || gapY > 12) continue;
        const u = unionBoxes([a, b]);
        if (overlapsItemLine(u, 1)) continue;
        merged[i] = u;
        merged.splice(j, 1);
        changed = true;
        break;
      }
    }
  }

  return merged
    .filter((b) => b[2] - b[0] >= 4 && b[3] - b[1] >= 4)
    .sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

type FigureLabelKind = "figure" | "table" | "scheme";

const FIGURE_LABEL_WORDS: Readonly<Record<FigureLabelKind, readonly string[]>> =
  {
    figure: [
      ...new Set([
        "Figure",
        "Figures",
        "Fig.",
        "Fig",
        ...Object.values(TRANSLATION_FIGURE_WORDS).map((w) => w.figure),
      ]),
    ].sort((a, b) => b.length - a.length),
    table: [
      ...new Set([
        "Table",
        "Tables",
        "Tab.",
        "Tab",
        ...Object.values(TRANSLATION_FIGURE_WORDS).map((w) => w.table),
      ]),
    ].sort((a, b) => b.length - a.length),
    scheme: [
      ...new Set([
        "Scheme",
        "Schemes",
        ...Object.values(TRANSLATION_FIGURE_WORDS).map((w) => w.scheme),
      ]),
    ].sort((a, b) => b.length - a.length),
  };

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function detectLeadingFigureLabel(
  text: string,
): { readonly kind: FigureLabelKind; readonly num: string } | null {
  const trimmed = text.trimStart();
  for (const kind of ["figure", "table", "scheme"] as const) {
    const wordsAlt = FIGURE_LABEL_WORDS[kind].map(escapeRegExp).join("|");
    const re = new RegExp(
      `^(?:${wordsAlt})\\s*([A-Za-z]?\\d+[A-Za-z]?|[IVXLCDM]+)(?:\\s*[:：.．\\-–—]|(?=\\s|$))`,
      "iu",
    );
    const m = re.exec(trimmed);
    if (m?.[1]) {
      return { kind, num: m[1] };
    }
  }
  return null;
}

/**
 * Split one leaf's translation across `clusterTexts.length` separated visual
 * clusters on the same page. When a subsequent cluster opens with a figure,
 * table, or scheme label (e.g. "Figure 3:", "Fig. 3", "Table 2") and the
 * translation contains the matching label ("图 3", "图3：", "表 2", ...), cut
 * right before that label; otherwise fall back to spec 9.6 `splitTranslation`.
 */
export function splitLeafClusterTranslation(
  translation: string,
  clusterTexts: readonly string[],
): string[] {
  const n = clusterTexts.length;
  if (n <= 1) return [translation];

  const formulas = formulaSpans(translation);
  const inFormula = (pos: number): boolean =>
    formulas.some(([s, e]) => pos > s && pos < e);
  const weights = clusterTexts.map((t) => Math.max(1, [...t].length));
  const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;

  // Locate label-anchored cut points (UTF-16 offsets) for boundaries 1..n-1.
  const anchors = new Map<number, number>();
  let searchFrom = 1;
  let cumWeight = weights[0]!;

  for (let i = 1; i < n; i++) {
    const label = detectLeadingFigureLabel(clusterTexts[i]!);
    const propTarget = Math.round(
      (translation.length * cumWeight) / totalWeight,
    );
    if (label) {
      const wordsAlt = FIGURE_LABEL_WORDS[label.kind]
        .map(escapeRegExp)
        .join("|");
      const re = new RegExp(
        `(?:${wordsAlt})\\s*${escapeRegExp(label.num)}(?![A-Za-z0-9])`,
        "giu",
      );
      const candidates: { idx: number; score: number }[] = [];
      let m: RegExpExecArray | null;
      while ((m = re.exec(translation)) !== null) {
        const idx = m.index;
        if (idx < searchFrom || idx >= translation.length) continue;
        if (inFormula(idx)) continue;
        const firstCh = m[0]![0] ?? "";
        if (
          /[A-Za-z]/u.test(firstCh) &&
          idx > 0 &&
          /[A-Za-z0-9]/u.test(translation[idx - 1]!)
        ) {
          continue;
        }
        const before = translation.slice(0, idx);
        const after = translation.slice(idx + m[0]!.length);
        let score = 0;
        if (/^\s*[:：.．\-–—]/u.test(after)) score += 4;
        if (/[。！？.!?\n]\s*$/u.test(before)) score += 3;
        if (
          Math.abs(idx - propTarget) <= Math.max(24, translation.length * 0.4)
        ) {
          score += 1;
        }
        candidates.push({ idx, score });
      }
      if (candidates.length) {
        candidates.sort(
          (a, b) =>
            b.score - a.score ||
            Math.abs(a.idx - propTarget) - Math.abs(b.idx - propTarget),
        );
        const best = candidates[0]!;
        if (best.score >= 2 || candidates.length === 1) {
          anchors.set(i, best.idx);
          searchFrom = best.idx + 1;
        }
      }
    }
    cumWeight += weights[i]!;
  }

  // Split each span between consecutive anchored boundaries using §9.6 `splitTranslation`.
  const out: string[] = [];
  let prevIdx = 0;
  let prevOffset = 0;
  const boundaries = [...anchors.entries()].sort((a, b) => a[0] - b[0]);
  boundaries.push([n, translation.length]);

  for (const [endIdx, endOffset] of boundaries) {
    const sliceText = translation.slice(prevOffset, endOffset).trim();
    const count = endIdx - prevIdx;
    if (count === 1) {
      out.push(sliceText);
    } else {
      const segWeights = weights.slice(prevIdx, endIdx);
      for (const piece of splitTranslation(sliceText, segWeights)) {
        out.push(piece.trim());
      }
    }
    prevIdx = endIdx;
    prevOffset = endOffset;
  }
  return out;
}

/**
 * Split one matched leaf's visual lines into vertical clusters whenever an
 * intervening obstacle (image, table, other placed item, horizontal rule) or a
 * large vertical gap (> 3x line pitch) or column jump separates them.
 */
function splitLeafVisualLinesIntoClusters(
  vls: readonly VisualLine[],
  leafPitch: number,
  keepAnchors: readonly TranslatedPageBox[],
  otherLeafLineBoxes: readonly TranslatedPageBox[],
): VisualLine[][] {
  if (vls.length <= 1) return [[...vls]];
  const clusters: VisualLine[][] = [[vls[0]!]];
  const minInterveningGap = Math.max(6, leafPitch * 0.6);
  const largeGapThreshold = Math.max(leafPitch * 3, 24);

  for (let k = 1; k < vls.length; k++) {
    const prev = vls[k - 1]!;
    const curr = vls[k]!;
    const gapTop = prev.tight[3];
    const gapBot = curr.tight[1];
    const gapY = gapBot - gapTop;
    const baseDelta = curr.baseline_y - prev.baseline_y;

    let shouldSplit =
      gapY > largeGapThreshold ||
      baseDelta < -Math.max(4, prev.font_size * 0.5);

    if (!shouldSplit && gapY >= minInterveningGap) {
      const bandX0 = Math.min(prev.tight[0], curr.tight[0]) - 2;
      const bandX1 = Math.max(prev.tight[2], curr.tight[2]) + 2;
      const hasBetween = (boxes: readonly TranslatedPageBox[]): boolean =>
        boxes.some(
          (a) =>
            a[2] > bandX0 &&
            a[0] < bandX1 &&
            a[3] > gapTop + 1 &&
            a[1] < gapBot - 1,
        );
      if (hasBetween(keepAnchors) || hasBetween(otherLeafLineBoxes)) {
        shouldSplit = true;
      }
    }

    if (shouldSplit) {
      clusters.push([curr]);
    } else {
      clusters.at(-1)!.push(curr);
    }
  }
  return clusters;
}

/**
 * Plan translated-page geometry, flow groups and safe redaction rectangles
 * for one PDF page (document spec 9.10).
 */
export function planPageLayout(
  page: ExtractedPdfPage,
  blocks: readonly TranslatedPageSourceBlock[],
): PageLayoutPlan {
  const size: readonly [number, number] = [page.width, page.height];
  const translatedLeaves = blocks.filter((b) => b.translated);
  const keptBlocks = blocks.filter((b) => !b.translated);

  if (page.total_non_space_chars === 0) {
    return {
      page_index: page.page_index,
      size,
      body_font_size: 0,
      groups: [],
      unplaced: translatedLeaves.map((b) => b.leaf_id),
      redact_rects: [],
      marker_probes: [],
      matched_leaves: 0,
      total_translated_leaves: translatedLeaves.length,
      ownership_rejected: 0,
    };
  }

  const horizLines = page.lines.filter((l) => l.horizontal !== false);
  const nonHorizLines = page.lines.filter((l) => l.horizontal === false);
  const keptRegionBoxes: TranslatedPageBox[] = [];
  for (const kb of keptBlocks) {
    if (kb.region && (kb.type === "image" || kb.type === "table")) {
      keptRegionBoxes.push(regionToPdfBox(kb.region, page.bounds));
    }
  }
  const bands = detectColumnBands(horizLines, page, keptRegionBoxes);
  const vlines = buildVisualLines(page, bands);
  const usedVlines = new Set<number>();

  // Track shared regions (e.g. list items or TOC entries sharing one box) so
  // subsequent items consume lines sequentially downward inside that box.
  const sharedRegionCursorY = new Map<string, number>();

  const matchedItemsRaw: {
    readonly leaf: TranslatedPageSourceBlock;
    readonly vls: readonly VisualLine[];
  }[] = [];
  const unplaced: string[] = [];

  const padX = page.width * REGION_PAD_X_RATIO;
  const padY = page.height * REGION_PAD_Y_RATIO;

  const tryMatchLeaf = (
    leaf: TranslatedPageSourceBlock,
    curPadX: number,
    curPadY: number,
    minPrecisionFloor = 0.55,
  ): boolean => {
    const leafCompact = compactNormalizedText(leaf.source, false);
    const leafAlnum = compactAlnumText(leaf.source, false);
    if (!leafCompact.length) return false;

    const regionKey = leaf.region ? leaf.region.join(",") : null;
    const regionPt = leaf.region
      ? regionToPdfBox(leaf.region, page.bounds)
      : null;
    const minCursorY = regionKey
      ? (sharedRegionCursorY.get(regionKey) ?? -Infinity)
      : -Infinity;

    const expanded: TranslatedPageBox | null = regionPt
      ? [
          regionPt[0] - curPadX,
          regionPt[1] - curPadY,
          regionPt[2] + curPadX,
          regionPt[3] + curPadY,
        ]
      : null;

    const candidates = sortLinesReadingOrder(
      vlines.filter((vl) => {
        if (usedVlines.has(vl.idx)) return false;
        if (regionKey && vl.tight[3] <= minCursorY) return false;
        if (!expanded) return true;
        const cx = (vl.tight[0] + vl.tight[2]) / 2;
        const cy = (vl.tight[1] + vl.tight[3]) / 2;
        if (
          cx >= expanded[0] &&
          cx <= expanded[2] &&
          cy >= expanded[1] &&
          cy <= expanded[3]
        )
          return true;
        const lh = Math.max(1, vl.tight[3] - vl.tight[1]);
        const lw = Math.max(1, vl.tight[2] - vl.tight[0]);
        return (
          rectOverlapY(vl.tight, expanded) / lh >= 0.5 &&
          rectOverlapX(vl.tight, expanded) / lw >= 0.5
        );
      }),
      bands,
    );

    if (!candidates.length) return false;

    const candCompact = candidates.map((vl) =>
      compactNormalizedText(vl.text, true, true),
    );
    const candAlnum = candidates.map((vl) => compactAlnumText(vl.text, true));
    const candEndsHyphen = candidates.map((vl) =>
      /[-\u00ad\u2010\u2011]$/u.test(vl.text.trimEnd()),
    );
    const candStartsLower = candidates.map((vl) =>
      /^[a-z]/u.test(vl.text.trimStart()),
    );
    const candBc = candidates.map((vl) => bandColumnOfBox(vl.tight, bands));

    let bestSpan: {
      start: number;
      end: number;
      coverage: number;
      precision: number;
      score: number;
    } | null = null;

    const minPrecision = Math.max(
      minPrecisionFloor,
      leafCompact.length <= 12 ? 0.6 : 0.55,
    );
    const minSpanCompactLen = Math.ceil(
      leafCompact.length * MATCH_COVERAGE_THRESHOLD,
    );
    const minSpanAlnumLen = Math.ceil(
      leafAlnum.length * MATCH_COVERAGE_THRESHOLD,
    );
    const maxSpanCompactLen = Math.max(
      leafCompact.length * 1.65 + 40,
      leafAlnum.length * 1.65 + 40,
    );

    const buildSliceStrings = (from: number, to: number) => {
      let sc = "";
      let sa = "";
      for (let k = from; k <= to; k++) {
        sc = appendCompactLine(
          sc,
          candCompact[k]!,
          k > from && candEndsHyphen[k - 1]!,
          candStartsLower[k]!,
        );
        sa += candAlnum[k]!;
      }
      return { sc, sa };
    };

    for (let start = 0; start < candidates.length; start++) {
      const firstA = candAlnum[start]!;
      if (firstA.length >= 3 && leafAlnum.length >= 3) {
        const probe = firstA.slice(0, Math.min(4, firstA.length));
        const headWindow = leafAlnum.slice(
          0,
          Math.max(40, Math.floor(leafAlnum.length * 0.45)),
        );
        if (
          !headWindow.includes(probe) &&
          orderedMatchCount(
            firstA.slice(0, 12),
            headWindow.slice(0, Math.max(24, firstA.length + 12)),
          ) < Math.min(2, firstA.length)
        ) {
          continue;
        }
      }

      let spanCompact = "";
      let spanAlnum = "";
      let prevSpanCompact = "";
      let prevSpanAlnum = "";
      let prevCovCached: number | null = null;

      for (let end = start; end < candidates.length; end++) {
        if (end > start) {
          const prevVl = candidates[end - 1]!;
          const currVl = candidates[end]!;
          const prevBc = candBc[end - 1]!;
          const currBc = candBc[end]!;
          const sameCol =
            prevBc.band === currBc.band && prevBc.col === currBc.col;
          const gapY = currVl.tight[1] - prevVl.tight[3];
          const baseDelta = currVl.baseline_y - prevVl.baseline_y;
          if (
            sameCol &&
            (baseDelta < -Math.max(4, prevVl.font_size * 0.5) ||
              gapY > Math.max(54, prevVl.font_size * 4.8))
          )
            break;
        }

        prevSpanCompact = spanCompact;
        prevSpanAlnum = spanAlnum;
        spanCompact = appendCompactLine(
          spanCompact,
          candCompact[end]!,
          end > start && candEndsHyphen[end - 1]!,
          candStartsLower[end]!,
        );
        spanAlnum += candAlnum[end]!;

        if (spanCompact.length > maxSpanCompactLen) break;

        // Mathematical lower bound: orderedMatchCount <= haystack.length, so
        // spans shorter than 90% of both compact and alnum cannot reach >= 90%.
        if (
          spanCompact.length < minSpanCompactLen &&
          spanAlnum.length < minSpanAlnumLen
        ) {
          prevCovCached = null;
          continue;
        }

        const { coverage, precision } = spanCoverageAndPrecisionCompact(
          leafCompact,
          leafAlnum,
          spanCompact,
          spanAlnum,
        );

        let lineContributes = true;
        if (
          end > start &&
          coverage >= MATCH_COVERAGE_THRESHOLD &&
          precision >= minPrecision
        ) {
          const prevCoverage =
            prevCovCached !== null
              ? prevCovCached
              : spanCoverageAndPrecisionCompact(
                  leafCompact,
                  leafAlnum,
                  prevSpanCompact,
                  prevSpanAlnum,
                ).coverage;
          const addedChars = (coverage - prevCoverage) * leafCompact.length;
          const lineCompactLen = candCompact[end]!.length;
          lineContributes =
            addedChars > 0.5 &&
            (lineCompactLen <= 3 ||
              addedChars >= Math.ceil(lineCompactLen * 0.35));
        }
        prevCovCached = coverage;

        if (
          coverage >= MATCH_COVERAGE_THRESHOLD &&
          precision >= minPrecision &&
          lineContributes
        ) {
          let firstNeeded = true;
          if (end > start) {
            const withoutFirst = buildSliceStrings(start + 1, end);
            const sub = spanCoverageAndPrecisionCompact(
              leafCompact,
              leafAlnum,
              withoutFirst.sc,
              withoutFirst.sa,
            );
            const firstCompactLen = candCompact[start]!.length;
            const firstContribRatio = coverage - sub.coverage;
            const firstContribChars = firstContribRatio * leafCompact.length;
            if (
              (sub.coverage >= coverage - 1e-6 &&
                sub.precision >= precision - 1e-6) ||
              (firstCompactLen > 3 &&
                firstContribChars < Math.ceil(firstCompactLen * 0.35))
            ) {
              firstNeeded = false;
            }
          }

          if (firstNeeded) {
            const f1 = (2 * coverage * precision) / (coverage + precision);
            let regionBonus = 0;
            if (regionPt) {
              const spanBox = unionBoxes(
                candidates.slice(start, end + 1).map((v) => v.tight),
              );
              const cy = (spanBox[1] + spanBox[3]) / 2;
              if (cy >= regionPt[1] - 4 && cy <= regionPt[3] + 4) {
                regionBonus = 0.02;
              }
            }
            const orderPenalty = regionKey ? start * 0.004 : start * 0.0005;
            const score = f1 + regionBonus - orderPenalty;
            if (!bestSpan || score > bestSpan.score) {
              bestSpan = { start, end, coverage, precision, score };
            }
          }
        }
      }
    }

    if (!bestSpan) return false;

    const chosen: VisualLine[] = candidates.slice(
      bestSpan.start,
      bestSpan.end + 1,
    );

    // Spec 9.10 tail extension: once a leaf reaches >= 90% coverage, keep
    // checking immediately following unused lines in the same column (even if
    // just outside the initial region pad or across a band seam). Include any
    // trailing line that contains real normalized words all falling inside
    // the leaf's remaining unmatched source text.
    const chosenIdxSet = new Set(chosen.map((v) => v.idx));
    let joinedText = chosen.map((v) => v.text).join("\n");
    while (true) {
      const curSpanAlnum = compactAlnumText(joinedText, true);
      const curAlnumDetail = orderedMatchDetail(leafAlnum, curSpanAlnum);
      const remAlnum = leafAlnum.slice(curAlnumDetail.needleEnd);
      const curSpanCompact = compactNormalizedText(joinedText, true, true);
      const curCompactDetail = orderedMatchDetail(leafCompact, curSpanCompact);
      const remCompact = leafCompact.slice(curCompactDetail.needleEnd);
      if (!remAlnum.length) break;

      const lastVl = chosen.at(-1)!;
      const spanBox = unionBoxes(chosen.map((v) => v.tight));
      const maxGapY = Math.max(18, lastVl.font_size * 2.2);
      const minGapY = -Math.max(4, lastVl.font_size * 0.5);
      const minX = spanBox[0] - Math.max(24, lastVl.font_size * 2.5);
      const maxX = spanBox[2] + 8;

      let nextCandidate: VisualLine | null = null;
      for (const vl of vlines) {
        if (usedVlines.has(vl.idx) || chosenIdxSet.has(vl.idx)) continue;
        const gapY = vl.tight[1] - lastVl.tight[3];
        if (gapY < minGapY || gapY > maxGapY) continue;
        if (vl.baseline_y <= lastVl.baseline_y + 2) continue;
        if (crossesBandGutter(lastVl.tight, vl.tight, bands)) continue;
        // Must align horizontally inside the item's column span.
        if (vl.tight[0] < minX || vl.tight[0] > maxX) continue;
        if (vl.tight[2] > spanBox[2] + Math.max(24, lastVl.font_size * 2.5))
          continue;
        if (
          !nextCandidate ||
          vl.baseline_y < nextCandidate.baseline_y ||
          (vl.baseline_y === nextCandidate.baseline_y &&
            Math.abs(vl.tight[0] - spanBox[0]) <
              Math.abs(nextCandidate.tight[0] - spanBox[0]))
        ) {
          nextCandidate = vl;
        }
      }
      if (!nextCandidate) break;

      // Require real normalized word characters (never swallow lone punctuation/symbols).
      const nextAlnum = compactAlnumText(nextCandidate.text, true);
      if (!nextAlnum.length) break;
      const nextCompact = compactNormalizedText(nextCandidate.text, true, true);
      if (
        nextAlnum.length > remAlnum.length + 4 &&
        nextCompact.length > remCompact.length + 6
      )
        break;

      const extendedText = `${joinedText}\n${nextCandidate.text}`;
      const extSpanAlnum = compactAlnumText(extendedText, true);
      const extAlnumDetail = orderedMatchDetail(leafAlnum, extSpanAlnum);
      const addedAlnum = extAlnumDetail.matched - curAlnumDetail.matched;

      // Also verify directly against the remaining tail (handles hyphen join cleanly).
      const directTailMatched = orderedMatchCount(nextAlnum, remAlnum);
      const fitsRemaining =
        (addedAlnum >= Math.ceil(nextAlnum.length * 0.9) ||
          directTailMatched === nextAlnum.length) &&
        addedAlnum > 0;
      if (!fitsRemaining) break;

      chosen.push(nextCandidate);
      chosenIdxSet.add(nextCandidate.idx);
      joinedText = extendedText;
    }

    for (const vl of chosen) usedVlines.add(vl.idx);
    if (regionKey) {
      const lastBottom = Math.max(...chosen.map((v) => v.tight[3]));
      sharedRegionCursorY.set(regionKey, lastBottom - 1);
    }
    matchedItemsRaw.push({ leaf, vls: chosen });
    return true;
  };

  // Pass 1: standard ±3% H / ±2% W window around each leaf's region.
  const retryLeaves: TranslatedPageSourceBlock[] = [];
  for (const leaf of translatedLeaves) {
    if (!tryMatchLeaf(leaf, padX, padY)) {
      retryLeaves.push(leaf);
    }
  }

  // Pass 2: figure/table captions and footnotes occasionally receive a figure
  // sub-panel or table bbox rather than the caption text immediately above/below.
  // Expand the search across full page width within ±20% H for long unmatched
  // captions/footnotes (still requiring >= 90% coverage and >= 60% precision).
  for (const leaf of retryLeaves) {
    const canExpand =
      leaf.region !== null &&
      (leaf.type === "caption" || leaf.type === "footnote") &&
      compactNormalizedText(leaf.source, false).length >= 25;
    if (canExpand && tryMatchLeaf(leaf, page.width, page.height * 0.2, 0.6)) {
      continue;
    }
    unplaced.push(leaf.leaf_id);
  }

  // Build safe redaction rects and enforce spec 9.10 v3 check #3 (删除框归属):
  // if any redaction rect contains words not belonging to its leaf's source,
  // drop that leaf to `unplaced` and recompute KEEP clearances.
  let ownershipRejected = 0;
  let redactRects: TranslatedPageBox[] = [];
  while (true) {
    const keepCharBoxes: TranslatedPageBox[] = [];
    for (const vl of vlines) {
      if (usedVlines.has(vl.idx)) continue;
      for (const ch of vl.chars) {
        if (ch.c.trim().length > 0) keepCharBoxes.push(ch.box);
      }
    }
    for (const nh of nonHorizLines) {
      for (const ch of nh.chars) {
        if (ch.c.trim().length > 0) keepCharBoxes.push(ch.box);
      }
    }

    const keepLines: ExtractedPdfLine[] = [...nonHorizLines];
    for (const vl of vlines) {
      if (usedVlines.has(vl.idx)) continue;
      for (const ml of vl.lines) keepLines.push(ml);
    }

    const nextRects: TranslatedPageBox[] = [];
    let rejectedAny = false;
    for (let i = matchedItemsRaw.length - 1; i >= 0; i--) {
      const entry = matchedItemsRaw[i]!;
      const leafRects: TranslatedPageBox[] = [];
      for (const vl of entry.vls) {
        for (const rect of buildLineRedactRects(vl, keepCharBoxes)) {
          leafRects.push(rect);
        }
      }
      // Check ownership against this leaf's own lines plus all KEEP/unplaced
      // lines (other placed leaves are independently verified and deleted).
      const checkLines: ExtractedPdfLine[] = [...keepLines];
      for (const vl of entry.vls) {
        for (const ml of vl.lines) checkLines.push(ml);
      }
      const allOwned = leafRects.every((rect) =>
        redactionBoxBelongsToLeaf(rect, checkLines, entry.leaf.source),
      );
      if (!allOwned) {
        matchedItemsRaw.splice(i, 1);
        for (const vl of entry.vls) usedVlines.delete(vl.idx);
        unplaced.push(entry.leaf.leaf_id);
        ownershipRejected++;
        rejectedAny = true;
      } else {
        for (const rect of leafRects) nextRects.push(rect);
      }
    }
    if (!rejectedAny) {
      redactRects = nextRects;
      break;
    }
  }

  // Compute body_font_size (median font size of body lines on this page).
  const bodySizes: number[] = [];
  for (const { leaf, vls } of matchedItemsRaw) {
    if (leaf.type === "text" || leaf.type === "list") {
      for (const vl of vls) bodySizes.push(vl.font_size);
    }
  }
  if (!bodySizes.length) {
    for (const { vls } of matchedItemsRaw) {
      for (const vl of vls) bodySizes.push(vl.font_size);
    }
  }
  if (!bodySizes.length) {
    for (const vl of vlines) bodySizes.push(vl.font_size);
  }
  const bodyFontSize = round1(median(bodySizes, 10));

  // Estimate page-level line pitch from multi-line items.
  const pagePitchRatios: number[] = [];
  for (const { vls } of matchedItemsRaw) {
    if (vls.length < 2) continue;
    for (let k = 1; k < vls.length; k++) {
      const delta = vls[k]!.baseline_y - vls[k - 1]!.baseline_y;
      const fs = vls[k]!.font_size || bodyFontSize || 10;
      if (delta >= fs * 1.0 && delta <= fs * 2.5) {
        pagePitchRatios.push(delta / fs);
      }
    }
  }
  const defaultPitchRatio = median(pagePitchRatios, 1.25);

  // Collect all KEEP anchors (untranslated horizontal lines, horizontal rules, images, kept figure/table boxes).
  const keepAnchors: TranslatedPageBox[] = [];
  for (const vl of vlines) {
    if (!usedVlines.has(vl.idx)) keepAnchors.push(vl.tight);
  }
  for (const rule of page.rules) keepAnchors.push(rule);
  for (const img of page.images) keepAnchors.push(img);
  for (const kb of keptRegionBoxes) keepAnchors.push(kb);

  const placedLeafIds = new Set(matchedItemsRaw.map((e) => e.leaf.leaf_id));

  // Split any matched leaf whose visual lines form multiple vertically separated
  // clusters (e.g. a figure image or another group sitting between two parts)
  // into separate parts, slicing its translation per spec 9.6 / label rule.
  const expandedParts: {
    readonly leaf: TranslatedPageSourceBlock;
    readonly vls: readonly VisualLine[];
    readonly continues: string | null;
    readonly slicedTranslation?: string;
  }[] = [];

  for (let ei = 0; ei < matchedItemsRaw.length; ei++) {
    const entry = matchedItemsRaw[ei]!;
    const { leaf, vls } = entry;
    const leafFs = modeNumber(
      vls.map((v) => v.font_size),
      bodyFontSize || 10,
    );
    const leafDeltas: number[] = [];
    for (let k = 1; k < vls.length; k++) {
      const d = vls[k]!.baseline_y - vls[k - 1]!.baseline_y;
      if (d >= leafFs * 0.95 && d <= leafFs * 2.8) leafDeltas.push(d);
    }
    const leafPitch = leafDeltas.length
      ? median(leafDeltas)
      : leafFs * defaultPitchRatio;

    const otherLeafLineBoxes: TranslatedPageBox[] = [];
    for (let oj = 0; oj < matchedItemsRaw.length; oj++) {
      if (oj === ei) continue;
      for (const ovl of matchedItemsRaw[oj]!.vls) {
        otherLeafLineBoxes.push(ovl.tight);
      }
    }

    const clusters = splitLeafVisualLinesIntoClusters(
      vls,
      leafPitch,
      keepAnchors,
      otherLeafLineBoxes,
    );
    const baseContinues =
      leaf.continues &&
      leaf.continues !== leaf.leaf_id &&
      placedLeafIds.has(leaf.continues)
        ? leaf.continues
        : null;

    if (clusters.length <= 1) {
      expandedParts.push({
        leaf,
        vls,
        continues: baseContinues,
      });
    } else {
      const clusterTexts = clusters.map((cl) =>
        cl.map((v) => v.text.trim()).join(" "),
      );
      const sliced =
        typeof leaf.translation === "string" && leaf.translation.trim().length
          ? splitLeafClusterTranslation(leaf.translation, clusterTexts)
          : null;
      clusters.forEach((cl, partIdx) => {
        expandedParts.push({
          leaf,
          vls: cl,
          continues: partIdx === 0 ? baseContinues : leaf.leaf_id,
          ...(sliced && sliced[partIdx] !== undefined
            ? { slicedTranslation: sliced[partIdx]! }
            : {}),
        });
      });
    }
  }

  // Assign each matched part to its (band, column) and compute column horizontal bounds.
  const enriched = expandedParts.map((part) => {
    const box = unionBoxes(part.vls.map((v) => v.tight));
    const bc = bandColumnOfBox(box, bands);
    const colKey = bandColumnKey(bc);
    return { ...part, box, bc, colKey };
  });

  const colBounds = new Map<string, { left: number; right: number }>();
  for (const entry of enriched) {
    const prev = colBounds.get(entry.colKey);
    const itemRight = Math.max(
      entry.box[2],
      ...entry.vls.map((v) => v.trailing?.right ?? v.tight[2]),
    );
    if (!prev) {
      colBounds.set(entry.colKey, { left: entry.box[0], right: itemRight });
    } else {
      prev.left = Math.min(prev.left, entry.box[0]);
      prev.right = Math.max(prev.right, itemRight);
    }
  }

  // Build TranslatedPageItem for each matched leaf part.
  const placedItems = enriched.map((entry) => {
    const { leaf, vls, box, bc, colKey, continues, slicedTranslation } = entry;
    const allNonSpace: ExtractedPdfChar[] = [];
    for (const vl of vls) {
      for (const ch of vl.chars) {
        if (ch.c.trim().length > 0) allNonSpace.push(ch);
      }
    }
    const fontSize = modeNumber(
      allNonSpace.map((ch) => ch.size),
      vls[0]!.font_size,
    );
    const boldCount = allNonSpace.filter((ch) => ch.bold).length;
    const italicCount = allNonSpace.filter((ch) => ch.italic).length;
    const bold =
      allNonSpace.length > 0 && boldCount / allNonSpace.length >= 0.5;
    const italic =
      allNonSpace.length > 0 && italicCount / allNonSpace.length >= 0.5;
    const serifPool = allNonSpace.filter((ch) => !ch.math);
    const serifSource = serifPool.length ? serifPool : allNonSpace;
    const serifCount = serifSource.filter((ch) => ch.serif !== false).length;
    const serif =
      serifSource.length === 0 || serifCount / serifSource.length >= 0.5;
    const itemLetters = allNonSpace.filter((ch) => /\p{L}/u.test(ch.c));
    const color = modeString(
      (itemLetters.length ? itemLetters : allNonSpace).map((ch) => ch.color),
      "#000000",
    );

    // Line pitch from consecutive baselines inside this item.
    const itemDeltas: number[] = [];
    for (let k = 1; k < vls.length; k++) {
      const d = vls[k]!.baseline_y - vls[k - 1]!.baseline_y;
      if (d >= fontSize * 0.95 && d <= fontSize * 2.8) itemDeltas.push(d);
    }
    const linePitch = round2(
      itemDeltas.length ? median(itemDeltas) : fontSize * defaultPitchRatio,
    );

    // Trailing standalone number (e.g. TOC page number) from the last visual line.
    const lastVl = vls.at(-1)!;
    const trailing = lastVl.trailing;

    const cb = colBounds.get(colKey) ?? { left: box[0], right: box[2] };
    const colWidth = Math.max(1, cb.right - cb.left);
    const colCenter = (cb.left + cb.right) / 2;

    const firstVl = vls[0]!;
    let firstX = round2(firstVl.tight[0]);
    let hangX =
      vls.length >= 2
        ? round2(Math.min(...vls.slice(1).map((v) => v.tight[0])))
        : detectSingleLineHangX(firstVl, leaf.type);

    const maxLineRight = round2(
      Math.max(...vls.map((v) => (v.trailing ? v.main_right : v.tight[2]))),
    );

    // If another placed item sits beside this one on the same horizontal band
    // (e.g. side-by-side subfigure captions `(a)`, `(b)`, `(c)`), cap right_x
    // before any right sibling and do not treat the item as centered/right-aligned
    // across the full column width.
    let colRightLimit = cb.right;
    let hasSideSibling = false;
    for (const other of enriched) {
      if (other === entry || other.colKey !== colKey) continue;
      if (rectOverlapY(box, other.box) <= 0) continue;
      if (other.box[0] >= box[2] + 4) {
        colRightLimit = Math.min(colRightLimit, other.box[0] - 6);
        hasSideSibling = true;
      } else if (box[0] >= other.box[2] + 4) {
        hasSideSibling = true;
      }
    }

    const allLinesShortOfRight =
      vls.length >= 2 &&
      vls.slice(0, -1).every((v) => v.tight[2] < colRightLimit - 14);
    const candidateRightX = trailing
      ? round2(Math.max(box[2], trailing.right))
      : allLinesShortOfRight
        ? maxLineRight
        : round2(Math.max(maxLineRight, colRightLimit));

    // Alignment (spec 9.10 v2):
    // - Justify: majority of non-last lines flush right AND continuation lines
    //   align at the same left edge (first-line indent does not change this).
    // - Right: lines flush right AND left edges ragged (not a uniform
    //   continuation left edge / first-line indent).
    // - Center: both left and right edges ragged/indented AND line midpoints
    //   aligned along the column center.
    // - Left: otherwise.
    const rightTol = Math.max(8, fontSize * 1.0);
    const nonLast = vls.length >= 2 ? vls.slice(0, -1) : [];
    const contLines = vls.length >= 2 ? vls.slice(1) : [];
    const contLeftMin = contLines.length
      ? Math.min(...contLines.map((v) => v.tight[0]))
      : firstX;
    const contLeftMax = contLines.length
      ? Math.max(...contLines.map((v) => v.tight[0]))
      : firstX;
    const contLeftAligned =
      contLines.length > 0 && contLeftMax - contLeftMin <= 4;
    const nonLastFlushRightCount = nonLast.filter(
      (v) => candidateRightX - v.tight[2] <= rightTol,
    ).length;
    const majorityNonLastFlushRight =
      nonLast.length > 0 && nonLastFlushRightCount * 2 >= nonLast.length;
    const isJustified =
      !trailing &&
      leaf.type !== "title" &&
      vls.length >= 2 &&
      contLeftAligned &&
      majorityNonLastFlushRight;

    const isCentered =
      !trailing &&
      !isJustified &&
      !hasSideSibling &&
      vls.every(
        (v) =>
          Math.abs((v.tight[0] + v.tight[2]) / 2 - colCenter) <= 8 &&
          v.tight[2] - v.tight[0] < colWidth * 0.85,
      ) &&
      vls.some((v) => v.tight[0] > cb.left + 12) &&
      vls.some((v) => cb.right - v.tight[2] > 12);

    const allFlushRight = vls.every(
      (v) => Math.abs(v.tight[2] - cb.right) <= 4,
    );
    const raggedLeft =
      vls.length >= 2
        ? // Multi-line right-aligned must have ragged continuation left edges
          // (or every line deeply shifted right with distinct left starts),
          // never a normal first-line-indented paragraph.
          !contLeftAligned ||
          (box[0] > cb.left + colWidth * 0.25 &&
            Math.max(...vls.map((v) => v.tight[0])) -
              Math.min(...vls.map((v) => v.tight[0])) >
              6)
        : vls[0]!.tight[2] - vls[0]!.tight[0] < colWidth * 0.72 &&
          vls[0]!.tight[0] > cb.left + colWidth * 0.22;

    const isRightAligned =
      !trailing &&
      !isJustified &&
      !isCentered &&
      !hasSideSibling &&
      allFlushRight &&
      raggedLeft;

    const rightX = isCentered ? round2(cb.right) : candidateRightX;
    if (isCentered) {
      firstX = round2(cb.left);
      hangX = round2(cb.left);
    }

    let align: TranslatedPageAlign;
    if (isCentered) align = "center";
    else if (isRightAligned) align = "right";
    else if (isJustified) align = "justify";
    else align = "left";

    const colorRuns = extractColorRuns(vls, color);
    const extractedMarker = extractHangingMarker(firstVl, firstX, hangX, color);

    const item: TranslatedPageItem = {
      leaf_id: leaf.leaf_id,
      lines: vls.map((v) => v.tight),
      first_x: firstX,
      hang_x: hangX,
      right_x: rightX,
      align,
      font_size: fontSize,
      bold,
      italic,
      serif,
      color,
      color_runs: colorRuns,
      line_pitch: linePitch,
      trailing,
      continues,
      marker: extractedMarker?.text ?? null,
      marker_color: extractedMarker?.color ?? null,
      marker_ink: null,
      ...(slicedTranslation !== undefined
        ? { translation: slicedTranslation }
        : {}),
    };

    return {
      item,
      box,
      bc,
      colKey,
      inkProbe: extractedMarker?.ink_probe ?? null,
    };
  });

  // Partition placed items by (band, column) and merge adjacent vertically-stacked
  // items with no intervening keep anchors. Horizontally disjoint side-by-side items
  // (e.g. a wrapped table caption beside body text) stay in separate groups.
  const byCol = new Map<string, typeof placedItems>();
  for (const entry of placedItems) {
    const list = byCol.get(entry.colKey);
    if (list) list.push(entry);
    else byCol.set(entry.colKey, [entry]);
  }
  const colOrder = [...byCol.entries()]
    .map(([key, entries]) => ({ key, bc: entries[0]!.bc, entries }))
    .sort((a, b) => a.bc.band - b.bc.band || a.bc.col - b.bc.col);

  interface DraftGroup {
    readonly bc: BandColumn;
    readonly colKey: string;
    readonly entries: (typeof placedItems)[number][];
  }
  const draftGroups: DraftGroup[] = [];

  for (const { key: colKey, bc, entries } of colOrder) {
    const colEntries = [...entries].sort(
      (a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0],
    );

    for (const entry of colEntries) {
      let targetGroup: DraftGroup | null = null;
      // Find the most recent compatible group in this column sitting above `entry`.
      for (let gi = draftGroups.length - 1; gi >= 0; gi--) {
        const cand = draftGroups[gi]!;
        if (cand.colKey !== colKey) continue;
        const prev = cand.entries.at(-1)!;
        // Side-by-side horizontally disjoint items never merge into one flow group.
        const horizDisjoint =
          entry.box[0] >= prev.box[2] + 4 || prev.box[0] >= entry.box[2] + 4;
        const vertOverlapping =
          entry.box[1] < prev.box[3] - 2 && prev.box[1] < entry.box[3] - 2;
        if (horizDisjoint && vertOverlapping) continue;
        // Allow up to 6pt vertical overlap for tall math accents / over-arrows
        // (e.g. `\vec{X}` in Algorithm 1) when stacked below `prev`.
        if (entry.box[1] < prev.box[1] - 2 || entry.box[1] < prev.box[3] - 6)
          continue;
        if (rectOverlapX(prev.box, entry.box) <= 0) continue;

        const bandX0 = Math.min(prev.box[0], entry.box[0]) - 2;
        const bandX1 = Math.max(prev.box[2], entry.box[2]) + 2;
        const gapTop = prev.box[3];
        const gapBot = entry.box[1];

        // Do not merge into a side-by-side group if the widened union box would
        // overlap another sibling group in the same column (e.g. a full-width
        // caption below `(a)`, `(b)`, `(c)` subcaptions).
        const candUnion = unionBoxes([
          ...cand.entries.map((e) => e.box),
          entry.box,
        ]);
        const overlapsSiblingGroup = draftGroups.some((other) => {
          if (other === cand || other.colKey !== colKey) return false;
          const otherBox = unionBoxes(other.entries.map((e) => e.box));
          return (
            rectOverlapX(candUnion, otherBox) > 2 &&
            rectOverlapY(candUnion, otherBox) > 2
          );
        });
        if (overlapsSiblingGroup) continue;

        const blocked = keepAnchors.some((a) => {
          if (a[2] <= bandX0 || a[0] >= bandX1) return false;
          // Anchor intersects the vertical corridor between prev and entry.
          return a[3] > gapTop - 1 && a[1] < gapBot + 1;
        });
        if (!blocked) {
          targetGroup = cand;
        }
        break;
      }

      if (targetGroup) {
        targetGroup.entries.push(entry);
      } else {
        draftGroups.push({ bc, colKey, entries: [entry] });
      }
    }
  }

  // Sort groups in reading order (band top-to-bottom, then column left-to-right).
  draftGroups.sort((a, b) => {
    if (a.bc.band !== b.bc.band) return a.bc.band - b.bc.band;
    const ay0 = a.entries[0]!.box[1];
    const by0 = b.entries[0]!.box[1];
    if (a.bc.col === b.bc.col) return ay0 - by0;
    if (a.bc.col === -1 || b.bc.col === -1) return ay0 - by0;
    return a.bc.col - b.bc.col || ay0 - by0;
  });

  // Compute each group's available box [x0, y0, x1, y1].
  const rawBoxes = draftGroups.map((g) => {
    let gx0 = Infinity;
    let gx1 = -Infinity;
    for (const { item, box } of g.entries) {
      gx0 = Math.min(gx0, box[0], item.first_x, item.hang_x);
      gx1 = Math.max(
        gx1,
        box[2],
        item.right_x,
        item.trailing ? item.trailing.right : -Infinity,
      );
    }
    const gy0 = g.entries[0]!.box[1];
    const lastY1 = g.entries.at(-1)!.box[3];
    const lastPitch = g.entries.at(-1)!.item.line_pitch;
    return {
      gx0: round2(gx0),
      gy0: round2(gy0),
      gx1: round2(gx1),
      lastY1,
      lastPitch,
    };
  });

  const finalBoxes: TranslatedPageBox[] = draftGroups.map((_g, gi) => {
    const rb = rawBoxes[gi]!;
    let nearestBelow = Infinity;

    for (const a of keepAnchors) {
      if (a[2] <= rb.gx0 - 2 || a[0] >= rb.gx1 + 2) continue;
      if (a[1] >= rb.lastY1 - 1 && a[1] < nearestBelow) {
        nearestBelow = a[1];
      }
    }
    for (let oi = 0; oi < rawBoxes.length; oi++) {
      if (oi === gi) continue;
      const other = rawBoxes[oi]!;
      if (other.gx1 <= rb.gx0 - 2 || other.gx0 >= rb.gx1 + 2) continue;
      if (other.gy0 >= rb.lastY1 - 1 && other.gy0 < nearestBelow) {
        nearestBelow = other.gy0;
      }
    }

    const pageBottom = page.bounds[3];
    const gy1 = Number.isFinite(nearestBelow)
      ? round2(Math.min(pageBottom, Math.max(rb.lastY1, nearestBelow)))
      : round2(Math.min(pageBottom, rb.lastY1 + rb.lastPitch));

    return [rb.gx0, rb.gy0, rb.gx1, gy1];
  });

  const markerProbes: MarkerInkProbe[] = [];
  const groups: TranslatedPageGroup[] = draftGroups.map((g, gi) => {
    const box = finalBoxes[gi]!;
    const groupItemLines = g.entries.flatMap((e) => e.item.lines);
    const siblingBoxes = finalBoxes.filter((_b, oi) => oi !== gi);
    const obstacles = collectGroupObstacles(
      box,
      groupItemLines,
      keepAnchors,
      siblingBoxes,
    );
    g.entries.forEach((e, ii) => {
      if (e.inkProbe) {
        markerProbes.push({
          group_index: gi,
          item_index: ii,
          box: e.inkProbe.box,
          body_y: e.inkProbe.body_y,
          max_x: e.inkProbe.max_x,
        });
      }
    });
    return {
      box,
      obstacles,
      items: g.entries.map((e) => e.item),
    };
  });

  return {
    page_index: page.page_index,
    size,
    body_font_size: bodyFontSize,
    groups,
    unplaced,
    redact_rects: redactRects,
    marker_probes: markerProbes,
    matched_leaves: matchedItemsRaw.length,
    total_translated_leaves: translatedLeaves.length,
    ownership_rejected: ownershipRejected,
  };
}
