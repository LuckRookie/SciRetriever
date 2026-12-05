import { expect, it } from "vitest";
import type { ApiClient } from "../src/app/data/api.js";
import { createProgressStore } from "../src/app/data/progress.js";
import {
  importDropped,
  syncWaitingBatches,
} from "../src/app/data/intake-progress.js";
import {
  acceptBatch,
  filesOf,
  readWaitingBatches,
} from "../src/app/data/intake-mode.js";
import { batchPhase, phaseWord } from "../src/app/data/intake-words.js";

/**
 * Dropped PDFs enter the library once recognized (technical 03 “三种确认方
 * 式”), against the documented contract (product interface 2.4.2) with the
 * service stood in for; “进行中” never restarts recognition of a batch it
 * finds waiting; one set of words for a batch's state.
 */
const BATCH = "00000000-0000-4000-8000-0000000000b1";
const FOLDER = "00000000-0000-4000-8000-0000000000f1";
type Counts = Partial<Record<string, number>>;
/** A batch as the service answers it, valid for the contract's parser. */
function batchValue(
  state: string,
  counts: Counts = {},
  more: Record<string, unknown> = {},
) {
  const c = {
    created: 0,
    enriched: 0,
    matched: 0,
    rejected: 0,
    restored: 0,
    conflicts: 0,
    possible_duplicates: 0,
    pending_decision: 0,
    needs_metadata: 0,
    ...counts,
  };
  const hits = c.created + c.enriched + c.matched + c.restored;
  return {
    batch_id: BATCH,
    kind: "import",
    label: "a 等 2 个文件",
    default_label: "a 等 2 个文件",
    renamed: false,
    origin: "web",
    created_at: "2026-12-05T01:00:00.000Z",
    finished_at: state === "finished" ? "2026-12-05T01:02:00.000Z" : null,
    state,
    result: state === "finished" ? "completed" : null,
    confirmation: "after-recognition",
    confirmed_at:
      state === "running" || state === "finished"
        ? "2026-12-05T01:01:00.000Z"
        : null,
    initiated_by: "local:web",
    source: null,
    progress:
      state === "running"
        ? {
            phase: "files",
            processed_items: 1,
            total_items: 2,
            files: { uploaded: 0, existing: 0, conflicts: 0, pending: 0 },
          }
        : null,
    request: { format: "file", file_name: null },
    counts: { hits, ...c },
    pdf: { has_pdf: hits, unavailable: 0, pending: 0 },
    discovery_run_id: null,
    source_failures: 0,
    full_text: { total: 0, obtained: 0, missing: 0, exhausted: 0 },
    estimates: { acquire_pdf: 0, parse: 0 },
    ...more,
  };
}
interface Call {
  path: string;
  body: unknown;
}
/** The service stood in for: each read of the batch gives the next state. */
function fakeApi(states: ReturnType<typeof batchValue>[]) {
  const calls: Call[] = [];
  let read = 0;
  const api = {
    kind: "workspace",
    call: async (path: string, body: unknown) => {
      calls.push({ path, body });
      if (path === "/api/v1/intake/batches")
        return { batch: batchValue("collecting") };
      if (path.endsWith("/preview"))
        return {
          batch: batchValue("awaiting-confirmation"),
          recognition: {
            state: "running",
            recognized: 1,
            total: 2,
            current: { file_name: "a.pdf", step: 2 },
          },
          summary: {},
        };
      return {};
    },
    send: async (path: string) => {
      calls.push({ path, body: "<file>" });
      return {};
    },
    query: async () => ({
      result: states[Math.min(read++, states.length - 1)],
    }),
  } as unknown as ApiClient;
  return { api, calls };
}
const pdf = (name: string) => ({
  file: new File(["%PDF-1.4\n%%EOF\n"], name, { type: "application/pdf" }),
  path: null,
});

