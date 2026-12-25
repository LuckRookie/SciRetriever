import type { ArrangementLeaf } from "@sciretriever/contracts";
import {
  endsSentence,
  paragraphBreakEvidenceForBody,
  startsAsProse,
} from "../archive/paragraph-breaks.js";
import type { ArchiveTextSource } from "../archive/text-source.js";

export const DRAFT_BREAK_RULE = "draft-paragraph-break-v1";
/** Leaves a paragraph may continue past; every other kept type ends the search. */
export const DRAFT_SKIPPED_TYPES: readonly string[] = [
  "footnote",
  "image",
  "table",
  "caption",
  "aside",
];
/** Citation marks after the full stop: `[12,13]`, `$^{72}$`, `state.34`. */
const citation =
  /(?:\s*\$\s*\^\{?[\d\s,\-–]+\}?\s*\$|\s*\[[\d\s,\-–]+\]|(?<=\p{L}{2}\.)\d{1,3})$/u;
/** Table notes, table titles and numbered headings the parser typed as text. */
const separate =
  /^(?:\$\{\}\^\{?[a-z*†‡]\}?\$|notes?[.:]|table\s+[ivx]+[.:]|\d+(?:\.\d+)+\.\s|\d+(?:\.\d+){2,}\s)/iu;
/** Words that, capitalised, begin a sentence rather than resume one. */
const opening = /^(?:The|This|These|We|It|However)\s/u;
/** A paragraph cut by the page or column fills its last line. */
const CUT_LINE_FILL = 0.7;
/** The narrowest text column, in thousandths of the page width. */
const COLUMN_WIDTH = 150;

/**
 * Whether two neighbouring body leaves of a draft are one paragraph. No model
 * reads a draft, so at a page or column boundary a left leaf that plainly has
 * not ended is joined whatever the right one starts with.
 */
function draftParagraphContinues(
  source: ArchiveTextSource,
  leaves: readonly ArrangementLeaf[],
  body: (leaf: ArrangementLeaf) => boolean,
  dropped: (leaf: ArrangementLeaf) => boolean,
) {
  const evidence = paragraphBreakEvidenceForBody(source, leaves, body, dropped);
  const geometry = new Map(
    source.blocks.map((b) => [b.root_block_id, b.pdf_geometry]),
  );
  return (
    left: ArrangementLeaf,
    right: ArrangementLeaf,
    skipped: readonly ArrangementLeaf[],
  ): boolean => {
    const shared = evidence(left, right, skipped);
    if (shared.boundary === "float" && shared.automatic) return true;
    const text = left.original_text.trimEnd();
    const next = right.original_text.trimStart();
    const lines = geometry.get(left.source.root_block_id);
    return (
      nextPageOrColumn(left, right) &&
      startsAsProse(left.original_text) &&
      startsAsProse(right.original_text) &&
      !separate.test(next) &&
      !opening.test(next) &&
      !endsSentence(text) &&
      !endsSentence(text.replace(citation, "")) &&
      (!lines ||
        (lines.last_line_fill >= CUT_LINE_FILL &&
          // One line alone (a date, a contents entry) is no sign of a cut.
          (lines.line_count > 1 || /^\p{Ll}/u.test(next))))
    );
  };
}

/** The leaves are neighbours in reading order, so only their places matter. */
function nextPageOrColumn(left: ArrangementLeaf, right: ArrangementLeaf) {
  if (left.page_index !== right.page_index)
    return right.page_index > left.page_index;
  const a = left.region,
    b = right.region;
  return (
    !!a &&
    !!b &&
    b[0] >= a[2] &&
    a[2] - a[0] > COLUMN_WIDTH &&
    b[2] - b[0] > COLUMN_WIDTH
  );
}

/** The leaves of each paragraph cut in two or more, in source order. */
export async function draftParagraphGroups(
  source: ArchiveTextSource,
  all: readonly ArrangementLeaf[],
  dropped: ReadonlySet<string>,
  checkpoint: (index: number) => Promise<void>,
): Promise<string[][]> {
  const body = (leaf: ArrangementLeaf) =>
    !dropped.has(leaf.leaf_id) && leaf.type === "text";
  const continues = draftParagraphContinues(source, all, body, (l) =>
    dropped.has(l.leaf_id),
  );
  const groups: string[][] = [];
  let previous: ArrangementLeaf | undefined,
    group: string[] | undefined,
    skipped: ArrangementLeaf[] = [];
  for (const [i, leaf] of all.entries()) {
    await checkpoint(i);
    if (!body(leaf)) {
      if (dropped.has(leaf.leaf_id) || DRAFT_SKIPPED_TYPES.includes(leaf.type))
        skipped.push(leaf);
      else {
        previous = undefined;
        group = undefined;
        skipped = [];
      }
      continue;
    }
    if (previous && continues(previous, leaf, skipped)) {
      if (!group) {
        group = [previous.leaf_id];
        groups.push(group);
      }
      group.push(leaf.leaf_id);
    } else group = undefined;
    previous = leaf;
    skipped = [];
  }
  return groups;
}
