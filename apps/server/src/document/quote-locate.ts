import type {
  DocumentLocateClosest,
  DocumentLocateMatch,
  DocumentLocateRequest,
  DocumentLocateResult,
  DocumentReadingRef,
  TextLevel,
} from "@sciretriever/contracts";
import type { VerifiedDocumentStructure } from "./verification-cache.js";

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

const CONTEXT_CHARS = 80;
const DISAMBIGUATE_WINDOW_CHARS = 240;
const SENTENCE_MAX_EXTEND = 400;
const MAX_RETURNED_MATCHES = 20;
const CLOSEST_MAX_CHARS = 240;

interface RawSpan {
  readonly startChar: number;
  readonly endChar: number;
  readonly exact: boolean;
}

function buildCharToByteTable(text: string): Int32Array {
  const table = new Int32Array(text.length + 1);
  let byteOffset = 0;
  for (let i = 0; i < text.length; i++) {
    table[i] = byteOffset;
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      byteOffset += 1;
    } else if (code <= 0x7ff) {
      byteOffset += 2;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < text.length &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff
    ) {
      byteOffset += 4;
      i += 1;
      table[i] = byteOffset - 4;
    } else {
      byteOffset += 3;
    }
  }
  table[text.length] = byteOffset;
  return table;
}

function normalizeWs(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function collapseWithCharMap(text: string): {
  readonly collapsed: string;
  readonly startMap: number[];
  readonly endMap: number[];
} {
  let collapsed = "";
  const startMap: number[] = [];
  const endMap: number[] = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/u.test(text[i]!)) {
      const wsStart = i;
      while (i < text.length && /\s/u.test(text[i]!)) i++;
      if (collapsed.length > 0 && collapsed[collapsed.length - 1] !== " ") {
        collapsed += " ";
        startMap.push(wsStart);
        endMap.push(i);
      }
    } else {
      collapsed += text[i]!;
      startMap.push(i);
      endMap.push(i + 1);
      i++;
    }
  }
  if (collapsed.endsWith(" ")) {
    collapsed = collapsed.slice(0, -1);
    startMap.pop();
    endMap.pop();
  }
  return { collapsed, startMap, endMap };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sliceCodePointsBefore(
  text: string,
  endIndex: number,
  maxCodePoints: number,
): string {
  let i = endIndex;
  let count = 0;
  while (i > 0 && count < maxCodePoints) {
    i -= 1;
    if (
      i > 0 &&
      isLowSurrogate(text.charCodeAt(i)) &&
      isHighSurrogate(text.charCodeAt(i - 1))
    )
      i -= 1;
    count += 1;
  }
  return text.slice(i, endIndex);
}

function sliceCodePointsAfter(
  text: string,
  startIndex: number,
  maxCodePoints: number,
): string {
  let i = startIndex;
  let count = 0;
  while (i < text.length && count < maxCodePoints) {
    if (
      i + 1 < text.length &&
      isHighSurrogate(text.charCodeAt(i)) &&
      isLowSurrogate(text.charCodeAt(i + 1))
    )
      i += 2;
    else i += 1;
    count += 1;
  }
  return text.slice(startIndex, i);
}

function findSpans(text: string, quote: string): RawSpan[] {
  const exactHits: RawSpan[] = [];
  let pos = 0;
  while (pos <= text.length - quote.length) {
    const found = text.indexOf(quote, pos);
    if (found < 0) break;
    exactHits.push({
      startChar: found,
      endChar: found + quote.length,
      exact: true,
    });
    pos = found + 1;
  }

  const normQuote = normalizeWs(quote);
  if (!normQuote) return exactHits;
  const { collapsed, startMap, endMap } = collapseWithCharMap(text);
  const combined: RawSpan[] = [...exactHits];
  let cPos = 0;
  while (cPos <= collapsed.length - normQuote.length) {
    const found = collapsed.indexOf(normQuote, cPos);
    if (found < 0) break;
    const origStart = startMap[found]!;
    const origEnd = endMap[found + normQuote.length - 1]!;
    const coveredByExact = exactHits.some(
      (hit) => hit.startChar <= origStart && origEnd <= hit.endChar,
    );
    if (!coveredByExact)
      combined.push({ startChar: origStart, endChar: origEnd, exact: false });
    cPos = found + 1;
  }
  combined.sort((a, b) => a.startChar - b.startChar || a.endChar - b.endChar);
  return combined;
}

