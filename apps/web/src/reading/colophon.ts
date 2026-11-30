import type { TextLevel } from "@sciretriever/contracts";
import { escape } from "./dom.js";

/**
 * 卷末 (reading-experience 3.1): one thin and one heavy rule, and under them
 * one small line: the full text's level, the notes, the figures. The same
 * end closes 全文, 脉络 and 概览.
 */
export interface Colophon {
  readonly level: TextLevel | null;
  /** The reading layers' notes; null for a paper without layers. */
  readonly notes: number | null;
  /** The figures, schemes and tables the layout lists. */
  readonly figures: number;
}
export function colophonText(c: Colophon): string {
  return [
    `全文 · ${c.level === "draft" ? "未校对" : "已校对"}`,
    c.notes === null ? null : `批语 ${c.notes} 条`,
    c.figures ? `图表 ${c.figures} 件` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
export const colophonHTML = (c: Colophon) =>
  `<div class="reading-colophon"><p>${escape(colophonText(c))}</p></div>`;