it("takes dropped PDFs in once recognized: the batch says how and where, the page neither confirms nor fills the folder", async () => {
  const store = createProgressStore();
  const { api, calls } = fakeApi([
    batchValue("running", { created: 1 }),
    batchValue("finished", { created: 2, matched: 1 }),
  ]);
  const titles = new Set<string>();
  const stop = store.subscribe(() => {
    const title = store.get().items[0]?.title;
    if (title) titles.add(title);
  });
  await importDropped(
    api,
    [pdf("a.pdf"), pdf("b.pdf")],
    { id: FOLDER, label: "含能材料" },
    () => {},
    store,
  );
  const create = calls.find((c) => c.path === "/api/v1/intake/batches")!;
  expect(create.body).toMatchObject({
    format: "file",
    confirmation: "after-recognition",
    folder_ids: [FOLDER],
  });
  // One preview starts recognition; no confirm, no folder from the page.
  expect(calls.filter((c) => c.path.endsWith("/preview"))).toHaveLength(1);
  expect(calls.some((c) => c.path.endsWith("/confirm"))).toBe(false);
  expect(calls.some((c) => /folder/u.test(c.path))).toBe(false);
  stop();
  // Named by what was dropped until the batch has its name, then by it.
  expect([...titles]).toEqual([
    "导入 2 个 PDF 到「含能材料」",
    "导入 · a 等 2 个文件 到「含能材料」",
  ]);
  const item = store.byBatch(BATCH)!;
  expect(item).toMatchObject({
    title: "导入 · a 等 2 个文件 到「含能材料」",
    state: "done",
    stage: "已入库 3 篇，放进了「含能材料」，1 篇本来就在",
  });
  expect(item.actions.map((a) => a.label)).toEqual(["查看", "撤销"]);
  expect(item.actions[1]!.withdraw).toEqual({
    batch: BATCH,
    label: "a 等 2 个文件",
  });
}, 15_000);

it("turns into an item that waits for you when some papers need a decision", async () => {
  const store = createProgressStore();
  const { api } = fakeApi([
    batchValue("finished", { created: 1, pending_decision: 1 }),
  ]);
  await importDropped(api, [pdf("a.pdf"), pdf("b.pdf")], null, () => {}, store);
  const item = store.byBatch(BATCH)!;
  expect(item).toMatchObject({
    state: "waiting",
    stage: "已入库 1 篇；1 篇等你决定",
  });
  expect(item.waitingSince).not.toBeNull();
  expect(item.actions.map((a) => a.label)).toEqual(["决定", "查看"]);
});

it("has a way back at every step: 取消 while sending and recognizing, 停止 (asked once) while writing", async () => {
  const store = createProgressStore();
  const { api, calls } = fakeApi([
    batchValue("awaiting-confirmation"),
    batchValue("running", { created: 1 }),
    batchValue("cancelled", { created: 1 }),
  ]);
  const seen: string[][] = [];
  const stop = store.subscribe(() => {
    const item = store.get().items[0];
    if (item && item.state === "running")
      seen.push([item.stage, ...item.actions.map((a) => a.label)]);
  });
  await importDropped(api, [pdf("a.pdf")], null, () => {}, store);
  stop();
  expect(seen).toContainEqual(["正在交文件", "取消"]);
  expect(seen).toContainEqual(["正在认篇", "取消"]);
  expect(seen).toContainEqual(["正在入库", "停止"]);
  const item = store.get().items[0]!;
  // Stopped with one paper in: it stays, and can still be undone.
  expect(item).toMatchObject({ state: "done", stage: "已停止，已入库 1 篇" });
  expect(item.actions.map((a) => a.label)).toEqual(["查看", "撤销"]);
  // 取消 while sending: the batch is cancelled and nothing more is sent.
  const cancelling = createProgressStore();
  const slow = fakeApi([batchValue("cancelled")]);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  (slow.api as unknown as { send: unknown }).send = async (
    _path: string,
    _body: unknown,
    signal: AbortSignal,
  ) => {
    await held;
    if (signal.aborted) throw new DOMException("aborted", "AbortError");
    return {};
  };
  const running = importDropped(
    slow.api,
    [pdf("a.pdf"), pdf("b.pdf")],
    null,
    () => {},
    cancelling,
  );
  await expect.poll(() => cancelling.get().items[0]?.batch).toBe(BATCH);
  const cancel = cancelling
    .get()
    .items[0]!.actions.find((a) => a.label === "取消")!;
  expect(cancel.confirm?.confirmLabel).toBe("取消导入");
  await cancel.run();
  release();
  await running;
  expect(cancelling.get().items[0]).toMatchObject({
    state: "done",
    stage: "已取消",
  });
  expect(slow.calls.some((c) => c.path.endsWith("/cancel"))).toBe(true);
  expect(slow.calls.some((c) => c.path.endsWith("/preview"))).toBe(false);
  expect(calls.some((c) => c.path.endsWith("/cancel"))).toBe(false);
});

