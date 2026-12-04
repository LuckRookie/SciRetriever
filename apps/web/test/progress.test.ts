import { expect, it } from "vitest";
import {
  createProgressStore,
  elapsedText,
  KEPT_RESULTS,
  track,
} from "../src/app/data/progress.js";
import {
  detailProgress,
  endTask,
  followTask,
  paperSubject,
  progressSubject,
  syncActiveTasks,
  taskCount,
  trackTask,
} from "../src/app/data/progress-tasks.js";
import { syncAwaitingBatches } from "../src/app/data/intake-progress.js";
import type { ApiClient } from "../src/app/data/api.js";
import {
  dropLabel,
  dropTarget,
  heldFiles,
  ROW_DWELL_MS,
} from "../src/app/data/drop-target.js";
import type { TaskDetail } from "../src/app/data/tasks.js";

/** A clock the test moves by hand. */
const clock = () => {
  let t = 1_000_000;
  return { now: () => t, add: (ms: number) => (t += ms) };
};

it("adds an item at once, moves it on, ends it with a result and a destination, and fails it with the reason", () => {
  const time = clock();
  const store = createProgressStore(time.now);
  const id = store.start({
    title: "翻译成中文 · 题名",
    stage: "排队",
    kind: "translate",
    literatureIds: ["p1"],
  });
  expect(store.get().items).toHaveLength(1);
  expect(store.get().items[0]).toMatchObject({
    state: "running",
    stage: "排队",
    count: null,
    startedAt: time.now(),
    endedAt: null,
  });
  store.update(id, { stage: "认篇", count: { done: 1, total: 3 } });
  expect(store.get().items[0]).toMatchObject({
    stage: "认篇",
    count: { done: 1, total: 3 },
  });
  time.add(65_000);
  let opened = false;
  store.finish(id, "已翻译成中文", [
    { label: "打开", run: () => (opened = true) },
  ]);
  const ended = store.get().items[0]!;
  expect(ended).toMatchObject({ state: "done", stage: "已翻译成中文" });
  expect(ended.endedAt! - ended.startedAt).toBe(65_000);
  expect(elapsedText(ended.endedAt! - ended.startedAt)).toBe("1 分 05 秒");
  ended.actions[0]!.run();
  expect(opened).toBe(true);
  // An ended item takes no more updates.
  store.update(id, { stage: "认篇" });
  expect(store.get().items[0]!.stage).toBe("已翻译成中文");

  const failed = store.start({
    title: "导入 1 个 PDF",
    stage: "正在交文件",
    kind: "intake",
  });
  store.fail(failed, "没有导入：磁盘已满", [{ label: "重试", run: () => {} }]);
  expect(store.get().items[0]).toMatchObject({
    state: "failed",
    stage: "没有导入：磁盘已满",
  });
});

it("keeps the newest ten results, folds to a chip, and lets results go once seen; it outlives the page that started it", () => {
  const store = createProgressStore();
  for (let i = 0; i < KEPT_RESULTS + 3; i++) {
    const id = store.start({ title: `第 ${i} 项`, stage: "排队", kind: "x" });
    store.finish(id, "已完成");
  }
  const running = store.start({
    title: "进行中的一项",
    stage: "排队",
    kind: "x",
  });
  expect(store.get().items.filter((i) => i.state === "done")).toHaveLength(
    KEPT_RESULTS,
  );
  expect(store.get().items[0]!.id).toBe(running);
  // Folding keeps the unseen results; seeing them and folding puts them away.
  store.setCollapsed(true);
  expect(store.get().collapsed).toBe(true);
  expect(store.get().items).toHaveLength(KEPT_RESULTS + 1);
  store.setCollapsed(false);
  store.markSeen();
  store.setCollapsed(true);
  expect(store.get().items.map((i) => i.id)).toEqual([running]);
  // A new local item opens the area; one found on the server does not.
  store.start({
    title: "服务端的任务",
    stage: "进行中",
    kind: "task",
    local: false,
  });
  expect(store.get().collapsed).toBe(true);
  store.start({ title: "刚点下的", stage: "排队", kind: "x" });
  expect(store.get().collapsed).toBe(false);
  // The store is module state: nothing in it depends on a page or a route.
  const subscriber = { calls: 0 };
  const stop = store.subscribe(() => subscriber.calls++);
  store.dismiss(running);
  stop();
  store.dismiss(store.get().items[0]!.id);
  expect(subscriber.calls).toBe(1);
});

