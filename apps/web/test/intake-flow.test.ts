import { expect, it } from "vitest";
import {
  parseIntakeBatch,
  parseIntakeBatchSummary,
} from "@sciretriever/contracts";
import type { ApiClient } from "../src/app/data/api.js";
import { createProgressStore } from "../src/app/data/progress.js";
import {
  importDropped,
  syncCollectingBatches,
} from "../src/app/data/intake-progress.js";
import { readCollectingBatches } from "../src/app/data/intake-batches.js";
import { batchPhase, phaseWord } from "../src/app/data/intake-words.js";

/**
 * Dropped files enter the library once recognized, with no confirmation and
 * nothing to decide (ADR 0079; technical 03 6.4.2), against the documented
 * contract (product interface 2.4.2) with the service stood in for;
 * “进行中” never starts recognition of a batch it finds still collecting
 * unless asked; one set of words for a batch's state.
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
  const open = state === "collecting" || state === "awaiting-confirmation";
  const files = typeof more.file_items === "number" ? more.file_items : 2;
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
    confirmation: null,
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
    folder_ids: [],
    file_items: files,
    // While it is collecting, when it has files (06 2.1.6).
    recognition:
      open && files > 0 ? { state: "idle", recognized: 0, total: files } : null,
    ...more,
  };
}
/** The same batch as the list gives it: without the page's two counts. */
function summaryValue(...args: Parameters<typeof batchValue>) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { full_text, estimates, ...summary } = batchValue(...args);
  return summary;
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
          batch: batchValue("collecting"),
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

it("takes dropped PDFs in once recognized: the batch says where, the page neither confirms nor fills the folder", async () => {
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
  expect(create.body).toMatchObject({ format: "file", folder_ids: [FOLDER] });
  expect(create.body).not.toHaveProperty("confirmation");
  // One preview starts recognition; no confirm, no folder from the page.
  expect(calls.filter((c) => c.path.endsWith("/preview"))).toHaveLength(1);
  expect(calls.some((c) => /\/(confirm|decide)$/u.test(c.path))).toBe(false);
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
    stage: "已入库 3 篇，已放入「含能材料」，1 篇原已在文献库中",
  });
  expect(item.actions.map((a) => a.label)).toEqual(["查看", "撤销"]);
  expect(item.actions[1]!.withdraw).toEqual({
    batch: BATCH,
    label: "a 等 2 个文件",
  });
}, 20_000);

it("takes possible duplicates in as new papers and says how many; nothing waits for you", async () => {
  const store = createProgressStore();
  const { api } = fakeApi([
    batchValue("finished", { created: 2, possible_duplicates: 1 }),
  ]);
  await importDropped(api, [pdf("a.pdf"), pdf("b.pdf")], null, () => {}, store);
  const item = store.byBatch(BATCH)!;
  expect(item).toMatchObject({
    state: "done",
    stage: "已入库 2 篇，其中 1 篇疑似重复",
    waitingSince: null,
  });
  expect(item.actions.map((a) => a.label)).toEqual(["查看", "撤销"]);
});

it("builds a dropped folder's layout under the one target folder and says how many folders took the papers (technical 03 6.4.18)", async () => {
  const store = createProgressStore();
  const { api, calls } = fakeApi([
    batchValue(
      "finished",
      { created: 3 },
      { request: { format: "file", file_name: null, path_folders: true } },
    ),
  ]);
  // The report gives the folders built: two new, one already there.
  const answer = api.call.bind(api);
  (api as { call: ApiClient["call"] }).call = (async (
    path: string,
    body: unknown,
  ) => {
    if (!path.endsWith("/report")) return answer(path, body);
    calls.push({ path, body });
    return { summary: { path_folders: { created: 2, reused: 1, placed: 3 } } };
  }) as ApiClient["call"];
  const inFolder = (path: string) => ({ ...pdf(path.split("/").pop()!), path });
  await importDropped(
    api,
    [
      inFolder("papers/a.pdf"),
      inFolder("papers/tetrazoles/b.pdf"),
      // A hidden folder is left out, its files never sent.
      inFolder("papers/.cache/c.pdf"),
    ],
    { id: FOLDER, label: "含能材料" },
    () => {},
    store,
  );
  const create = calls.find((c) => c.path === "/api/v1/intake/batches")!;
  expect(create.body).toMatchObject({
    format: "file",
    path_folders: true,
    folder_ids: [FOLDER],
  });
  expect(calls.filter((c) => c.path.endsWith("/file-items"))).toHaveLength(2);
  expect(store.byBatch(BATCH)).toMatchObject({
    state: "done",
    stage: "已入库 3 篇，已按文件夹层级归入，新建 2 个文件夹",
  });
  // Loose PDFs build nothing: the batch is made as before.
  const loose = fakeApi([batchValue("finished", { created: 1 })]);
  await importDropped(loose.api, [pdf("a.pdf")], null, () => {}, store);
  expect(
    loose.calls.find((c) => c.path === "/api/v1/intake/batches")!.body,
  ).not.toHaveProperty("path_folders");
});

