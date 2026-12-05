import type { IntakeBatch } from "@sciretriever/contracts";
import type { ApiClient } from "./api.js";
import { intakeRoute, readResult, readSummary } from "./imports.js";
import { readIntakeBatch } from "./intake-batches.js";
import {
  dropProblem,
  hiddenInFolder,
  sortDrop,
  submitDrop,
  type DroppedFile,
} from "./intake-drop.js";
import {
  AFTER_RECOGNITION,
  extrasOf,
  rememberAfterRecognition,
  type WaitingBatch,
} from "./intake-mode.js";
import { PHASE_WORDS } from "./intake-words.js";
import { manageFolder } from "./folders.js";
import {
  isEnded,
  progress as shellProgress,
  type ProgressAction,
  type ProgressStore,
} from "./progress.js";
import { navigate } from "./url.js";
import { emptyQuery } from "./library.js";
import { errorMessage } from "../strings.js";

/**
 * Intake in “进行中” (page specs “进行中”, “把文件拖进网页”): files sent,
 * papers recognized, then taken in — by the service on its own for PDFs
 * dropped into the page (technical 03 “三种确认方式”), or once you confirm.
 * Every step has its way back on the item: 取消 while nothing is written,
 * 停止 while papers are written, 撤销 once they are in.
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
/** The batch page, at its “需要决定”. */
export function openDecisions(batch: string) {
  navigate({ view: "disc", literature: null, session: batch });
  const until = Date.now() + 5000;
  const look = () => {
    const heading = document.getElementById("batch-decide");
    if (heading) heading.scrollIntoView({ block: "start" });
    else if (Date.now() < until) setTimeout(look, 100);
  };
  setTimeout(look, 0);
}
const decide = (batch: string): ProgressAction => ({
  label: "决定",
  primary: true,
  run: () => openDecisions(batch),
});
/** 撤销: the withdrawal of the whole batch, its estimate shown first. */
const undo = (batch: string, label: string): ProgressAction => ({
  label: "撤销",
  run: () => {},
  withdraw: { batch, label },
});

/** The batch's name in an answer that carries the batch. */
const batchLabel = (batch: unknown) =>
  batch &&
  typeof batch === "object" &&
  typeof (batch as { label?: unknown }).label === "string"
    ? (batch as { label: string }).label
    : "";

/** Technical 03 6.4.6, steps 1–3, in the page's words. */
const STEPS: Readonly<Record<string, string>> = {
  "1": "找标识",
  "2": "用标识取书目",
  "3": "用标题找",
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
/** “认出 a 篇，其中 b 篇已在文献库；c 篇等你决定”, zero clauses left out. */
export function recognizedText(
  found: number,
  inLibrary: number,
  deciding: number,
) {
  return `认出 ${found.toLocaleString()} 篇${inLibrary ? `，其中 ${inLibrary.toLocaleString()} 篇已在文献库` : ""}${deciding ? `；${deciding.toLocaleString()} 篇等你决定` : ""}`;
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
      title: "取消这次导入？",
      description: "交来的文件删除，文献库里什么也不留。",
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
      description: "已经入库的文献留下，其余的不再入库。",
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

/** “已入库 n 篇，放进了「X」，b 篇本来就在”, its clauses only when they hold. */
export function importedText(
  counts: IntakeBatch["counts"],
  folder: FolderRef | null,
) {
  const taken =
    counts.created + counts.enriched + counts.matched + counts.restored;
  const already = counts.enriched + counts.matched;
  return {
    taken,
    text: `${PHASE_WORDS.imported} ${taken.toLocaleString()} 篇${
      folder && taken ? `，放进了「${folder.label}」` : ""
    }${already ? `，${already.toLocaleString()} 篇本来就在` : ""}`,
  };
}

/**
 * A batch followed until its end: recognition while it waits for the
 * service (or for you), the papers taken in, then the result with 查看 and
 * 撤销 — or, with items left to decide, an item that waits for you.
 * `addToFolder` is the earlier path: the page puts the papers into the
 * folder itself.
 */
export async function followIntake(
  api: ApiClient,
  batch: string,
  item: string,
  folder: FolderRef | null,
  onChanged: () => void,
  store: ProgressStore = shellProgress,
  addToFolder = false,
): Promise<void> {
  const gone = () => {
    const current = store.get().items.find((i) => i.id === item);
    return !current || isEnded(current);
  };
  let wait = 1000;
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
        // A stopped recognition is not started again by asking for it.
        if (extrasOf(batch)?.recognition?.state === "cancelled")
          return waitForConfirmation(
            api,
            batch,
            item,
            folder,
            null,
            onChanged,
            store,
          );
        const value = await api.call(intakeRoute(batch, "preview"), {});
        const recognition = readRecognition(value.recognition);
        if (recognition.state === "running")
          store.update(item, {
            stage: PHASE_WORDS.recognizing,
            count:
              recognition.total > 0
                ? { done: recognition.recognized, total: recognition.total }
                : null,
            detail: recognition.step,
            actions: [cancelBatch(api, () => batch, item, store)],
          });
        else if (recognition.state === "cancelled") {
          // Recognition was stopped: the service does not confirm on its own.
          return waitForConfirmation(
            api,
            batch,
            item,
            folder,
            value,
            onChanged,
            store,
          );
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
        if (addToFolder && folder && status.state !== "withdrawn")
          await addPapersToFolder(api, batch, folder);
        onChanged();
        return endIntake(batch, item, folder, status, store);
      }
      wait = Math.max(1000, Math.min(10_000, (Date.now() - started) * 2));
      await pause(wait);
    }
  } catch (error) {
    store.fail(item, `没有入库：${errorMessage(error)}`, [
      openBatchPage(batch),
    ]);
  }
}
/** The earlier path's folder: the confirmed papers put in by the page. */
async function addPapersToFolder(
  api: ApiClient,
  batch: string,
  folder: FolderRef,
) {
  const report = await api.call(intakeRoute(batch, "report"), { limit: 200 });
  const ids = [
    ...new Set(
      (Array.isArray(report.items) ? report.items : [])
        .map(readResult)
        .filter((r) =>
          ["created", "enriched", "matched", "restored"].includes(
            r.disposition,
          ),
        )
        .flatMap((r) => (r.literature_id ? [r.literature_id] : [])),
    ),
  ];
  if (ids.length)
    await manageFolder(api, {
      operation: "add",
      request: { folder_id: folder.id, literature_ids: ids.slice(0, 1000) },
    });
}
/** The batch ended: the result with its way back, or what waits for you. */
function endIntake(
  batch: string,
  item: string,
  folder: FolderRef | null,
  status: IntakeBatch,
  store: ProgressStore,
) {
  const { taken, text } = importedText(status.counts, folder);
  const deciding = status.counts.pending_decision;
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
  if (deciding)
    return store.update(item, {
      state: "waiting",
      stage: `${text}；${deciding.toLocaleString()} 篇${PHASE_WORDS.deciding}`,
      count: null,
      detail: "",
      actions: [decide(batch), ...(taken ? [viewBatch(batch)] : [])],
    });
  store.finish(
    item,
    text,
    taken ? [viewBatch(batch), undo(batch, label)] : [openBatchPage(batch)],
  );
}

