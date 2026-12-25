import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { fillAbstractsCommand } from "../src/cli/fill-abstracts.js";
import { openAlexAbstract } from "../src/providers/openalex/abstracts.js";
import {
  agent,
  all,
  inverted,
  library,
  MINUTE,
  refused,
} from "./abstract-fill-fixture.js";

it("puts an OpenAlex abstract together from its words, or not at all", () => {
  const of = (abstract_inverted_index: unknown) =>
    openAlexAbstract({ abstract_inverted_index });
  expect(of(inverted("the band gap of the diamond"))).toBe(
    "the band gap of the diamond",
  );
  expect(of({ gap: [7], band: [2] })).toBe("band gap");
  expect(of({ one: [0], two: [0] })).toBeNull();
  expect(of({ one: "0" })).toBeNull();
  expect(of(null)).toBeNull();
});

it("asks one source, then the other about the rest, and never again", async () => {
  const l = await library(),
    first = await l.paper("Alpha(1)"),
    second = await l.paper("beta"),
    none = await l.paper("gamma"),
    had = await l.paper("delta", { abstract: "It had one." }),
    numbered = await l.paper(
      "by-number",
      {
        identifiers: [
          { namespace: "openalex", value: "https://openalex.org/W77" },
        ],
      },
      { name: "openalex", record: "https://openalex.org/W77" },
    ),
    bare = await l
      .paper("bare", {
        identifiers: [{ namespace: "isbn", value: "978-3-16-148410-0" }],
      })
      .catch(() => null);
  l.s.openalex.set("10.5555/alpha(1)", "Alpha from OpenAlex.");
  l.s.openalex.set("10.5555/beta", "");
  l.s.openalex.set("w77", "Known by its number.");
  l.s.scholar.set("10.5555/beta", "Beta from\n Semantic Scholar.");
  l.s.scholar.set("10.5555/gamma", "");
  const before = await l.metadata(first);

  const { job_id: nothing, plan } = await l.fill({ ...all, preview: true });
  expect(nothing).toBeNull();
  expect(plan).toEqual({
    ...{ total: 4, asked_before: 0, without_identifier: bare ? 1 : 0 },
    requests: { openalex: 2, "semantic-scholar": 1 },
  });
  expect(l.s.asked).toEqual([]);

  const { job_id } = await l.fill(all),
    task = await l.ended(job_id);
  expect(task.job.status).toBe("completed");
  expect(task.progress).toEqual({ total: 4, done: 4 });
  expect(task.abstracts!.progress).toMatchObject({
    counts: {
      openalex: { added: 2, none: 2 },
      "semantic-scholar": { added: 1, none: 1 },
    },
    ...{ settled: 1, finished: true },
  });
  // The task's own states are not told as events.
  expect(JSON.stringify(task)).not.toContain("abstract-fill-progress");
  expect(await l.metadata(first)).toEqual({
    ...before,
    abstract: "Alpha from OpenAlex.",
  });
  expect((await l.metadata(second)).abstract).toBe(
    "Beta from Semantic Scholar.",
  );
  expect((await l.metadata(numbered)).abstract).toBe("Known by its number.");
  expect((await l.metadata(had)).abstract).toBe("It had one.");
  expect((await l.metadata(none)).abstract).toBeNull();
  const field = (await l.app.metadataFields.read(first)).field_states.find(
    (state) => state.field === "abstract",
  )!;
  expect(field.evidence).toMatchObject({
    source: "authority",
    provenance: { source_name: "openalex" },
  });

  // What no source has is known now; a paper that came since is asked about.
  const asked = l.s.asked.length;
  expect((await l.fill(all)).plan).toMatchObject({ total: 0, asked_before: 1 });
  expect(l.s.asked).toHaveLength(asked);
  await l.paper("epsilon", {}, undefined, 0);
  const later = await l.fill(all);
  expect(later.plan).toMatchObject({ total: 1, asked_before: 1 });
  await l.ended(later.job_id);
  expect(l.s.asked.slice(asked).flatMap(({ values }) => values)).toEqual([
    "10.5555/epsilon",
    "DOI:10.5555/epsilon",
  ]);
});

