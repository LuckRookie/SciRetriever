import type { FolderRef } from "./intake-progress.js";

/**
 * Where files dropped into the window go (page specs “把文件拖进网页”): three
 * targets only, decided from what is held and what the pointer is over.
 */
export type DropTarget =
  /** The default: import into the library, or into the folder open now. */
  | { readonly kind: "library"; readonly folder: FolderRef | null }
  /** A sidebar folder under the pointer: confirmed papers go into it. */
  | { readonly kind: "folder"; readonly folder: FolderRef }
  /** One PDF held still on a row without a PDF: supplement that paper. */
  | { readonly kind: "row"; readonly id: string; readonly title: string };

/** What a drag carries, as far as the browser tells during it. */
export interface HeldFiles {
  readonly files: number;
  readonly pdfs: number;
}
/** What the pointer is over. */
export interface DropSpot {
  /** The sidebar's library row, the folder tree's root. */
  readonly root?: boolean;
  readonly folder: FolderRef | null;
  readonly row: {
    readonly id: string;
    readonly title: string;
    readonly hasPdf: boolean;
    /** When the pointer came onto this row. */
    readonly since: number;
  } | null;
}
/** How long the pointer stays on a row before it may take the PDF. */
export const ROW_DWELL_MS = 500;
/** How long it stays on a folder before its subfolders open. */
export const FOLDER_DWELL_MS = 650;

/** The items a drag holds: files, and of them PDFs by their type. */
export function heldFiles(
  items: ArrayLike<{ kind: string; type: string }>,
): HeldFiles {
  let files = 0,
    pdfs = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.kind !== "file") continue;
    files++;
    if (item.type === "application/pdf") pdfs++;
  }
  return { files, pdfs };
}

/**
 * The target: the library and no folder on the sidebar's library row, even
 * with a folder open (page specs “侧栏”); a folder under the pointer; a row
 * only when it has no PDF, exactly one file is held and it is a PDF, and the
 * pointer has stayed on it {@link ROW_DWELL_MS}; otherwise the library (or
 * the open folder). Several files never supplement a row.
 */
export function dropTarget(
  held: HeldFiles,
  spot: DropSpot,
  openFolder: FolderRef | null,
  now: number,
): DropTarget {
  if (spot.root) return { kind: "library", folder: null };
  if (spot.folder) return { kind: "folder", folder: spot.folder };
  const row = spot.row;
  if (
    row &&
    !row.hasPdf &&
    held.files === 1 &&
    held.pdfs === 1 &&
    now - row.since >= ROW_DWELL_MS
  )
    return { kind: "row", id: row.id, title: row.title };
  return { kind: "library", folder: openFolder };
}

/** The label beside the pointer: exactly what releasing will do. */
export function dropLabel(target: DropTarget, held: HeldFiles): string {
  if (target.kind === "row") return "松开把这个 PDF 补给这一篇";
  const folder = target.folder;
  if (folder) return `松开导入到「${folder.label}」`;
  return `松开导入文献库 · ${held.files.toLocaleString()} 个文件`;
}
