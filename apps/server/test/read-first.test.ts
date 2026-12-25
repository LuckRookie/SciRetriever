import { expect, it, vi } from "vitest";
import { ParsingFailure } from "../src/parsing/ports.js";
import {
  answer,
  door,
  holds,
  library,
  main,
  read,
  until,
  type Loose,
} from "./read-first-fixture.js";

// Acceptance of spec 9.11: a paper is read as soon as it is parsed, and
// translated from there on.
it("reads the paper before its first translated batch, then what is translated so far, and stores the translation once", async () => {
  const f = await library(1);
  try {
    const [first, second] = [door(), door()];
    let batches = 0;
    f.e.setTranslation(async ({ units }) => {
      batches++;
      await (holds(units, 1) ? first : second).through;
      return answer(units);
    });
    const job = await f.begin();
    await until(() => batches === 3);
    const { document_version_id } = await main(f.e, f.ids[0]!),
      before = await read(f.query, document_version_id!);
    expect(before.original.text).toContain("Paragraph 6 of paper 1");
    expect(before.describe.text_level).toBe("draft");
    expect(before.describe.translation).toEqual({
      target_language: "zh-Hans",
      state: "partial",
      units: 8,
      translated: 0,
      aligned: 0,
      in_progress: true,
      source_level: "draft",
    });
    first.open();
    await until(
      async () =>
        (await read(f.query, document_version_id!)).describe.translation
          .translated > 0,
    );
    const during = await read(f.query, document_version_id!);
    expect(during.units).toMatchObject({
      state: "partial",
      in_progress: true,
      source_level: "draft",
    });
    const [heading, one, two, three] = during.units.units;
    expect(heading.translation).toBe("译文：Study of paper 1");
    expect(one.translation).toMatch(/^译文：Paragraph 1/u);
    expect(two.translation).toMatch(/^译文：Paragraph 2/u);
    expect(three.translation).toBeNull();
    expect(await during.slice("translation")).toMatchObject({
      in_progress: true,
      source_level: "draft",
      text: expect.stringContaining("译文：Paragraph 1 of paper 1"),
    });
    const page = {
      literature_id: f.ids[0],
      page_index: 0,
      target_language: "zh-Hans",
      model: null,
      force: false,
    };
    expect(
      await f.e.app.fullTextTranslation.summary(f.ids[0]!, "zh-Hans"),
    ).toMatchObject({ state: "partial", in_progress: true });
    const pdf = (await f.e.app.fullTextTranslation.page(page)) as Loose;
    expect(pdf).toMatchObject({
      state: "partial",
      in_progress: true,
      source_level: "draft",
    });
    expect(
      pdf.blocks.filter((b: Loose) => b.translation !== null).length,
    ).toBeGreaterThan(0);
    // The task says how far the paper is; nothing is stored yet.
    expect(await f.task(job)).toMatchObject({
      progress: { total: 1, done: 0, published: 1, translated: 0 },
      targets: [
        { stage: "translating", translation: { units: 8, translated: 3 } },
      ],
    });
    const stored = () => f.rows("SELECT * FROM document_translations");
    expect(stored()).toEqual([]);
    second.open();
    await f.ended(job);
    const rows = stored();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "complete",
      unit_count: 8,
      translated_count: 8,
    });
    // One file, published once: its row was never updated.
    expect(rows[0]!.created_at).toBe(rows[0]!.updated_at);
    const after = await read(f.query, document_version_id!);
    expect(after.describe.translation).toEqual({
      target_language: "zh-Hans",
      state: "complete",
      units: 8,
      translated: 8,
      aligned: 0,
      source_level: "draft",
    });
    // The references heading is translated, what stands under it is not.
    expect(after.units.units.at(-1).translation).toBe("译文：References");
    expect(await f.task(job)).toMatchObject({
      job: { status: "completed" },
      progress: { total: 1, done: 1, published: 1, translated: 1 },
      failures: [],
    });
  } finally {
    await f.close();
  }
}, 0);

it("makes ten papers readable without waiting for any translation, two parsed at a time", async () => {
  const f = await library(10, {
    configurationText: "[execution]\nmax_concurrency=2\n",
  });
  try {
    const gate = door(),
      started = Date.now();
    let asked = 0;
    f.e.setTranslation(async ({ units }) => {
      asked++;
      await gate.through;
      return answer(units);
    });
    const job = await f.begin();
    await until(
      async () => (await f.task(job)).progress.published === f.ids.length,
    );
    expect(asked).toBeGreaterThan(0);
    expect((await f.task(job)).progress).toEqual({
      total: 10,
      done: 0,
      published: 10,
      translated: 0,
    });
    const allReadable = Date.now();
    gate.open();
    await f.ended(job);
    const at = (kind: string) =>
      f
        .rows(
          "SELECT created_at FROM execution_events WHERE job_id=? AND kind=? ORDER BY sequence",
          job,
          kind,
        )
        .map((r) => Date.parse(String(r.created_at)) - started);
    // The acceptance asks for the timeline of the ten papers.
    console.info(
      JSON.stringify({
        readable_ms: at("archive-lane1-published"),
        all_readable_ms: allReadable - started,
        translated_ms: at("attempt-completed"),
      }),
    );
    expect((await f.task(job)).progress).toEqual({
      total: 10,
      done: 10,
      published: 10,
      translated: 10,
    });
  } finally {
    await f.close();
  }
}, 0);