it("only fills what is empty: neither a person's words nor another field", async () => {
  const l = await library(),
    edited = await l.paper("edited"),
    emptied = await l.paper("emptied", { abstract: "Wrong one." }),
    edit = async (literature_id: string, value: string | null) =>
      l.app.metadataFields.edit({
        literature_id,
        expected_revision: (await l.app.metadataFields.read(literature_id))
          .metadata_revision,
        set: [{ field: "abstract", value }],
        unlock: [],
      });
  await edit(emptied, null);
  l.s.openalex.set("10.5555/edited", "From the source.");
  l.s.openalex.set("10.5555/emptied", "From the source.");
  // Written by a person while the source was being asked.
  l.s.before = () => ((l.s.before = undefined), edit(edited, "By hand."));
  const { job_id } = await l.fill(all);
  expect((await l.ended(job_id)).job.status).toBe("completed");
  expect((await l.metadata(edited)).abstract).toBe("By hand.");
  expect((await l.metadata(emptied)).abstract).toBeNull();
});

it("waits out a short refusal, and pauses for a spent day until a person goes on", async () => {
  const l = await library(),
    ids = await Promise.all(["one", "two"].map((name) => l.paper(name)));
  l.s.openalex.set("10.5555/one", "First.");
  l.s.openalex.set("10.5555/two", "Second.");
  const answers = [
    refused("metadata-provider-rate-limited", 2_000),
    refused("metadata-provider-unavailable"),
    refused("metadata-provider-rate-limited", 14 * 60 * MINUTE),
  ];
  l.s.before = () => {
    const refusal = answers.shift();
    if (refusal) throw refusal;
  };
  const { job_id } = await l.fill(all),
    stopped = await l.ended(job_id);
  expect(l.clock.waits).toEqual([2_000, 5 * MINUTE]);
  expect(stopped).toMatchObject({
    job: { status: "paused" },
    pause_reason: "abstract-source-waiting",
    abstracts: {
      progress: {
        waiting: {
          ...{ source: "openalex", code: "metadata-provider-rate-limited" },
          until: new Date(l.clock.time + 14 * 60 * MINUTE).toISOString(),
        },
      },
    },
  });
  // Asked for again it is the same task, and nothing goes out by itself.
  expect(await l.fill(all)).toMatchObject({ job_id, status: "paused" });
  await l.restart();
  expect(l.s.asked).toHaveLength(3);

  await l.app.processingTasks!.control(job_id!, "resume");
  await l.app.processingTasks!.start(job_id!, "resume");
  const done = await l.ended(job_id);
  expect(done.job.status).toBe("completed");
  expect(done.abstracts!.progress!.waiting).toBeNull();
  for (const id of ids)
    expect((await l.metadata(id)).abstract).toMatch(/^(?:First|Second)\.$/u);
});

it("goes on after a stop where it was, and counts nothing twice", async () => {
  const l = await library(),
    names = Array.from({ length: 230 }, (_, n) => `n${n}`);
  for (const [n, name] of names.entries()) {
    await l.paper(name);
    if (n % 2) l.s.openalex.set(`10.5555/${name}`, `Abstract of ${name}.`);
  }
  let job = "";
  l.s.before = (nth) => {
    if (nth === 3) void l.app.processingTasks!.control(job, "pause");
    return nth === 3 && new Promise((go) => setTimeout(go, 200));
  };
  job = (await l.fill(all)).job_id!;
  const paused = await l.ended(job),
    half = paused.abstracts!.progress!;
  expect(paused.job.status).toBe("paused");
  expect(half.counts.openalex!.added).toBeGreaterThan(50);
  l.s.before = undefined;
  l.s.asked.length = 0;
  await l.restart();
  await l.app.processingTasks!.control(job, "resume");
  await l.app.processingTasks!.start(job, "resume");
  const done = await l.ended(job);
  expect(done.abstracts!.progress).toMatchObject({
    counts: {
      openalex: { added: 115, none: 115 },
      "semantic-scholar": { added: 0, none: 115 },
    },
    settled: 115,
  });
  // Those that had got theirs were not asked about again.
  expect(
    l.s.asked
      .filter(({ source }) => source === "openalex")
      .reduce((n, { values }) => n + values.length, 0),
  ).toBe(230 - half.counts.openalex!.added);
  const db = new DatabaseSync(join(l.home, "catalog.sqlite"), {
    readOnly: true,
  });
  try {
    expect(
      db
        .prepare(
          "SELECT count(*) AS n FROM provenances WHERE source_name='openalex'",
        )
        .get(),
    ).toEqual({ n: 115 });
  } finally {
    db.close();
  }
});