it("reads the waiting batches by state, and keeps an old one waiting without starting recognition again", async () => {
  const calls: Call[] = [];
  const api = {
    call: async (path: string, body: unknown) => {
      calls.push({ path, body });
      return {
        items: [
          // Recognized nine hours ago, never confirmed; bound for a folder.
          batchValue(
            "awaiting-confirmation",
            {},
            {
              confirmation: "batch",
              label: "PhysRevB 等 3 个文件",
              default_label: "PhysRevB 等 3 个文件",
              created_at: "2026-12-04T16:00:00.000Z",
              file_items: 3,
              recognition: { state: "done", recognized: 3, total: 3 },
              folder_ids: [FOLDER],
            },
          ),
          // Its files sent, the page closed before recognition began.
          {
            ...batchValue("awaiting-confirmation"),
            batch_id: "00000000-0000-4000-8000-0000000000b2",
            label: "c 等 4 个文件",
            default_label: "c 等 4 个文件",
            file_items: 4,
            recognition: { state: "idle", recognized: 0, total: 4 },
            folder_ids: [],
          },
          // Taken in, two papers left to decide.
          {
            ...batchValue("finished", { created: 3, pending_decision: 2 }),
            batch_id: "00000000-0000-4000-8000-0000000000b3",
            label: "d",
          },
        ],
        next_cursor: null,
      };
    },
  } as unknown as ApiClient;
  const batches = await readWaitingBatches(api);
  expect(calls[0]).toEqual({
    path: "/api/v1/intake/batches/list",
    body: {
      cursor: null,
      limit: 100,
      states: ["collecting", "awaiting-confirmation"],
      needs_decision: true,
    },
  });
  const store = createProgressStore();
  store.setCollapsed(true);
  const folderName = (id: string) => (id === FOLDER ? "含能材料" : null);
  syncWaitingBatches(api, batches, Date.now(), () => {}, store, folderName);
  // Nothing asked of the service: no preview, no recognition.
  expect(calls).toHaveLength(1);
  const items = store.get().items;
  expect(items.every((i) => i.state === "waiting")).toBe(true);
  // Found on the server: listed without opening the area.
  expect(store.get().collapsed).toBe(true);
  const by = (id: string) => store.byBatch(id)!;
  // Each names its batch, and the folder kept on it.
  expect(by(BATCH)).toMatchObject({
    title: "导入 · PhysRevB 等 3 个文件 到「含能材料」",
    stage: "3 个文件等你确认",
    waitingSince: Date.parse("2026-12-04T16:00:00.000Z"),
  });
  expect(by(BATCH).actions.map((a) => a.label)).toEqual([
    "确认",
    "取消",
    "打开批次",
  ]);
  expect(by("00000000-0000-4000-8000-0000000000b2")).toMatchObject({
    title: "导入 · c 等 4 个文件",
    stage: "交了 4 个文件后中断",
  });
  expect(
    by("00000000-0000-4000-8000-0000000000b2").actions.map((a) => a.label),
  ).toEqual(["入库已交的", "取消"]);
  expect(by("00000000-0000-4000-8000-0000000000b3")).toMatchObject({
    title: "导入 · d",
    stage: "2 篇等你决定",
  });
  // Read again: not twice. Gone from the list: decided or cancelled, it leaves.
  syncWaitingBatches(api, batches, Date.now(), () => {}, store);
  expect(store.get().items).toHaveLength(3);
  syncWaitingBatches(api, batches.slice(1), Date.now(), () => {}, store);
  expect(store.byBatch(BATCH)).toBeUndefined();
  expect(store.get().items).toHaveLength(2);
});

