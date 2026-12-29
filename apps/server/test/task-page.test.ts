import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  parseTaskAttention,
  parseTaskListBatch,
  parseTaskPaperPage,
  parseTaskPaperProcess,
  parseTaskSummary,
} from "@sciretriever/contracts";
import {
  readTaskPage,
  type TaskPageAnswer,
  type TaskPageRead,
} from "../src/storage/sqlite/task-page-engine.js";
import { presentBrowserSteps } from "../src/application/browser-steps.js";
import { TaskDetailCache } from "../src/storage/sqlite/task-detail-engine.js";
import { runArchiveStorage } from "../src/storage/sqlite/archive-engine.js";
import { NOW, SELECTORS, at, taskPageCatalog } from "./task-page-fixture.js";

type Catalog = ReturnType<typeof taskPageCatalog>;
const read = <R extends TaskPageRead>({ db }: Catalog, request: R) =>
  readTaskPage(db, request) as TaskPageAnswer<R>;
type List = Extract<TaskPageRead, { op: "list" }>;
const list = (catalog: Catalog, request: Partial<List> = {}) =>
  read(catalog, {
    op: "list",
    limit: 50,
    order: "finished",
    after: null,
    statuses: [],
    batches: "all",
    kinds: null,
    initiator: null,
    text: null,
    named_kinds: [],
    now: NOW,
    ...request,
  });
const summaries = (catalog: Catalog, ...job_ids: string[]) =>
  read(catalog, { op: "summaries", job_ids }).map(parseTaskSummary);
const attention = (catalog: Catalog) => {
  const { items, incomplete, truncated } = read(catalog, {
    op: "attention",
    now: NOW,
  });
  return parseTaskAttention({
    count: items.length,
    items,
    incomplete: { count: incomplete },
    truncated,
  });
};
const allPapers = (catalog: Catalog, job_id: string) => {
  const { items, total, unsuccessful } = read(catalog, {
    op: "papers",
    job_id,
    limit: 50,
    after: null,
    unsuccessful: false,
    now: NOW,
  })!;
  return { items, total, unsuccessful };
};
const id = () => randomUUID();

it("gives each kind of task its own result, and why it failed", () => {
  const catalog = taskPageCatalog();
  const [a, b, c, d] = [id(), id(), id(), id()] as const;
  catalog.paper(a, "First paper");
  for (const paper of [b, c, d]) catalog.paper(paper, "Another");
  catalog.job("pdf", {
    selector: SELECTORS.pdf,
    created: 0,
    finished: 5,
    actor: "device:Antigravity",
    targets: [
      { literature: a },
      { literature: b, disposition: "skipped" },
      { literature: c, disposition: "skipped" },
      { literature: d, disposition: "failed", failure: "candidate-invalid" },
    ],
  });
  catalog.event("pdf", "attempt-skipped", {
    target_id: "pdf-1",
    failure: { code: "pdf-not-found" },
    skipped_reason: null,
  });
  catalog.event("pdf", "attempt-skipped", {
    target_id: "pdf-2",
    failure: null,
    skipped_reason: "already-satisfied",
  });
  catalog.job("topic", {
    selector: SELECTORS.topic("nitrogen rich rings"),
    created: 1,
    finished: 6,
    targets: [{}],
  });
  catalog.batch("batch", { created: 1, finished: 6, papers: [a, b] });
  catalog.db
    .prepare(
      "UPDATE intake_batch_members SET disposition='matched' WHERE literature_id=?",
    )
    .run(a);
  catalog.event("topic", "processing-result", {
    target_id: "topic:0",
    result: {
      intake_batch_id: "batch",
      source_results: [
        { provider_name: "crossref", outcome: "EXHAUSTED", problem: null },
        { provider_name: "openalex", outcome: "FAILED", problem: null },
      ],
    },
  });
  const [pdf, topic] = summaries(catalog, "pdf", "topic");
  expect(pdf).toMatchObject({
    kind: "acquire-pdf",
    subject: { papers: 4, first_title: "First paper" },
    result: { type: "pdf", obtained: 1, not_found: 1, skipped: 1, failed: 1 },
    failure: { code: "candidate-invalid", step: null },
  });
  expect(topic).toMatchObject({
    kind: "topic-discovery",
    subject: { papers: null, query: "nitrogen rich rings" },
    initiator: { kind: "person" },
    result: {
      type: "discovery",
      found: 2,
      new: 1,
      batch_id: "batch",
      incomplete_sources: 1,
    },
    failure: null,
  });
});

it("says when a task taken up again began anew, and nothing for one that was not", () => {
  const catalog = taskPageCatalog();
  for (const name of ["once", "again"])
    catalog.job(name, {
      selector: SELECTORS.pdf,
      created: 0,
      status: "running",
      targets: [{}],
    });
  const control = (action: string, minute: number) =>
    catalog.event("again", "task-control-requested", { action }, minute);
  const began = () =>
    summaries(catalog, "once", "again").map((one) => one.run_started_at);
  control("pause", 20);
  expect(began()).toEqual([null, null]);
  control("resume", 30);
  expect(began()).toEqual([null, at(30)]);
  // Read once more, only what came since is looked at.
  control("retry", 45);
  expect(began()).toEqual([null, at(45)]);
  catalog.event("again", "attempt-started", { target_id: "again-0" }, 46);
  expect(began()).toEqual([null, at(45)]);
});