it("tries it on the first few, and finds the one number a source cannot read", async () => {
  const l = await library();
  for (const name of ["a", "b", "c", "bad", "d"]) {
    await l.paper(name);
    l.s.openalex.set(`10.5555/${name}`, `Abstract of ${name}.`);
  }
  expect(fillAbstractsCommand(["--limit", "none"])).toBeNull();
  expect(fillAbstractsCommand(["--all"])).toBeNull();
  expect(
    await fillAbstractsCommand(["--limit", "2", "--preview"])!(l.app),
  ).toMatchObject({ job_id: null, plan: { total: 2 } });
  // The command line comes back when it is done.
  expect(await fillAbstractsCommand(["--limit", "2"])!(l.app)).toMatchObject({
    ...{ status: "completed", progress: { total: 2, done: 2 }, failures: [] },
  });
  expect(l.s.asked.flatMap(({ values }) => values)).toHaveLength(2);
  l.s.before = (nth) => {
    if (l.s.asked[nth - 1]!.values.some((v) => v.endsWith("bad")))
      throw refused("metadata-provider-http");
  };
  const rest = await l.fill(all),
    { counts } = (await l.ended(rest.job_id)).abstracts!.progress!;
  expect(counts.openalex!.added + counts.openalex!.none).toBe(3);
  expect(counts.openalex!.added).toBeGreaterThanOrEqual(2);

  // A source that refuses whatever it is asked says nothing about the papers.
  await l.paper("e", {}, undefined, 0);
  await l.paper("f", {}, undefined, 0);
  l.s.before = () => {
    throw refused("metadata-provider-http");
  };
  const none = await l.fill(all),
    failed = await l.ended(none.job_id);
  expect(failed.job.status).toBe("failed");
  expect(failed.abstracts!.progress).toBeNull();
  l.s.before = undefined;
  await l.app.processingTasks!.control(none.job_id!, "retry");
  await l.app.processingTasks!.start(none.job_id!, "retry");
  expect((await l.ended(none.job_id)).progress).toMatchObject({ done: 2 });
});

it("is told to an Agent in plain words, and begins when the person agreed", async () => {
  const l = await library(),
    named = await l.paper("named");
  await l.paper("other");
  l.s.openalex.set("10.5555/named", "One.");
  const call = await agent(l),
    jobIn = (text: string) => /processing-[0-9a-f]{32}/u.exec(text)![0];

  expect(await call("get", { what: "abstract" })).toContain("pool: true");
  expect(await call("get", { what: "pdf", pool: true })).toContain(
    "什么都没有做",
  );
  expect(await call("get", { what: "abstract", candidates: true })).toMatch(
    /没有 candidates 这个参数。.*、pool、/u,
  );
  // A few are done at once, the whole pool only after asking.
  const small = await call("get", { what: "abstract", papers: [named] });
  expect(small).toContain("开始了：给 1 篇补摘要");
  await l.ended(jobIn(small));
  expect(await call("jobs", { job: jobIn(small) })).toContain(
    "没有摘要的共 1 篇：补上 1 篇",
  );
  expect(await call("get", { what: "abstract", papers: [named] })).toContain(
    "已经有摘要的 1 篇",
  );
  const ask = await call("get", { what: "abstract", pool: true });
  expect(ask).toContain("还没有开始");
  expect(ask).toContain("没有摘要、可以去问的 1 篇");
  expect(
    await call("get", { what: "abstract", pool: true, limit: 1 }),
  ).toContain("文献池里只做前 1 篇");
  expect(
    await call("get", { what: "abstract", papers: [named], limit: 1 }),
  ).toContain("什么都没有做");
  l.s.before = () => {
    throw refused("metadata-provider-rate-limited", 14 * 60 * MINUTE);
  };
  // The words are about the real time.
  l.clock.time = Date.now();
  const begun = await call("get", {
      ...{ what: "abstract", pool: true },
      confirm: /confirm: "(\w+)"/u.exec(ask)![1],
    }),
    job = jobIn(begun);
  await l.ended(job);
  const paused = await call("jobs", { job });
  expect(paused).toContain("额度用完了");
  expect(paused).toMatch(/约 14 小时后/u);
  expect(paused).toContain('do: "resume"');
  expect(await call("jobs", {})).toContain("补摘要：已暂停，共 1 篇");
  expect(await call("get", { what: "abstract", pool: true })).toContain(job);
  l.s.before = undefined;
  await call("jobs", { job, do: "resume" });
  await l.ended(job);
  expect(await call("jobs", { job })).toContain("来源都没有的 1 篇");
});
