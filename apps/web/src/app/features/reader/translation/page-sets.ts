import type {
  FullTextBlock,
  FullTextPage,
  TranslatedPageItem,
  TranslatedPageLayoutPage,
} from "@sciretriever/contracts";
import { markdown } from "../../../../reading/markdown.js";
import {
  baseSize,
  groupElement,
  type GroupSet,
  type SetItem,
} from "./typeset.js";

export type Region = readonly [number, number, number, number];
/** The outer box of an item's original lines, in 0–1000 page coordinates. */
export function linesRegion(
  item: Pick<TranslatedPageItem, "lines">,
  size: readonly [number, number],
): Region {
  const [w, h] = size;
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const [a, b, c, d] of item.lines) {
    x0 = Math.min(x0, a);
    y0 = Math.min(y0, b);
    x1 = Math.max(x1, c);
    y1 = Math.max(y1, d);
  }
  if (x0 > x1) return [0, 0, 0, 0];
  const r = (v: number) => Math.round(v * 10) / 10;
  return [
    r((x0 / w) * 1000),
    r((y0 / h) * 1000),
    r((x1 / w) * 1000),
    r((y1 / h) * 1000),
  ];
}
/**
 * The original paragraph's words, for a quotation: the parser's text drawn
 * as the reading copy draws it (formulas by KaTeX), read without the
 * formulas' MathML.
 */
export function sourceText(source: string): string {
  const el = document.createElement("div");
  el.innerHTML = markdown.parseInline(source, { async: false }) as string;
  for (const m of el.querySelectorAll(".katex-mathml")) m.remove();
  return (el.textContent ?? "").replace(/\s+/gu, " ").trim();
}
/** A block set on the page. */
interface PlacedBlock {
  readonly el: HTMLElement;
  readonly block: FullTextBlock;
  /** Its original's lines, in 0–1000 page coordinates. */
  readonly region: Region;
  readonly group: HTMLElement;
  readonly item: TranslatedPageItem;
  /** Where its words stand in the leaf's translation, when they are a part of it. */
  readonly part: readonly [number, number] | null;
}
/**
 * A page's translation in groups by its layout (spec 9.10), not sized yet:
 * the layer they lie on, the blocks, and what a fit of them is kept under.
 */
export function pageSets(
  n: number,
  page: FullTextPage,
  layout: TranslatedPageLayoutPage,
  key: string,
) {
  const [w, h] = layout.size;
  const flow = document.createElement("div");
  flow.className = "ft-flow";
  Object.assign(flow.style, { width: `${w}px`, height: `${h}px` });
  const byLeaf = new Map(
    page.blocks.flatMap((b) =>
      b.translation ? [[b.leaf_id, b] as const] : [],
    ),
  );
  const placed: PlacedBlock[] = [];
  const sets: GroupSet[] = [];
  const words: string[] = [];
  layout.groups.forEach((group, gi) => {
    const items: SetItem[] = group.items.flatMap((item) => {
      const block = byLeaf.get(item.leaf_id);
      // A leaf set in two places (spec 9.10, translated-page-v4): each
      // part its own words, its colour runs found in them alone.
      const part = item.translation ?? null;
      return block
        ? [
            {
              item,
              translation: part ?? block.translation!,
              original:
                item.color_runs?.length && part === null
                  ? sourceText(block.source)
                  : undefined,
              unit: block.unit_id,
              type: block.type,
            },
          ]
        : [];
    });
    if (!items.length) return;
    const sizes = items.map(({ item }) => baseSize(item, layout));
    const { element, blocks } = groupElement(group, items);
    flow.append(element);
    sets.push({ element, group, items, sizes });
    words.push(String(gi), ...items.map((i) => i.translation));
    items.forEach(({ item }, i) => {
      const el = blocks[i]!,
        block = byLeaf.get(item.leaf_id)!,
        region = linesRegion(item, layout.size);
      el.dataset.type = block.type;
      el.dataset.role = block.role;
      const words = item.translation ?? null,
        at = words === null ? -1 : block.translation!.indexOf(words),
        part = at < 0 ? null : ([at, at + words!.length] as const);
      placed.push({ el, block, region, group: element, item, part });
    });
  });
  // The page's groups are fitted together (spec 9.10: one coefficient for
  // the page); a fit found before is written again as it was.
  const fitKey = [key, n, ...words].join("\u0000");
  return { flow, placed, sets, fitKey };
}
