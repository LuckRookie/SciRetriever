import type { DocumentTextMode } from "./contract.js";

/**
 * The note above an unproofread text (reading-experience 3.4): it scrolls
 * with the text, is never dismissed, says which text is read and ends in
 * “校对全文” where that can be asked for.
 */
export function draftNote(
  mode: DocumentTextMode,
  onProofread: (() => void) | undefined,
) {
  const element = document.createElement("p"),
    words = document.createElement("span");
  element.className = "reading-long-document";
  element.dataset.origin = "machine";
  element.setAttribute("role", "note");
  element.append(words);
  if (onProofread) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "reading-draft-proofread";
    button.textContent = "校对全文";
    button.onclick = () => onProofread();
    element.append(button);
  }
  const say = (mode: DocumentTextMode) => {
    words.textContent =
      mode === "original"
        ? "全文 · 未校对：文字可能含解析错误；以 PDF 为准"
        : "译自未校对的全文：可能有误；以 PDF 为准";
  };
  say(mode);
  return { element, say };
}
