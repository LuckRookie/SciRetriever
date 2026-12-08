import type { PaperChild } from "../../data/attachments.js";
import type { ShellState } from "../../shell/context.js";

/** How a row of the tab or a child in the library is opened. */
export type OpenHow = "click" | "replace" | "beside";

/**
 * The address of a file or a note on the desk (reading-experience 3.10,
 * 1.8.3): the attachment (`note:new` a blank sheet), and `leaf=beside`
 * when it stands beside the text — a note does when pressed (page specs
 * “打开”: beside where the desk is wide enough, which the reader decides).
 * In the address so that the tab, its close record and a reload keep it.
 */
export const leafParameters = (
  child: Extract<PaperChild, { kind: "file" | "note" }> | { kind: "new" },
  how: OpenHow,
): Record<string, string | null> => ({
  attachment: child.kind === "new" ? "note:new" : child.key,
  leaf:
    how === "beside" || (child.kind !== "file" && how === "click")
      ? "beside"
      : null,
});

/**
 * Where a paper's contents open (page specs “附件 · 打开”, the same for a
 * row of the attachments tab and a child of an opened-up library row). The
 * one place the library hands an attachment to the reader.
 *
 * The primary PDF opens the PDF view; a link opens in a new browser tab
 * (`noopener`); a file opens in the paper's own tab as a leaf in the
 * text's place, or beside it when asked (“与正文并排”); a note beside it,
 * or alone when asked (“单独打开”).
 */
export function openAttachment(
  openPaper: ShellState["openPaper"],
  paper: { id: string; title: string },
  child: PaperChild,
  how: OpenHow = "click",
): void {
  switch (child.kind) {
    case "primary":
      openPaper(paper.id, "pdf", {}, paper.title);
      return;
    case "link":
      window.open(child.link.url, "_blank", "noopener,noreferrer");
      return;
    case "note":
    case "file": {
      const parameters = leafParameters(child, how);
      openPaper(
        paper.id,
        undefined,
        Object.fromEntries(
          Object.entries(parameters).filter(
            (entry): entry is [string, string] => entry[1] !== null,
          ),
        ),
        paper.title,
      );
    }
  }
}
/** The paper's attachments tab, from “附件 n” in the library's right column. */
export function openAttachmentsTab(
  openPaper: ShellState["openPaper"],
  paper: { id: string; title: string },
): void {
  openPaper(paper.id, undefined, { side: "attachments" }, paper.title);
}
