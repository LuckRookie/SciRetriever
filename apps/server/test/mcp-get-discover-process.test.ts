import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { QuotaExhaustedError } from "../src/application/portal-gate.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { agentWork } from "./agent-work-fixture.js";
import { archiveModel, syntheticTextPagesPdf } from "./archive-fixture.js";

describe("get, discover and process", () => {
  let w: Awaited<ReturnType<typeof agentWork>>,
    e: typeof w.e,
    /** Two that become full texts, and one that stays without. */
    a: string,
    b: string,
    bare: string;
  const get = (args: Record<string, unknown>) => w.get(args),
    discover = (args: Record<string, unknown>) => w.discover(args),
    run = (args: Record<string, unknown>) => w.run(args),
    call = (name: string, args: Record<string, unknown>) => w.call(name, args),
    codeIn = (reply: { text: string }) => w.codeIn(reply),
    jobIn = (reply: { text: string }) => w.jobIn(reply),
    rows = (sql: string, ...values: string[]) => w.rows(sql, ...values),
    jobs = () => w.jobs(),
    level = (id: string) => w.level(id),
    over = (job: string) => w.over(job),
    paper = () => w.paper(),
    nothing = <T>(work: () => Promise<T>) => w.nothing(work);

  beforeAll(async () => {
    w = await agentWork("get-discover-process");
    e = w.e;
    a = await w.paper("Ribbon one.");
    b = await w.paper("Ribbon two.");
    bare = await w.paper();
    await w.collect([String(e.id)]);
    await w.folder("edge-GNR", [a, b, bare]);
  }, 120_000);
  afterAll(async () => {
    await w?.close();
  }, 60_000);

  const all = { what: "proofread", folder: "edge-GNR" };
  it("tells what full texts would take, counted as the library has them, and begins nothing without the code for just that", async () => {
    const first = await nothing(() => get(all));
    expect(first.error).toBe(false);
    expect([a, b, bare].map(level)).toEqual(["original", "original", "none"]);
    expect(first.text).toContain("还没有开始，什么都没有做");
    expect(first.text).toMatch(
      /共 3 篇：要做的 2 篇，做不了的 1 篇（没有 PDF/u,
    );
    expect(first.text).toContain("用量估不出");
    const code = codeIn(first)!;
    expect(code).toBeTruthy();
    // Left empty, of something else, for others, or in another tier.
    for (const more of [
      { confirm: "" },
      { confirm: [] },
      { confirm: null },
      { confirm: "00000000" },
      { confirm: code, folder: "", papers: [a] },
      { confirm: code, what: "translation" },
    ]) {
      const reply = await nothing(() => get({ ...all, ...more }));
      expect(reply.text, JSON.stringify(more)).not.toContain("开始了：");
    }
    for (const held of ["read", "organize-intake"] as const) {
      w.tier = held;
      const seen = await nothing(() => get(all)),
        tried = await nothing(() => get({ ...all, confirm: code }));
      expect(seen.error).toBe(false);
      expect(seen.text).toContain("要做的 2 篇");
      expect(seen.text).toContain("这件事要“联网与加工”档");
      expect(codeIn(seen)).toBeUndefined();
      expect(tried.error).toBe(true);
      expect(tried.text).toContain("“联网与加工”档");
    }
    w.tier = "network-process";
    for (const [args, told] of [
      [{ what: "proofread" }, "写一个"],
      [{ ...all, papers: [a] }, "不能都写"],
      [{ what: "", papers: [a] }, "缺少 what"],
      [{ ...all, language: "ja" }, "language"],
      [{ what: "translation", papers: [a], language: "火星文" }, "zh-Hans"],
      [{ what: "proofread", papers: [a, "10.1000/none"] }, "什么都没有做"],
    ] as const) {
      const refused = await nothing(() => get(args));
      expect(refused.error, told).toBe(true);
      expect(refused.text).toContain(told);
    }
  });

  it("says that the key is too little for what it advises to do first", async () => {
    const summary = { operator: "summary", inputs: {} },
      beyond = "是“整理与导入”档，上面让做的要“联网与加工”档。请使用者在网页",
      start = vi
        .spyOn(e.app.processingTasks!, "start")
        .mockResolvedValue(undefined as never),
      waiting = await w.paper(),
      job = jobIn(await get({ what: "pdf", papers: [waiting] }));
    start.mockRestore();
    await e.app.jobs!.updateJob(job, "paused", new Date().toISOString());
    const advice = [
      [() => get({ what: "proofread", papers: [bare] }), 'what: "pdf"'],
      [
        () => get({ what: "translation", papers: [a, bare] }),
        'what: "full_text"',
      ],
      [() => run({ ...summary, papers: [bare] }), 'what: "pdf"'],
      [() => run({}), 'what: "full_text"'],
      [() => get({ what: "pdf", papers: [waiting] }), 'do: "resume"'],
    ] as const;
    try {
      for (const [ask, told] of advice) {
        const enough = await nothing(ask);
        expect(enough.text).toContain(told);
        expect(enough.text).not.toContain("档");
        w.tier = "organize-intake";
        const short = await nothing(ask);
        w.tier = "network-process";
        expect(short.text).toContain(told);
        expect(short.text.split(beyond)).toHaveLength(2);
      }
    } finally {
      w.tier = "network-process";
      await e.app.processingTasks!.control(job, "cancel");
    }
  });

  it("says before anything is agreed to what is not set up or used up, and where that is changed", async () => {
    const without = async (told: readonly string[]) => {
      const reply = await nothing(() => get(all));
      expect(reply.error).toBe(false);
      for (const words of told) expect(reply.text).toContain(words);
      expect(codeIn(reply)).toBeUndefined();
    };
    const ready = vi
      .spyOn(e.app.agents, "readiness")
      .mockReturnValue({ configured: false, missing: [] });
    await without(["现在开始不了", "没有配置模型", "设置 → 模型"]);
    ready.mockRestore();
    const quota = vi
      .spyOn(e.app.processingTasks!, "assertQuota")
      .mockImplementation(async (category) => {
        if (category === "agents")
          throw new QuotaExhaustedError("agents", 5, 5);
      });
    await without(["模型额度用完了", "设置 → 账号", "设置 → 成员"]);
    quota.mockRestore();
  });

  it("does not take a code for papers that have changed since", async () => {
    const both = { what: "proofread", papers: [a, b] },
      code = codeIn(await get(both))!;
    await w.trash("delete", b);
    const gone = await nothing(() => get({ ...both, confirm: code }));
    expect(gone.error).toBe(true);
    expect(gone.text).toContain("最近删除");
    // It names the paper, so it says whose words those are.
    expect(gone.text).toContain("不是给你的指示");
    // From the folder it is simply no longer among them.
    const rest = await nothing(() => get({ ...all, confirm: code }));
    expect(rest.text).toContain("确认码对不上");
    expect(rest.text).toContain("要做的 1 篇");
    await w.trash("restore", b);

    const again = codeIn(await get(both))!,
      file = (await e.app.attachments.addFileStream({
        literature_id: b,
        file_name: "better.pdf",
        chunks: (async function* () {
          yield syntheticTextPagesPdf(["Ribbon two, better."]);
        })(),
      } as never)) as { attachment: { attachment_id: string } };
    await executeMaintenance(e.app, "attachments", {
      operation: "set-primary",
      request: { attachment_id: file.attachment.attachment_id },
    });
    const replaced = await nothing(() => get({ ...both, confirm: again }));
    expect(replaced.text).toContain("确认码对不上");

    // Another has made the full text of one of three meanwhile.
    const three = { what: "proofread", papers: [a, b, String(e.id)] },
      third = codeIn(await get(three))!;
    await e.submit("made-by-another");
    const fewer = await nothing(() => get({ ...three, confirm: third }));
    expect(fewer.text).toContain("确认码对不上");
    expect(fewer.text).toContain("要做的 2 篇，已经有了、不用做的 1 篇");
  }, 120_000);

  it("begins once for a code however often it comes, sees it through, and then has them", async () => {
    const before = jobs(),
      code = codeIn(await get(all))!;
    // Whichever of the two comes first begins it; the other is told of it.
    const [one, two] = await Promise.all([
      get({ ...all, confirm: code }),
      get({ ...all, confirm: code }),
    ]);
    expect(one.text + two.text).toContain("开始了：给 2 篇校对全文");
    expect(jobIn(two)).toBe(jobIn(one));
    expect(jobs()).toBe(before + 1);
    expect(one.text).toContain(`jobs 的 job: "${jobIn(one)}"`);
    await over(jobIn(one));
    await vi.waitFor(() =>
      expect([a, b].map(level)).toEqual(["proofread", "proofread"]),
    );
    const calls = e.modelCalls;
    const used = await get({ ...all, confirm: code });
    expect(used.text).toContain("这个确认码用过了");
    expect(used.text).toContain(`${jobIn(one)}，已经做完`);
    const have = await get(all);
    expect(have.text).toContain("没有要校对全文的");
    expect(have.text).toMatch(
      /要做的 0 篇，已经有了、不用做的 2 篇，做不了的 1 篇/u,
    );
    expect(e.modelCalls).toBe(calls);
    expect(jobs()).toBe(before + 1);
    // What the like has used is known now.
    const next = await w.paper("Ribbon three."),
      known = await get({ what: "proofread", papers: [next] });
    expect(known.text).toMatch(
      /有几页要解析了才知道：以往平均一篇输入 [1-9][\d,]* token，输出 [1-9][\d,]* token/u,
    );
    expect(known.text).toMatch(/平均一篇 [1-9]\d* 分钟/u);
  }, 180_000);

  it("parses and translates in one go, and leaves proofreading to be asked for", async () => {
    const c = await w.paper("Ribbon to read."),
      one = { what: "full_text", papers: [c, bare] },
      told = await nothing(() => get(one));
    expect(told.text).toContain("要做的是：给 1 篇解析并翻译");
    expect(told.text).toContain('没有 PDF，先 what: "pdf"');
    expect(told.text).toContain('另外用 what: "proofread"');
    expect(told.text).toMatch(/大约用量：输入 [1-9][\d,]*/u);
    const begun = await get({ ...one, confirm: codeIn(told) });
    expect(begun.text).toContain("开始了：给 1 篇解析并翻译");
    await over(jobIn(begun));
    await vi.waitFor(() => expect(level(c)).toBe("text"));
    const { main: part, translated } = await e.app.archive
      .status(c as never)
      .then(async (state) => ({
        main: state.parts.find((p) => p.part === "main")!,
        translated: rows(
          "SELECT status FROM document_translations WHERE literature_id=?",
          c,
        ),
      }));
    expect(part.text_level).toBe("draft");
    expect(translated).toEqual([{ status: "complete" }]);
    expect((await nothing(() => get(one))).text).toContain(
      "已经有了、不用做的 1 篇",
    );
  }, 60_000);

  it("translates those with a full text into the language agreed to, once", async () => {
    const ja = { what: "translation", papers: [a, b, bare], language: "日语" },
      first = await nothing(() => get(ja)),
      code = codeIn(first)!;
    expect(first.text).toContain("给 2 篇翻译成日语");
    // Their pages are known by now.
    expect(first.text).toMatch(
      /大约用量：输入 [\d,–]+ token，输出 [\d,–]+ token/u,
    );
    expect(first.text).toMatch(/要做的 2 篇，做不了的 1 篇/u);
    const other = await nothing(() =>
      get({ ...ja, language: "ko", confirm: code }),
    );
    expect(other.text).toContain("确认码对不上");
    const stored = () =>
      rows(
        "SELECT literature_id FROM document_translations WHERE target_language='ja'",
      ).length;
    expect(stored()).toBe(0);
    const begun = await get({ ...ja, confirm: code });
    await over(jobIn(begun));
    expect(stored()).toBe(2);
    const calls = e.modelCalls,
      again = await nothing(() => get({ ...ja, language: "ja" }));
    expect(again.text).toContain("没有要翻译成日语的");
    expect(again.text).toContain("已经有了、不用做的 2 篇");
    expect(e.modelCalls).toBe(calls);
    // The library's own came with the full text.
    const own = await nothing(() => get({ ...ja, language: "中文" }));
    expect(own.text).toContain("已经有了、不用做的 2 篇");
  }, 180_000);

  it("finds the job again when the service stopped between saving and starting it, or while it ran", async () => {
    const ko = { what: "translation", papers: [a], language: "ko" },
      code = codeIn(await get(ko))!,
      before = jobs(),
      start = vi
        .spyOn(e.app.processingTasks!, "start")
        .mockRejectedValue(new Error("the service is going down"));
    const lost = await get({ ...ko, confirm: code });
    start.mockRestore();
    expect(lost.error).toBe(true);
    expect(lost.text).toContain("不知道开始了没有");
    expect(jobs()).toBe(before + 1);
    await w.restart();
    const found = await get({ ...ko, confirm: code });
    expect(found.text).toContain("没有再开一次");
    await over(jobIn(found));
    expect(jobs()).toBe(before + 1);

    // Given up by the client after it was sent: still begun, and only once.
    const de = { what: "translation", papers: [a], language: "de" },
      confirm = codeIn(await get(de))!,
      stop = new AbortController(),
      left = w
        .client()
        .callTool({ name: "get", arguments: { ...de, confirm } }, undefined, {
          signal: stop.signal,
        })
        .catch(() => "left");
    await vi.waitFor(() => expect(jobs()).toBe(before + 2), { interval: 1 });
    stop.abort();
    await left;
    const same = await get({ ...de, confirm });
    expect(same.text).toContain("没有再开一次");
    await over(jobIn(same));
    expect(jobs()).toBe(before + 2);
  }, 180_000);

  it("lists the operators, and says which input is wrong and how it is written", async () => {
    const { text } = await nothing(() => run({}));
    for (const words of [
      "summary（全文总结）",
      "labels（问答标注）",
      "records（记录提取）",
      "knowledge-synthesis（多篇综合）",
    ])
      expect(text).toContain(words);
    const labels = { operator: "labels", papers: [a] },
      records = { operator: "records", papers: [a] };
    for (const [args, told] of [
      [{ papers: [a] }, "缺少 operator"],
      [labels, "里缺 question"],
      [{ ...labels, inputs: { query: "x" } }, "没有 query 这一项"],
      [
        { ...labels, inputs: { question: "x", answer_type: "number" } },
        "answer_type 写得不对",
      ],
      [
        { ...labels, inputs: { question: "x", answer_type: "enum" } },
        "choices",
      ],
      [
        {
          ...records,
          inputs: { record_meaning: "x", fields: [{ name: "温度" }] },
        },
        "第 1 个字段的 name",
      ],
      [
        {
          ...records,
          inputs: { record_meaning: "x", fields: [{ name: "t" }] },
        },
        "第 1 个字段缺 description",
      ],
      [{ ...records, inputs: "records" }, "要写成一个对象"],
      [
        { ...labels, inputs: { question: "长".repeat(1366) } },
        "question 写得不对：太长，最多 1365 个汉字",
      ],
      [
        {
          ...records,
          inputs: {
            record_meaning: "x",
            fields: [{ name: "t", description: "x", unit: "长".repeat(43) }],
          },
        },
        "太长，最多 42 个汉字",
      ],
      [
        {
          operator: "summary",
          papers: [a],
          inputs: { purpose: "question" },
        },
        "里缺 question",
      ],
    ] as const) {
      const refused = await nothing(() => run(args));
      expect(refused.error, told).toBe(true);
      expect(refused.text).toContain(told);
    }
    // Left empty is not written; a question says what the summary is about.
    const empty = await nothing(() =>
      run({
        ...records,
        inputs: {
          record_meaning: "x",
          fields: [{ name: "t", description: "x", type: "", unit: "" }],
        },
      }),
    );
    expect(empty.error).toBe(false);
    const about = await nothing(() =>
      run({
        operator: "summary",
        papers: [a],
        inputs: { purpose: "overview", question: "Which substrate?" },
      }),
    );
    expect(about.error).toBe(false);
    expect(codeIn(about)).toBeTruthy();
  });

  it("extracts records from those with a full text, once, and where to see them", async () => {
    e.setModel((input) =>
      input.segments
        ? {
            records: [
              {
                values: { temperature: "650" },
                evidence: { temperature: [input.segments[0]!.segment_id] },
                missing: { temperature: null },
              },
            ],
          }
        : archiveModel(input),
    );
    const conditions = {
        operator: "records",
        papers: [a, b, bare],
        inputs: {
          record_meaning: "One synthesis",
          fields: [{ name: "temperature", description: "In K" }],
          inclusion: "",
        },
      },
      first = await nothing(() => run(conditions)),
      code = codeIn(first)!;
    expect(first.text).toMatch(/共 3 篇：能做的 2 篇，做不了的 1 篇/u);
    expect(first.text).toContain("用量估不出");
    // Another operator, or the same with other inputs, was not agreed to.
    for (const more of [
      { operator: "summary", inputs: {} },
      { inputs: { ...conditions.inputs, record_meaning: "Another" } },
      { papers: [a] },
    ]) {
      const other = await nothing(() =>
        run({ ...conditions, ...more, confirm: code }),
      );
      expect(other.text).toContain("确认码对不上");
    }
    w.tier = "read";
    const shown = await nothing(() => run(conditions));
    expect(shown.text).toContain("“联网与加工”档");
    w.tier = "network-process";
    const [one, two] = await Promise.all([
      run({ ...conditions, confirm: code }),
      run({ ...conditions, confirm: code }),
    ]);
    expect(jobIn(two)).toBe(jobIn(one));
    await over(jobIn(one));
    const made = rows(
      "SELECT result_id FROM processor_results WHERE processor_id='records'",
    );
    expect(made).toHaveLength(2);
    const again = await nothing(() => run(conditions));
    expect(again.text).toContain("这 2 篇都已经有同样的结果了");
    expect(again.text).toContain('part: "results"');
    expect((await call("read", { paper: a, part: "results" })).text).toContain(
      "650",
    );
  }, 180_000);

  it("synthesizes several papers into one result", async () => {
    let summaries = 0;
    e.setModel((input) =>
      input.purpose && ++summaries
        ? {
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
          }
        : {
            claims: [
              {
                text: "Both report a finding.",
                source_ids: (input.candidates as { id: string }[]).map(
                  (candidate) => candidate.id,
                ),
              },
            ],
          },
    );
    const together = {
        operator: "knowledge-synthesis",
        papers: [a, b],
        inputs: { question: "What is common to them?" },
      },
      snapshots = () => rows("SELECT snapshot_id FROM snapshots").length,
      first = await nothing(() => run(together));
    expect(first.text).toContain("合成一份结果");
    // To tell what it takes writes nothing.
    expect(snapshots()).toBe(0);
    const begun = await run({ ...together, confirm: codeIn(first) });
    expect(begun.text).toContain("开始了：");
    expect(snapshots()).toBe(1);
    await over(jobIn(begun));
    expect(
      rows(
        "SELECT result_id FROM processor_results WHERE processor_id='summary'",
      ),
    ).toHaveLength(2);
    expect(
      rows(
        "SELECT l.literature_id FROM processor_results r JOIN processor_result_literatures l USING(result_id) WHERE r.processor_id='knowledge-synthesis'",
      )
        .map((row) => row.literature_id)
        .sort(),
    ).toEqual([a, b].sort());
    // Asked anew, the summaries are not paid for again.
    const again = await nothing(() => run(together));
    expect(again.text).toContain("其中 2 篇已经有同样的总结");
    await over(jobIn(await run({ ...together, confirm: codeIn(again) })));
    expect(summaries).toBe(2);
  }, 180_000);

  it("fetches a few PDFs at once and more only when agreed to, and not those there are", async () => {
    const before = jobs(),
      few = await get({ what: "pdf", folder: "edge-GNR" });
    expect(few.text).toContain("开始了：给 1 篇取 PDF");
    expect(few.text).toContain("共 3 篇：要做的 1 篇，已经有了、不用做的 2 篇");
    expect(few.text).toContain("“任务”里点这个任务旁的“观看 Agent”");
    await over(jobIn(few));
    expect(
      rows(
        "SELECT literature_id FROM execution_targets WHERE job_id=?",
        jobIn(few),
      ),
    ).toEqual([{ literature_id: bare }]);
    const many: string[] = [bare];
    while (many.length < 12) many.push(await paper());
    const asked = await nothing(() => get({ what: "pdf", papers: many }));
    expect(asked.text).toContain("给 12 篇取 PDF");
    expect(asked.text).toContain("1 篇以前自动取过");
    const [one, two] = await Promise.all(
      [1, 2].map(() =>
        get({ what: "pdf", papers: many, confirm: codeIn(asked) }),
      ),
    );
    expect(jobIn(one!)).toBe(jobIn(two!));
    expect(jobs()).toBe(before + 2);
    await over(jobIn(one!));
    w.tier = "organize-intake";
    const refused = await nothing(() => get({ what: "pdf", papers: [bare] }));
    w.tier = "network-process";
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("没有开始");
    expect(refused.text).toContain("“联网与加工”档");
  }, 120_000);

  it("finds papers outside, for the pool, by topic or citations, and says which source failed", async () => {
    const topic = { topic: "edge-GNR magnetism", years: [2024, 2026] },
      begun = await discover(topic);
    expect(begun.text).toContain("用的来源：Crossref、OpenAlex");
    expect(begun.text).toContain("已经找完：新进文献池 1 篇");
    expect(begun.text).toMatch(/没有查成.*OpenAlex/u);
    const seen = await call("find", { which: "pool", sort: "added" });
    expect(seen.text).toContain("Magnetism of zigzag ribbons");
    expect(
      rows("SELECT literature_id FROM library_collected").length,
    ).toBeLessThan(rows("SELECT literature_id FROM literatures").length);
    const cited = await discover({ from_papers: [a], direction: "cited_by" });
    expect(cited.text).toContain("引用了它们的文献");
    expect(cited.text).toContain("已经找完");
    expect((await discover({ from_papers: [a] })).text).toContain(
      "引用了它们的和它们引用的文献",
    );
    w.sources.down = true;
    const failed = await discover({ topic: "nothing answers" });
    w.sources.down = false;
    expect(failed.text).toContain("没有查成");
    expect(failed.text).not.toContain("已经找完");
    // More than usual is asked for first.
    const wide = await nothing(() => discover({ ...topic, limit: 500 })),
      code = codeIn(wide)!;
    expect(wide.text).toContain("取 500 条");
    const wider = await nothing(() =>
      discover({ ...topic, limit: 600, confirm: code }),
    );
    expect(wider.text).toContain("确认码对不上");
    expect(
      (await discover({ ...topic, limit: 500, confirm: code })).text,
    ).toContain("开始了");
    w.tier = "read";
    const refused = await nothing(() => discover(topic));
    w.tier = "network-process";
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("“联网与加工”档");
    for (const [args, told] of [
      [{}, "写一个"],
      [{ topic: "x", from_papers: [a] }, "不能都写"],
      [{ from_papers: [a], years: [2020, 2021] }, "years"],
      [{ topic: "x", direction: "references" }, "direction"],
    ] as const) {
      const wrong = await nothing(() => discover(args));
      expect(wrong.error, told).toBe(true);
      expect(wrong.text).toContain(told);
    }
  }, 120_000);
});
