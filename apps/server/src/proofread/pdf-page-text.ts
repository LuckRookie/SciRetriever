import type { PdfTextPage } from "./pdf-text.js";

/** One stretch of a source text in UTF-8 bytes, with its page from 1. */
export interface TextUnit {
  readonly page: number | null;
  readonly start: number;
  readonly end: number;
}
const JOIN_BYTES = 400;
const SPLIT_BYTES = 2_400;
const decoder = new TextDecoder();
export const textOf = (
  source: Uint8Array,
  unit: { readonly start: number; readonly end: number },
) => decoder.decode(source.subarray(unit.start, unit.end));

/** The end of a piece of at most `limit` bytes: a line, a word or a character. */
export function cutEnd(
  source: Uint8Array,
  start: number,
  end: number,
  limit: number,
): number {
  if (end - start <= limit) return end;
  const least = start + Math.floor(limit / 2);
  for (const mark of [0x0a, 0x20])
    for (let at = start + limit; at > least; at--)
      if (source[at - 1] === mark) return at;
  let at = start + limit;
  while (at > start + 1 && (source[at]! & 0xc0) === 0x80) at--;
  return at;
}
/** Passages of a size worth a place: short neighbours joined, long ones cut. */
export function joinUnits(
  source: Uint8Array,
  units: readonly TextUnit[],
): readonly TextUnit[] {
  const joined: { page: number | null; start: number; end: number }[] = [];
  for (const unit of units) {
    const last = joined.at(-1);
    if (
      last &&
      last.page === unit.page &&
      last.end - last.start < JOIN_BYTES &&
      !textOf(source, { start: last.end, end: unit.start }).trim()
    )
      last.end = unit.end;
    else joined.push({ ...unit });
  }
  return joined.flatMap(({ page, start, end }) => {
    const pieces: TextUnit[] = [];
    for (let at = start; at < end; ) {
      const stop = cutEnd(source, at, end, SPLIT_BYTES);
      pieces.push({ page, start: at, end: stop });
      at = stop;
    }
    return pieces;
  });
}

/** One PDF page as a source text of its own, so that a place needs only it. */
export function pdfPageText(page: PdfTextPage): {
  readonly source: Uint8Array;
  readonly units: readonly TextUnit[];
  /** False for a scan, and for a font whose characters have no names. */
  readonly readable: boolean;
} {
  let text = "",
    short = false;
  const units: TextUnit[] = [];
  for (const raw of page.blocks) {
    const block = raw
      // A soft hyphen only ever marks a word broken over two lines.
      .replace(/\u00AD[ \t]*\n/gu, "")
      .replace(/[^\P{Cc}\n\t]|\u00AD/gu, "")
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
      .trim();
    if (!block) continue;
    // Axis labels and the like come as many tiny blocks; keep them on a line.
    const tiny = block.length < 30 && !block.includes("\n");
    if (text) text += tiny && short ? "  " : "\n";
    short = tiny;
    const start = Buffer.byteLength(text);
    text += block;
    units.push({ page: page.page, start, end: Buffer.byteLength(text) });
  }
  const letters = text.replace(/\s/gu, ""),
    unnamed = letters.split("\uFFFD").length - 1;
  return {
    source: Buffer.from(text),
    units,
    readable: letters.length * 0.7 > unnamed,
  };
}