it("follows a batch the service is still recognizing, as running, not as interrupted", async () => {
  const store = createProgressStore();
  const { api } = fakeApi([
    batchValue("awaiting-confirmation"),
    batchValue("finished", { created: 2 }),
  ]);
  const listed = {
    ...batchValue("awaiting-confirmation"),
    batch_id: BATCH,
    file_items: 2,
    recognition: { state: "running", recognized: 1, total: 2 },
    folder_ids: [],
  };
  // Read from the list the way readWaitingBatches keeps it.
  acceptBatch(listed);
  const seen: string[] = [];
  const stop = store.subscribe(() => {
    const item = store.get().items[0];
    if (item) seen.push(`${item.state} ${item.stage}`);
  });
  syncWaitingBatches(
    api,
    [
      {
        ...listed,
        request: { format: "file" },
        counts: {
          pending_decision: 0,
          created: 0,
          matched: 0,
          enriched: 0,
          restored: 0,
        },
      } as unknown as Parameters<typeof syncWaitingBatches>[1][number],
    ],
    Date.now(),
    () => {},
    store,
  );
  expect(store.byBatch(BATCH)).toMatchObject({
    state: "running",
    stage: "正在认篇",
    title: "导入 · a 等 2 个文件",
  });
  await expect
    .poll(() => store.byBatch(BATCH)?.state, { timeout: 5000 })
    .toBe("done");
  stop();
  expect(seen).not.toContain("waiting 交了 2 个文件后中断");
  expect(store.byBatch(BATCH)!.stage).toBe("已入库 2 篇");
}, 15_000);

it("says a batch's state in one set of words", () => {
  const phase = (state: string, more: Record<string, unknown> = {}) =>
    phaseWord({
      batch_id: "x",
      state,
      result: state === "finished" ? "completed" : null,
      confirmation: "batch",
      counts: { pending_decision: 0 },
      ...more,
    });
  expect(phase("collecting")).toBe("正在交文件");
  expect(phase("awaiting-confirmation")).toBe("等你确认");
  expect(
    batchPhase({
      ...batchValue("awaiting-confirmation"),
      batch_id: "00000000-0000-4000-8000-0000000000b9",
      confirmation: "after-recognition",
    }),
  ).toBe("recognizing");
  expect(phase("running")).toBe("正在入库");
  expect(phase("running", { kind: "topic" })).toBe("正在发现");
  expect(phase("finished")).toBe("完成");
  expect(phase("finished", { counts: { pending_decision: 2 } })).toBe(
    "等你决定",
  );
  expect(phase("cancelled")).toBe("已取消");
  expect(phase("withdrawn")).toBe("已撤回");
  // Before confirmation, by the batch's recognition (06 2.1.6).
  const pending = (id: string, recognition: string) => {
    acceptBatch({
      ...batchValue("awaiting-confirmation"),
      batch_id: id,
      file_items: 3,
      recognition: { state: recognition, recognized: 0, total: 3 },
      folder_ids: [],
    });
    return batchPhase({
      ...batchValue("awaiting-confirmation"),
      batch_id: id,
      confirmation: "after-recognition",
    });
  };
  expect(pending("00000000-0000-4000-8000-0000000000c1", "idle")).toBe(
    "sending",
  );
  expect(pending("00000000-0000-4000-8000-0000000000c2", "running")).toBe(
    "recognizing",
  );
  expect(pending("00000000-0000-4000-8000-0000000000c3", "done")).toBe(
    "importing",
  );
  expect(pending("00000000-0000-4000-8000-0000000000c4", "cancelled")).toBe(
    "confirming",
  );
  // A file batch's files from the batch's count, never from its name.
  expect(filesOf("00000000-0000-4000-8000-0000000000c1")).toBe(3);
  expect(filesOf("00000000-0000-4000-8000-0000000000c9")).toBe(0);
});
