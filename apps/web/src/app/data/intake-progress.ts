import type { IntakeBatch, IntakeBatchSummary } from "@sciretriever/contracts";
import { ApiError, type ApiClient } from "./api.js";
import { intakeRoute, readSummary, type BatchSummary } from "./imports.js";
import { isCollecting, isOpen, readIntakeBatch } from "./intake-batches.js";
import {
  hiddenInFolder,
  planDrop,
  refusedInWindow,
  skippedByBatch,
  skippedListing,
  sortDrop,
  submitBatch,
  type DropPlan,
  type DroppedExport,
  type DroppedFile,
  type PlannedBatch,
} from "./intake-drop.js";
import { PHASE_WORDS, batchPhase, type IntakePhase } from "./intake-words.js";
import {
  isEnded,
  progress as shellProgress,
  type ProgressAction,
  type ProgressStore,
} from "./progress.js";
import { navigate } from "./url.js";
import { emptyQuery } from "./library.js";
import { errorMessage, intakeStrings } from "../strings.js";

/**
 * Intake in “进行中” (page specs “进行中”, “把文件拖进网页”): files sent,
 * papers recognized, then taken in by the service on its own (ADR 0079: no
 * confirmation, no decisions; technical 03 6.4.2). Every step has its way
 * back on the item: 取消 while nothing is written, 停止 while papers are
 * written, 撤销 once they are in.
 */
export interface FolderRef {
  readonly id: string;
  readonly label: string;
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The batch's papers in the library. */
const viewBatch = (batch: string): ProgressAction => ({
  label: "查看",
  run: () =>
    navigate(
      {
        view: "lib",
        literature: null,
        query: JSON.stringify({ ...emptyQuery(), intake_batch_ids: [batch] }),
        sort: null,
      },
      { clearSource: true },
    ),
});
const openBatchPage = (batch: string): ProgressAction => ({
  label: "打开批次",
  run: () => navigate({ view: "disc", literature: null, session: batch }),
});
/** 撤销: the withdrawal of the whole batch, its estimate shown first. */
const undo = (batch: string, label: string): ProgressAction => ({
  label: "撤销",
  run: () => {},
  withdraw: { batch, label },
});

/** Technical 03 6.4.6, steps 1–3, in the page's words. */
const STEPS: Readonly<Record<string, string>> = {
  "1": "查找标识",
  "2": "按标识获取书目",
  "3": "按标题查找",
};
/** `recognition` of a preview answer: how far, and the current step if told. */
export function readRecognition(value: unknown): {
  state: string;
  recognized: number;
  total: number;
  step: string;
  file: string;
} {
  const r =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  const current =
    r.current && typeof r.current === "object"
      ? (r.current as Record<string, unknown>)
      : null;
  const number = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) ? v : 0;
  return {
    state: typeof r.state === "string" ? r.state : "idle",
    recognized: number(r.recognized),
    total: number(r.total),
    step: current ? (STEPS[String(current.step)] ?? "") : "",
    file:
      current && typeof current.file_name === "string" ? current.file_name : "",
  };
}
/** 取消 of a batch not yet written: nothing it holds stays. */
function cancelBatch(
  api: ApiClient,
  batch: () => string | null,
  item: string,
  store: ProgressStore,
  before?: () => void,
): ProgressAction {
  return {
    label: "取消",
    confirm: {
      title: "取消本次导入？",
      description: "已上传的文件将删除，文献库中不保留任何内容。",
      confirmLabel: "取消导入",
    },
    run: async () => {
      before?.();
      const id = batch();
      if (id) await api.call(intakeRoute(id, "cancel"), {});
      store.finish(item, PHASE_WORDS.cancelled);
    },
  };
}
/** 停止 while papers are written: those already in stay. */
function stopBatch(api: ApiClient, batch: string): ProgressAction {
  return {
    label: "停止",
    confirm: {
      title: "停止入库？",
      description: "已入库的文献予以保留，其余不再入库。",
      confirmLabel: "停止",
    },
    run: async () => {
      await api.call(intakeRoute(batch, "cancel"), {});
    },
  };
}

/** “导入 · 名称 到「文件夹」”: the batch by its name, where it goes. */
export const intakeTitle = (label: string, folder: { label: string } | null) =>
  `导入 · ${label}${folder ? ` 到「${folder.label}」` : ""}`;

