import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateLibraryContents, useApi } from "../data/query.js";
import { useUrlState } from "../data/url.js";
import { droppedFiles } from "../data/intake-drop.js";
import { useHeldFiles } from "../data/file-drag.js";
import { usePageDrop } from "../data/page-drop.js";
import { importDropped, type FolderRef } from "../data/intake-progress.js";
import {
  dropLabel,
  dropTarget,
  FOLDER_DWELL_MS,
  heldFiles,
  type DropSpot,
  type DropTarget,
  type HeldFiles,
} from "../data/drop-target.js";
import { track } from "../data/progress.js";
import { supplementActions, supplementPdf } from "../data/supplement.js";
import { folderPaths, useFolders } from "../features/library/Folders.js";
import { errorMessage } from "../strings.js";
import "./progress.css";

/** Drag carries files from the computer (not a row or a sidebar folder). */
const carriesFiles = (event: DragEvent) =>
  !!event.dataTransfer?.types.includes("Files");

/** What is under the pointer: the library row, a sidebar folder, or a paper row. */
function spotAt(
  target: EventTarget | null,
  previous: DropSpot["row"],
): { spot: DropSpot; element: HTMLElement | null } {
  const element = target instanceof Element ? target : null;
  const root = element?.closest<HTMLElement>("[data-library-root]");
  if (root)
    return { spot: { root: true, folder: null, row: null }, element: root };
  const folder = element?.closest<HTMLElement>(".folder-row[data-folder-id]");
  if (folder)
    return {
      spot: {
        folder: {
          id: folder.dataset.folderId!,
          label:
            folder.querySelector(".folder-name")?.textContent?.trim() ??
            "文件夹",
        },
        row: null,
      },
      element: folder,
    };
  const row = element?.closest<HTMLElement>(".paper-row[data-literature-id]");
  if (row) {
    const id = row.dataset.literatureId!;
    return {
      spot: {
        folder: null,
        row: {
          id,
          title: row.getAttribute("aria-label") ?? "文献",
          hasPdf: row.dataset.noPdf === undefined,
          since: previous?.id === id ? previous.since : Date.now(),
        },
      },
      element: row,
    };
  }
  return { spot: { folder: null, row: null }, element: null };
}

interface Holding {
  readonly held: HeldFiles;
  readonly target: DropTarget;
  readonly x: number;
  readonly y: number;
}

/** A place that takes files its own way (the attachments tab, ADR 0080). */
const ownDrop = (event: DragEvent) =>
  !!(event.target as Element | null)?.closest?.("[data-own-drop]");
/**
 * Files from the computer dropped anywhere in the window (page specs “把文件
 * 拖进网页”): the whole window is the drop zone, a label beside the pointer
 * says what releasing will do, and the outcome is followed in “进行中”.
 * Three targets: the library (or the folder open now), a sidebar folder, or
 * one row without a PDF that a single PDF has rested on. Esc or leaving the
 * window cancels. The page “添加文献” takes what lands on it itself, into the
 * folder chosen there (`data/page-drop.ts`).
 */
