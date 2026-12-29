import { useEffect, useRef } from "react";

/** Where the arrows and Escape already mean something else. */
const OWN_KEYS =
  'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]';

/**
 * A page's own keys (page specs “任务详情”: ↑ ↓ papers, ← → steps, Esc):
 * none while a field, a menu or a dialog has them.
 */
export function usePageKeys(
  keys: Partial<
    Record<
      "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight" | "Escape",
      () => boolean
    >
  >,
) {
  const latest = useRef(keys);
  latest.current = keys;
  useEffect(() => {
    const press = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing
      )
        return;
      const target = event.target;
      if (target instanceof Element && target.closest(OWN_KEYS)) return;
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      const act = latest.current[event.key as keyof typeof keys];
      if (act?.()) event.preventDefault();
    };
    window.addEventListener("keydown", press);
    return () => window.removeEventListener("keydown", press);
  }, []);
}