it("pages tasks and import batches as one list, neither missing nor repeating any", () => {
  const catalog = taskPageCatalog();
  for (let n = 0; n < 7; n++)
    catalog.job(`job-${n}`, {
      selector: SELECTORS.pdf,
      created: n,
      finished: 10 + n * 2,
    });
  // Two end at the same moment as a task: the id decides.
  for (let n = 0; n < 5; n++)
    catalog.batch(id(), { created: n, finished: 10 + n * 3 });
  const whole = list(catalog, { batches: "past" });
  const order = (page: typeof whole) =>
    [
      ...page.tasks.map((task) => [task.finished_at!, task.job_id]),
      ...page.batches.map(({ at, batch }) => [at, batch.batch_id]),
    ].sort((x, y) => (x.join() < y.join() ? 1 : -1));
  whole.batches.forEach((batch) => parseTaskListBatch(batch));
  expect(whole.tasks).toHaveLength(7);
  expect(whole.batches).toHaveLength(5);
  const paged: string[][] = [];
  let after: List["after"] = null;
  do {
    const page = list(catalog, { batches: "past", limit: 2, after });
    expect(page.tasks.length + page.batches.length).toBeLessThanOrEqual(2);
    paged.push(...order(page));
    after = page.after;
  } while (after);
  expect(paged).toEqual(order(whole));
});

it("puts a batch whose sending stopped among what is past, one still being sent under way", () => {
  const catalog = taskPageCatalog();
  const [sending, stopped, ended] = [id(), id(), id()] as const;
  const minutes = 24 * 60;
  catalog.batch(sending, {
    created: minutes - 5,
    state: "collecting",
    sent: minutes - 1,
  });
  catalog.batch(stopped, { created: 0, state: "collecting", sent: 3 });
  catalog.batch(ended, { created: 0, finished: 4, result: "partial" });
  const batches = (part: "current" | "past", statuses: List["statuses"] = []) =>
    list(catalog, { batches: part, statuses }).batches.map(
      ({ batch, sending_stopped }) => [batch.batch_id, sending_stopped],
    );
  expect(batches("current")).toEqual([[sending, false]]);
  expect(batches("past")).toEqual([
    [ended, false],
    [stopped, true],
  ]);
  expect(batches("past", ["interrupted"])).toEqual([[stopped, true]]);
  expect(batches("past", ["completed"])).toEqual([[ended, false]]);
});

it("finds a task by its name or a paper in it, and filters by kind and initiator", () => {
  const catalog = taskPageCatalog();
  const [paper, member, gone] = [id(), id(), id()] as const;
  catalog.paper(paper, "Tetrazole 100% yield");
  catalog.paper(member, "Azide salts");
  catalog.paper(gone, "Tetrazole, deleted");
  catalog.db
    .prepare(
      "INSERT INTO library_trash(literature_id,deleted_at,deleted_by) VALUES(?,?,'local:web')",
    )
    .run(gone, at(1));
  catalog.job("pdf", {
    selector: SELECTORS.pdf,
    created: 1,
    finished: 2,
    targets: [{ literature: paper }],
  });
  catalog.job("hidden", {
    selector: SELECTORS.pdf,
    created: 1,
    finished: 3,
    targets: [{ literature: gone }],
  });
  catalog.job("topic", {
    selector: SELECTORS.topic("Triazole safety"),
    created: 2,
    finished: 4,
    actor: "local:mcp",
    targets: [{}],
  });
  const batch = id();
  catalog.batch(batch, {
    created: 3,
    finished: 5,
    label: "Zotero 导入",
    papers: [member],
  });
  const found = (request: Partial<List>) => {
    const page = list(catalog, request);
    return [
      ...page.tasks.map((task) => task.job_id),
      ...page.batches.map((entry) => entry.batch.batch_id),
    ];
  };
  expect(found({ text: "tetrazole" })).toEqual(["pdf"]);
  // A sign that means something to SQL is only itself.
  expect(found({ text: "100%" })).toEqual(["pdf"]);
  expect(found({ text: "1%y" })).toEqual([]);
  expect(found({ text: "TRIAZOLE" })).toEqual(["topic"]);
  expect(found({ text: "azide" })).toEqual([batch]);
  expect(found({ text: "zotero" })).toEqual([batch]);
  expect(found({ text: "找 PDF", named_kinds: ["acquire-pdf"] })).toEqual([
    "hidden",
    "pdf",
  ]);
  expect(found({ kinds: ["topic-discovery"] })).toEqual(["topic"]);
  expect(found({ kinds: ["import"] })).toEqual([batch]);
  expect(found({ initiator: "person" })).toEqual(["hidden", "pdf", batch]);
  expect(read(catalog, { op: "initiators" })).toContain("person");
});

it("asks a person for a failed PDF task until a later one gets the paper or it is ignored", () => {
  const catalog = taskPageCatalog();
  const [a, b] = [id(), id()] as const;
  catalog.paper(a, "A");
  catalog.paper(b, "B");
  const failed = (name: string, paper: string, created: number) =>
    catalog.job(name, {
      selector: SELECTORS.pdf,
      status: "failed",
      created,
      finished: created + 1,
      targets: [
        { literature: paper, disposition: "failed", failure: "network-failed" },
      ],
    });
  failed("one", a, 0);
  failed("two", b, 2);
  // The same cause is one item, however many tasks it stopped.
  expect(attention(catalog)).toMatchObject({
    count: 1,
    items: [
      {
        kind: "tasks",
        status: "failed",
        failure: { code: "network-failed", step: null },
        papers: 2,
        tasks: [{ job_id: "two" }, { job_id: "one" }],
      },
    ],
  });
  // Two weeks after they ended they are only among what is past.
  const later = (days: number) =>
    read(catalog, { op: "attention", now: at(3 + days * 24 * 60) }).items;
  expect(later(13)).toHaveLength(1);
  expect(later(15)).toEqual([]);
  catalog.pdf(a);
  expect(attention(catalog)).toMatchObject({
    items: [{ papers: 1, tasks: [{ job_id: "two" }] }],
  });
  const ignore = (minute: number) =>
    catalog.db
      .prepare(
        "INSERT INTO operation_records(operation_id,actor,operation,scope_json,status,created_at) VALUES(?,'local:web','task-ignore','{\"job_id\":\"two\"}','completed',?)",
      )
      .run(id(), at(minute));
  ignore(10);
  expect(attention(catalog).count).toBe(0);
  // Retried and failed again: what was ignored is not this.
  catalog.db
    .prepare("UPDATE execution_jobs SET finished_at=? WHERE job_id='two'")
    .run(at(20));
  expect(attention(catalog).count).toBe(1);
});

