import type { PaperChild } from "../../data/attachments.js";
import type { ShellState } from "../../shell/context.js";

/**
 * Where a paper's contents open (page specs “附件 · 打开”, the same for a
 * row of the attachments tab and a child of an opened-up library row). The
 * one place the library hands an attachment to the reader: F2 changes only
 * this function, when attachments open on the desk as leaves.
 *
 * For now (F1): the primary PDF opens the PDF view; a link opens in a new
 * browser tab; a note or a file opens the paper with the side panel on its
 * attachments tab, the item named in the address (`attachment`) for the
 * tab to show.
 */
export function openAttachment(
  openPaper: ShellState["openPaper"],
  paper: { id: string; title: string },
  child: PaperChild,
): void {
  switch (child.kind) {
    case "primary":
      openPaper(paper.id, "pdf", {}, paper.title);
      return;
    case "link":
      window.open(child.link.url, "_blank", "noopener,noreferrer");
      return;
    default:
      openPaper(
        paper.id,
        undefined,
        { side: "attachments", attachment: child.key },
        paper.title,
      );
  }
}
/** The paper's attachments tab, from “附件 n” in the library's right column. */
export function openAttachmentsTab(
  openPaper: ShellState["openPaper"],
  paper: { id: string; title: string },
): void {
  openPaper(paper.id, undefined, { side: "attachments" }, paper.title);
}