/**
 * The earlier path and a stopped recognition: what was recognized, and the
 * item waits for 确认 or 取消.
 */
function waitForConfirmation(
  api: ApiClient,
  batch: string,
  item: string,
  folder: FolderRef | null,
  preview: Record<string, unknown> | null,
  onChanged: () => void,
  store: ProgressStore,
) {
  // Its recognition stopped and not read again: only that it waits.
  if (!preview) {
    store.update(item, {
      state: "waiting",
      stage: PHASE_WORDS.confirming,
      count: null,
      detail: "",
      actions: [
        confirmAction(api, batch, item, folder, onChanged, store),
        cancelBatch(api, () => batch, item, store),
        openBatchPage(batch),
      ],
    });
    return;
  }
  const label = batchLabel(preview.batch);
  if (label) store.update(item, { title: intakeTitle(label, folder) });
  const records = readSummary(preview.summary).records;
  const found =
    records.created +
    records.enriched +
    records.matched +
    records.pending_decision +
    records.possible_duplicates;
  const deciding = records.pending_decision + records.possible_duplicates;
  store.update(item, {
    state: "waiting",
    // What it wants from you: 确认, and what waits apart for a decision.
    stage: `${recognizedText(found, records.matched + records.enriched, 0)}，${PHASE_WORDS.confirming}${
      deciding ? `；${deciding.toLocaleString()} 篇${PHASE_WORDS.deciding}` : ""
    }`,
    count: null,
    detail: "",
    actions: [
      confirmAction(
        api,
        batch,
        item,
        folder,
        onChanged,
        store,
        found - deciding,
      ),
      cancelBatch(api, () => batch, item, store),
      openBatchPage(batch),
    ],
  });
}
/** 确认: only the items that need no decision; then followed to its end. */
function confirmAction(
  api: ApiClient,
  batch: string,
  item: string,
  folder: FolderRef | null,
  onChanged: () => void,
  store: ProgressStore,
  ready = 1,
): ProgressAction {
  return {
    label: "确认",
    primary: true,
    ...(ready > 0 ? {} : { disabledReason: "没有可以直接入库的条目" }),
    run: () => void confirmIntake(api, batch, item, folder, onChanged, store),
  };
}
/** 确认 pressed here or on the batch page: the batch followed to its end. */
export async function confirmIntake(
  api: ApiClient,
  batch: string,
  item: string,
  folder: FolderRef | null,
  onChanged: () => void,
  store: ProgressStore = shellProgress,
): Promise<void> {
  store.update(item, {
    state: "running",
    stage: PHASE_WORDS.importing,
    count: null,
    detail: "",
    actions: [stopBatch(api, batch)],
    notes: [],
  });
  try {
    await api.call(intakeRoute(batch, "confirm"), {});
  } catch (error) {
    store.fail(item, `没有入库：${errorMessage(error)}`, [
      openBatchPage(batch),
    ]);
    return;
  }
  await followIntake(
    api,
    batch,
    item,
    folder,
    onChanged,
    store,
    !AFTER_RECOGNITION,
  );
}