it("lists a library paper with a PDF and no text as unreadable, and other open items apart", () => {
  const catalog = taskPageCatalog();
  const [unread, partial, pool] = [id(), id(), id()] as const;
  catalog.paper(unread, "No text");
  catalog.paper(partial, "Text, no tags");
  catalog.paper(pool, "Only in the pool", { library: false });
  for (const paper of [unread, partial, pool]) catalog.pdf(paper);
  catalog.text(partial);
  catalog.issue(unread, "parse", "parser-failed", 1);
  catalog.issue(partial, "tags", "model-failed", 1);
  catalog.issue(pool, "parse", "parser-failed", 1);
  // The task that left them is told by its papers, not once more by itself.
  catalog.job("archive", {
    selector: SELECTORS.archive,
    status: "failed",
    created: 0,
    finished: 2,
    targets: [unread, partial].map((literature) => ({
      literature,
      disposition: "failed",
      failure: "archive-failed",
    })),
  });
  expect(attention(catalog)).toMatchObject({
    count: 1,
    items: [
      {
        kind: "unreadable",
        count: 1,
        reasons: [{ reason: "parser-failed", count: 1 }],
        papers: [{ literature_id: unread, title: "No text" }],
      },
    ],
    incomplete: { count: 2 },
  });
  // What is wrong now does not go away with time.
  expect(
    read(catalog, { op: "attention", now: at(60 * 24 * 60) }).items,
  ).toMatchObject([{ kind: "unreadable", count: 1 }]);
  // The list of the page “整理未完成” leaves out the same one.
  const issues = (request: object) =>
    (
      runArchiveStorage(catalog.db, "issues", request) as {
        items: { literature_id: string }[];
        total_count: number;
      }
    ).items.map((issue) => issue.literature_id);
  expect(issues({}).sort()).toEqual([unread, partial, pool].sort());
  expect(issues({ readable_only: true }).sort()).toEqual(
    [partial, pool].sort(),
  );
  expect(
    runArchiveStorage(catalog.db, "issue-count", { readable_only: true }),
  ).toEqual({ total_count: 2 });
  // Being parsed again: nothing for a person to do now.
  catalog.job("again", {
    selector: SELECTORS.archive,
    status: "running",
    created: 5,
    targets: [{ literature: unread, disposition: "pending", stage: "parsing" }],
  });
  expect(attention(catalog).count).toBe(0);
});

it("says a key is refused by what tasks recorded, until its service answers again", () => {
  const catalog = taskPageCatalog();
  const paper = id();
  catalog.paper(paper, "A");
  const problem = {
    display: "credential-invalid",
    technical_details: { diagnostics: [] },
  };
  catalog.job("find", {
    selector: SELECTORS.pdf,
    created: 0,
    finished: 5,
    targets: [{ literature: paper }],
  });
  catalog.attempt("find", 0, "core", "failed", { problem });
  expect(attention(catalog)).toMatchObject({
    count: 1,
    items: [{ kind: "key", service: "core", code: "credential-invalid" }],
  });
  catalog.attempt("find", 0, "core", "miss");
  catalog.db
    .prepare(
      "UPDATE execution_events SET created_at=? WHERE sequence=(SELECT max(sequence) FROM execution_events)",
    )
    .run(at(2));
  expect(attention(catalog).count).toBe(0);
});

it("names the model service that refused the key, apart from one that still answers", () => {
  const catalog = taskPageCatalog();
  const session = (
    name: string,
    provider: string,
    status: string,
    minute: number,
    of: { job?: string; paper?: string } = {},
  ) =>
    catalog.db
      .prepare(
        "INSERT INTO agent_sessions(session_id,role,provider,model,actor,job_id,literature_id,subject_json,status,started_at,calls) VALUES(?,'knowledge',?,'m','local:web',?,?,'{}',?,?,1)",
      )
      .run(
        name,
        provider,
        of.job ?? null,
        of.paper ?? null,
        status,
        at(minute),
      );
  const [first, second, third] = [id(), id(), id()];
  for (const paper of [first, second, third]) {
    catalog.paper(paper, paper);
    catalog.pdf(paper);
  }
  for (const [n, paper] of [first, second].entries())
    catalog.job(`tags-${n}`, {
      selector: { goal: "materials", request: { operations: [] } },
      status: "failed",
      created: n,
      finished: 5 + n,
      targets: [
        { literature: paper, disposition: "failed", failure: "agent-auth" },
      ],
    });
  session("a", "relay", "failed", 1, { job: "tags-0", paper: first });
  session("b", "deepseek", "failed", 2, { job: "tags-1", paper: second });
  // An open item of a third paper, refused by the same service as the second.
  catalog.text(third);
  catalog.issue(third, "tags", "agent-auth", 8);
  session("c", "deepseek", "failed", 7, { job: "gone", paper: third });
  const keys = () =>
    attention(catalog)
      .items.flatMap((item) =>
        item.kind === "key" ? [[item.provider, item.papers]] : [],
      )
      .sort();
  expect(keys()).toEqual([
    ["deepseek", 2],
    ["relay", 1],
  ]);
  // The other one answers again: what this one refused still stands.
  session("d", "relay", "completed", 20);
  expect(keys()).toEqual([["deepseek", 2]]);
});