it("tracks a promise and a server task: added before the answer, following the task, ending by what the task says", async () => {
  const store = createProgressStore();
  let release!: (v: string) => void;
  const answer = new Promise<string>((r) => (release = r));
  const done = track(
    {
      title: "补充 PDF · 《题名》",
      stage: "正在上传 a.pdf",
      kind: "supplement",
    },
    () => answer,
    (result) => ({ result }),
    (error) => ({ reason: String(error) }),
    store,
  );
  // There before the request answers.
  expect(store.get().items[0]).toMatchObject({ state: "running" });
  release("PDF 已补上");
  await done;
  expect(store.get().items[0]).toMatchObject({
    state: "done",
    stage: "PDF 已补上",
  });

  await trackTask(
    {
      title: "解析全文 · 《题名》",
      stage: "排队",
      kind: "parse",
      literatureIds: ["p1"],
    },
    async () => "job-1",
    {
      store,
      ending: () => ({ result: "已解析全文" }),
    },
  );
  expect(store.byTask("job-1")).toMatchObject({ state: "running" });
  // The active list: the followed task runs with a count; an Agent's task
  // appears; a task never asked to start does not.
  const gone = syncActiveTasks(
    [
      {
        job_id: "job-1",
        status: "running",
        progress: { total: 4, done: 1 },
        selector: {},
      },
      {
        job_id: "agent-1",
        status: "running",
        start_requested: true,
        progress: { total: 12, done: 3 },
        selector: {
          schema_version: 2,
          goal: "pdf",
          selector: { kind: "all-pending" },
        },
      },
      {
        job_id: "saved-1",
        status: "queued",
        start_requested: false,
        selector: {},
      },
    ],
    store,
  );
  expect(gone).toEqual([]);
  expect(store.byTask("job-1")!.count).toEqual({ done: 1, total: 4 });
  expect(store.byTask("agent-1")).toMatchObject({
    local: false,
    title: "获取 PDF · 12 篇",
    paper: null,
  });
  expect(store.byTask("saved-1")).toBeUndefined();
  // Gone from the list: read and ended.
  expect(syncActiveTasks([], store).sort()).toEqual(["agent-1", "job-1"]);
  const detail = (status: string, failures = 0) =>
    ({
      job: { job_id: "job-1", status },
      failures: Array.from({ length: failures }, () => ({})),
      targets: [],
      runtime_failure: null,
    }) as unknown as TaskDetail;
  endTask(detail("running"), store);
  expect(store.byTask("job-1")!.state).toBe("running");
  endTask(detail("completed"), store);
  expect(store.byTask("job-1")).toMatchObject({
    state: "done",
    stage: "已解析全文",
  });

  const other = store.start({ title: "x", stage: "排队", kind: "x" });
  followTask(other, "job-2", undefined, store);
  endTask(
    {
      ...detail("completed", 2),
      job: { job_id: "job-2", status: "completed" },
    } as unknown as TaskDetail,
    store,
  );
  expect(store.byTask("job-2")).toMatchObject({
    state: "failed",
    stage: "已结束，2 项没有完成",
  });
  expect(store.byTask("job-2")!.actions.map((a) => a.label)).toEqual([
    "打开任务",
  ]);
  // Single-target tasks have no count worth a bar.
  expect(taskCount({ progress: { total: 1, done: 0 } })).toBeNull();
});

it("decides where dropped files go: a folder; a row only for one PDF held still on a row without a PDF; else the library or the open folder", () => {
  const one = heldFiles([{ kind: "file", type: "application/pdf" }]);
  const two = heldFiles([
    { kind: "file", type: "application/pdf" },
    { kind: "file", type: "application/pdf" },
  ]);
  const notPdf = heldFiles([{ kind: "file", type: "text/plain" }]);
  expect(one).toEqual({ files: 1, pdfs: 1 });
  const t = 50_000;
  const row = (hasPdf: boolean, since: number) => ({
    folder: null,
    row: { id: "p1", title: "Unparsed source", hasPdf, since },
  });
  const open = { id: "f1", label: "拖入" };
  // Resting long enough on a row without a PDF, with one PDF: the row.
  const still = dropTarget(one, row(false, t - ROW_DWELL_MS), null, t);
  expect(still).toEqual({ kind: "row", id: "p1", title: "Unparsed source" });
  expect(dropLabel(still, one)).toBe("松开把这个 PDF 补给这一篇");
  // Only passing over it, a row with a PDF, two files, or not a PDF: import.
  for (const target of [
    dropTarget(one, row(false, t - ROW_DWELL_MS + 1), null, t),
    dropTarget(one, row(true, t - 5000), null, t),
    dropTarget(two, row(false, t - 5000), null, t),
    dropTarget(notPdf, row(false, t - 5000), null, t),
  ])
    expect(target).toEqual({ kind: "library", folder: null });
  expect(dropLabel({ kind: "library", folder: null }, two)).toBe(
    "松开导入文献库 · 2 个文件",
  );
  // In an open folder the default goes into it.
  const library = dropTarget(two, { folder: null, row: null }, open, t);
  expect(library).toEqual({ kind: "library", folder: open });
  expect(dropLabel(library, two)).toBe("松开导入到「拖入」");
  // A sidebar folder under the pointer wins, whatever is held.
  const folder = dropTarget(
    two,
    { folder: { id: "f2", label: "硫化物" }, row: null },
    open,
    t,
  );
  expect(folder).toEqual({
    kind: "folder",
    folder: { id: "f2", label: "硫化物" },
  });
  expect(dropLabel(folder, two)).toBe("松开导入到「硫化物」");
});

