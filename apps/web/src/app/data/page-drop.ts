import { useEffect, useRef, useSyncExternalStore } from "react";
import type { DroppedFile } from "./intake-drop.js";
import type { FolderRef } from "./intake-progress.js";

/**
 * A page that takes the files dropped into the window itself (page specs
 * “添加文献 · 文件”): the page “添加文献” puts them into the folder chosen
 * there and asks an export's format. The window still decides where a drop
 * lands and says so (shell/FileDrop.tsx); a sidebar folder keeps its own.
 */
interface PageDrop {
  /** Where they go, said beside the pointer; null for the library. */
  readonly folder: FolderRef | null;
  readonly take: (files: DroppedFile[]) => void;
}
let current: PageDrop | null = null;
const listeners = new Set<() => void>();
function publish(next: PageDrop | null) {
  current = next;
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
/** The page's own way with dropped files, or null. */
export const usePageDrop = () =>
  useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );
/** While the page is open, files dropped into the window are its to take. */
export function useTakesDrops(
  folder: FolderRef | null,
  take: (files: DroppedFile[]) => void,
) {
  const latest = useRef(take);
  latest.current = take;
  const id = folder?.id ?? null,
    label = folder?.label ?? "";
  useEffect(() => {
    publish({
      folder: id ? { id, label } : null,
      take: (files) => latest.current(files),
    });
    return () => publish(null);
  }, [id, label]);
}