it("counts the tasks that wait for quota, for the parser and for a source apart", () => {
  const catalog = taskPageCatalog();
  const paper = id();
  catalog.paper(paper, "A");
  const paused = (name: string, payload: Record<string, unknown>) => {
    catalog.job(name, {
      selector: SELECTORS.archive,
      status: "paused",
      created: 0,
      targets: [{ literature: paper, disposition: "pending" }],
    });
    catalog.event(name, "attempt-paused-for-assistance", payload);
  };
  paused("quota-1", { failure: { code: "quota-exhausted" } });
  paused("quota-2", { failure: { code: "quota-exhausted" } });
  paused("parsing", {
    failure: { code: "quota-exhausted" },
    category: "parsing",
  });
  paused("down", { failure: { code: "parser-unavailable" } });
  // A person stopped it: it waits for nothing but him.
  paused("mine", { failure: { code: "quota-exhausted" } });
  catalog.event("mine", "task-control-requested", { action: "pause" });
  const { parser, items } = read(catalog, { op: "attention", now: NOW });
  expect(parser).toEqual({ tasks: 1, papers: 1, job_ids: ["down"] });
  expect(items).toEqual([
    {
      kind: "quota",
      category: "agents",
      source: null,
      resumes: true,
      tasks: 2,
      papers: 2,
      job_ids: ["quota-1", "quota-2"],
    },
    {
      kind: "quota",
      category: "parsing",
      source: null,
      resumes: true,
      tasks: 1,
      papers: 1,
      job_ids: ["parsing"],
    },
  ]);
});

it("counts a paper whose text is there as parsed, and names the steps it still lacks", () => {
  const catalog = taskPageCatalog();
  const papers = [id(), id(), id(), id()] as const;
  const [read, bibliography, scan, supplement] = papers;
  for (const literature of papers) {
    catalog.paper(literature, "A paper");
    catalog.pdf(literature);
  }
  catalog.job("texts", {
    selector: SELECTORS.archive,
    status: "failed",
    created: 0,
    finished: 9,
    targets: [
      { literature: read },
      {
        literature: bibliography,
        disposition: "failed",
        failure: "archive-failed",
      },
      { literature: scan, disposition: "failed", failure: "archive-failed" },
      {
        literature: supplement,
        disposition: "failed",
        failure: "archive-failed",
      },
    ],
  });
  for (const n of [0, 1, 3])
    catalog.event("texts", "archive-lane1-published", {
      target_id: `texts-${n}`,
    });
  const step = (
    literature: string,
    asset: string,
    name: string,
    status: string,
    reason: string,
    minute: number,
  ) =>
    catalog.db
      .prepare("INSERT INTO task_steps VALUES('texts',?,?,?,?,?,1,0,0,1,?)")
      .run(literature, asset, name, status, reason, at(minute));
  step(scan, `pdf-${scan}`, "parse", "failed", "parser-structure", 2);
  step(
    bibliography,
    `pdf-${bibliography}`,
    "metadata",
    "failed",
    "agent-remote",
    5,
  );
  // A supplement that cannot be parsed leaves the paper's own text as it is.
  catalog.db
    .prepare("INSERT INTO assets VALUES('extra',?,1,'application/pdf','x')")
    .run("e".repeat(64));
  catalog.db
    .prepare(
      "INSERT INTO literature_assets VALUES('extra-link',?,'extra','supplementary-pdf','source',NULL)",
    )
    .run(supplement);
  step(supplement, "extra", "parse", "unavailable", "parser-structure", 6);

  const [summary] = summaries(catalog, "texts");
  expect(summary!.result).toMatchObject({
    type: "full-text",
    parsed: 3,
    failed: 1,
    unfinished: { papers: 2, steps: ["metadata", "supplementary-pdf"] },
  });
  // Why is that of the paper without a text, though another stopped later.
  expect(summary!.failure).toEqual({ code: "parser-structure", step: "parse" });
  const page = parseTaskPaperPage({
    ...allPapers(catalog, "texts"),
    elapsed: null,
    next_cursor: null,
  });
  expect(page.items.map((one) => [one.literature_id, one.unfinished])).toEqual([
    [bibliography, ["metadata"]],
    [scan, null],
    [supplement, ["supplementary-pdf"]],
    [read, null],
  ]);
});

it("says that the translation is missing where a task parses and translates", () => {
  const catalog = taskPageCatalog();
  const literature = id();
  catalog.paper(literature, "A paper");
  catalog.job("both", {
    selector: {
      ...SELECTORS.parse,
      translate: { target_language: "zh-Hans" },
    },
    status: "failed",
    created: 0,
    finished: 9,
    targets: [
      { literature, disposition: "failed", failure: "translation-incomplete" },
    ],
  });
  catalog.event("both", "archive-lane1-published", { target_id: "both-0" });
  expect(summaries(catalog, "both")[0]!.result).toMatchObject({
    parsed: 1,
    failed: 0,
    unfinished: { papers: 1, steps: ["translate"] },
  });
});