function filterByContext(
  text: string,
  spans: readonly RawSpan[],
  prefix: string,
  suffix: string,
): readonly RawSpan[] {
  const normPrefix = normalizeWs(prefix);
  const normSuffix = normalizeWs(suffix);
  if (spans.length <= 1 || (!normPrefix && !normSuffix)) return spans;

  const matchStrict = (span: RawSpan): boolean => {
    const before = normalizeWs(
      text.slice(
        Math.max(0, span.startChar - DISAMBIGUATE_WINDOW_CHARS),
        span.startChar,
      ),
    );
    const after = normalizeWs(
      text.slice(
        span.endChar,
        Math.min(text.length, span.endChar + DISAMBIGUATE_WINDOW_CHARS),
      ),
    );
    if (normPrefix && !before.endsWith(normPrefix)) return false;
    if (normSuffix && !after.startsWith(normSuffix)) return false;
    return true;
  };
  const strict = spans.filter(matchStrict);
  if (strict.length > 0) return strict;

  const matchNear = (span: RawSpan): boolean => {
    const beforeLen = Math.max(normPrefix.length * 2, 120);
    const afterLen = Math.max(normSuffix.length * 2, 120);
    const before = normalizeWs(
      text.slice(Math.max(0, span.startChar - beforeLen), span.startChar),
    );
    const after = normalizeWs(
      text.slice(span.endChar, Math.min(text.length, span.endChar + afterLen)),
    );
    if (normPrefix && !before.includes(normPrefix)) return false;
    if (normSuffix && !after.includes(normSuffix)) return false;
    return true;
  };
  const near = spans.filter(matchNear);
  return near.length > 0 ? near : spans;
}

function extractSentence(
  text: string,
  startChar: number,
  endChar: number,
): string {
  const minStart = Math.max(0, startChar - SENTENCE_MAX_EXTEND);
  const maxEnd = Math.min(text.length, endChar + SENTENCE_MAX_EXTEND);
  let left = startChar;
  while (left > minStart) {
    const ch = text[left - 1]!;
    if (ch === "\n") break;
    if (ch === "。" || ch === "！" || ch === "？" || ch === "；") break;
    if (
      (ch === "." || ch === "!" || ch === "?" || ch === ";") &&
      left < text.length &&
      /\s/u.test(text[left]!)
    )
      break;
    left--;
  }
  let right = endChar;
  while (right < maxEnd) {
    const ch = text[right]!;
    if (ch === "\n") break;
    if (ch === "。" || ch === "！" || ch === "？" || ch === "；") {
      right++;
      break;
    }
    if (
      (ch === "." || ch === "!" || ch === "?" || ch === ";") &&
      (right + 1 >= text.length || /\s/u.test(text[right + 1]!))
    ) {
      right++;
      break;
    }
    right++;
  }
  return text.slice(left, right).trim();
}