/**
 * “已入库 n 篇，放进了「X」，b 篇本来就在，其中 c 篇疑似重复”, its clauses
 * only when they hold (page specs “把文件拖进网页”). A batch that built the
 * folders' layout says “已按文件夹层级归入，新建 c 个文件夹” instead of
 * the target's name, the new-folder clause only when c > 0 (technical 03
 * 6.4.18).
 */
export function importedText(
  counts: IntakeBatch["counts"],
  folder: FolderRef | null,
  layout: BatchSummary["path_folders"] = null,
) {
  const taken =
    counts.created + counts.enriched + counts.matched + counts.restored;
  const already = counts.enriched + counts.matched;
  const similar = counts.possible_duplicates;
  const built = layout ? layout.created + layout.reused : 0;
  const placed = !taken
    ? ""
    : layout && built
      ? `，已按文件夹层级归入${layout.created ? `，新建 ${layout.created.toLocaleString()} 个文件夹` : ""}`
      : folder
        ? `，已放入「${folder.label}」`
        : "";
  return {
    taken,
    text: `${PHASE_WORDS.imported} ${taken.toLocaleString()} 篇${placed}${
      already ? `，${already.toLocaleString()} 篇原已在文献库中` : ""
    }${similar ? `，其中 ${similar.toLocaleString()} 篇疑似重复` : ""}`,
  };
}
/** The folders a batch built from the files' layout, read from its report. */
async function layoutOf(
  api: ApiClient,
  status: IntakeBatch,
): Promise<BatchSummary["path_folders"]> {
  if (!status.request.path_folders) return null;
  try {
    const value = await api.call(intakeRoute(status.batch_id, "report"), {
      limit: 1,
    });
    return readSummary(value.summary).path_folders;
  } catch {
    // The result still says what came in; the folders are in the sidebar.
    return null;
  }
}

/**
 * A batch followed until its end: recognition, the papers taken in by the
 * service, then the result with 查看 and 撤销. The service fills the batch's
 * target folder; the page never does. Recognition has been started (the
 * preview asked once) before this follows it.
 */
export async function followIntake(
  api: ApiClient,
  batch: string,
  item: string,
  folder: FolderRef | null,
  onChanged: () => void,
  store: ProgressStore = shellProgress,
): Promise<void> {
  const gone = () => {
    const current = store.get().items.find((i) => i.id === item);
    return !current || isEnded(current);
  };
  let wait = 1000;
  // Reads of a collecting batch with nothing to recognize: it holds nothing.
  let idle = 0;
  try {
    for (;;) {
      if (gone()) return;
      const started = Date.now();
      const status = await readIntakeBatch(api, batch);
      if (gone()) return;
      // Named by the batch once its files are in (technical 03 “批次的默认名称”).
      if (status.state !== "collecting")
        store.update(item, { title: intakeTitle(status.label, folder) });
      if (
        status.state === "collecting" ||
        status.state === "awaiting-confirmation"
      ) {
        // Read only: recognition goes on in the service by itself.
        const value = await previewOf(api, batch);
        // Taken in by the service since it was read: read it again.
        if (!value) continue;
        const recognition = readRecognition(value.recognition);
        if (recognition.state === "running") {
          idle = 0;
          store.update(item, {
            stage: PHASE_WORDS.recognizing,
            count:
              recognition.total > 0
                ? { done: recognition.recognized, total: recognition.total }
                : null,
            detail: recognition.step,
            actions: [cancelBatch(api, () => batch, item, store)],
          });
        } else if (++idle >= 10) {
          // Recognized long since and still collecting: an empty batch
          // stays so (technical 03 6.4.2); there is nothing to take in.
          return store.fail(item, "未上传可入库的内容", [
            cancelBatch(api, () => batch, item, store),
          ]);
        } else
          store.update(item, {
            stage: PHASE_WORDS.importing,
            count: null,
            detail: "",
            actions: [stopBatch(api, batch)],
          });
      } else if (status.state === "running") {
        const p = status.progress;
        store.update(item, {
          stage: PHASE_WORDS.importing,
          count:
            p && p.total_items > 0
              ? { done: p.processed_items, total: p.total_items }
              : null,
          detail: "",
          actions: [stopBatch(api, batch)],
        });
      } else {
        onChanged();
        return endIntake(
          batch,
          item,
          folder,
          status,
          store,
          await layoutOf(api, status),
        );
      }
      wait = Math.max(1000, Math.min(10_000, (Date.now() - started) * 2));
      await pause(wait);
    }
  } catch (error) {
    store.fail(item, `入库失败：${errorMessage(error)}`, [
      openBatchPage(batch),
    ]);
  }
}
/**
 * A batch's preview, or null once it is no longer collecting: the service
 * takes a batch in on its own once recognized, between a read and this.
 */