it("orders a task's papers without success, at work, done, waiting, and pages them so", () => {
  const catalog = taskPageCatalog();
  const papers = Array.from({ length: 6 }, id);
  papers.forEach((paper, n) => catalog.paper(paper, `Paper ${n}`));
  catalog.job("job", {
    selector: SELECTORS.pdf,
    status: "running",
    created: 0,
    targets: [
      { literature: papers[0]!, disposition: "pending" },
      { literature: papers[1]! },
      { literature: papers[2]!, disposition: "pending", stage: "acquisition" },
      { literature: papers[3]!, disposition: "failed", failure: "x-failed" },
      { literature: papers[4]!, disposition: "skipped" },
      { literature: papers[5]!, disposition: "skipped" },
    ],
  });
  catalog.event("job", "attempt-skipped", {
    target_id: "job-5",
    failure: { code: "pdf-not-found" },
  });
  const page = (after: { rank: number; ordinal: number } | null, limit = 50) =>
    read(catalog, {
      op: "papers",
      job_id: "job",
      limit,
      after,
      unsuccessful: false,
      now: NOW,
    })!;
  const all = page(null);
  parseTaskPaperPage({
    items: all.items,
    total: all.total,
    unsuccessful: all.unsuccessful,
    elapsed: all.elapsed,
    next_cursor: null,
  });
  expect(all.items.map((item) => [item.title, item.state])).toEqual([
    ["Paper 3", "unsuccessful"],
    ["Paper 5", "unsuccessful"],
    ["Paper 2", "running"],
    ["Paper 1", "done"],
    ["Paper 4", "done"],
    ["Paper 0", "queued"],
  ]);
  expect(all).toMatchObject({ total: 6, unsuccessful: 2, after: null });
  const paged = [];
  let after: (typeof all)["after"] = null;
  do {
    const next = page(after, 2);
    paged.push(...next.items);
    after = next.after;
  } while (after);
  expect(paged).toEqual(all.items);
  expect(
    read(catalog, {
      op: "papers",
      job_id: "nobody",
      limit: 1,
      after: null,
      unsuccessful: false,
      now: NOW,
    }),
  ).toBeNull();
});

it("narrows a PDF task's papers to those one source gave, by its last result, and says how long they took", () => {
  const catalog = taskPageCatalog();
  const papers = Array.from({ length: 5 }, id);
  papers.forEach((paper, n) => catalog.paper(paper, `Paper ${n}`));
  catalog.job("get", {
    selector: SELECTORS.pdf,
    created: 0,
    finished: 9,
    targets: [
      { literature: papers[0]!, minutes: 1 },
      { literature: papers[1]!, minutes: 5 },
      { literature: papers[2]!, minutes: 3 },
      { literature: papers[3]!, disposition: "skipped", minutes: 7 },
      { literature: papers[4]!, disposition: "skipped", minutes: 60 },
    ],
  });
  const result = (n: number, source: string | null, minute: number) =>
    catalog.event(
      "get",
      "pdf-source-result",
      { target_id: `get-${n}`, result: { source, stage: "public-web" } },
      minute,
    );
  // The time is that of the sources asked, not of the run.
  for (const [n, minutes] of [1, 5, 3, 7].entries())
    catalog.attempt("get", n, "arxiv", "miss", { finished_at: at(minutes) });
  result(0, "arxiv", 1);
  result(1, "arxiv", 1);
  result(1, "sci-hub", 5);
  result(2, "sci-hub", 3);
  result(3, null, 7);
  catalog.event("get", "attempt-skipped", {
    target_id: "get-3",
    failure: { code: "pdf-not-found" },
  });
  const by = (via: string | null, after: null | object = null) =>
    read(catalog, {
      ...{ op: "papers" as const, job_id: "get", limit: 1, via },
      ...{ after: after as null, unsuccessful: false, now: NOW },
    })!;
  const first = by("sci-hub");
  expect(first.items.map(({ title }) => title)).toEqual(["Paper 1"]);
  expect(by("sci-hub", first.after)).toMatchObject({
    items: [{ title: "Paper 2", via: { source: "sci-hub" } }],
    after: null,
    elapsed: null,
  });
  expect(by("arxiv").items.map(({ title }) => title)).toEqual(["Paper 0"]);
  expect(by("wiley").items).toEqual([]);
  // The last one had nothing to do: its time is not in it.
  expect(by(null).elapsed).toEqual({
    average_ms: 4 * 60_000,
    longest_ms: 7 * 60_000,
  });
});

it("leaves a paper in 最近删除 out of every number of its task", () => {
  const catalog = taskPageCatalog();
  const papers = Array.from({ length: 4 }, id);
  papers.forEach((paper, n) => catalog.paper(paper, `Paper ${n}`));
  catalog.job("get", {
    selector: SELECTORS.pdf,
    created: 0,
    finished: 9,
    targets: [
      { literature: papers[0]!, minutes: 1 },
      { literature: papers[1]!, minutes: 3 },
      { literature: papers[2]!, minutes: 50 },
      { literature: papers[3]!, disposition: "skipped", minutes: 70 },
    ],
  });
  for (const [n, literature_id] of papers.entries()) {
    const got = n < 3;
    catalog.attempt("get", n, "sci-hub", "miss", {
      finished_at: at([1, 3, 50, 70][n]!),
    });
    catalog.event("get", "pdf-source-result", {
      target_id: `get-${n}`,
      result: {
        ...{ schema_version: 1, literature_id, finished_at: at(n + 1) },
        result: got ? "obtained" : "not-obtained",
        source: got ? "sci-hub" : null,
        stage: got ? "public-web" : null,
        receipt_id: got ? `receipt-${n}` : null,
        technical_details: { diagnostics: [] },
      },
    });
  }
  catalog.event("get", "attempt-skipped", {
    target_id: "get-3",
    failure: { code: "pdf-not-found" },
  });
  const cache = new TaskDetailCache();
  const numbers = () => {
    const { db } = catalog;
    const kept = cache.read(db, "fixture", "get", NOW, false, () => {});
    if (kept.status !== "ok") throw new Error(kept.status);
    const result = summaries(catalog, "get")[0]!.result;
    const list = (via: string | null) =>
      read(catalog, {
        ...{ op: "papers" as const, job_id: "get", limit: 50, via },
        ...{ after: null, unsuccessful: false, now: NOW },
      })!;
    const { pdf } = kept.detail.source_results;
    return {
      result: result.type === "pdf" && [result.obtained, result.not_found],
      sources: pdf && [pdf.obtained, pdf.not_obtained, pdf.documents],
      listed: list("sci-hub").items.length,
      longest: list(null).elapsed?.longest_ms,
    };
  };
  expect(numbers()).toEqual({
    ...{ result: [3, 1], sources: [3, 1, 4], listed: 3 },
    longest: 70 * 60_000,
  });
  for (const paper of papers.slice(2))
    catalog.db
      .prepare("INSERT INTO library_trash VALUES(?,?,'local:test')")
      .run(paper, NOW);
  expect(numbers()).toEqual({
    ...{ result: [2, 0], sources: [2, 0, 2], listed: 2 },
    longest: 3 * 60_000,
  });
});