it("names a task by its kind and object, and a single-paper task by its stage", () => {
  const job = (operations: unknown[]) => ({
    job_id: "j",
    status: "running",
    selector: {
      schema_version: 3,
      request: { schema_version: 1, idempotency_key: "k", operations },
    },
  });
  // One paper: the action, the paper's title read to complete it.
  expect(
    progressSubject(
      job([{ operation: "build-archive", request: { literature_id: "p1" } }]),
    ),
  ).toEqual({ title: "解析全文", paper: "p1" });
  expect(
    progressSubject(
      job([
        {
          operation: "build-archive",
          request: { literature_id: "p1", translate_only: "ja" },
        },
      ]),
    ).title,
  ).toBe("翻译成日本語");
  expect(
    progressSubject(
      job(
        ["p1", "p2"].map((literature_id) => ({
          operation: "recognize-literature",
          request: { literature_id },
        })),
      ),
    ),
  ).toEqual({ title: "识别书目 · 2 篇", paper: null });
  expect(
    progressSubject(
      job([
        {
          operation: "run-processor",
          request: {
            processor: { id: "summary", version: "2" },
            inputs: [{ literature_id: "p1" }],
          },
        },
      ]),
    ),
  ).toEqual({ title: "运行算子「全文总结」", paper: "p1" });
  expect(
    progressSubject({
      job_id: "j",
      status: "running",
      selector: {
        schema_version: 2,
        goal: "pdf",
        selector: { kind: "literatures", literature_ids: ["p1"] },
      },
    }),
  ).toEqual({ title: "获取 PDF", paper: "p1" });
  // A local start: a known title, the one paper, or how many.
  expect(paperSubject("补充 PDF", ["p1"], "《题名》")).toEqual({
    title: "补充 PDF · 《题名》",
  });
  expect(paperSubject("解析全文", ["p1", "p1"])).toEqual({
    title: "解析全文",
    paper: "p1",
  });
  expect(paperSubject("解析全文", ["p1", "p2"]).title).toBe("解析全文 · 2 篇");
  // The stage from the task's own target, never a bare “进行中”.
  const detail = (targets: unknown[]) =>
    ({
      job: { job_id: "j", status: "running" },
      targets,
      failures: [],
    }) as unknown as TaskDetail;
  expect(
    detailProgress(detail([{ status: "running", stage: "acquisition" }])),
  ).toEqual({ stage: "获取中", count: null });
  expect(
    detailProgress(detail([{ status: "queued", stage: "queued" }])).stage,
  ).toBe("排队");
});

it("keeps batches waiting for 确认入库 as items, read back from the server, until they are settled", async () => {
  const store = createProgressStore();
  const api = {
    call: async () => ({
      batch: { label: "a 等 2 个文件" },
      recognition: { state: "done", recognized: 2, total: 2, current: null },
      summary: {
        records: {
          created: 2,
          enriched: 0,
          matched: 0,
          pending_decision: 0,
          possible_duplicates: 0,
        },
      },
    }),
  } as unknown as ApiClient;
  // Folded before: a batch found on the server does not open the area.
  store.setCollapsed(true);
  const waiting = {
    batch_id: "b1",
    label: "a 等 2 个文件",
    state: "awaiting-confirmation",
  };
  syncAwaitingBatches(
    api,
    [waiting, { batch_id: "b2", label: "x", state: "finished" }],
    () => {},
    store,
  );
  expect(store.get().items).toHaveLength(1);
  expect(store.get().collapsed).toBe(true);
  await expect.poll(() => store.byBatch("b1")?.state).toBe("waiting");
  const item = store.byBatch("b1")!;
  expect(item).toMatchObject({ title: "导入 · a 等 2 个文件", local: false });
  expect(item.stage).toMatch(/^认出 2 篇/u);
  expect(item.actions.map((a) => a.label)).toEqual(["确认入库", "打开批次"]);
  // Read again: not twice.
  syncAwaitingBatches(api, [waiting], () => {}, store);
  expect(store.get().items).toHaveLength(1);
  // Folding keeps it: it has not ended.
  store.setCollapsed(false);
  store.markSeen();
  store.setCollapsed(true);
  expect(store.byBatch("b1")).toBeDefined();
  // Cancelled (or confirmed elsewhere): it leaves.
  syncAwaitingBatches(
    api,
    [{ ...waiting, state: "cancelled" }],
    () => {},
    store,
  );
  expect(store.byBatch("b1")).toBeUndefined();
});
