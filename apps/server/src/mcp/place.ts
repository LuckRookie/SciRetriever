import { createHash } from "node:crypto";

/**
 * A place names one stretch of a paper's text, for reading it again, quoting,
 * marking and showing it. It is stateless and holds only which material, the
 * page (from 1, 0 when the material has none), the UTF-8 range and the first
 * digits of that text's SHA-256; the paper itself is a separate argument.
 */
export interface TextPlace {
  /** `text` is the paper's parsed full text; `pdf` a page's own text layer. */
  readonly kind: "text" | "pdf";
  readonly page: number | null;
  /** In the whole parsed text, or in that one PDF page's text. */
  readonly start: number;
  readonly end: number;
  readonly digest: string;
}
const DIGITS = 8;
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex").slice(0, DIGITS);

type Range = Pick<TextPlace, "start" | "end">;
export const placeOf = (
  kind: TextPlace["kind"],
  page: number | null,
  source: Uint8Array,
  range: Range,
): string =>
  placeOfText(
    kind,
    page,
    range,
    digest(source.subarray(range.start, range.end)),
  );
/** The same of a text whose SHA-256 is known. */
export const placeOfText = (
  kind: TextPlace["kind"],
  page: number | null,
  { start, end }: Range,
  sha256: string,
): string =>
  [
    `${kind === "text" ? "t" : "p"}${page ?? 0}`,
    ...[start, end].map((at) => at.toString(36)),
    sha256.slice(0, DIGITS),
  ].join(".");
export function parsePlace(value: string): TextPlace | null {
  const m =
    /^\[?([tp])(\d{1,6})\.([0-9a-z]{1,8})\.([0-9a-z]{1,8})\.([0-9a-f]{8})\]?$/u.exec(
      value.trim(),
    );
  if (!m) return null;
  const page = Number(m[2]),
    start = Number.parseInt(m[3]!, 36),
    end = Number.parseInt(m[4]!, 36);
  if (end <= start || (m[1] === "p" && page < 1)) return null;
  return {
    kind: m[1] === "t" ? "text" : "pdf",
    page: page || null,
    start,
    end,
    digest: m[5]!,
  };
}
/** Whether the source still holds the text the place was given for. */
export function holdsPlace(source: Uint8Array, place: TextPlace): boolean {
  return (
    place.end <= source.byteLength &&
    digest(source.subarray(place.start, place.end)) === place.digest
  );
}