it("counts as obtained what its sources gave: once after a retry, and also where the run stopped just after", () => {
  const catalog = taskPageCatalog();
  const papers = Array.from({ length: 6 }, id);
  papers.forEach((paper, n) => catalog.paper(paper, `Paper ${n}`));
  catalog.job("get", {
    selector: SELECTORS.pdf,
    status: "cancelled",
    created: 0,
    finished: 9,
    targets: [
      { literature: papers[0]! },
      // Obtained from one source, and from another by the retry.
      { literature: papers[1]! },
      // The PDF was kept, then the service stopped: it has one, so it is skipped.
      { literature: papers[2]!, disposition: "skipped" },
      { literature: papers[3]!, disposition: "interrupted" },
      { literature: papers[4]!, disposition: "pending" },
      // It had its PDF before.
      { literature: papers[5]!, disposition: "skipped" },
    ],
  });
  const got = (n: number, source: string | null) =>
    catalog.event("get", "pdf-source-result", {
      target_id: `get-${n}`,
      result: {
        ...{ schema_version: 1, literature_id: papers[n]!, finished_at: at(n) },
        result: source ? "obtained" : "not-obtained",
        source,
        stage: source ? "public-web" : null,
        receipt_id: source ? `receipt-${n}` : null,
        technical_details: { diagnostics: [] },
      },
    });
  got(0, "arxiv");
  got(1, "arxiv");
  got(1, "sci-hub");
  got(2, "sci-hub");
  // A later look that found nothing does not take the PDF away.
  got(2, null);
  got(3, "arxiv");
  got(4, "sci-hub");
  const { result } = summaries(catalog, "get")[0]!;
  expect(result).toEqual({
    ...{ type: "pdf", obtained: 5, not_found: 0, skipped: 1, failed: 0 },
  });
  const { items, unsuccessful } = allPapers(catalog, "get");
  expect(unsuccessful).toBe(0);
  const listed = new Map<string | undefined, number>();
  for (const { via, skipped, state } of items) {
    expect(state).toBe("done");
    expect(skipped).toBe(!via);
    listed.set(via?.source, (listed.get(via?.source) ?? 0) + 1);
  }
  const kept = new TaskDetailCache().read(
    ...([catalog.db, "fixture", "get", NOW, false, () => {}] as const),
  );
  if (kept.status !== "ok") throw new Error(kept.status);
  const { pdf } = kept.detail.source_results;
  expect(pdf!.sources.map((one) => [one.source, one.obtained])).toEqual([
    ["arxiv", listed.get("arxiv")],
    ["sci-hub", listed.get("sci-hub")],
  ]);
  expect(pdf!.sources.reduce((sum, one) => sum + one.obtained, 0)).toBe(
    result.type === "pdf" && result.obtained,
  );
});

it("tells how long a paper was worked on without the waiting in between, and nothing where that is not known", () => {
  const catalog = taskPageCatalog();
  const HOURS = 180;
  const papers = Array.from({ length: 7 }, id);
  papers.forEach((paper, n) => catalog.paper(paper, `Paper ${n}`));
  catalog.job("get", {
    selector: SELECTORS.pdf,
    status: "cancelled",
    created: 0,
    finished: HOURS,
    // Every run lay open for hours.
    targets: papers.map((literature, n) => ({
      literature,
      minutes: HOURS,
      ...(n === 6 ? { disposition: "pending", stage: "acquisition" } : {}),
    })),
  });
  const ask = (n: number, from: number, to: number, more = {}) =>
    catalog.attempt("get", n, "sci-hub", "miss", {
      ...{ started_at: at(from), finished_at: at(to), ...more },
    });
  const browser = { stage: "browser", source: "browser" };
  const queue = (n: number, minute: number) =>
    ask(n, minute, minute, {
      ...{ ...browser, result: "escalated", requested: false },
    });
  const session = (n: number, from: number, to: number | null) =>
    catalog.db
      .prepare(
        "INSERT INTO agent_sessions(session_id,role,provider,model,actor,job_id,literature_id,subject_json,status,started_at,finished_at) VALUES(?,'browser','p','m','a','get',?,'{}',?,?,?)",
      )
      .run(
        `session-${n}`,
        papers[n]!,
        to === null ? "running" : "completed",
        at(from),
        to === null ? null : at(to),
      );
  // 0: two sources at a time, and a third an hour later.
  ask(0, 0, 2);
  ask(0, 1, 3);
  ask(0, 63, 64);
  // 1: the browser from when it had its place.
  ask(1, 0, 1);
  queue(1, 1);
  ask(1, 90, 92, browser);
  // 2 and 3: recorded from the line on, the Agent's session kept or not.
  for (const n of [2, 3]) {
    ask(n, 0, 1);
    queue(n, 1);
    ask(n, 1, 120, browser);
  }
  session(2, 116, 120);
  // 4: the service stopped in the middle; its run ends when it came back.
  ask(4, 0, 1);
  catalog.db.exec(
    "UPDATE execution_attempts SET status='unknown' WHERE target_id='get-4'",
  );
  // 5: it never had its place.
  ask(5, 0, 1);
  queue(5, 1);
  ask(5, 1, 170, { ...browser, requested: false });
  // 6: at work, in line for the browser.
  ask(6, 0, 1);
  queue(6, 1);
  const page = () =>
    read(catalog, {
      ...{ op: "papers" as const, job_id: "get", limit: 50, after: null },
      ...{ unsuccessful: false, now: at(HOURS) },
    })!;
  const minutes = () =>
    new Map(
      page().items.map(({ target_id, elapsed_ms }) => [
        Number(target_id.slice(4)),
        elapsed_ms === null ? null : elapsed_ms / 60_000,
      ]),
    );
  expect([...minutes()].sort(([a], [b]) => a - b)).toEqual([
    [0, 4],
    [1, 3],
    [2, 5],
    [3, null],
    [4, null],
    [5, 1],
    [6, null],
  ]);
  // Those not known are not in the average.
  expect(page().elapsed).toEqual({
    average_ms: ((4 + 3 + 5 + 1) / 4) * 60_000,
    longest_ms: 5 * 60_000,
  });
  session(6, 175, null);
  expect(minutes().get(6)).toBe(1 + 5);
});