async function previewOf(api: ApiClient, batch: string) {
  try {
    return await api.call(intakeRoute(batch, "preview"), {});
  } catch (error) {
    if (error instanceof ApiError && error.code === "intake-batch-state")
      return null;
    throw error;
  }
}
/** The batch ended: the result with its way back. */
function endIntake(
  batch: string,
  item: string,
  folder: FolderRef | null,
  status: IntakeBatch,
  store: ProgressStore,
  layout: BatchSummary["path_folders"],
) {
  const { taken, text } = importedText(status.counts, folder, layout);
  const label = status.label;
  if (status.state === "withdrawn")
    return store.finish(item, PHASE_WORDS.withdrawn, [openBatchPage(batch)]);
  if (status.state === "cancelled")
    return taken
      ? store.finish(item, `已停止，${text}`, [
          viewBatch(batch),
          undo(batch, label),
        ])
      : store.finish(item, PHASE_WORDS.cancelled);
  if (status.result === "failed" || status.result === "interrupted")
    return store.fail(
      item,
      `${PHASE_WORDS[status.result]}${taken ? `，${text}` : ""}`,
      [openBatchPage(batch)],
    );
  store.finish(
    item,
    text,
    taken ? [viewBatch(batch), undo(batch, label)] : [openBatchPage(batch)],
  );
}

/**
 * Starts recognition of a batch whose files are in (the one preview that
 * does: technical 03 6.4.2), then follows it to its end.
 */
export async function startIntake(
  api: ApiClient,
  batch: string,
  item: string,
  folder: FolderRef | null,
  onChanged: () => void,
  store: ProgressStore = shellProgress,
): Promise<void> {
  store.update(item, {
    state: "running",
    stage: PHASE_WORDS.recognizing,
    count: null,
    detail: "",
    actions: [cancelBatch(api, () => batch, item, store)],
  });
  try {
    await api.call(intakeRoute(batch, "preview"), {});
  } catch (error) {
    store.fail(item, `启动识别失败：${errorMessage(error)}`, [
      openBatchPage(batch),
    ]);
    return;
  }
  await followIntake(api, batch, item, folder, onChanged, store);
}

/**
 * Files dropped into the window (page specs “把文件拖进网页”): read, sorted
 * into batches (technical 03 6.4.19), each batch's files sent, the papers
 * recognized and taken in by the service, into the target folder kept on
 * every batch, while the person stays where they are. “正在读取文件” until
 * the drop is sorted. Skipped files are never sent; the first item lists
 * them. Gives the batches made.
 */
export async function importDropped(
  api: ApiClient,
  files: readonly DroppedFile[],
  folder: FolderRef | null,
  onChanged: () => void,
  store: ProgressStore = shellProgress,
): Promise<string[]> {
  const visible = files.filter((f) => !hiddenInFolder(f));
  const pdfLike = visible.filter((f) => /\.pdf$/iu.test(f.file.name)).length;
  const what =
    pdfLike === visible.length
      ? `${visible.length.toLocaleString()} 个 PDF`
      : `${visible.length.toLocaleString()} 个文件`;
  const item = store.start({
    title: `导入 ${what}${folder ? ` 到「${folder.label}」` : ""}`,
    stage: "正在读取文件",
    kind: "intake",
  });
  let plan: DropPlan;
  try {
    plan = planDrop(await sortDrop(visible), refusedInWindow);
  } catch (error) {
    store.fail(item, `读取文件失败：${errorMessage(error)}`);
    return [];
  }
  return importPlan(api, plan, { folder, onChanged, store, item });
}

/** A batch's item before the batch has its name: “导入 n 个 PDF”, “导入 a.bib”. */
export const plannedTitle = (
  planned: PlannedBatch,
  folder: { label: string } | null,
) =>
  `导入 ${
    planned.export
      ? planned.export.file.name
      : `${planned.pdfs.length.toLocaleString()} 个 PDF`
  }${folder ? ` 到「${folder.label}」` : ""}`;

