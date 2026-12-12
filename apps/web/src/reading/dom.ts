import type { ReaderFrame } from "./contract.js";
/** Preserve reader-owned Chinese diagnostics; never display raw transport errors. */
/**
 * A reader error in words: a message written for people (Chinese) is shown,
 * an internal one (marked `internal`) or an English one gives way to the
 * fallback; the original stays for “复制诊断信息” (design core rule 8).
 */
export function readerErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error &&
    !(error as { internal?: unknown }).internal &&
    /[\u3400-\u9fff]/u.test(error.message)
    ? error.message
    : fallback;
}
export function node<T extends HTMLElement = HTMLElement>(
  selector: string,
  root: ParentNode,
): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Missing reader element: ${selector}`);
  return element;
}
export function escape(value: unknown): string {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
}
/** Resource paths remain machine-readable; pending images never expose them as body text. */
export function imagePlaceholder(reference: string, label: string): string {
  return `<span class="reading-resource" data-origin="machine" data-resource="${escape(reference)}" data-resource-label="${escape(label)}">图片待加载</span>`;
}
/** Native controls are only used by the framework-neutral fallback host. */
export function button(
  label: string,
  action: () => void | Promise<void>,
): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.className = "btn q sm";
  element.textContent = label;
  element.onclick = () => {
    if (element.disabled) return;
    element.disabled = true;
    void Promise.resolve()
      .then(action)
      .catch((error: unknown) => {
        const host = element
          .closest(".reader-workspace")
          ?.querySelector(".reading-status");
        if (host)
          host.textContent = readerErrorMessage(
            error,
            "阅读操作未完成，请重试；已读内容保留。",
          );
      })
      .finally(() => {
        element.disabled = false;
      });
  };
  return element;
}
export function readerProblem(
  frame: ReaderFrame,
  text: string,
  retry?: () => void,
): void {
  if (frame.onIssue) {
    frame.onIssue(text, retry);
    return;
  }
  const note = document.createElement("p");
  note.className = "reading-notice";
  note.textContent = text;
  frame.body.append(note);
  if (retry) note.append(button("重试", retry));
}

/**
 * The find layer's status (reading-experience 1.8.5): the count on its own
 * (“1 / 3”, “无结果”), and, when needed, a second line of muted words that
 * may end in a text button (“到脉络里看”).
 */
export function findStatus(
  host: HTMLElement,
  count: string,
  note?: { text: string; action?: { label: string; run(): void } },
): void {
  const counted = document.createElement("span");
  counted.className = "reader-find-count";
  counted.textContent = count;
  host.replaceChildren(counted);
  if (!note) return;
  const line = document.createElement("span");
  line.className = "reader-find-note";
  line.textContent = note.text;
  if (note.action) {
    const go = document.createElement("button");
    go.type = "button";
    go.className = "reader-find-go";
    go.textContent = note.action.label;
    const run = note.action.run;
    go.onclick = () => run();
    line.append(go);
  }
  host.append(line);
}

/**
 * The words of the control each checked segment carries (“对照 PDF 自带的
 * 文字”…), by its basis; none of them is the author's.
 */
export const BLOCK_SOURCE_LABELS: Readonly<Record<string, string>> = {
  "text-layer": "对照 PDF 自带的文字",
  "image-only": "原图核对",
  manual: "人工核对",
  // A draft's three (technical 04 §8.3).
  "text-layer-match": "与 PDF 自带的文字一致",
  "text-layer-differs": "与 PDF 自带的文字不一致",
  "no-text-layer": "无 PDF 自带的文字可供对照",
};
export const BLOCK_SOURCE_FALLBACK = "查看来源",
  BLOCK_SOURCE_PAGE_ONLY = " · 仅页级定位";