it("sorts one drop into a file batch and a batch per export, each its own item, the first telling what was skipped and why none was paired (technical 03 6.4.19)", async () => {
  const store = createProgressStore();
  const { api, calls } = fakeApi([batchValue("finished", { created: 1 })]);
  const bib = (key: string) =>
    new File(
      [
        `@article{${key},\n  title = {X},\n  file = {:x.pdf:application/pdf}\n}\n`,
      ],
      `${key}.bib`,
    );
  await importDropped(
    api,
    [
      { file: bib("b"), path: null },
      { file: bib("a"), path: null },
      pdf("x.pdf"),
      { file: new File(["slides"], "talk.ppt"), path: null },
    ],
    { id: FOLDER, label: "含能材料" },
    () => {},
    store,
  );
  const made = calls
    .filter((c) => c.path === "/api/v1/intake/batches")
    .map((c) => c.body as Record<string, unknown>);
  // The PDFs first, then the exports by name; the folder is every batch's.
  expect(made.map((b) => [b.format, b.file_name, b.folder_ids])).toEqual([
    ["file", null, [FOLDER]],
    ["bibtex", "a.bib", [FOLDER]],
    ["bibtex", "b.bib", [FOLDER]],
  ]);
  // Both exports name x.pdf: neither is paired, it goes in the file batch.
  expect(calls.filter((c) => c.path.endsWith("/file-items"))).toHaveLength(1);
  const items = store.get().items;
  expect(items).toHaveLength(3);
  const first = items.at(-1)!;
  expect(first.notes).toEqual([
    "几个导出文件都写到了本次的文件，均未配对；要按导出文件配对，请分别放入",
  ]);
  expect(first.listing).toMatchObject({
    summary: "已跳过 1 个非 PDF 文件 · ppt 1",
    groups: [{ title: null, lines: ["talk.ppt"] }],
  });
  expect(items.filter((i) => i.listing)).toHaveLength(1);
});

