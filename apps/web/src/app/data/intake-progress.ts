import type { ApiClient } from "./api.js";
import { intakeRoute, isActive, readResult, readSummary } from "./imports.js";
import { readIntakeBatch } from "./intake-batches.js";
import {
  dropProblem,
  hiddenInFolder,
  sortDrop,
  submitDrop,
  type DroppedFile,
} from "./intake-drop.js";
import { manageFolder } from "./folders.js";
import {
  progress as shellProgress,
  type ProgressAction,
  type ProgressStore,
} from "./progress.js";
import { navigate } from "./url.js";
import { emptyQuery } from "./library.js";
import { errorMessage } from "../strings.js";

/**
 * Intake in “进行中” (page specs “把文件拖进网页”, “进行中”): files sent,
 * papers recognized with the step each is at, the decision in the item, the
 * papers taken in; a folder gets the confirmed papers.
 */
export interface FolderRef {
  readonly id: string;
  readonly label: string;
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The batch's papers in the library, as 查看 opens them. */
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

/** The server's name for a batch, if the answer carries one. */
const batchLabel = (batch: unknown) =>
  batch &&
  typeof batch === "object" &&
  typeof (batch as { label?: unknown }).label === "string"
    ? (batch as { label: string }).label
    : "";
/** “导入 · 名称”, and where the papers go when a folder took the drop. */
const titled = (label: string, folder: FolderRef | null) =>
  `导入${folder ? `到「${folder.label}」` : ""} · ${label}`;

/** Technical 03 6.4.6, steps 1–3, in the page's words. */
const STEPS: Readonly<Record<string, string>> = {
  "1": "找标识",
  "2": "用标识取书目",
  "3": "用标题找",
  identifier: "找标识",
  "find-identifier": "找标识",
  lookup: "用标识取书目",
  "identifier-lookup": "用标识取书目",
  title: "用标题找",
  "title-search": "用标题找",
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
/** “认出 a 篇，其中 b 篇已在文献库；c 篇需要你决定”, zero clauses left out. */
export function recognizedText(
  found: number,
  inLibrary: number,
  deciding: number,
) {
  return `认出 ${found.toLocaleString()} 篇${inLibrary ? `，其中 ${inLibrary.toLocaleString()} 篇已在文献库` : ""}${deciding ? `；${deciding.toLocaleString()} 篇需要你决定` : ""}`;
}

/**
 * Recognition of a file batch, read again until done; then the item waits
 * with 确认入库 and 打开批次.
 */
export async function recognizeIntake(
  api: ApiClient,
  batch: string,
  item: string,
  folder: FolderRef | null,
  onChanged: () => void,
  store: ProgressStore = shellProgress,
): Promise<void> {
  let wait = 1000;
  for (;;) {
    const started = Date.now();
    const value = await api.call(intakeRoute(batch, "preview"), {});
    // The batch's own name (technical 03: from its files), as the server has it.
    const label = batchLabel(value.batch);
    if (label) store.update(item, { title: titled(label, folder) });
    const recognition = readRecognition(value.recognition);
    if (recognition.state === "running") {
      store.update(item, {
        stage: "认篇",
        count:
          recognition.total > 0
            ? { done: recognition.recognized, total: recognition.total }
            : null,
        detail: recognition.step,
        actions: [openBatchPage(batch)],
      });
      wait = Math.max(1000, Math.min(10_000, (Date.now() - started) * 2));
      await pause(wait);
      continue;
    }
    const records = readSummary(value.summary).records;
    const found =
      records.created +
      records.enriched +
      records.matched +
      records.pending_decision +
      records.possible_duplicates;
    // Unpaired files and possible duplicates wait for a decision.
    const deciding = records.pending_decision + records.possible_duplicates;
    const ready = found - deciding;
    store.update(item, {
      state: "waiting",
      stage: recognizedText(
        found,
        records.matched + records.enriched,
        deciding,
      ),
      count: null,
      detail: "",
      notes: [
        ...(store.get().items.find((i) => i.id === item)?.notes ?? []).filter(
          (note) => !note.startsWith("其余 "),
        ),
        ...(deciding
          ? [`其余 ${deciding.toLocaleString()} 篇在批次页决定`]
          : []),
      ],
      actions: [
        {
          label: "确认入库",
          primary: true,
          ...(ready > 0 ? {} : { disabledReason: "没有可以直接入库的条目" }),
          run: () =>
            void confirmIntake(api, batch, item, folder, onChanged, store),
        },
        openBatchPage(batch),
      ],
    });
    return;
  }
}

/**
 * 确认入库: only the items that need no decision; followed to its end, the
 * papers then put into the folder when there is one.
 */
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
    stage: "正在入库",
    count: null,
    detail: "",
    actions: [openBatchPage(batch)],
    notes: [],
  });
  try {
    await api.call(intakeRoute(batch, "confirm"), {});
    let wait = 1000;
    for (;;) {
      const started = Date.now();
      const status = await readIntakeBatch(api, batch);
      if (!isActive(status)) break;
      const p = status.progress;
      store.update(item, {
        stage: "正在入库",
        count:
          p && p.total_items > 0
            ? { done: p.processed_items, total: p.total_items }
            : null,
      });
      wait = Math.max(1000, Math.min(10_000, (Date.now() - started) * 2));
      await pause(wait);
    }
    const report = await api.call(intakeRoute(batch, "report"), {
      limit: 200,
    });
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
    if (folder && ids.length)
      await manageFolder(api, {
        operation: "add",
        request: { folder_id: folder.id, literature_ids: ids.slice(0, 1000) },
      });
    onChanged();
    store.finish(
      item,
      `已入库 ${ids.length.toLocaleString()} 篇${folder && ids.length ? `，放进了「${folder.label}」` : ""}`,
      [viewBatch(batch)],
    );
  } catch (error) {
    store.fail(item, `没有入库：${errorMessage(error)}`, [
      openBatchPage(batch),
    ]);
  }
}

