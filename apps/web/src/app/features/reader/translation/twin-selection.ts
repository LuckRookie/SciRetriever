import { originalPdfText } from "../../../../reading/marks.js";
import { selectionLeft } from "../../../../reading/selection-hold.js";

/** The text a selection may begin in on the PDF: a translated page, or an original's text layer. */
const TEXT = ".ft-twin, .textLayer";
const elementOf = (node: Node) =>
  node instanceof Element ? node : node.parentElement;
/** Settles once no text is selected on the translated pages of `pages` (from 1). */
export function twinSelectionLeft(
  pages: readonly number[],
  signal: AbortSignal,
): Promise<void> {
  const node = getSelection()?.anchorNode,
    twin = node && elementOf(node)?.closest(".ft-twin"),
    page = twin?.closest<HTMLElement>("[data-pdf-page]")?.dataset.pdfPage;
  return twin && pages.includes(Number(page))
    ? selectionLeft(twin, signal)
    : Promise.resolve();
}
/**
 * Selecting and copying where the PDF's pages have translated pages beside
 * them, while `on`. Returns what stops it.
 */
export function watchTwinSelection(
  container: () => HTMLElement | null,
  on: () => boolean,
): () => void {
  /*
   * Spec 3.5: a selection stays on the translated pages or off them. Where
   * the press falls decides which text can be selected until the next
   * press: the translated blocks, or the original's text layers.
   */
  const pressed = (event: PointerEvent) => {
    const root = container(),
      target = event.target as Element | null;
    if (!root || !target?.closest || !root.contains(target)) return;
    const twin = !!target.closest(".ft-twin");
    if (twin === (root.dataset.selectIn === "twin")) return;
    if (twin) root.dataset.selectIn = "twin";
    else delete root.dataset.selectIn;
  };
  document.addEventListener("pointerdown", pressed, true);
  /*
   * Text that cannot be selected still lies inside a range that passes it:
   * dragged from an original page over its translated page, the browser
   * puts the selection's end past the page (in the spine), the translation
   * inside it. So the end is kept where it may be: on the kind of text the
   * selection began on (translated pages, or text layers), else at the edge
   * of the block of text it began in.
   */
  const keep = () => {
    const root = container(),
      s = getSelection();
    if (!on() || !root || !s?.anchorNode || !s.focusNode) return;
    if (s.isCollapsed) return;
    const from = elementOf(s.anchorNode);
    const own = from && root.contains(from) && from.closest(TEXT);
    if (!own) return;
    const kind = own.classList.contains("ft-twin") ? ".ft-twin" : ".textLayer";
    const to = elementOf(s.focusNode);
    if (to && root.contains(to) && to.closest(kind)) return;
    const start = document.createRange();
    start.setStart(s.anchorNode, s.anchorOffset);
    const forward = start.comparePoint(s.focusNode, s.focusOffset) >= 0;
    // A translated page's text is its blocks; not its count of blocks left out.
    const blocks =
      kind === ".ft-twin"
        ? own.querySelectorAll(".ft-block[data-leaf-id]")
        : null;
    const edge = document.createRange();
    edge.selectNodeContents(
      blocks?.length ? blocks[forward ? blocks.length - 1 : 0]! : own,
    );
    s.setBaseAndExtent(
      s.anchorNode,
      s.anchorOffset,
      forward ? edge.endContainer : edge.startContainer,
      forward ? edge.endOffset : edge.startOffset,
    );
  };
  document.addEventListener("selectionchange", keep);
  // Copied from the original across a page break, the translated page the
  // selection passes stays out (spec 3.5); the menu's “复制” reads the same.
  const onCopy = (event: ClipboardEvent) => {
    const root = container(),
      s = getSelection();
    if (!on() || !root || !event.clipboardData) return;
    if (!s?.rangeCount || s.isCollapsed) return;
    const range = s.getRangeAt(0);
    if (!root.contains(range.startContainer)) return;
    const text = originalPdfText(range);
    if (text === null) return;
    event.clipboardData.setData("text/plain", text);
    event.preventDefault();
  };
  document.addEventListener("copy", onCopy);
  return () => {
    document.removeEventListener("pointerdown", pressed, true);
    document.removeEventListener("selectionchange", keep);
    document.removeEventListener("copy", onCopy);
    delete container()?.dataset.selectIn;
  };
}
