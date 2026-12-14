import { useEffect, useState, useSyncExternalStore } from "react";
import type { DropTarget, HeldFiles } from "./drop-target.js";

/**
 * Files from the computer held over the window, as the window's drop
 * (shell/FileDrop.tsx) has decided it: where releasing puts them. What a
 * release does is said beside the pointer, by the drop itself. Read by what reacts to a drag without taking it, such as the
 * library's 找 ball (page specs “文献库 → ‘找’球”). Null while nothing is
 * held.
 */
interface FileDrag {
  readonly target: DropTarget["kind"];
}
let current: FileDrag | null = null;
const listeners = new Set<() => void>();
function publish(next: FileDrag | null) {
  if (current === next || (current && next && current.target === next.target))
    return;
  current = next;
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** The drag held over the window now, or null. */
export const useFileDrag = () =>
  useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );

/**
 * The window drop's own state of what is held, told to the rest of the page
 * as it changes, and taken back when the drop goes.
 */
export function useHeldFiles<
  T extends { readonly held: HeldFiles; readonly target: DropTarget },
>() {
  const [holding, setHolding] = useState<T | null>(null);
  useEffect(
    () => publish(holding && { target: holding.target.kind }),
    [holding],
  );
  useEffect(() => () => publish(null), []);
  return [holding, setHolding] as const;
}
