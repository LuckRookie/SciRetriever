/**
 * Where the list was left: the row that was opened, so that the way back
 * finds it, its focus and the scroll (page specs “任务详情”). For this tab
 * and as long as the page lives, like the list itself.
 */
let place: { readonly id: string; readonly scroll: number } | null = null;
const scroller = () =>
  document.querySelector<HTMLElement>(".workspace-content");

export const rememberRow = (id: string) => {
  place = { id, scroll: scroller()?.scrollTop ?? 0 };
};
/** Whether it is the row the list was left from, and not come back to yet. */
export const leftFrom = (id: string) => place?.id === id;
/** Once the rows are there again; true when there is nothing left to do. */
export function returnToRow(): boolean {
  if (!place) return true;
  const row = document.querySelector<HTMLElement>(
    `[data-outcome="${CSS.escape(place.id)}"] a`,
  );
  if (!row) return false;
  const area = scroller();
  if (area) area.scrollTop = place.scroll;
  row.focus({ preventScroll: true });
  place = null;
  return true;
}