function ngrams(value: string): Map<string, number> {
  const norm = normalizeWs(value).toLocaleLowerCase();
  const size = norm.length >= 3 ? 3 : norm.length >= 2 ? 2 : 1;
  const counts = new Map<string, number>();
  for (let i = 0; i <= norm.length - size; i++) {
    const gram = norm.slice(i, i + size);
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

function diceSimilarity(
  a: Map<string, number>,
  aTotal: number,
  b: Map<string, number>,
  bTotal: number,
): number {
  if (aTotal === 0 || bTotal === 0) return 0;
  let overlap = 0;
  for (const [gram, count] of a) {
    const other = b.get(gram);
    if (other !== undefined) overlap += Math.min(count, other);
  }
  return (2 * overlap) / (aTotal + bTotal);
}

function gramTotal(map: Map<string, number>): number {
  let sum = 0;
  for (const count of map.values()) sum += count;
  return sum;
}

function findClosestSnippet(
  text: string,
  charToByte: Int32Array,
  quote: string,
): DocumentLocateClosest | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const targetGrams = ngrams(quote);
  const targetTotal = gramTotal(targetGrams);
  if (targetTotal === 0) return null;

  const targetLen = Math.min(
    CLOSEST_MAX_CHARS,
    Math.max(quote.trim().length, 24),
  );
  const step = Math.max(16, Math.floor(targetLen / 3));
  const candidates: {
    start: number;
    end: number;
    lineStart: number;
    lineEnd: number;
    score: number;
  }[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const nextBreak = text.indexOf("\n", cursor);
    const lineEnd = nextBreak < 0 ? text.length : nextBreak;
    const rawLine = text.slice(cursor, lineEnd);
    const trimmedLine = rawLine.trim();
    if (trimmedLine.length > 0) {
      const lead = rawLine.indexOf(trimmedLine[0]!);
      const lineStart = cursor + lead;
      const cleanEnd = lineStart + trimmedLine.length;
      if (trimmedLine.length <= targetLen * 2) {
        const g = ngrams(trimmedLine);
        const score = diceSimilarity(targetGrams, targetTotal, g, gramTotal(g));
        if (score > 0)
          candidates.push({
            start: lineStart,
            end: cleanEnd,
            lineStart,
            lineEnd: cleanEnd,
            score,
          });
      } else {
        for (let pos = lineStart; pos < cleanEnd; pos += step) {
          const end = Math.min(cleanEnd, pos + targetLen);
          const win = text.slice(pos, end);
          const g = ngrams(win);
          const score = diceSimilarity(
            targetGrams,
            targetTotal,
            g,
            gramTotal(g),
          );
          if (score > 0)
            candidates.push({
              start: pos,
              end,
              lineStart,
              lineEnd: cleanEnd,
              score,
            });
          if (end >= cleanEnd) break;
        }
      }
    }
    if (nextBreak < 0) break;
    cursor = nextBreak + 1;
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score || a.start - b.start);
  let best = candidates[0]!;
  if (best.lineEnd - best.lineStart > targetLen * 2) {
    const from = Math.max(best.lineStart, best.start - step);
    const to = Math.min(best.lineEnd - 1, best.start + step);
    const winLen = Math.min(
      CLOSEST_MAX_CHARS,
      Math.max(quote.trim().length, 16),
    );
    for (let pos = from; pos <= to; pos++) {
      const end = Math.min(best.lineEnd, pos + winLen);
      const g = ngrams(text.slice(pos, end));
      const score = diceSimilarity(targetGrams, targetTotal, g, gramTotal(g));
      if (score > best.score) best = { ...best, start: pos, end, score };
    }
  }
  let start = best.start;
  let end = best.end;
  if (end - start > CLOSEST_MAX_CHARS) end = start + CLOSEST_MAX_CHARS;
  if (
    start > 0 &&
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
  )
    start -= 1;
  if (
    end < text.length &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  )
    end += 1;
  while (start < end && /\s/u.test(text[start]!)) start++;
  while (end > start && /\s/u.test(text[end - 1]!)) end--;
  return {
    start_utf8: charToByte[start]!,
    end_utf8: charToByte[end]!,
    snippet: text.slice(start, end),
    similarity: Math.round(best.score * 1000) / 1000,
  };
}

/** Verify that `[start_utf8, end_utf8)` decodes to `expectedText` in `bytes`. */
function assertQuoteMatchesUtf8Slice(
  bytes: Uint8Array,
  startUtf8: number,
  endUtf8: number,
  expectedText: string,
): void {
  if (
    startUtf8 < 0 ||
    endUtf8 <= startUtf8 ||
    endUtf8 > bytes.length ||
    encoder.encode(expectedText).length !== endUtf8 - startUtf8 ||
    decoder.decode(bytes.subarray(startUtf8, endUtf8)) !== expectedText
  )
    throw new Error("located quote does not match utf8 byte range");
}

export function locateDocumentQuote(
  document: DocumentReadingRef,
  textLevel: TextLevel,
  bytes: Uint8Array,
  structure: VerifiedDocumentStructure,
  request: DocumentLocateRequest,
): DocumentLocateResult {
  const text = decoder.decode(bytes);
  const charToByte = buildCharToByteTable(text);
  const allSpans = findSpans(text, request.quote);
  const filtered = filterByContext(
    text,
    allSpans,
    request.prefix,
    request.suffix,
  );
  const sectionTitles = new Map(
    structure.sections.map((section) => [
      section.section_id,
      section.title ?? null,
    ]),
  );

  const matches: DocumentLocateMatch[] = filtered
    .slice(0, MAX_RETURNED_MATCHES)
    .map((span) => {
      const startUtf8 = charToByte[span.startChar]!;
      const endUtf8 = charToByte[span.endChar]!;
      const matchedText = text.slice(span.startChar, span.endChar);
      assertQuoteMatchesUtf8Slice(bytes, startUtf8, endUtf8, matchedText);
      const overlapping = structure.segments.filter(
        (seg) => seg.start_utf8 < endUtf8 && seg.end_utf8 > startUtf8,
      );
      const sectionId = overlapping[0]?.section_id ?? null;
      return {
        start_utf8: startUtf8,
        end_utf8: endUtf8,
        matched_text: matchedText,
        exact: span.exact,
        prefix_context: sliceCodePointsBefore(
          text,
          span.startChar,
          CONTEXT_CHARS,
        ),
        suffix_context: sliceCodePointsAfter(text, span.endChar, CONTEXT_CHARS),
        sentence: extractSentence(text, span.startChar, span.endChar),
        segment_ids: overlapping.map((seg) => seg.segment_id),
        section_title:
          sectionId === null ? null : (sectionTitles.get(sectionId) ?? null),
        document: {
          document_version_id: document.document_version_id,
          start_utf8: startUtf8,
          end_utf8: endUtf8,
        },
      };
    });

  const truncated = filtered.length > MAX_RETURNED_MATCHES;
  return {
    document,
    document_version_id: document.document_version_id,
    text_level: textLevel,
    matches,
    total_matches: filtered.length,
    ambiguous: filtered.length > 1,
    ...(truncated ? { truncated: true } : {}),
    closest:
      filtered.length === 0
        ? findClosestSnippet(text, charToByte, request.quote)
        : null,
  };
}
