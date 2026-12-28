import type { TranslatedPageBox } from "@sciretriever/contracts";
import type {
  TranslatedPageSourceBlock,
  VisualLine,
} from "./translated-page-layout.js";
import type { ExtractedPdfLine } from "./translated-page-mupdf.js";

/** A caption's own first words, behind text of the figure that ran into them. */
const LEAD =
  /(?:Extended Data |Supplementary )?(?:Fig(?:ure|\.)?|Scheme|Table|Chart|Algorithm)\s*\.?\s*S?\d+/iu;
/** How far below its first line a caption may end, in shares of the page's height; the smallest that holds it is taken. */
const DEPTHS = [0.06, 0.1, 0.15, 0.2, 0.3, 0.45] as const;

interface CaptionPlace {
  readonly leaf: TranslatedPageSourceBlock;
  readonly within: TranslatedPageBox;
}

/**
 * Where a caption or a note may stand whose box is not its own: the parser
 * often gives it the box of one panel of its figure. First below each line
 * that begins as it does, then anywhere on the page.
 */
export function* captionPlaces(
  leaf: TranslatedPageSourceBlock,
  lines: readonly VisualLine[],
  page: { readonly bounds: TranslatedPageBox; readonly height: number },
  compact: (text: string, layer: boolean) => string,
): Generator<CaptionPlace> {
  if (leaf.region === null || !["caption", "footnote"].includes(leaf.type))
    return;
  const at = leaf.source.search(LEAD),
    leaves =
      at > 0 && at < 200
        ? [leaf, { ...leaf, source: leaf.source.slice(at) }]
        : [leaf];
  for (const one of leaves) {
    const text = compact(one.source, false);
    if (text.length < 25) continue;
    const [x0, y0, x1, y1] = page.bounds;
    for (const line of lines) {
      const first = compact(line.text, true).slice(0, 14);
      if (first.length < 8 || !text.startsWith(first)) continue;
      const top = line.tight[1] - 3;
      for (const depth of DEPTHS)
        yield {
          leaf: one,
          within: [x0, top, x1, Math.min(y1, top + page.height * depth)],
        };
    }
    yield { leaf: one, within: [x0, y0, x1, y1] };
  }
}

/**
 * Every wider search for the leaves not found beside their boxes, one after
 * another, leaving out those `found` meanwhile. Captions and notes first; then
 * long blocks full of formulas, whose LaTeX and glyphs have less in common.
 */
export function* widerPlaces(
  leaves: readonly TranslatedPageSourceBlock[],
  found: ReadonlySet<string>,
  near: (leaf: TranslatedPageSourceBlock) => TranslatedPageBox | null,
  captions: (leaf: TranslatedPageSourceBlock) => Iterable<CaptionPlace>,
): Generator<CaptionPlace & { precision: number; coverage: number }> {
  for (const formulas of [false, true])
    for (const leaf of leaves) {
      if (formulas && !(leaf.source.includes("$") && leaf.source.length >= 80))
        continue;
      const beside = formulas ? near(leaf) : null,
        measure = formulas
          ? { precision: 0.7, coverage: 0.72 }
          : { precision: 0.6, coverage: 0.9 };
      if (beside && !found.has(leaf.leaf_id))
        yield { leaf, within: beside, ...measure };
      for (const place of captions(leaf)) {
        if (found.has(leaf.leaf_id)) break;
        yield { ...place, ...measure };
      }
    }
}

/** Single capitals much taller than the lines beside them, and all other lines. */
export function apartInitials(
  lines: readonly ExtractedPdfLine[],
): [ExtractedPdfLine[], ExtractedPdfLine[]] {
  const initial = lines.filter(
    ({ text, tight, horizontal }) =>
      horizontal !== false &&
      /^\p{Lu}$/u.test(text.trim()) &&
      lines.filter(
        (l) =>
          l.tight[0] >= tight[2] - 2 &&
          l.tight[0] < tight[2] + 12 &&
          l.tight[3] - l.tight[1] < (tight[3] - tight[1]) * 0.6 &&
          l.tight[1] < tight[3] - 2 &&
          l.tight[3] > tight[1] + 2,
      ).length >= 2,
  );
  return [initial, lines.filter((l) => !initial.includes(l))];
}

/** The large first letters set down into their paragraphs; they go with them. */
export function initialLetters(
  placed: readonly {
    readonly leaf: TranslatedPageSourceBlock;
    readonly vls: readonly VisualLine[];
  }[],
  lines: readonly VisualLine[],
  used: ReadonlySet<number>,
): VisualLine[] {
  const large = lines.filter(
    (l) => !used.has(l.idx) && /^\p{Lu}$/u.test(l.text.trim()),
  );
  return large.filter((letter) =>
    placed.some(({ leaf, vls }) => {
      const first = vls[0]!;
      return (
        leaf.source.trimStart().startsWith(letter.text.trim()) &&
        !first.text.trimStart().startsWith(letter.text.trim()) &&
        letter.font_size >= first.font_size * 1.8 &&
        letter.tight[0] < first.tight[0] &&
        first.tight[0] - letter.tight[2] < first.font_size * 1.5 &&
        letter.tight[1] < first.tight[3] &&
        letter.tight[3] > first.tight[1]
      );
    }),
  );
}