export function FileDrop() {
  const api = useApi(),
    queries = useQueryClient(),
    route = useUrlState();
  const folders = useFolders();
  const [holding, setHolding] = useHeldFiles<Holding>();
  // The window's own flash after a drop into the library (design core “拖放”).
  const [landed, setLanded] = useState(0);
  const enabled = api.kind === "workspace";
  const page = usePageDrop();
  const openFolder: FolderRef | null =
    route.section === "lib" && route.query.folder
      ? {
          id: route.query.folder.id,
          label:
            folderPaths(folders.data?.items ?? []).find(
              (path) => path.id === route.query.folder!.id,
            )?.label ?? "文件夹",
        }
      : (page?.folder ?? null);
  const latest = useRef({ openFolder, enabled, page });
  latest.current = { openFolder, enabled, page };
  useEffect(() => {
    if (!enabled) return;
    let row: DropSpot["row"] = null;
    let marked: HTMLElement | null = null;
    let folderSince: { id: string; at: number } | null = null;
    let cancelled = false;
    let frame = 0;
    const mark = (element: HTMLElement | null) => {
      if (marked === element) return;
      marked?.removeAttribute("data-file-target");
      marked = element;
      element?.setAttribute("data-file-target", "");
    };
    const stop = () => {
      cancelAnimationFrame(frame);
      mark(null);
      row = null;
      folderSince = null;
      setHolding(null);
    };
    const decide = (event: DragEvent) => {
      const found = spotAt(event.target, row);
      row = found.spot.row;
      const held = heldFiles(event.dataTransfer?.items ?? []);
      const target = dropTarget(
        held,
        found.spot,
        latest.current.openFolder,
        Date.now(),
      );
      // Only the target is outlined and flashes: the library row, a folder,
      // or a row that takes the PDF; the library elsewhere is the window.
      const element =
        target.kind !== "library" || found.spot.root ? found.element : null;
      // Landed on the page itself, not on an entry of the sidebar.
      const own = !found.spot.root && !found.spot.folder;
      return { held, target, element, root: !!found.spot.root, own };
    };
    const over = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      if (ownDrop(event)) return stop();
      // Always taken, so a dropped file never opens in the tab.
      event.preventDefault();
      if (cancelled) {
        event.dataTransfer!.dropEffect = "none";
        return;
      }
      event.dataTransfer!.dropEffect = "copy";
      const { held, target, element, root } = decide(event);
      mark(element);
      // A folder (or the folded library row) the pointer rests on opens.
      const resting =
        target.kind === "folder" ? target.folder.id : root ? "" : null;
      if (resting !== null) {
        if (folderSince?.id !== resting)
          folderSince = { id: resting, at: Date.now() };
        else if (Date.now() - folderSince.at >= FOLDER_DWELL_MS) {
          element
            ?.querySelector<HTMLElement>(
              '.folder-toggle[aria-expanded="false"]',
            )
            ?.click();
          folderSince = { id: resting, at: Infinity };
        }
      } else folderSince = null;
      const { clientX: x, clientY: y } = event;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setHolding({ held, target, x, y }));
    };
    const leave = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      // Out of the window: no element to go to, or the edge was crossed.
      const outside =
        event.relatedTarget === null &&
        (event.clientX <= 0 ||
          event.clientY <= 0 ||
          event.clientX >= innerWidth ||
          event.clientY >= innerHeight);
      if (outside) {
        cancelled = false;
        stop();
      }
    };
    /** Where the files landed flashes once, under 200 ms. */
    const flash = (element: HTMLElement | null) => {
      if (!element) {
        setLanded((n) => n + 1);
        setTimeout(() => setLanded(0), 200);
        return;
      }
      element.setAttribute("data-file-landed", "");
      setTimeout(() => element.removeAttribute("data-file-landed"), 200);
    };
    const drop = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      if (ownDrop(event)) {
        stop();
        return;
      }
      event.preventDefault();
      const transfer = event.dataTransfer!;
      const { target, element, own } = decide(event);
      const wasCancelled = cancelled;
      cancelled = false;
      stop();
      if (wasCancelled) return;
      flash(element);
      const changed = () => invalidateLibraryContents(queries);
      if (target.kind === "row") {
        const file = transfer.files[0];
        if (!file) return;
        void track(
          {
            title: `补充 PDF · 《${target.title}》`,
            stage: `正在上传 ${file.name}`,
            kind: "supplement",
            literatureIds: [target.id],
          },
          () => supplementPdf(api, target.id, file),
          (outcome) => ({
            result: outcome.text,
            actions: supplementActions(target.id, outcome),
          }),
          (error) => ({ reason: `补充 PDF 失败：${errorMessage(error)}` }),
        ).then(changed);
        return;
      }
      // Read during the drop: the browser empties the transfer after it.
      const taker = own ? latest.current.page : null;
      void droppedFiles(transfer).then<unknown>((files) =>
        taker
          ? taker.take(files)
          : importDropped(api, files, target.folder, changed),
      );
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      cancelled = true;
      stop();
    };
    // A drag coming into the window from outside starts afresh after an Esc.
    const enter = (event: DragEvent) => {
      if (event.relatedTarget === null) cancelled = false;
      over(event);
    };
    window.addEventListener("dragover", over);
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
      window.removeEventListener("keydown", key);
      stop();
    };
  }, [enabled, api, queries, setHolding]);
  if (!holding)
    return landed ? (
      <div key={landed} className="file-drop-landed" aria-hidden="true" />
    ) : null;
  const label =
    holding.target.kind === "library" &&
    !holding.target.folder &&
    holding.held.files === 0
      ? "松开导入文献库"
      : dropLabel(holding.target, holding.held);
  return (
    <div className="file-drop" aria-hidden="true">
      <p
        className="file-drop-label"
        data-target={holding.target.kind}
        style={{
          transform: `translate(${Math.min(holding.x + 18, innerWidth - 300)}px, ${Math.min(holding.y + 18, innerHeight - 48)}px)`,
        }}
      >
        {label}
      </p>
    </div>
  );
}