/**
 * 确认 from a batch row or the batch page: the batch's own item when it
 * waits in “进行中”, else a new one, followed to its end.
 */
export function confirmBatch(
  api: ApiClient,
  batch: string,
  label: string,
  onChanged: () => void,
  store: ProgressStore = shellProgress,
): Promise<void> {
  const waiting = store.byBatch(batch);
  const item =
    waiting && waiting.state === "waiting"
      ? waiting.id
      : store.start({
          title: `确认入库 · ${label}`,
          stage: PHASE_WORDS.importing,
          kind: "confirm",
          batch,
        });
  return confirmIntake(api, batch, item, null, onChanged, store);
}

/**
 * The earlier path for a drop: recognition read until done, then the item
 * waits for 确认.
 */
async function recognizeIntake(
  api: ApiClient,
  batch: string,
  item: string,
  folder: FolderRef | null,
  onChanged: () => void,
  store: ProgressStore,
): Promise<void> {
  let wait = 1000;
  for (;;) {
    const current = store.get().items.find((i) => i.id === item);
    if (!current || isEnded(current)) return;
    const started = Date.now();
    const value = await api.call(intakeRoute(batch, "preview"), {});
    const recognition = readRecognition(value.recognition);
    if (recognition.state !== "running")
      return waitForConfirmation(
        api,
        batch,
        item,
        folder,
        value,
        onChanged,
        store,
      );
    store.update(item, {
      stage: PHASE_WORDS.recognizing,
      count:
        recognition.total > 0
          ? { done: recognition.recognized, total: recognition.total }
          : null,
      detail: recognition.step,
      actions: [cancelBatch(api, () => batch, item, store)],
    });
    wait = Math.max(1000, Math.min(10_000, (Date.now() - started) * 2));
    await pause(wait);
  }
}

/**
 * Files dropped into the window, or PDFs into 找文献 → 文件 (page specs “把
 * 文件拖进网页”): one file batch, its files sent, the papers recognized and —
 * PDFs only — taken in by the service, into the target folder kept on the
 * batch, while the person stays where they are. Files not recognized are
 * never sent and are listed in the item.
 */