it("has a way back at every step: 取消 while sending and recognizing, 停止 (asked once) while writing", async () => {
  const store = createProgressStore();
  const { api, calls } = fakeApi([
    batchValue("collecting"),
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
  expect(seen).toContainEqual(["正在上传文件", "取消"]);
  expect(seen).toContainEqual(["正在识别", "取消"]);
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

it("reads the collecting batches by state; one whose sending stopped is held until 入库已上传的文件 or 取消, and recognition starts only when asked", async () => {
  const calls: Call[] = [];
  const listed = [
    // Its files sent from this web page, closed before recognition began.
    batchValue(
      "collecting",
      {},
      {
        label: "c 等 4 个文件",
        default_label: "c 等 4 个文件",
        file_items: 4,
        recognition: { state: "idle", recognized: 0, total: 4 },
        folder_ids: [FOLDER],
      },
    ),
    // An Agent still sending its batch: not this page's to show.
    batchValue(
      "collecting",
      {},
      {
        batch_id: "00000000-0000-4000-8000-0000000000b2",
        initiated_by: "web-key",
        file_items: 0,
        recognition: null,
      },
    ),
  ];
  const api = {
    call: async (path: string, body: unknown) => {
      calls.push({ path, body });
      if (path.endsWith("/preview"))
        return {
          batch: batchValue("collecting"),
          recognition: { state: "running", recognized: 1, total: 4 },
          summary: {},
        };
      return { items: listed, next_cursor: null };
    },
    query: async () => ({ result: batchValue("finished", { created: 4 }) }),
  } as unknown as ApiClient;
  const batches = await readCollectingBatches(api);
  expect(calls[0]).toEqual({
    path: "/api/v1/intake/batches/list",
    body: {
      cursor: null,
      limit: 100,
      states: ["collecting", "awaiting-confirmation"],
    },
  });
  const store = createProgressStore();
  store.setCollapsed(true);
  const folderName = (id: string) => (id === FOLDER ? "含能材料" : null);
  syncCollectingBatches(api, batches, Date.now(), () => {}, store, folderName);
  // Nothing asked of the service: no preview, no recognition.
  expect(calls).toHaveLength(1);
  expect(store.get().items).toHaveLength(1);
  // Found on the server: listed without opening the area, and kept when it folds.
  expect(store.get().collapsed).toBe(true);
  store.markSeen();
  store.setCollapsed(true);
  const item = store.byBatch(BATCH)!;
  expect(item).toMatchObject({
    title: "导入 · c 等 4 个文件 到「含能材料」",
    state: "done",
    held: true,
    stage: "已上传 4 个文件后中断",
  });
  expect(item.actions.map((a) => a.label)).toEqual([
    "入库已上传的文件",
    "取消",
  ]);
  // Read again: not twice.
  syncCollectingBatches(api, batches, Date.now(), () => {}, store);
  expect(store.get().items).toHaveLength(1);
  // 入库已上传的文件: one preview starts recognition, then it runs to its end.
  await item.actions[0]!.run();
  expect(calls.filter((c) => c.path.endsWith("/preview")).length).toBe(1);
  await expect
    .poll(() => store.byBatch(BATCH)?.stage, { timeout: 20_000 })
    .toBe("已入库 4 篇，已放入「含能材料」");
  // A held batch no longer in the list leaves.
  const other = createProgressStore();
  syncCollectingBatches(api, batches, Date.now(), () => {}, other);
  syncCollectingBatches(api, [], Date.now() + 1, () => {}, other);
  expect(other.get().items).toHaveLength(0);
}, 20_000);

it("follows a batch the service is still recognizing, as running, not as interrupted", async () => {
  const store = createProgressStore();
  const { api } = fakeApi([
    batchValue("collecting"),
    batchValue("finished", { created: 2 }),
  ]);
  const listed = parseIntakeBatchSummary(
    summaryValue(
      "collecting",
      {},
      { recognition: { state: "running", recognized: 1, total: 2 } },
    ),
  );
  const seen: string[] = [];
  const stop = store.subscribe(() => {
    const item = store.get().items[0];
    if (item) seen.push(`${item.state} ${item.stage}`);
  });
  syncCollectingBatches(api, [listed], Date.now(), () => {}, store);
  expect(store.byBatch(BATCH)).toMatchObject({
    state: "running",
    stage: "正在识别",
    title: "导入 · a 等 2 个文件",
  });
  await expect
    .poll(() => store.byBatch(BATCH)?.state, { timeout: 20_000 })
    .toBe("done");
  stop();
  expect(seen).not.toContain("done 已上传 2 个文件后中断");
  expect(store.byBatch(BATCH)!.stage).toBe("已入库 2 篇");
}, 20_000);

it("says a batch's state in one set of words, with nothing that waits for you", () => {
  const phase = (state: string, more: Record<string, unknown> = {}) =>
    phaseWord({
      batch_id: "x",
      state,
      result: state === "finished" ? "completed" : null,
      ...more,
    });
  expect(phase("collecting")).toBe("正在上传文件");
  expect(phase("running")).toBe("正在入库");
  expect(phase("running", { kind: "topic" })).toBe("正在发现");
  expect(phase("finished")).toBe("已完成");
  expect(phase("finished", { result: "partial" })).toBe("部分完成");
  expect(phase("cancelled")).toBe("已取消");
  expect(phase("withdrawn")).toBe("已撤回");
  // While collecting, by the batch's recognition (06 2.1.6); a batch kept
  // as awaiting-confirmation from before reads the same way.
  const pending = (recognition: string, state = "collecting") =>
    batchPhase(
      parseIntakeBatch(
        batchValue(
          state,
          {},
          {
            recognition: { state: recognition, recognized: 0, total: 2 },
          },
        ),
      ),
    );
  expect(pending("idle")).toBe("sending");
  expect(pending("running")).toBe("recognizing");
  expect(pending("done")).toBe("importing");
  expect(pending("done", "awaiting-confirmation")).toBe("importing");
});
