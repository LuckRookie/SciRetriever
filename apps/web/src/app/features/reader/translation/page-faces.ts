/**
 * Loads the faces most formulas are set in (KaTeX's main, math italic and AMS
 * symbol faces) ahead of a translated page, so its first page does not wait on
 * them (`facesFor`), and the Song face, which most papers are set in; the
 * Hei face is loaded with the first page set in it.
 */
export function warmPageFaces() {
  const fonts = typeof document === "undefined" ? undefined : document.fonts;
  if (!fonts) return;
  for (const font of [
    "16px KaTeX_Main",
    "italic 16px KaTeX_Math",
    "16px KaTeX_AMS",
    '16px "Noto Serif SC Whole"',
    '700 16px "Noto Serif SC Whole"',
  ])
    void fonts.load(font, "x").catch(() => undefined);
}
/** A web face and the letters it covers (its unicode-range, parsed). */
interface Face {
  readonly face: FontFace;
  readonly ranges: readonly (readonly [number, number])[];
}
/** The document's web faces by family, read again when faces are added. */
let faceBook: { size: number; byFamily: Map<string, Face[]> } | null = null;
const familyKey = (name: string) =>
  name
    .trim()
    .replace(/^["']|["']$/gu, "")
    .toLowerCase();
/** A unicode-range descriptor as ranges of code points. */
function rangesOf(descriptor: string): [number, number][] {
  return descriptor.split(",").flatMap((part): [number, number][] => {
    const m = /u\+([0-9a-f?]+)(?:-([0-9a-f]+))?/iu.exec(part.trim());
    if (!m) return [];
    const [, from, to] = m as unknown as [string, string, string | undefined];
    if (from.includes("?"))
      return [
        [
          parseInt(from.replace(/\?/gu, "0"), 16),
          parseInt(from.replace(/\?/gu, "f"), 16),
        ],
      ];
    const a = parseInt(from, 16);
    return [[a, to ? parseInt(to, 16) : a]];
  });
}
function webFaces(fonts: FontFaceSet): Map<string, Face[]> {
  if (faceBook?.size === fonts.size) return faceBook.byFamily;
  const byFamily = new Map<string, Face[]>();
  fonts.forEach((face) => {
    const key = familyKey(face.family);
    const list = byFamily.get(key) ?? [];
    list.push({ face, ranges: rangesOf(face.unicodeRange) });
    byFamily.set(key, list);
  });
  faceBook = { size: fonts.size, byFamily };
  return byFamily;
}
/** A face's weights: its descriptor's range, or its one weight. */
function weightsOf(face: FontFace): [number, number] {
  const named = (w: string) =>
    w === "bold" ? 700 : w === "normal" ? 400 : Number(w);
  const [a = 400, b = a] = face.weight.trim().split(/\s+/u).map(named);
  return [a, b];
}
/**
 * The web faces the browser takes `letters` from when they are set in a
 * face of `family` (a computed font-family list), `style` and `weight`:
 * for each letter, the first family in the list with a web face covering
 * it, of the style and weight (else of any); a family that is not a web
 * face (one installed, or generic) ends the search, as the browser may
 * take the letter from it.
 */
export function facesOfLetters(
  fonts: FontFaceSet,
  family: string,
  style: string,
  weight: number,
  letters: Iterable<string>,
): Set<FontFace> {
  const book = webFaces(fonts);
  const families = family
    .split(",")
    .map(familyKey)
    .map((name) => {
      const all = book.get(name);
      if (!all) return null;
      const styled = all.filter((f) => f.face.style === style);
      const pool = styled.length ? styled : all;
      const weighted = pool.filter((f) => {
        const [a, b] = weightsOf(f.face);
        return weight >= a && weight <= b;
      });
      return weighted.length ? weighted : pool;
    });
  const out = new Set<FontFace>();
  for (const letter of letters) {
    const cp = letter.codePointAt(0)!;
    for (const faces of families) {
      if (!faces) break;
      const hit = faces.filter(({ ranges }) =>
        ranges.some(([a, b]) => cp >= a && cp <= b),
      );
      if (!hit.length) continue;
      for (const { face } of hit) out.add(face);
      break;
    }
  }
  return out;
}