export async function importDropped(
  api: ApiClient,
  files: readonly DroppedFile[],
  folder: FolderRef | null,
  onChanged: () => void,
  store: ProgressStore = shellProgress,
): Promise<string | null> {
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
  const sorted = await sortDrop(visible);
  const unknown = sorted.unknown.map(
    (entry) => `没有识别出这个文件的格式：${entry.file.name}`,
  );
  const problem = dropProblem(sorted);
  const exported = sorted.exports[0];
  if (problem || (exported && !exported.format)) {
    store.update(item, { notes: unknown });
    store.fail(
      item,
      problem ??
        "没能识别导出文件的格式，请到“找文献 → 文件”里选择格式后再放入。",
    );
    return null;
  }
  // The one switch (data/intake-mode.ts): PDFs only go in once recognized.
  const auto = AFTER_RECOGNITION && !exported;
  const sending = new AbortController();
  let batch: string | null = null;
  store.update(item, {
    stage: PHASE_WORDS.sending,
    count: { done: 0, total: sorted.pdfs.length },
    notes: unknown,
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
    await submitDrop(
      api,
      sorted,
      exported?.format ?? null,
      (done, total) => {
        if (!sending.signal.aborted)
          store.update(item, {
            stage: PHASE_WORDS.sending,
            count: total > 0 ? { done, total } : null,
          });
      },
      {
        ...(auto ? { confirmation: "after-recognition" as const } : {}),
        ...(auto && folder ? { folderIds: [folder.id] } : {}),
        signal: sending.signal,
        onCreated: (id) => {
          batch = id;
          if (auto) rememberAfterRecognition(id);
          store.update(item, { batch: id });
        },
      },
    );
  } catch (error) {
    if (!sending.signal.aborted)
      store.fail(item, `没有导入：${errorMessage(error)}`);
    return batch;
  }
  if (!batch) return null;
  onChanged();
  try {
    store.update(item, {
      stage: PHASE_WORDS.recognizing,
      count: null,
      actions: [cancelBatch(api, () => batch, item, store)],
    });
    if (auto) {
      // The one request that starts recognition; the service goes on alone.
      await api.call(intakeRoute(batch, "preview"), {});
      await followIntake(api, batch, item, folder, onChanged, store);
    } else await recognizeIntake(api, batch, item, folder, onChanged, store);
  } catch (error) {
    store.fail(item, `认篇没有完成：${errorMessage(error)}`, [
      openBatchPage(batch),
    ]);
  }
  return batch;
}

/** When the batch began to wait: decided items since it ended, else since it was made. */
const sinceOf = (batch: WaitingBatch) =>
  Date.parse(batch.finished_at ?? batch.confirmed_at ?? batch.created_at) ||
  Date.now();
/**
 * The batches waiting for a person, whoever started them (page specs
 * “进行中”: 等你的), read from the service when the page opens and now and
 * then, so a reload keeps them. Recognition is never started again here:
 * the item says what the batch waits for, from the list alone. A batch no
 * longer in the list was decided, confirmed, cancelled or expired, and its
 * waiting item leaves.
 */
export function syncWaitingBatches(
  api: ApiClient,
  batches: readonly WaitingBatch[],
  readAt: number,
  onChanged: () => void,
  store: ProgressStore = shellProgress,
  folderName: (id: string) => string | null = () => null,
): void {
  const listed = new Set(batches.map((b) => b.batch_id));
  for (const item of store.get().items)
    if (
      item.batch &&
      item.state === "waiting" &&
      !listed.has(item.batch) &&
      (item.waitingSince ?? 0) < readAt
    )
      store.dismiss(item.id);
  for (const batch of batches) {
    if (store.byBatch(batch.batch_id)) continue;
    // The first target folder kept on the batch, by its name.
    const folderId = batch.folder_ids[0];
    const named = folderId ? folderName(folderId) : null;
    const folder = folderId && named ? { id: folderId, label: named } : null;
    const title = intakeTitle(batch.label, folder);
    const start = (
      stage: string,
      actions: (item: string) => ProgressAction[],
      running = false,
    ) => {
      const item = store.start({
        title,
        stage,
        kind: "intake",
        batch: batch.batch_id,
        local: false,
        ...(running
          ? {}
          : { state: "waiting" as const, waitingSince: sinceOf(batch) }),
      });
      store.update(item, { actions: actions(item) });
      return item;
    };
    const cancel = (item: string) =>
      cancelBatch(api, () => batch.batch_id, item, store);
    if (batch.counts.pending_decision > 0) {
      start(
        `${batch.counts.pending_decision.toLocaleString()} 篇${PHASE_WORDS.deciding}`,
        () => [decide(batch.batch_id)],
      );
      continue;
    }
    if (batch.state === "collecting") {
      // Made, and no file came: nothing to take in.
      start("还没有交来文件", (item) => [cancel(item)]);
      continue;
    }
    const files = batch.file_items;
    const recognition = batch.recognition?.state ?? null;
    if (batch.confirmation === "after-recognition") {
      if (recognition === "running" || recognition === "done") {
        // The service is still recognizing, or about to take it in: it
        // runs; followed from the batch alone.
        const item = start(
          recognition === "running"
            ? PHASE_WORDS.recognizing
            : PHASE_WORDS.importing,
          (item) => [cancel(item)],
          true,
        );
        void followIntake(api, batch.batch_id, item, folder, onChanged, store);
        continue;
      }
      if (recognition !== "cancelled") {
        // Its files were sent, and the page closed before recognition began.
        start(`交了 ${files.toLocaleString()} 个文件后中断`, (item) => [
          {
            label: "入库已交的",
            primary: true,
            run: async () => {
              store.update(item, {
                state: "running",
                stage: PHASE_WORDS.recognizing,
                actions: [cancel(item)],
              });
              await api.call(intakeRoute(batch.batch_id, "preview"), {});
              void followIntake(
                api,
                batch.batch_id,
                item,
                folder,
                onChanged,
                store,
              );
            },
          },
          cancel(item),
        ]);
        continue;
      }
    }
    // Confirmed by a person: what it waits for, from the list alone.
    const r = batch.recognition;
    start(
      r?.state === "running"
        ? `${PHASE_WORDS.recognizing} ${r.recognized.toLocaleString()} / ${r.total.toLocaleString()}，认完${PHASE_WORDS.confirming}`
        : files
          ? `${files.toLocaleString()} 个文件${PHASE_WORDS.confirming}`
          : PHASE_WORDS.confirming,
      (item) => [
        confirmAction(api, batch.batch_id, item, folder, onChanged, store),
        cancel(item),
        openBatchPage(batch.batch_id),
      ],
    );
  }
}