export interface PlanOptions {
  /** The target folder of every batch of the drop. */
  readonly folder: FolderRef | null;
  readonly onChanged: () => void;
  readonly store?: ProgressStore;
  /** The item started while the files were read: it follows the first batch. */
  readonly item?: string;
  /** The format an export goes in; the recognized one unless chosen. */
  readonly formatOf?: (exported: DroppedExport) => string | null;
}
/**
 * A drop sorted into batches (technical 03 6.4.19), each followed in its own
 * item (page specs “把文件拖进网页”): the file batch first, then the
 * exports' batches. The files skipped, and why exports were not paired, are
 * told in the first item. With no batch at all, that item says why.
 */
export async function importPlan(
  api: ApiClient,
  plan: DropPlan,
  options: PlanOptions,
): Promise<string[]> {
  const { folder, onChanged } = options;
  const store = options.store ?? shellProgress;
  const formatOf =
    options.formatOf ?? ((exported: DroppedExport) => exported.format);
  const listing = skippedListing(plan);
  const first =
    options.item ??
    store.start({
      title: plan.batches[0] ? plannedTitle(plan.batches[0], folder) : "导入",
      stage: "正在读取文件",
      kind: "intake",
    });
  store.update(first, {
    listing,
    notes: plan.ambiguous ? [intakeStrings.ambiguousExports] : [],
  });
  if (!plan.batches.length) {
    store.fail(first, intakeStrings.nothingToImport);
    return [];
  }
  // The later batches' items, started last to first: newest show on top,
  // so they read in the batches' order under one another.
  const items = plan.batches.map(() => first);
  for (let at = plan.batches.length - 1; at > 0; at--)
    items[at] = store.start({
      title: plannedTitle(plan.batches[at]!, folder),
      stage: PHASE_WORDS.sending,
      kind: "intake",
    });
  const made = await Promise.all(
    plan.batches.map((planned, at) =>
      runBatch(
        api,
        planned,
        planned.export ? formatOf(planned.export) : null,
        items[at]!,
        folder,
        onChanged,
        store,
        (id) => {
          // The first batch's page tells the skipped files too.
          if (at === 0 && listing) skippedByBatch.set(id, listing);
        },
      ),
    ),
  );
  return made.filter((id): id is string => !!id);
}

/** One batch of a drop: made, its files sent, then followed to its end. */
async function runBatch(
  api: ApiClient,
  planned: PlannedBatch,
  format: string | null,
  item: string,
  folder: FolderRef | null,
  onChanged: () => void,
  store: ProgressStore,
  onCreated: (batch: string) => void,
): Promise<string | null> {
  const sending = new AbortController();
  let batch: string | null = null;
  store.update(item, {
    title: plannedTitle(planned, folder),
    stage: PHASE_WORDS.sending,
    count: planned.pdfs.length ? { done: 0, total: planned.pdfs.length } : null,
    actions: [
      cancelBatch(
        api,
        () => batch,
        item,
        store,
        () => sending.abort(),
      ),
    ],
  });
  try {
    await submitBatch(
      api,
      planned,
      format,
      (done, total) => {
        if (!sending.signal.aborted)
          store.update(item, {
            stage: PHASE_WORDS.sending,
            count: total > 0 ? { done, total } : null,
          });
      },
      {
        // The target folder is the batch's: the service fills it.
        ...(folder ? { folderIds: [folder.id] } : {}),
        signal: sending.signal,
        onCreated: (id) => {
          batch = id;
          store.update(item, { batch: id });
          onCreated(id);
        },
      },
    );
  } catch (error) {
    if (!sending.signal.aborted)
      store.fail(item, `导入失败：${errorMessage(error)}`);
    return batch;
  }
  if (!batch) return null;
  onChanged();
  // Its files are in and recognition started: the service goes on alone.
  store.update(item, {
    stage: PHASE_WORDS.recognizing,
    count: null,
    actions: [cancelBatch(api, () => batch, item, store)],
  });
  await followIntake(api, batch, item, folder, onChanged, store);
  return batch;
}

/**
 * Nothing recognized yet: the batch's files are still being sent. Named
 * lines (`lookup`) are recognized once asked, so they never wait here.
 */
function stillSending(batch: IntakeBatchSummary): boolean {
  const recognition = batch.recognition?.state ?? null;
  return (
    isCollecting(batch) &&
    recognition !== "running" &&
    recognition !== "done" &&
    batch.request.format !== "lookup"
  );
}
/** This page is sending the batch's files now: its item has not ended. */
export function sendingHere(
  batch: string,
  store: ProgressStore = shellProgress,
): boolean {
  const item = store.byBatch(batch);
  return !!item && !isEnded(item);
}
/**
 * “已中断” (page specs “进行中”, “任务与 Agent 会话”): files sent from a web
 * page, nothing recognized, and this page not sending them, so the page
 * that sent them was closed. Not in progress: it waits for “入库已上传的
 * 文件” or “取消”. Files still sent by another client (an Agent, the CLI)
 * are that client's, and in progress.
 */
