import { useLayoutEffect, useRef, type RefObject } from "react";

/** Where the panel of a task was when its picture went to the wide page. */
let place: { readonly task: string; readonly scroll: number } | null = null;
export const rememberPanel = (task: string, panel: HTMLElement | null) => {
  place = { task, scroll: panel?.scrollTop ?? 0 };
};
const rowOf = (panel: HTMLElement | null, target: string | null) =>
  target === null
    ? null
    : (panel?.querySelector<HTMLElement>(
        `[data-paper="${CSS.escape(target)}"]`,
      ) ?? null);

/**
 * What the eye is on stays where it is while papers fold and unfold: the row
 * that was pressed. A paper reached by key comes to the top. A task opens at
 * its top, 按来源 in sight (Owner 2026-12-29), but for one opened to watch the
 * Agent. Returns what to call before a press changes the choice.
 */
export function usePanelPlace(
  panel: RefObject<HTMLElement | null>,
  {
    task,
    chosen,
    there,
    live,
  }: {
    task: string;
    chosen: string | null;
    /** The chosen one has its row. */
    there: boolean;
    live: boolean;
  },
) {
  const held = useRef<{ target: string; top: number } | null>(null),
    // Undefined until the first paper shows, or none was asked for.
    before = useRef<string | null | undefined>(undefined);
  useLayoutEffect(() => {
    const area = panel.current;
    if (!area) return;
    const own = held.current,
      pressed = rowOf(area, own?.target ?? null);
    held.current = null;
    if (own && pressed) {
      area.scrollTop += pressed.getBoundingClientRect().top - own.top;
      before.current = chosen;
      return;
    }
    if (chosen && !there) return;
    const first = before.current === undefined;
    if (before.current === chosen) return;
    before.current = chosen;
    if (first && place?.task === task) {
      area.scrollTop = place.scroll;
      place = null;
    } else if (!first || live)
      rowOf(area, chosen)?.scrollIntoView({ block: "start" });
  }, [panel, task, chosen, there, live]);
  return (target: string) => {
    const row = rowOf(panel.current, target);
    held.current = row && { target, top: row.getBoundingClientRect().top };
  };
}

/** The step gone to is in sight, below the picture that stays at the top. */
export function showStep(panel: HTMLElement | null, step: string | null) {
  const row =
    step === null
      ? null
      : panel?.querySelector<HTMLElement>(`[data-step="${CSS.escape(step)}"]`);
  if (!panel || !row) return;
  row.scrollIntoView({ block: "nearest" });
  const picture = panel.querySelector(".task-picture")?.getBoundingClientRect(),
    { top } = row.getBoundingClientRect();
  if (picture && picture.top <= top && picture.bottom > top)
    panel.scrollTop -= picture.bottom - top + 8;
}

/** ↑ ↓ among the papers while none is unfolded; false where one is. */
export function stepHead(by: 1 | -1): boolean {
  const row = document.activeElement?.closest(".task-panel [data-paper]");
  if (!row || row.closest(".paper-list")?.querySelector("[aria-current]"))
    return false;
  const rows = [
      ...document.querySelectorAll<HTMLElement>(".task-panel [data-paper]"),
    ],
    next = rows[rows.indexOf(row as HTMLElement) + by];
  next?.focus();
  return !!next;
}
