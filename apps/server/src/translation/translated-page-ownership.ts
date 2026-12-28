import type { TranslatedPageBox } from "@sciretriever/contracts";
import { reviewNormalize, reviewTokens } from "../proofread/page-review.js";
import { median, modeNumber } from "./translated-page-numbers.js";
import type { ExtractedPdfLine } from "./translated-page-mupdf.js";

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

// Legacy publisher math fonts (e.g. Elsevier AdvMath) encode `=` as `¼`
// (U+00BC). Normalize before NFKD tokenization so `¼` does not expand into
// phantom digits `1` and `4` when the leaf itself contains `=`, not `¼`.
const ownNotation = (boxText: string, leafSource: string): string =>
  leafSource.includes("=") && !/¼|1\/4/u.test(leafSource)
    ? boxText.replace(/¼/gu, "=")
    : boxText;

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
  const boxText = ownNotation(textInsideRect(rect, pageLines), leafSource);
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

  const written = writtenOtherwise(boxText, leafSource),
    // A cited reference that the parse left out, or the number of the note.
    mark = (w: string, wi: number): boolean =>
      ownedLater(wi) &&
      (boxText.toLowerCase().includes(`[${w}]`) ||
        (wi === 0 && /^\d{1,2}$/u.test(w))),
    ownedLater = (wi: number): boolean =>
      boxWords.filter((w, k) => k !== wi && wordOwned(w, k)).length >= 4;
  let unknownShort = 0;
  let ownedCount = 0;
  for (let wi = 0; wi < boxWords.length; wi++) {
    const w = boxWords[wi]!;
    if (wordOwned(w, wi) || written(w) || mark(w, wi)) {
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
  if (unknownShort > 0 && ownedCount < 2) return false;
  return true;
}

const folded = (text: string, layer: boolean): string =>
  foldWord(reviewNormalize(text, layer)).replace(/\s+/gu, "");

/** Whether these are a few short lines among a leaf's, not a part of its text. */
export const strayLines = (
  foreign: readonly { readonly non_space_count: number }[],
  all: readonly unknown[],
): boolean =>
  foreign.length * 4 <= all.length &&
  foreign.every((line) => line.non_space_count <= 14);

/** What one character of a line costs against the leaf's text, whose ends are free. */
const OTHER = 1,
  ADDED = 0.9,
  LEFT_OUT = 0.5;

/**
 * Whether a word of this line that the leaf does not have is the leaf's own
 * text written another way: a publisher's math font (`ðkÞ` for `(k)`, `jMi`
 * for `|M>`), a misread letter, a slip the proofreading put right. The line is
 * aligned with the leaf character by character. Such a word stands where the
 * leaf has something else; a word of a table or of the next column stands
 * where the leaf has nothing.
 */
function writtenOtherwise(
  lineText: string,
  leafSource: string,
): (word: string) => boolean {
  let marks: readonly number[] | null = null;
  const line = folded(lineText, true);
  // Too little to say where in the leaf it stands.
  if (line.length < 12) return () => false;
  return (word) => {
    marks ??= alignedMarks(line, folded(leafSource, false));
    if (marks.filter((m) => m === 2).length < line.length * 0.5) return false;
    let at = line.indexOf(word);
    if (at < 0) return false;
    for (; at >= 0; at = line.indexOf(word, at + word.length)) {
      const own = marks.slice(at, at + word.length),
        added = own.filter((m) => m === 0).length,
        same = own.filter((m) => m === 2).length;
      if (added > Math.max(1, Math.floor(word.length * 0.4))) return false;
      if (word.length >= 4 && same < word.length * 0.3) return false;
      if (word.length < 4 && added === word.length) return false;
    }
    return true;
  };
}

/** For each character of `line`: 2 the same in the leaf, 1 another there, 0 nothing there. */
function alignedMarks(line: string, leaf: string): number[] {
  const n = line.length,
    m = leaf.length,
    width = m + 1,
    steps = new Uint8Array((n + 1) * width);
  let above = new Float64Array(width);
  for (let i = 1; i <= n; i++) {
    const row = new Float64Array(width);
    row[0] = i * ADDED;
    for (let k = 1; k <= m; k++) {
      const same = line[i - 1] === leaf[k - 1],
        both = above[k - 1]! + (same ? 0 : OTHER),
        added = above[k]! + ADDED,
        left = row[k - 1]! + LEFT_OUT;
      const best = Math.min(both, added, left);
      row[k] = best;
      steps[i * width + k] =
        best === both ? (same ? 2 : 1) : best === added ? 0 : 3;
    }
    above = row;
  }
  const marks = new Array<number>(n).fill(0);
  let k = above.indexOf(Math.min(...above)),
    i = n;
  while (i > 0 && k > 0) {
    const step = steps[i * width + k]!;
    if (step === 3) k--;
    else {
      marks[--i] = step;
      if (step) k--;
    }
  }
  return marks;
}