export function sendingStopped(
  batch: IntakeBatchSummary,
  here: boolean,
): boolean {
  return stillSending(batch) && batch.initiated_by === "local:web" && !here;
}
/**
 * A batch not yet ended, in the words “进行中” uses for it: named lines are
 * being recognized from the start, a stopped sending is “已中断”.
 */
export function openBatchPhase(
  batch: IntakeBatchSummary,
  here: boolean,
): IntakePhase {
  if (sendingStopped(batch, here)) return "interrupted";
  const phase = batchPhase(batch);
  return phase === "sending" && !stillSending(batch) ? "recognizing" : phase;
}
/**
 * The batches the task page lists: not a day's open batch (网页收藏, 补充文件;
 * technical 03 6.4.2 “开放批次”), which stays `running` all day while each
 * item it gets is taken in at once, so it is no work in progress; nor one
 * read as ended though stored as running (its owning process died).
 */
export const taskBatches = (batches: readonly IntakeBatchSummary[]) =>
  batches.filter((batch) => isOpen(batch) && batch.confirmation !== "per-item");
/** The listed batches in progress: “已中断” ones are not. */
export const runningBatchCount = (
  batches: readonly IntakeBatchSummary[],
  store: ProgressStore = shellProgress,
) =>
  taskBatches(batches).filter(
    (batch) => !sendingStopped(batch, sendingHere(batch.batch_id, store)),
  ).length;

/**
 * The batches still being formed, whoever started them, read from the
 * service when the page opens and now and then, so a reload keeps them
 * (page specs “进行中”): one being recognized or taken in runs and is
 * followed to its end; one sent from this web page whose sending stopped
 * (the page closed before recognition began) is a result held until
 * “入库已交的” or “取消” is pressed. Recognition is never started here
 * without that press. A held batch no longer in the list leaves.
 */
export function syncCollectingBatches(
  api: ApiClient,
  batches: readonly IntakeBatchSummary[],
  readAt: number,
  onChanged: () => void,
  store: ProgressStore = shellProgress,
  folderName: (id: string) => string | null = () => null,
): void {
  const listed = new Set<string>(batches.map((b) => b.batch_id));
  for (const item of store.get().items)
    if (
      item.batch &&
      item.held &&
      !listed.has(item.batch) &&
      (item.endedAt ?? 0) < readAt
    )
      store.dismiss(item.id);
  for (const batch of batches) {
    if (store.byBatch(batch.batch_id)) continue;
    // The first target folder kept on the batch, by its name.
    const folderId = batch.folder_ids[0];
    const named = folderId ? folderName(folderId) : null;
    const folder = folderId && named ? { id: folderId, label: named } : null;
    const title = intakeTitle(batch.label, folder);
    const recognition = batch.recognition?.state ?? null;
    // Recognized or being recognized (named lines once asked): followed.
    if (!stillSending(batch)) {
      const item = store.start({
        title,
        stage:
          recognition === "done"
            ? PHASE_WORDS.importing
            : PHASE_WORDS.recognizing,
        kind: "intake",
        batch: batch.batch_id,
        local: false,
      });
      void followIntake(api, batch.batch_id, item, folder, onChanged, store);
      continue;
    }
    // Another client still sending (an Agent, the CLI): not this page's.
    if (!sendingStopped(batch, false)) continue;
    const files = batch.file_items;
    const item = store.start({
      title,
      stage: PHASE_WORDS.sending,
      kind: "intake",
      batch: batch.batch_id,
      local: false,
    });
    const cancel = cancelBatch(api, () => batch.batch_id, item, store);
    store.finish(
      item,
      files
        ? `已上传 ${files.toLocaleString()} 个文件后中断`
        : "上传文件中途中断",
      [
        {
          label: "入库已上传的文件",
          primary: true,
          run: () => {
            // Pressed: the held result leaves, and the batch runs anew.
            store.dismiss(item);
            const next = store.start({
              title,
              stage: PHASE_WORDS.recognizing,
              kind: "intake",
              batch: batch.batch_id,
            });
            return startIntake(
              api,
              batch.batch_id,
              next,
              folder,
              onChanged,
              store,
            );
          },
        },
        cancel,
      ],
      true,
    );
  }
}
