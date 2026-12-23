import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agentWork } from "./agent-work-fixture.js";
import type { ModelInput } from "./core-processing-fixture.js";
import {
  archiveModel,
  saveEditedProofreadMarkdown,
} from "./archive-fixture.js";

/** What a code stands for, and that nothing in work elsewhere is paid for again. */
describe("work that costs money", () => {
  let w: Awaited<ReturnType<typeof agentWork>>,
    /** Papers with a full text; the last is the one that can be edited. */
    done: string[],
    /** Papers with a PDF only, and one without. */
    raw: string[],
    bare: string,
    n = 0;
  /** How often the model was asked to read a paper for an operator. */
  let read = 0,
    each = 0;
  const yes = (input: ModelInput) => ({
    answer: true,
    source_ids: [input.segments![0]!.segment_id],
    reason: null,
  });
  const model = (from: string, to: string) =>
    w.restart((config) =>
      config.replaceAll(`fixture/${from}`, `fixture/${to}`),
    );
  /** Saved and asked to start by somebody else, but its turn has not come. */
  const queued = async (job: Promise<{ job_id: string }>) => {
    const { job_id } = await job;
    await w.e.app.jobs!.requestStart(job_id);
    return job_id;
  };
  const archives = (literature_ids: string[], more: Record<string, unknown>) =>
    queued(
      w.e.app.processingTasks!.submit({
        ...{ schema_version: 1, idempotency_key: `elsewhere-${++n}` },
        operations: literature_ids.map((literature_id) => ({
          operation: "build-archive",
          request: {
            ...{ schema_version: 2, literature_id, from_step: null },
            ...{ mode: "full", ...more },
          },
        })),
      }),
    );
  const operator = async (
    id: string,
    spec: Record<string, unknown>,
    inputs: unknown[],
  ) =>
    queued(
      w.e.app.processors!.submit({
        ...{ schema_version: 1, idempotency_key: `elsewhere-${++n}` },
        ...{ name: "Elsewhere", processor: { id, version: "2" }, spec, inputs },
      }),
    );
  const drop = (job: string) => w.e.app.processingTasks!.control(job, "cancel");
  const labels = (papers: string[], question = "Is it synthetic?") => ({
    ...{ operator: "labels", papers },
    inputs: { question, answer_type: "boolean" },
  });

  beforeAll(async () => {
    w = await agentWork("work-agreed");
    w.e.setModel((input) => {
      if (!input.question && !input.purpose) return archiveModel(input);
      read++;
      if (input.purpose)
        return {
          outcome: "completed",
          title: "Finding",
          statements: [
            {
              ...{ statement_id: "s1", category: "finding" },
              ...{ epistemic: "reported", text: "A finding." },
              ...{ conditions: [], quantity: null },
              evidence_segment_ids: [input.segments![0]!.segment_id],
            },
          ],
        };
      return yes(input);
    });
    await w.collect([String(w.e.id)]);
    done = [
      await w.paper("Ribbon one."),
      await w.paper("Ribbon two."),
      await w.paper("Ribbon three."),
      String(w.e.id),
    ];
    raw = [await w.paper("Ribbon four."), await w.paper("Ribbon five.")];
    bare = await w.paper();
    const all = { what: "full_text", papers: done },
      code = w.codeIn(await w.get(all));
    await w.over(w.jobIn(await w.get({ ...all, confirm: code })));
    expect(done.map(w.level)).toEqual(Array(4).fill("proofread"));
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  }, 60_000);

  it("takes no code for results that were to cost nothing, once another model is to make them", async () => {
    const three = labels(done.slice(0, 3)),
      first = await w.run(three);
    expect(first.text).toContain("用的模型：model。");
    await w.over(w.jobIn(await w.run({ ...three, confirm: w.codeIn(first) })));
    each = read / 3;
    expect(each).toBeGreaterThan(0);

    const four = labels(done),
      told = await w.nothing(() => w.run(four)),
      code = w.codeIn(told)!;
    expect(told.text).toContain("其中 3 篇已经有同样的结果，直接用，不再花钱");
    await model("model", "other");
    read = 0;
    const calls = w.e.modelCalls,
      after = await w.nothing(() => w.run({ ...four, confirm: code }));
    expect(after.text).toContain("确认码对不上");
    expect(after.text).toContain("用的模型：other。");
    expect(after.text).not.toContain("不再花钱");
    expect([read, w.e.modelCalls]).toEqual([0, calls]);
    // What was agreed to is there again: only the fourth is read.
    await model("other", "model");
    await w.over(w.jobIn(await w.run({ ...four, confirm: code })));
    expect(read).toBe(each);
  }, 240_000);

  it("takes no code for full texts or translations either, once the model, the language set or the text is another", async () => {
    const full = { what: "full_text", papers: raw },
      french = { what: "translation", papers: done, language: "fr" };
    let codes: (string | undefined)[] = [];
    const agree = async () => {
        codes = [w.codeIn(await w.get(full)), w.codeIn(await w.get(french))];
        expect(codes.every(Boolean)).toBe(true);
      },
      refused = (work: Record<string, unknown>, confirm: string | undefined) =>
        w.nothing(async () => {
          const { text } = await w.get({ ...work, confirm });
          expect(text).toContain("确认码对不上");
          return text;
        });
    await agree();
    await model("model", "other");
    expect(await refused(full, codes[0])).toContain("用的模型：other。");
    expect(await refused(french, codes[1])).toContain("用的模型：other。");
    await model("other", "model");

    // How hard the same model is to think costs as well.
    const reasoning = (from: string, to: string) =>
      w.restart((c) => c.replace(`reasoning="${from}"`, `reasoning="${to}"`));
    await reasoning("medium", "high");
    await refused(full, codes[0]);
    await refused(french, codes[1]);
    await reasoning("high", "medium");

    // A full text also translates into the language set.
    await w.restart((c) => `${c}\n[translation]\ntarget_language="ja"\n`);
    await refused(full, codes[0]);
    await w.restart((c) =>
      c.replace('\n[translation]\ntarget_language="ja"\n', ""),
    );

    const part = (await w.e.app.archive.status(w.e.id)).parts.find(
        (p) => p.part === "main",
      )!,
      asked = labels(done, "Is it edited?"),
      code = w.codeIn(await w.run(asked));
    await saveEditedProofreadMarkdown(w.e, part, (text) =>
      text.replace("A complete synthetic study.", "A checked synthetic study."),
    );
    await refused(french, codes[1]);
    const edited = await w.nothing(() => w.run({ ...asked, confirm: code }));
    expect(edited.text).toContain("确认码对不上");
  }, 240_000);

  it("leaves out what is queued, running or paused elsewhere, and names the job", async () => {
    const full = { what: "full_text", papers: raw },
      one = await archives([raw[0]!], {}),
      waiting = await w.nothing(() => w.get(full));
    expect(waiting.text).toContain(
      "共 2 篇：要做的 1 篇，已经在做、不重复开的 1 篇",
    );
    expect(waiting.text).toContain(`任务 ${one}，排着队`);
    await w.e.app.processingTasks!.control(one, "pause");
    const paused = await w.nothing(() => w.get({ ...full, papers: [raw[0]!] }));
    expect(paused.text).toContain("没有要解析成全文的");
    expect(paused.text).toContain(`任务 ${one}，暂停着`);
    expect(paused.text).toContain('接着做：再加 do: "resume"，先问使用者');
    await drop(one);
    expect((await w.nothing(() => w.get(full))).text).toContain("要做的 2 篇");

    const korean = {
        what: "translation",
        papers: done.slice(0, 2),
        language: "ko",
      },
      two = await archives([done[0]!], { translate_only: "ko" });
    const other = await w.nothing(() => w.get(korean));
    expect(other.text).toContain("要做的 1 篇，已经在做、不重复开的 1 篇");
    // Into another language is other work.
    expect(
      (await w.nothing(() => w.get({ ...korean, language: "de" }))).text,
    ).toContain("共 2 篇：要做的 2 篇。");
    await drop(two);

    const pdf = await queued(
      w.e.app.jobService!.create({
        ...{ target_kind: "selector", goal: "pdf" },
        selector: { kind: "literatures", literature_ids: [bare] },
        ...{ policy_version: "workbench-v2", policy: { max_retries: 0 } },
        idempotency_key: "elsewhere-pdf",
      } as never),
    );
    const fetching = await w.nothing(() =>
      w.get({ what: "pdf", papers: [bare] }),
    );
    expect(fetching.text).toContain("没有要取 PDF的");
    expect(fetching.text).toContain(pdf);
    await drop(pdf);
  }, 120_000);

  it("reads each paper once for the same question, however the calls overlap", async () => {
    let go = () => {};
    let asked = 0;
    const gate = new Promise<void>((resolve) => (go = resolve));
    w.e.setModel(async (input) => {
      if (!input.question) return archiveModel(input);
      asked++;
      await gate;
      return yes(input);
    });
    const few = labels(done.slice(0, 2), "Is it new?"),
      begun = await w.run({ ...few, confirm: w.codeIn(await w.run(few)) });
    await vi.waitFor(() => expect(asked).toBeGreaterThan(0));
    const more = labels(done.slice(0, 3), "Is it new?"),
      told = await w.nothing(() => w.run(more));
    expect(told.text).toContain(
      "共 3 篇：能做的 1 篇，已经在做、不重复开的 2 篇",
    );
    expect(told.text).toContain(`任务 ${w.jobIn(begun)}，正在做`);
    // The same papers and another question are other work.
    expect(
      (await w.nothing(() => w.run(labels(done.slice(0, 2), "Is it old?"))))
        .text,
    ).toContain("共 2 篇：能做的 2 篇。");
    const rest = await w.run({ ...more, confirm: w.codeIn(told) });
    go();
    await w.over(w.jobIn(begun));
    await w.over(w.jobIn(rest));
    expect(asked).toBe(3 * each);
  }, 120_000);

  it("tells the same synthesis from another that needs the same summaries", async () => {
    const papers = done.slice(0, 2),
      ask = (question: string) => ({
        ...{ operator: "knowledge-synthesis", papers, inputs: { question } },
      }),
      { snapshot_id } = await w.e.app.snapshots.create({
        ...{ kind: "literatures", literature_ids: papers },
      }),
      job = await operator(
        "knowledge-synthesis",
        { question: "What is common?", policy: "allow-partial" },
        [{ kind: "snapshot", snapshot_id }],
      ),
      same = await w.nothing(() => w.run(ask("What is common?"))),
      other = await w.nothing(() => w.run(ask("What differs?")));
    expect(same.text).toContain(`没有再开一次。同样的事已经有任务 ${job}`);
    expect(other.text).toContain("有 2 篇的总结正在别的任务里做");
    expect(other.text).toContain(job);
    expect(w.codeIn(other)).toBeUndefined();
    // The summaries it makes first are those `summary` makes.
    const summary = { operator: "summary", papers };
    expect((await w.nothing(() => w.run(summary))).text).toContain(
      "能做的 0 篇，已经在做、不重复开的 2 篇",
    );
    await drop(job);
    expect(w.codeIn(await w.run(ask("What differs?")))).toBeTruthy();
  }, 120_000);

  it("says that nothing was begun when it failed before that", async () => {
    const full = { what: "full_text", papers: raw },
      code = w.codeIn(await w.get(full)),
      submit = vi
        .spyOn(w.e.app.processingTasks!, "submit")
        .mockRejectedValueOnce(new Error("disk is full"));
    const failed = await w.nothing(() => w.get({ ...full, confirm: code }));
    submit.mockRestore();
    expect(failed.error).toBe(true);
    expect(failed.text).toContain("什么都没有开始");
    expect(failed.text).not.toContain("不知道");
  });
});