/** What the batch list says of one batch: enough to keep it in “进行中”. */
export interface BatchRow {
  readonly batch_id: string;
  readonly label: string;
  readonly state: string;
}
/** States after which a waiting batch leaves: confirmed, cancelled, gone. */
const SETTLED = new Set(["running", "finished", "cancelled", "withdrawn"]);
/**
 * Batches recognized and waiting for 确认入库, whoever started them (page
 * specs “进行中”: 待确认的批次): each is an item with 认出… and its two
 * buttons, read from the server when the page opens, so a reload keeps
 * them; it leaves once the batch was confirmed, cancelled or expired.
 */
export function syncAwaitingBatches(
  api: ApiClient,
  batches: readonly BatchRow[],
  onChanged: () => void,
  store: ProgressStore = shellProgress,
): void {
  for (const batch of batches) {
    const item = store.byBatch(batch.batch_id);
    if (batch.state === "awaiting-confirmation") {
      if (item) continue;
      const id = store.start({
        title: `导入 · ${batch.label}`,
        stage: "认篇",
        kind: "intake",
        batch: batch.batch_id,
        local: false,
      });
      void recognizeIntake(
        api,
        batch.batch_id,
        id,
        null,
        onChanged,
        store,
      ).catch(() => undefined);
    } else if (item?.state === "waiting" && SETTLED.has(batch.state))
      store.dismiss(item.id);
  }
}

/**
 * Files dropped into the window (page specs “把文件拖进网页”): the same intake
 * as 找文献 → 文件 — one file batch, its files sent, the papers recognized —
 * while the person stays where they are. Files not recognized are never sent
 * and are listed in the item.
 */
export async function importDropped(
  api: ApiClient,
  files: readonly DroppedFile[],
  folder: FolderRef | null,
  onChanged: () => void,
  store: ProgressStore = shellProgress,
): Promise<void> {
  const visible = files.filter((f) => !hiddenInFolder(f));
  const pdfLike = visible.filter((f) => /\.pdf$/iu.test(f.file.name)).length;
  const what =
    pdfLike === visible.length
      ? `${visible.length.toLocaleString()} 个 PDF`
      : `${visible.length.toLocaleString()} 个文件`;
  const item = store.start({
    title: folder ? `导入 ${what}到「${folder.label}」` : `导入 ${what}`,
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
    return;
  }
  store.update(item, {
    stage: "正在交文件",
    count: { done: 0, total: sorted.pdfs.length },
    notes: unknown,
  });
  let batch: string;
  try {
    batch = await submitDrop(
      api,
      sorted,
      exported?.format ?? null,
      (done, total) =>
        store.update(item, {
          stage: "正在交文件",
          count: total > 0 ? { done, total } : null,
        }),
    );
  } catch (error) {
    store.fail(item, `没有导入：${errorMessage(error)}`);
    return;
  }
  store.update(item, { batch });
  onChanged();
  try {
    store.update(item, { stage: "认篇", count: null });
    await recognizeIntake(api, batch, item, folder, onChanged, store);
  } catch (error) {
    store.fail(item, `认篇没有完成：${errorMessage(error)}`, [
      openBatchPage(batch),
    ]);
  }
}