it("goes on after a pause without translating again what was translated", async () => {
  const f = await library(1);
  try {
    const seen: string[] = [],
      held = door();
    f.e.setTranslation(async ({ units }) => {
      if (holds(units, 3)) await held.through;
      seen.push(...units.map((u) => u.text));
      return answer(units);
    });
    const job = await f.begin();
    await until(
      async () => (await f.task(job)).targets[0].translation?.translated === 6,
    );
    const done = [...seen];
    // This fake model does not hear an abort; a real request ends with it.
    const pausing = f.tasks.control(job, "pause");
    await until(async () => (await f.task(job)).job.status === "paused");
    held.open();
    await pausing;
    await until(() => !f.e.app.translating.ofPaper(f.ids[0]!, "zh-Hans"));
    seen.length = 0;
    await f.tasks.control(job, "resume");
    await f.ended(job);
    expect((await f.task(job)).progress.translated).toBe(1);
    expect(done).toHaveLength(6);
    expect(seen.filter((text) => done.includes(text))).toEqual([]);
    expect(f.service.parses).toBe(1);
    // Asked for again, there is nothing to do: not one request, and no target.
    seen.length = 0;
    const again = await f.begin(f.ids, "again");
    await f.ended(again);
    expect((await f.task(again)).progress.total).toBe(0);
    expect(seen).toEqual([]);
  } finally {
    await f.close();
  }
}, 0);

it("waits while the parse service is away and finishes by itself, with no failed paper", async () => {
  const f = await library(4, {
    configurationText: "[execution]\nmax_concurrency=1\n",
  });
  try {
    f.service.failAfter = 2;
    const job = await f.begin();
    await until(async () => (await f.task(job)).job.status === "paused");
    const paused = await f.task(job);
    expect(paused).toMatchObject({
      pause_reason: "parser-unavailable",
      // The two parsed before it went away are translated all the same.
      progress: { total: 4, done: 2, published: 2, translated: 2 },
      failures: [],
    });
    expect(
      ((await f.tasks.list()) as Loose).tasks.find(
        (t: Loose) => t.job_id === job,
      ),
    ).toMatchObject({ pause_reason: "parser-unavailable" });
    // Nothing is held against the papers that were not tried.
    expect(
      f.rows("SELECT * FROM raw_parse_attempts WHERE status='failed'"),
    ).toEqual([]);
    f.service.failAfter = Infinity;
    f.service.up = true;
    await f.ended(job);
    expect(await f.task(job)).toMatchObject({
      job: { status: "completed" },
      progress: { total: 4, done: 4, published: 4, translated: 4 },
      failures: [],
    });
  } finally {
    await f.close();
  }
}, 0);

it("fails one paper alone when the parse service is there", async () => {
  const f = await library(2);
  try {
    const broken = (await main(f.e, f.ids[0]!)).asset_id;
    const parse = f.e.app.documentProcessing.parseDocuments.bind(
      f.e.app.documentProcessing,
    );
    vi.spyOn(f.e.app.documentProcessing, "parseDocuments").mockImplementation(
      async (request, signal) => {
        if ((request as Loose).asset_id === broken)
          throw new ParsingFailure("parser-unavailable");
        return parse(request, signal);
      },
    );
    const job = await f.begin();
    await f.ended(job);
    expect(await f.task(job)).toMatchObject({
      progress: { total: 2, done: 2, published: 1, translated: 1 },
      failures: [{ failure: { code: "parser-unavailable" } }],
    });
  } finally {
    await f.close();
  }
}, 0);

it("waits for the parse service in a task that only parses, too", async () => {
  const f = await library(2);
  try {
    f.service.up = false;
    const job = (
      (await f.tasks.create({
        kind: "parse-documents",
        idempotency_key: "parse-only",
        selector: { kind: "literatures", literature_ids: f.ids },
      })) as { job_id: string }
    ).job_id;
    await f.tasks.start(job);
    await until(async () => (await f.task(job)).job.status === "paused");
    expect(await f.task(job)).toMatchObject({
      pause_reason: "parser-unavailable",
      progress: { total: 2, done: 0 },
      failures: [],
    });
    f.service.up = true;
    await f.ended(job);
    expect(await f.task(job)).toMatchObject({
      job: { status: "completed" },
      progress: { total: 2, done: 2 },
      failures: [],
    });
  } finally {
    await f.close();
  }
}, 0);
