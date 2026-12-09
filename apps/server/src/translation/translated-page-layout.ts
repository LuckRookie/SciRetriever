import type {
  TranslatedPageAlign,
  TranslatedPageBox,
  TranslatedPageGroup,
  TranslatedPageItem,
  TranslatedPageTrailing,
} from "@sciretriever/contracts";
import { reviewNormalize, reviewTokens } from "../proofread/page-review.js";
import type {
  ExtractedPdfChar,
  ExtractedPdfLine,
  ExtractedPdfPage,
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
  readonly matched_leaves: number;
  readonly total_translated_leaves: number;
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
 * Detect vertical column gutters from raw MuPDF lines on a page.
 * Returns gutter x-intervals `[gx0, gx1]` sorted left-to-right.
 */
function detectColumnGutters(
  lines: readonly ExtractedPdfLine[],
  bounds: TranslatedPageBox,
): readonly (readonly [number, number])[] {
  const [ox, , rx1] = bounds;
  const W = rx1 - ox;
  if (W < 200 || lines.length < 6) return [];

  // Narrow-ish lines that could belong to a single column.
  const narrow = lines.filter(
    (l) =>
      l.non_space_count >= 4 &&
      l.tight[2] - l.tight[0] < W * 0.62 &&
      !isTrailingNumberText(l.text),
  );
  if (narrow.length < 6) return [];

  // Collect horizontal gaps between pairs of narrow lines on the same baseline.
  const binSize = 2;
  const numBins = Math.ceil(W / binSize);
  const gapHits = new Uint32Array(numBins);
  const coverHits = new Uint32Array(numBins);

  for (const l of narrow) {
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
      if (ovY / Math.min(ah, bh) < 0.35) continue;
      const left = a.tight[0] <= b.tight[0] ? a : b;
      const right = left === a ? b : a;
      const gap = right.tight[0] - left.tight[2];
      if (gap < 10) continue;
      // Ignore tiny trailing tokens or very narrow table cells when detecting column gutters.
      if (
        left.tight[2] - left.tight[0] < W * 0.14 ||
        right.tight[2] - right.tight[0] < W * 0.14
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
  const gutters: [number, number][] = [];
  let runStart = -1;
  for (let b = minBin; b <= maxBin; b++) {
    const isGutterBin = gapHits[b]! >= 3 && coverHits[b]! <= 2;
    if (isGutterBin) {
      if (runStart < 0) runStart = b;
    } else if (runStart >= 0) {
      const x0 = ox + runStart * binSize;
      const x1 = ox + b * binSize;
      if (x1 - x0 >= 8) gutters.push([round2(x0), round2(x1)]);
      runStart = -1;
    }
  }
  if (runStart >= 0) {
    const x0 = ox + runStart * binSize;
    const x1 = ox + maxBin * binSize;
    if (x1 - x0 >= 8) gutters.push([round2(x0), round2(x1)]);
  }
  return gutters;
}

function crossesGutter(
  a: TranslatedPageBox,
  b: TranslatedPageBox,
  gutters: readonly (readonly [number, number])[],
): boolean {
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

/**
 * Group MuPDF structured lines into visual lines by vertical overlap while
 * respecting column gutters and keeping subscripts/superscripts attached.
 */
export function buildVisualLines(
  page: ExtractedPdfPage,
  gutters: readonly (readonly [number, number])[],
): readonly VisualLine[] {
  const primary: ExtractedPdfLine[] = [];
  const small: ExtractedPdfLine[] = [];
  const W = page.width;
  const rightMarginX = page.bounds[0] + W * 0.72;

  for (const line of page.lines) {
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

      const isRightAnchor =
        isTrailingNumberText(line.text) && line.tight[0] > rightMarginX;
      const isDotLeader =
        /^[.·\s]+$/u.test(line.text.trim()) && /[.·]/u.test(line.text);

      if (
        !isRightAnchor &&
        !isDotLeader &&
        crossesGutter(cl.tight, line.tight, gutters)
      )
        continue;

      const gapX = Math.max(
        0,
        Math.max(line.tight[0] - cl.tight[2], cl.tight[0] - line.tight[2]),
      );
      const maxGap = Math.max(26, Math.min(line.avg_size, ch) * 2.8);
      if (gapX > maxGap && !isRightAnchor && !isDotLeader) continue;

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
        if (crossesGutter(a.tight, b.tight, gutters)) continue;
        const gapX = Math.max(
          0,
          Math.max(b.tight[0] - a.tight[2], a.tight[0] - b.tight[2]),
        );
        const maxGap = Math.max(26, Math.min(ah, bh) * 2.8);
        if (gapX > maxGap) continue;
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
 * and a candidate span string `haystack`. Requires multi-character anchors on
 * resync so scattered single characters cannot produce false matches.
 */
export function orderedMatchCount(needle: string, haystack: string): number {
  if (!needle.length || !haystack.length) return 0;
  let i = 0;
  let j = 0;
  let matched = 0;
  const maxLook = 48;

  while (i < needle.length && j < haystack.length) {
    if (needle[i] === haystack[j]) {
      matched++;
      i++;
      j++;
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
  return matched;
}

function spanCoverageAndPrecision(
  leafCompact: string,
  leafAlnum: string,
  spanText: string,
): { coverage: number; precision: number; matched: number } {
  const spanCompact = compactNormalizedText(spanText, true, true);
  if (!leafCompact.length || !spanCompact.length) {
    return { coverage: 0, precision: 0, matched: 0 };
  }
  const mCompact = orderedMatchCount(leafCompact, spanCompact);
  const covCompact = mCompact / leafCompact.length;
  const precCompact = mCompact / spanCompact.length;

  if (!leafAlnum.length) {
    return { coverage: covCompact, precision: precCompact, matched: mCompact };
  }
  const spanAlnum = compactAlnumText(spanText, true);
  if (!spanAlnum.length) {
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

function columnIndexOfBox(
  box: TranslatedPageBox,
  gutters: readonly (readonly [number, number])[],
): number {
  if (!gutters.length) return 0;
  for (let i = 0; i < gutters.length; i++) {
    const [gx0, gx1] = gutters[i]!;
    const mid = (gx0 + gx1) / 2;
    if (box[0] < mid - 12 && box[2] > mid + 12) return -1; // Spans across gutter
  }
  const cx = (box[0] + box[2]) / 2;
  let col = 0;
  for (const [gx0, gx1] of gutters) {
    if (cx > (gx0 + gx1) / 2) col++;
  }
  return col;
}

function sortLinesReadingOrder(
  lines: readonly VisualLine[],
  gutters: readonly (readonly [number, number])[],
): VisualLine[] {
  return [...lines].sort((a, b) => {
    const ca = columnIndexOfBox(a.tight, gutters);
    const cb = columnIndexOfBox(b.tight, gutters);
    if (ca === -1 || cb === -1 || ca === cb) {
      return a.tight[1] - b.tight[1] || a.tight[0] - b.tight[0];
    }
    return ca - cb || a.tight[1] - b.tight[1];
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

function detectSingleLineHangX(vl: VisualLine, type: string): number {
  const firstX = vl.tight[0];
  const trimText = vl.text.trim();
  const bulletMatch =
    /^([•·▪▫◦\-–—*]|\([a-z0-9]{1,3}\)|[a-z0-9]{1,3}[.)]|[A-Z](?:\.\d+)*)\s+/u.exec(
      trimText,
    );
  if (type !== "list" && !bulletMatch) return firstX;
  const markerLen = bulletMatch ? [...bulletMatch[1]!].length : 1;
  const sorted = [...vl.chars].sort((a, b) => a.box[0] - b.box[0]);
  let nonSpaceSeen = 0;
  let pastMarker = false;
  let prevX1 = firstX;
  for (const ch of sorted) {
    if (ch.c.trim().length > 0) {
      if (pastMarker || (nonSpaceSeen >= markerLen && ch.box[0] - prevX1 > 2)) {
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
      matched_leaves: 0,
      total_translated_leaves: translatedLeaves.length,
    };
  }

  const gutters = detectColumnGutters(page.lines, page.bounds);
  const vlines = buildVisualLines(page, gutters);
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

  for (const leaf of translatedLeaves) {
    const leafCompact = compactNormalizedText(leaf.source, false);
    const leafAlnum = compactAlnumText(leaf.source, false);
    if (!leafCompact.length) {
      unplaced.push(leaf.leaf_id);
      continue;
    }

    const regionKey = leaf.region ? leaf.region.join(",") : null;
    const regionPt = leaf.region
      ? regionToPdfBox(leaf.region, page.bounds)
      : null;
    const minCursorY = regionKey
      ? (sharedRegionCursorY.get(regionKey) ?? -Infinity)
      : -Infinity;

    const expanded: TranslatedPageBox | null = regionPt
      ? [
          regionPt[0] - padX,
          regionPt[1] - padY,
          regionPt[2] + padX,
          regionPt[3] + padY,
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
      gutters,
    );

    if (!candidates.length) {
      unplaced.push(leaf.leaf_id);
      continue;
    }

    // Precompute compact length of each candidate line for fast pruning.
    const candCompact = candidates.map((vl) =>
      compactNormalizedText(vl.text, true, true),
    );
    const candAlnum = candidates.map((vl) => compactAlnumText(vl.text, true));

    let bestSpan: {
      start: number;
      end: number;
      coverage: number;
      precision: number;
      score: number;
    } | null = null;

    const maxSpanCompactLen = Math.max(
      leafCompact.length * 1.65 + 40,
      leafAlnum.length * 1.65 + 40,
    );

    for (let start = 0; start < candidates.length; start++) {
      const firstC = candCompact[start]!;
      const firstA = candAlnum[start]!;
      // Quick filter: first line must share at least a small anchor with the start of the leaf
      // (unless the line is tiny, like a single bullet/symbol).
      if (firstA.length >= 3 && leafAlnum.length >= 3) {
        const probe = firstA.slice(0, Math.min(4, firstA.length));
        const headWindow = leafAlnum.slice(
          0,
          Math.max(32, Math.floor(leafAlnum.length * 0.45)),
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

      let cumCompactLen = 0;
      let joined = "";
      let prevMatchCount = 0;

      for (let end = start; end < candidates.length; end++) {
        if (end > start) {
          const prevVl = candidates[end - 1]!;
          const currVl = candidates[end]!;
          const sameCol =
            columnIndexOfBox(prevVl.tight, gutters) ===
            columnIndexOfBox(currVl.tight, gutters);
          const gapY = currVl.tight[1] - prevVl.tight[3];
          if (
            sameCol &&
            (gapY < -Math.max(10, prevVl.font_size) ||
              gapY > Math.max(54, prevVl.font_size * 4.8))
          )
            break;
        }

        joined =
          end === start
            ? candidates[end]!.text
            : `${joined}\n${candidates[end]!.text}`;
        cumCompactLen +=
          firstC.length && end === start
            ? firstC.length
            : candCompact[end]!.length;

        const { coverage, precision, matched } = spanCoverageAndPrecision(
          leafCompact,
          leafAlnum,
          joined,
        );

        // Trim check: extending with a line that adds zero matched characters
        // never makes a better ending boundary (prevents dragging in equations).
        const addedMatched = matched - prevMatchCount;
        prevMatchCount = matched;

        const minPrecision = leafCompact.length <= 12 ? 0.6 : 0.55;
        if (
          coverage >= MATCH_COVERAGE_THRESHOLD &&
          precision >= minPrecision &&
          (end === start || addedMatched > 0)
        ) {
          // Verify first line is genuinely needed when span has >= 2 lines.
          let firstNeeded = true;
          if (end > start) {
            const withoutFirst = candidates
              .slice(start + 1, end + 1)
              .map((v) => v.text)
              .join("\n");
            const sub = spanCoverageAndPrecision(
              leafCompact,
              leafAlnum,
              withoutFirst,
            );
            if (sub.matched >= matched && sub.precision >= precision) {
              firstNeeded = false;
            }
          }

          if (firstNeeded) {
            const f1 = (2 * coverage * precision) / (coverage + precision);
            // Slight preference for spans inside the unpadded region and earlier sequential order.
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

        if (cumCompactLen > maxSpanCompactLen) break;
      }
    }

    if (!bestSpan) {
      unplaced.push(leaf.leaf_id);
      continue;
    }

    const chosen = candidates.slice(bestSpan.start, bestSpan.end + 1);
    for (const vl of chosen) usedVlines.add(vl.idx);
    if (regionKey) {
      const lastBottom = Math.max(...chosen.map((v) => v.tight[3]));
      sharedRegionCursorY.set(regionKey, lastBottom - 1);
    }
    matchedItemsRaw.push({ leaf, vls: chosen });
  }

  // Collect all KEEP char boxes (every visual line not owned by any placed leaf).
  const keepCharBoxes: TranslatedPageBox[] = [];
  for (const vl of vlines) {
    if (usedVlines.has(vl.idx)) continue;
    for (const ch of vl.chars) {
      if (ch.c.trim().length > 0) keepCharBoxes.push(ch.box);
    }
  }

  // Build safe redaction rects (each matched visual line inset by 0.25pt from KEEP chars).
  const redactRects: TranslatedPageBox[] = [];
  for (const { vls } of matchedItemsRaw) {
    for (const vl of vls) {
      for (const rect of buildLineRedactRects(vl, keepCharBoxes)) {
        redactRects.push(rect);
      }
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

  // Assign each matched item to its column and compute column horizontal bounds.
  const enriched = matchedItemsRaw.map(({ leaf, vls }) => {
    const box = unionBoxes(vls.map((v) => v.tight));
    const col = columnIndexOfBox(box, gutters);
    return { leaf, vls, box, col };
  });

  const colBounds = new Map<number, { left: number; right: number }>();
  for (const entry of enriched) {
    const prev = colBounds.get(entry.col);
    const itemRight = Math.max(
      entry.box[2],
      ...entry.vls.map((v) => v.trailing?.right ?? v.tight[2]),
    );
    if (!prev) {
      colBounds.set(entry.col, { left: entry.box[0], right: itemRight });
    } else {
      prev.left = Math.min(prev.left, entry.box[0]);
      prev.right = Math.max(prev.right, itemRight);
    }
  }

  // Build TranslatedPageItem for each matched leaf.
  const placedItems = enriched.map(({ leaf, vls, box, col }) => {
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

    const cb = colBounds.get(col) ?? { left: box[0], right: box[2] };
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

    // Detect alignment.
    const isCentered =
      !trailing &&
      vls.every(
        (v) =>
          Math.abs((v.tight[0] + v.tight[2]) / 2 - colCenter) <= 8 &&
          v.tight[2] - v.tight[0] < colWidth * 0.8,
      ) &&
      box[0] > cb.left + 12;

    const isRightAligned =
      !trailing &&
      !isCentered &&
      vls.every((v) => Math.abs(v.tight[2] - cb.right) <= 4) &&
      box[0] > cb.left + colWidth * 0.18;

    const allLinesShortOfRight =
      vls.length >= 2 &&
      vls.slice(0, -1).every((v) => v.tight[2] < cb.right - 14);
    const rightX = trailing
      ? round2(Math.max(box[2], trailing.right))
      : isCentered
        ? round2(cb.right)
        : allLinesShortOfRight
          ? maxLineRight
          : round2(Math.max(maxLineRight, cb.right));

    if (isCentered) {
      firstX = round2(cb.left);
      hangX = round2(cb.left);
    }

    const nonLastReachRight =
      vls.length >= 2 &&
      vls
        .slice(0, -1)
        .every((v) => rightX - v.tight[2] <= Math.max(12, fontSize * 1.4));

    let align: TranslatedPageAlign;
    if (isCentered) align = "center";
    else if (isRightAligned) align = "right";
    else if (leaf.type !== "title" && !trailing && nonLastReachRight)
      align = "justify";
    else align = "left";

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
      color,
      line_pitch: linePitch,
      trailing,
    };

    return { item, box, col };
  });

  // Collect all KEEP anchors (untranslated lines, horizontal rules, images, kept figure/table boxes).
  const keepAnchors: TranslatedPageBox[] = [];
  for (const vl of vlines) {
    if (!usedVlines.has(vl.idx)) keepAnchors.push(vl.tight);
  }
  for (const rule of page.rules) keepAnchors.push(rule);
  for (const img of page.images) keepAnchors.push(img);
  for (const kb of keptBlocks) {
    if (kb.region && (kb.type === "image" || kb.type === "table")) {
      keepAnchors.push(regionToPdfBox(kb.region, page.bounds));
    }
  }

  // Partition placed items by column and merge adjacent items with no intervening keep anchors.
  const byCol = new Map<number, typeof placedItems>();
  for (const entry of placedItems) {
    const list = byCol.get(entry.col);
    if (list) list.push(entry);
    else byCol.set(entry.col, [entry]);
  }
  const colOrder = [...byCol.keys()].sort((a, b) => a - b);

  interface DraftGroup {
    readonly col: number;
    readonly entries: (typeof placedItems)[number][];
  }
  const draftGroups: DraftGroup[] = [];

  for (const col of colOrder) {
    const colEntries = byCol
      .get(col)!
      .sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);

    for (const entry of colEntries) {
      const prevGroup = draftGroups.at(-1);
      let canMerge = false;
      if (prevGroup && prevGroup.col === col) {
        const prev = prevGroup.entries.at(-1)!;
        const bandX0 = Math.min(prev.box[0], entry.box[0]) - 2;
        const bandX1 = Math.max(prev.box[2], entry.box[2]) + 2;
        const gapTop = prev.box[3];
        const gapBot = entry.box[1];

        const blocked = keepAnchors.some((a) => {
          if (a[2] <= bandX0 || a[0] >= bandX1) return false;
          // Anchor intersects the vertical corridor between prev and entry.
          return a[3] > gapTop - 1 && a[1] < gapBot + 1;
        });
        if (!blocked) canMerge = true;
      }

      if (canMerge) {
        prevGroup!.entries.push(entry);
      } else {
        draftGroups.push({ col, entries: [entry] });
      }
    }
  }

  // Sort groups in reading order (full-width top bands first by y, then columns).
  draftGroups.sort((a, b) => {
    const ay0 = a.entries[0]!.box[1];
    const by0 = b.entries[0]!.box[1];
    if (a.col === b.col) return ay0 - by0;
    if (a.col === -1 || b.col === -1) return ay0 - by0;
    return a.col - b.col || ay0 - by0;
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

  const groups: TranslatedPageGroup[] = draftGroups.map((g, gi) => {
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

    return {
      box: [rb.gx0, rb.gy0, rb.gx1, gy1],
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
    matched_leaves: matchedItemsRaw.length,
    total_translated_leaves: translatedLeaves.length,
  };
}
