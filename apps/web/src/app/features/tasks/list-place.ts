import { createContext, useState } from "react";
import { navigate } from "../../data/url.js";
import { taskPlace } from "../../data/task-page.js";

/** The task open beside the list; its row is marked. */
export const OpenTask = createContext<string | null>(null);

/**
 * Where the list was, so that it is found there again (page specs “任务”):
 * its scroll and the row a page of its own was opened from; and the row the
 * eye is on while a task opens beside the list, which gets narrower then.
 * For this tab and as long as the page lives, like the list itself.
 */
let place: { readonly id: string | null; readonly scroll: number } | null =
  null;
let held: { readonly id: string; readonly top: number } | null = null;
const scroller = () =>
  document.querySelector<HTMLElement>(".workspace-content");
const rowLink = (id: string) =>
  document.querySelector<HTMLElement>(
    `.task-page [data-outcome="${CSS.escape(id)}"] a`,
  );

/** What was unfolded in the list, by what it is or the rows it folds. */
const unfolded = new Set<string>();
/**
 * Folded or not, and the same again after the list was away for a page of its
 * own: with one of its folds closed other rows would be in sight.
 */
export function useUnfolded(keys: readonly string[]) {
  const [open, setOpen] = useState(() => keys.some((key) => unfolded.has(key)));
  const change = (to: boolean) => {
    for (const key of keys)
      if (to) unfolded.add(key);
      else unfolded.delete(key);
    setOpen(to);
  };
  return [open, change] as const;
}

/** The list goes away for a page of its own, opened from this row or none. */
export const rememberList = (id: string | null = null) => {
  place = { id, scroll: scroller()?.scrollTop ?? 0 };
};
/**
 * Once the rows are there again; true when there is nothing left to do. With
 * a task open beside the list the focus is the task's.
 */
export function returnToList(open: boolean): boolean {
  if (!place) return true;
  const { id, scroll } = place,
    link = id === null ? null : rowLink(id);
  if (id !== null && !link) return false;
  const area = scroller();
  if (area) area.scrollTop = scroll;
  if (!open) link?.focus({ preventScroll: true });
  place = null;
  return true;
}

const hold = (id: string) => {
  const top = rowLink(id)?.getBoundingClientRect().top;
  held = top === undefined ? null : { id, top };
};
/** The list has its new width: the row is where it was on the screen. */
export function settleRow() {
  const link = held && rowLink(held.id),
    area = scroller();
  if (link && area)
    area.scrollTop += link.getBoundingClientRect().top - held!.top;
  held = null;
}
/** The row of a task that was closed has the focus, unless something else has. */
export function focusRow(id: string) {
  const now = document.activeElement;
  if (!now || now === document.body) rowLink(id)?.focus();
}

export function openTask(
  id: string,
  paper: Parameters<typeof taskPlace>[1] = {},
  options: { replace?: boolean } = {},
) {
  hold(id);
  navigate(taskPlace(id, paper), options);
}
export function closeTask(id: string) {
  hold(id);
  navigate(taskPlace(null));
}

/**
 * ↑ ↓ from a row of the list to the next; the task open beside it follows.
 * False where the focus is not in the list, or there is no other row.
 */
export function stepRow(by: 1 | -1, open: string | null): boolean {
  const row = document.activeElement?.closest(".task-page [data-outcome]");
  if (!row) return false;
  const rows = [
      ...document.querySelectorAll<HTMLElement>(".task-page [data-outcome]"),
    ],
    next = rows[rows.indexOf(row as HTMLElement) + by],
    link = next?.querySelector("a");
  if (!next || !link) return false;
  link.focus();
  if (open && next.hasAttribute("data-beside"))
    openTask(next.dataset.outcome!, {}, { replace: true });
  return true;
}
export const inList = () =>
  !!document.activeElement?.closest(".task-page [data-outcome]");
