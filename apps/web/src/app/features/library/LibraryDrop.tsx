import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { navigate } from "../../data/url.js";
import { manageFolder } from "../../data/folders.js";
import {
  intakeRoute,
  isActive,
  readResult,
  readSummary,
} from "../../data/imports.js";
import { readIntakeBatch } from "../../data/intake-batches.js";
import {
  droppedFiles,
  dropProblem,
  hiddenInFolder,
  sortDrop,
  submitDrop,
} from "../../data/intake-drop.js";
import { errorMessage } from "../../strings.js";

/** The card's stages (page specs “把文件拖进文献库导入”). */
type Stage =
  | { kind: "reading"; files: number }
  | { kind: "sending"; done: number; total: number }
  | { kind: "recognizing"; batch: string }
  | {
      kind: "recognized";
      batch: string;
      found: number;
      inLibrary: number;
      deciding: number;
    }
  | { kind: "confirming"; batch: string }
  | { kind: "done"; batch: string; added: number; folder: string | null }
  | { kind: "failed"; batch: string | null; message: string };
interface Job {
  readonly stage: Stage;
  /** Files not recognized: never sent, listed on the card. */
  readonly unknown: readonly string[];
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Drag carries files (not a row or a folder of the sidebar). */
const carriesFiles = (event: globalThis.DragEvent) =>
  !!event.dataTransfer?.types.includes("Files");
/** Over a row: the row's own drop (补充 PDF) takes it. */
const overRow = (event: globalThis.DragEvent) =>
  !!(event.target as Element | null)?.closest?.(".paper-row");

/**
 * Files dropped on the library list are imported (page specs “把文件拖进文献库
 * 导入”): the same intake as 找文献 → 文件 — one file batch, its files sent,
 * the papers recognized — while the reader stays in the library. A card at
 * the bottom right follows it, with 确认入库 and 打开批次; in a folder the
 * confirmed papers also go into it. A drop on a row stays that row's
 * supplement PDF.
 */
export function LibraryDrop({
  folder,
  children,
}: {
  folder: { id: string; label: string } | null;
  children: ReactNode;
}) {
  const api = useApi(),
    queries = useQueryClient();
  const box = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState<{
    files: number;
    rect: DOMRect;
  } | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  // Esc takes the layer away while files are held over the list.
  useEffect(() => {
    if (!over) return;
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOver(null);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [over]);
  const set = (stage: Stage, unknown?: readonly string[]) => {
    if (alive.current)
      setJob((was) => ({ stage, unknown: unknown ?? was?.unknown ?? [] }));
  };
  /** Recognition of the batch: read again until it is done. */
  const recognize = async (batch: string) => {
    set({ kind: "recognizing", batch });
    for (;;) {
      const value = await api.call(intakeRoute(batch, "preview"), {});
      const state =
        value.recognition && typeof value.recognition === "object"
          ? (value.recognition as { state?: unknown }).state
          : null;
      if (state !== "running") {
        const records = readSummary(value.summary).records;
        set({
          kind: "recognized",
          batch,
          found:
            records.created +
            records.enriched +
            records.matched +
            records.pending_decision +
            records.possible_duplicates,
          inLibrary: records.matched + records.enriched,
          // Unpaired files and possible duplicates wait for a decision.
          deciding: records.pending_decision + records.possible_duplicates,
        });
        return;
      }
      await pause(1500);
      if (!alive.current) return;
    }
  };
  const take = async (transfer: DataTransfer) => {
    // Read during the drop: the browser empties the transfer after it.
    const files = await droppedFiles(transfer);
    set({ kind: "reading", files: files.length }, []);
    const sorted = await sortDrop(files.filter((f) => !hiddenInFolder(f)));
    const unknown = sorted.unknown.map((item) => item.file.name);
    const problem = dropProblem(sorted);
    const exported = sorted.exports[0];
    if (problem || (exported && !exported.format)) {
      set(
        {
          kind: "failed",
          batch: null,
          message:
            problem ??
            "没能识别导出文件的格式，请到“找文献 → 文件”里选择格式后再放入。",
        },
        unknown,
      );
      return;
    }
    try {
      set({ kind: "sending", done: 0, total: sorted.pdfs.length }, unknown);
      const batch = await submitDrop(
        api,
        sorted,
        exported?.format ?? null,
        (done, total) => set({ kind: "sending", done, total }),
      );
      void queries.invalidateQueries({
        queryKey: ["library", "intake-batches"],
      });
      await recognize(batch);
    } catch (error) {
      set({ kind: "failed", batch: null, message: errorMessage(error) });
    }
  };
  /** 确认入库: the papers that need no decision; in a folder, into it too. */
  const confirm = async (batch: string) => {
    set({ kind: "confirming", batch });
    try {
      await api.call(intakeRoute(batch, "confirm"), {});
      for (;;) {
        const status = await readIntakeBatch(api, batch);
        if (!isActive(status)) break;
        await pause(1000);
        if (!alive.current) return;
      }
      const value = await api.call(intakeRoute(batch, "report"), {
        limit: 200,
      });
      const ids = [
        ...new Set(
          (Array.isArray(value.items) ? value.items : [])
            .map(readResult)
            .filter((r) =>
              ["created", "enriched", "matched", "restored"].includes(
                r.disposition,
              ),
            )
            .flatMap((r) => (r.literature_id ? [r.literature_id] : [])),
        ),
      ];
      if (folder && ids.length)
        await manageFolder(api, {
          operation: "add",
          request: { folder_id: folder.id, literature_ids: ids.slice(0, 1000) },
        });
      void queries.invalidateQueries({ queryKey: ["library"] });
      void queries.invalidateQueries({ queryKey: ["folders"] });
      set({
        kind: "done",
        batch,
        added: ids.length,
        folder: folder?.label ?? null,
      });
    } catch (error) {
      set({ kind: "failed", batch, message: errorMessage(error) });
    }
  };
  const busy =
    !!job &&
    ["reading", "sending", "recognizing", "confirming"].includes(
      job.stage.kind,
    );
  // The list area is the whole results region, down to the window's foot:
  // a short list leaves room below its rows that is still the list.
  const latest = useRef({ busy, over: !!over, take });
  latest.current = { busy, over: !!over, take };
  useEffect(() => {
    const region = box.current?.closest<HTMLElement>(".library-results-region");
    if (!region) return;
    const area = () => {
      const r = region.getBoundingClientRect(),
        bottom = Math.min(r.bottom, innerHeight);
      return new DOMRect(r.left, r.top, r.width, Math.max(0, bottom - r.top));
    };
    const dragover = (event: globalThis.DragEvent) => {
      if (!event.dataTransfer || !carriesFiles(event)) return;
      if (overRow(event)) {
        setOver(null);
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      if (!latest.current.over) {
        const files = [...event.dataTransfer.items].filter(
          (item) => item.kind === "file",
        ).length;
        setOver({ files, rect: area() });
      }
    };
    const dragleave = (event: globalThis.DragEvent) => {
      if (!region.contains(event.relatedTarget as Node | null)) setOver(null);
    };
    const drop = (event: globalThis.DragEvent) => {
      if (!event.dataTransfer || !carriesFiles(event) || overRow(event)) return;
      event.preventDefault();
      setOver(null);
      if (latest.current.busy) return;
      void latest.current.take(event.dataTransfer);
    };
    region.addEventListener("dragover", dragover);
    region.addEventListener("dragleave", dragleave);
    region.addEventListener("drop", drop);
    return () => {
      region.removeEventListener("dragover", dragover);
      region.removeEventListener("dragleave", dragleave);
      region.removeEventListener("drop", drop);
    };
  }, []);
  return (
    <div ref={box} className="library-drop">
      {children}
      {over ? (
        <div
          className="library-drop-layer"
          aria-hidden="true"
          style={{
            top: over.rect.top,
            left: over.rect.left,
            width: over.rect.width,
            height: over.rect.height,
          }}
        >
          <p>
            {folder
              ? `松开即导入到「${folder.label}」`
              : `松开即导入 ${over.files.toLocaleString()} 个文件`}
          </p>
        </div>
      ) : null}
      {job ? (
        <DropCard
          job={job}
          onConfirm={(batch) => void confirm(batch)}
          onClose={() => setJob(null)}
        />
      ) : null}
    </div>
  );
}

function DropCard({
  job,
  onConfirm,
  onClose,
}: {
  job: Job;
  onConfirm: (batch: string) => void;
  onClose: () => void;
}) {
  const { stage } = job;
  const batch = "batch" in stage ? stage.batch : null;
  const open = batch ? (
    <Button variant="text" onPress={() => navigate({ session: batch })}>
      打开批次
    </Button>
  ) : null;
  const line =
    stage.kind === "reading"
      ? `正在读取 ${stage.files.toLocaleString()} 个文件…`
      : stage.kind === "sending"
        ? `正在读取 ${stage.total.toLocaleString()} 个文件…（已交 ${stage.done.toLocaleString()}）`
        : stage.kind === "recognizing"
          ? "正在认篇…"
          : stage.kind === "recognized"
            ? `认出 ${stage.found.toLocaleString()} 篇${stage.inLibrary ? `，其中 ${stage.inLibrary.toLocaleString()} 篇已在文献库` : ""}${stage.deciding ? `；${stage.deciding.toLocaleString()} 篇需要你决定` : ""}`
            : stage.kind === "confirming"
              ? "正在入库…"
              : stage.kind === "done"
                ? `已入库 ${stage.added.toLocaleString()} 篇${stage.folder ? `，放进了「${stage.folder}」` : ""}`
                : `没有导入：${stage.message}`;
  const settled = ["recognized", "done", "failed"].includes(stage.kind);
  return (
    <section className="library-drop-card" role="status" aria-label="拖入导入">
      <p className="library-drop-line">{line}</p>
      {job.unknown.length ? (
        <ul className="library-drop-unknown">
          {job.unknown.map((name, i) => (
            <li key={`${name}:${i}`}>没有识别出这个文件的格式：{name}</li>
          ))}
        </ul>
      ) : null}
      {stage.kind === "recognized" || settled ? (
        <div className="library-drop-actions">
          {stage.kind === "recognized" ? (
            <>
              <Button
                variant="primary"
                size="compact"
                isDisabled={stage.found - stage.deciding <= 0}
                onPress={() => onConfirm(stage.batch)}
              >
                确认入库
              </Button>
              {stage.deciding ? (
                <span className="ui-description">
                  其余 {stage.deciding.toLocaleString()} 篇在批次页决定
                </span>
              ) : null}
            </>
          ) : null}
          {open}
          {settled ? (
            <Button variant="text" onPress={onClose}>
              关闭
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