it("counts the steps of a full text, not the wait between its parsing and its translation", () => {
  const catalog = taskPageCatalog();
  const papers = Array.from({ length: 3 }, id);
  papers.forEach((paper, n) => catalog.paper(paper, `Paper ${n}`));
  catalog.job("read", {
    selector: SELECTORS.archive,
    created: 0,
    finished: 100,
    targets: [
      { literature: papers[0]!, minutes: 100 },
      { literature: papers[1]!, minutes: 100 },
      { literature: papers[2]!, minutes: 6 },
    ],
  });
  const step = (n: number, name: string, minutes: number) =>
    catalog.db
      .prepare(
        "INSERT INTO task_steps VALUES('read',?,'asset',?,'done',NULL,0,0,0,?,?)",
      )
      .run(papers[n]!, name, minutes * 60_000, at(100));
  step(0, "parse", 2);
  step(0, "proofread", 5);
  // Parsing that keeps no step of its own ends when the text is there.
  catalog.event("read", "archive-lane1-published", { target_id: "read-1" }, 3);
  step(1, "translate-zh-CN", 4);
  // Two steps at a time took no longer than the run.
  step(2, "translate-zh-CN", 5);
  step(2, "align-zh-CN", 4);
  const { items, elapsed } = read(catalog, {
    ...{ op: "papers" as const, job_id: "read", limit: 50, after: null },
    ...{ unsuccessful: false, now: NOW },
  })!;
  expect(items.map(({ elapsed_ms }) => elapsed_ms! / 60_000)).toEqual([
    7, 7, 6,
  ]);
  expect(elapsed?.longest_ms).toBe(7 * 60_000);
});

const process = (catalog: Catalog, job_id: string, now = NOW) => {
  const target_id = `${job_id}-0`;
  const { browser, ...paper } = read(catalog, {
    ...{ op: "paper" as const, job_id, target_id, now },
  })!;
  return parseTaskPaperProcess({
    ...paper,
    browser: { ...browser, steps: presentBrowserSteps(browser.steps) },
  });
};

it("shows the sources that were asked, the others with their reason, and an unknown DOI as the cause", () => {
  const catalog = taskPageCatalog();
  const paper = id();
  catalog.paper(paper, "A");
  catalog.db
    .prepare(
      "INSERT INTO literature_metadata_identifiers VALUES(?,0,'doi','10.5555/none.s004')",
    )
    .run(paper);
  catalog.job("find", {
    selector: SELECTORS.pdf,
    created: 0,
    finished: 5,
    targets: [{ literature: paper, disposition: "skipped" }],
  });
  catalog.event("find", "attempt-skipped", {
    target_id: "find-0",
    failure: { code: "pdf-not-found" },
  });
  const idle = { requested: false };
  catalog.attempt("find", 0, "arxiv", "not-applicable", idle);
  catalog.attempt("find", 0, "core", "not-enabled", idle);
  catalog.attempt("find", 0, "elsevier", "cooldown", idle);
  catalog.attempt("find", 0, "doi-resolution", "miss", {
    code: "doi-not-found",
  });
  catalog.attempt("find", 0, "sci-hub", "miss", {}, 2);
  catalog.attempt("find", 0, "browser", "escalated", {
    ...idle,
    stage: "browser",
  });
  const found = process(catalog, "find");
  expect(found.cause).toEqual({
    code: "doi-unknown",
    detail: "doi-not-found",
    step: null,
    source: "doi-resolution",
    doi: "10.5555/none.s004",
    actions: ["edit-doi", "upload-pdf"],
  });
  expect(found.sources).toMatchObject([
    {
      source: "sci-hub",
      result: "miss",
      started_at: at(2),
      elapsed_ms: 60_000,
    },
  ]);
  expect(
    found.unused_sources.map(({ source, reason }) => [source, reason]),
  ).toEqual([
    ["arxiv", "not-applicable"],
    ["core", "not-enabled"],
    ["elsevier", "cooling-down"],
  ]);
  expect(found.browser.record).toBe("none");
});

it.each([
  ["login-required", { code: "browser-agent-access-unavailable" }, null],
  [
    "subscription-refused",
    {
      problem: {
        display: "no-fulltext-permission",
        technical_details: { diagnostics: [] },
      },
    },
    null,
  ],
  ["file-rejected", { code: "candidate-download-failed" }, null],
  ["network", { code: "network-failed" }, null],
  ["not-found", {}, null],
  ["login-required", {}, "pdf-assistance-skipped"],
] as const)("names %s as why there is no PDF", (code, answer, failure) => {
  const catalog = taskPageCatalog();
  const paper = id();
  catalog.paper(paper, "A");
  catalog.job("find", {
    selector: SELECTORS.pdf,
    created: 0,
    finished: 5,
    targets: [
      {
        literature: paper,
        disposition: "failed",
        ...(failure ? { failure } : {}),
      },
    ],
  });
  catalog.attempt("find", 0, "publisher", "failed", answer);
  expect(process(catalog, "find").cause?.code).toBe(code);
});

it("gives a browser's steps with their pictures, and says when they were cleaned", () => {
  const catalog = taskPageCatalog();
  const paper = id(),
    frame = "f".repeat(64);
  catalog.paper(paper, "A");
  catalog.job("find", {
    selector: SELECTORS.pdf,
    created: 0,
    finished: 5,
    targets: [{ literature: paper }],
  });
  catalog.attempt("find", 0, "browser", "hit", { stage: "browser" });
  // A day later nothing was recorded; eight days later it may have been.
  expect(process(catalog, "find").browser.record).toBe("unrecorded");
  expect(process(catalog, "find", at(8 * 24 * 60)).browser.record).toBe(
    "expired",
  );
  catalog.db
    .prepare(
      "INSERT INTO agent_sessions(session_id,role,provider,model,actor,job_id,literature_id,subject_json,status,started_at,finished_at) VALUES('session','browser','p','m','local:web','find',?,'{}','completed',?,?)",
    )
    .run(paper, at(0), at(1));
  const step = (record: object) =>
    catalog.db
      .prepare(
        "INSERT INTO agent_session_events(session_id,kind,payload_json,created_at,truncated) VALUES('session','browser-step',?,?,0)",
      )
      .run(JSON.stringify(record), at(0));
  step({ seq: 1, at: at(0), actor: "agent", kind: "click-point", frame });
  step({ seq: 2, at: at(0), actor: "human", kind: "go-back" });
  expect(process(catalog, "find").browser).toMatchObject({
    record: "recorded",
    sessions: [{ session_id: "session" }],
    steps: [
      {
        action: { seq: 1, kind: "click-point" },
        frame_url: `/api/v1/query/browser-frames/session/${frame}`,
      },
      { action: { seq: 2, actor: "human" }, frame_url: null },
    ],
  });
});

it("gives a step's numbers only when this task's run wrote them", () => {
  const catalog = taskPageCatalog();
  const paper = id();
  catalog.paper(paper, "A");
  const asset = catalog.pdf(paper);
  const run = (name: string, created: number) => {
    catalog.job(name, {
      selector: SELECTORS.archive,
      created,
      finished: created + 5,
      targets: [{ literature: paper }],
    });
    catalog.event(name, "attempt-started", { target_id: `${name}-0` });
    for (const [phase, minute] of [
      ["started", created],
      ["completed", created + 2],
    ] as const)
      catalog.event(
        name,
        "archive-progress",
        {
          run_id: `run-${name}`,
          literature_id: paper,
          asset_id: asset,
          step: "references",
          phase,
        },
        minute,
      );
    catalog.event(name, "attempt-completed", { target_id: `${name}-0` });
    catalog.db
      .prepare(
        "INSERT INTO task_steps VALUES(?,?,?,'references','done',NULL,0,0,0,120000,?)",
      )
      .run(name, paper, asset, at(created + 2));
  };
  run("first", 0);
  run("second", 10);
  catalog.db
    .prepare(
      "INSERT INTO archive_steps VALUES(?,?,'references','done',?,?,NULL,0,0,0,0,?)",
    )
    .run(
      paper,
      asset,
      "0".repeat(64),
      JSON.stringify({ run_id: "run-second", total: 77, linked: 12 }),
      at(12),
    );
  expect(process(catalog, "second").steps).toMatchObject([
    {
      step: "references",
      status: "done",
      reused: false,
      numbers: { references: 77, linked_references: 12 },
    },
  ]);
  expect(process(catalog, "first").steps).toMatchObject([
    { step: "references", numbers: null },
  ]);
});

it("reads one paper and the list without going through the whole task's events", () => {
  const catalog = taskPageCatalog();
  const paper = id();
  catalog.paper(paper, "A");
  const asset = catalog.pdf(paper);
  for (const [name, selector] of [
    ["find", SELECTORS.pdf],
    ["archive", SELECTORS.archive],
  ] as const)
    catalog.job(name, {
      selector,
      created: 0,
      finished: 5,
      targets: [{ literature: paper, disposition: "failed" }],
    });
  catalog.event("archive", "attempt-started", { target_id: "archive-0" });
  catalog.db
    .prepare(
      "INSERT INTO task_steps VALUES('archive',?,?,'tags','failed','model-failed',1,0,0,1,?)",
    )
    .run(paper, asset, at(1));
  const plans: string[] = [];
  const db = {
    prepare: (sql: string) => {
      plans.push(
        ...catalog.db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all()
          .map((row) => String(row.detail)),
      );
      return catalog.db.prepare(sql);
    },
  } as unknown as Catalog["db"];
  for (const job_id of ["find", "archive"]) {
    const seen = plans.length;
    readTaskPage(db, {
      op: "paper",
      job_id,
      target_id: `${job_id}-0`,
      now: NOW,
    });
    const list = { limit: 50, after: null, unsuccessful: false, now: NOW };
    readTaskPage(db, { op: "papers", job_id, ...list });
    readTaskPage(db, { op: "papers", job_id, ...list, via: "sci-hub" });
    readTaskPage(db, { op: "summaries", job_ids: [job_id] });
    expect(plans.length).toBeGreaterThan(seen);
  }
  // What may take a whole task: its targets and steps, one row for each; the
  // jobs asked for; and the index of requested starts, which has few.
  const wide = plans.filter(
    (plan) =>
      /^SCAN (?!json_each|span|\(subquery|CONSTANT)/u.test(plan) ||
      /\(job_id=\?\)$/u.test(plan),
  );
  const allowed =
    /^(?:SEARCH (?:t|j|execution_jobs|task_steps|\S+ USING COVERING INDEX execution_start_requests) |SCAN (?:s|job|selected_jobs)$)/u;
  expect(wide.filter((plan) => !allowed.test(plan))).toEqual([]);
});
