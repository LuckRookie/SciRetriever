import { parseFolderNode } from "@sciretriever/contracts";
import { captureFeature } from "./next-feature-capture-fixture.js";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { paperPdf } from "./paper-pdf-fixture.js";
import { importExport } from "./import-flow-fixture.js";
import { routeDiscovery } from "./discovery-route-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { workbenchPdf } from "../../server/src/workbench/synthetic-fixture.js";
it("keeps discovery and import explicit and uploads a selected PDF without hidden processing", async () => {
  const w = await nextWorkspace({
    path: "/?view=disc",
    ready: ".intake-card",
  });
  try {
    await captureFeature(w.page, "react-intake");
    // Papers named, or looked for; a line is never guessed to be a topic.
    expect(
      await w.page
        .getByRole("tablist", { name: "添加文献的方式" })
        .getByRole("tab")
        .allTextContents(),
    ).toEqual(["指定文献", "按主题查找"]);
    await w.page.getByRole("tab", { name: "按主题查找" }).click();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The first start stays open, as a slow server would keep it.
    const { bodies: discoveries } = await routeDiscovery(w.page, {
      hold: (index) => (index === 0 ? held : Promise.resolve()),
    });
    await w.page
      .getByRole("textbox", { name: "主题或检索式" })
      .fill("photoredox catalysis");
    await w.page.getByRole("textbox", { name: "年份起" }).fill("2018");
    await w.page.getByRole("button", { name: "开始查找", exact: true }).click();
    await w.page.getByRole("button", { name: "取消", exact: true }).click();
    expect(discoveries).toHaveLength(0);
    await w.page.getByRole("button", { name: "开始查找", exact: true }).click();
    await w.page
      .getByRole("dialog", { name: "确认发现文献" })
      .getByRole("button", { name: "开始查找", exact: true })
      .click();
    await expect.poll(() => discoveries.length).toBe(1);
    // The dialog closes at once; the run is followed in “进行中”.
    await w.page
      .getByRole("dialog", { name: "确认发现文献" })
      .waitFor({ state: "hidden" });
    // Held at the start: not to be pressed twice.
    expect(
      await w.page
        .getByRole("button", { name: "正在提交…", exact: true })
        .isDisabled(),
    ).toBe(true);
    release();
    // Its task ended, the item says so and the button comes back.
    await w.page
      .getByRole("region", { name: "进行中" })
      .getByText("已完成，结果见“以前的查找”")
      .first()
      .waitFor({ timeout: 30_000 });
    await w.page
      .getByRole("button", { name: "开始查找", exact: true })
      .waitFor();
    expect(discoveries[0]).toEqual({
      query: "photoredox catalysis",
      scan_limit: 200,
      year_from: 2018,
      year_to: null,
    });
    await w.page.getByRole("tab", { name: "指定文献" }).click();
    await w.page.getByRole("button", { name: "从引用关系扩展" }).click();
    // Seeds are picked from the library; a pasted number finds the paper.
    await w.page
      .getByRole("searchbox", { name: "种子文献", exact: true })
      .fill(w.env.parseRequest.literature_id);
    await w.page
      .getByRole("listbox", { name: "匹配的文献" })
      .getByRole("option")
      .first()
      .click();
    await w.page.getByRole("button", { name: "开始扩展", exact: true }).click();
    await w.page
      .getByRole("dialog", { name: "确认发现文献" })
      .getByRole("button", { name: "开始扩展", exact: true })
      .click();
    await expect.poll(() => discoveries.length).toBe(2);
    expect(discoveries[1]).toMatchObject({
      kind: "citation",
      seed_literature_ids: [w.env.parseRequest.literature_id],
      direction: "references",
    });
    // An export file goes through its batch and the batch's report.
    await w.page.getByRole("button", { name: "返回添加文献" }).click();
    const imported = await importExport(w.page, {
      name: "fixture.bib",
      content: "@article{fixture,title={Synthetic bibliography}}",
    });
    await imported.getByText("新增 1").waitFor();
    await imported.getByRole("button", { name: "返回添加文献" }).click();
    // A PDF is added to a paper from its reader.
    await w.page.goto(`${w.origin}/?literature=${missingId}&reader=pdf`);
    await w.page.getByRole("button", { name: "更多", exact: true }).click();
    await w.page
      .getByRole("menuitem", { name: "上传 PDF", exact: true })
      .click();
    await w.page.getByLabel("PDF 文件", { exact: true }).setInputFiles({
      name: "fixture.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from(workbenchPdf("10.1234/intake-test")),
    });
    expect((await w.env.app.library.detail(missingId)).primary_pdf).toBeNull();
    await w.page.getByRole("button", { name: "上传 PDF", exact: true }).click();
    // Background work started here can outlast the 1 s poll default under Full load.
    await expect
      .poll(
        async () =>
          (await w.env.app.library.detail(missingId)).primary_pdf !== null,
        { timeout: 20_000 },
      )
      .toBe(true);
    expect(w.env.modelCalls).toBe(0);
    expect(w.env.parseCalls).toBe(w.setupCalls.parser);
    expect(await w.env.app.jobs!.listJobs(10)).toHaveLength(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

it("records each import as a batch, narrows it by its keywords and gets PDFs for exactly the stated scope", async () => {
  const w = await nextWorkspace({
    path: "/?view=disc",
    ready: ".intake-card",
  });
  try {
    const page = w.page;
    const imported = await importExport(page, {
      name: "batch-fixture.bib",
      content: [
        "@article{a,title={Argyrodite electrolyte one},year={2021},doi={10.5555/batch-a},keywords={Argyrodite, Interface}}",
        "@article{b,title={Argyrodite electrolyte two},year={2022},doi={10.5555/batch-b},keywords={Argyrodite}}",
        "@article{c,title={Halide electrolyte three},year={2023},doi={10.5555/batch-c},keywords={Halide}}",
      ].join("\n"),
    });
    await imported.getByRole("button", { name: "返回添加文献" }).click();
    // The import is a persistent record, not a session receipt.
    const record = page.locator(".ui-outcome", {
      hasText: "batch-fixture.bib",
    });
    await expect.poll(() => record.textContent()).toContain("已入库 3 篇");
    expect(await record.textContent()).toContain("PDF 待获取 3");
    await page.reload();
    await record.waitFor();
    // Its record opens the library limited to it.
    await record.getByRole("button", { name: "在文献库查看" }).click();
    await expect.poll(() => page.locator(".paper-row").count()).toBe(3);
    const query = JSON.parse(new URL(page.url()).searchParams.get("query")!);
    expect(query.intake_batch_ids).toHaveLength(1);
    await page.getByRole("heading", { name: /batch-fixture\.bib/ }).waitFor();
    // The commonest terms in scope narrow it further.
    const terms = page.getByRole("region", { name: "范围内的词" });
    await terms
      .getByRole("button", { name: "作者关键词 Argyrodite，2 篇", exact: true })
      .click();
    await expect.poll(() => page.locator(".paper-row").count()).toBe(2);
    // “Current results” takes the whole filter, and the dialog states it before submitting.
    await page.getByRole("button", { name: /^批量操作/ }).click();
    await page
      .getByRole("menuitem", { name: "获取 PDF…", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "获取 PDF", exact: true });
    await expect
      .poll(() => dialog.locator(".acquire-scope").textContent())
      .toContain("2 篇");
    expect(await dialog.locator(".acquire-scope").textContent()).toContain(
      "作者关键词：Argyrodite",
    );
    await dialog.getByRole("textbox", { name: "本次最多" }).fill("1");
    await expect
      .poll(() => dialog.locator(".acquire-scope").textContent())
      .toContain("1 篇超出本次上限");
    // Rarely changed parameters sit under the folded “高级选项”.
    await dialog.getByRole("button", { name: "高级选项", exact: true }).click();
    await dialog
      .getByRole("checkbox", { name: "保存后立即执行", exact: true })
      .press("Space");
    await dialog
      .getByRole("button", { name: "获取 1 篇", exact: true })
      .click();
    await dialog
      .getByRole("button", { name: "查看任务", exact: true })
      .waitFor();
    const jobs = await w.env.app.jobs!.listJobs(10);
    expect(jobs).toHaveLength(1);
    expect(JSON.stringify(jobs[0])).toContain("intake_batch_ids");
    await dialog.getByRole("button", { name: "查看任务", exact: true }).click();
    const head = page.locator(".task-head");
    await head.getByRole("button", { name: "更多", exact: true }).click();
    await page.getByRole("menuitem", { name: "范围", exact: true }).click();
    const scope = page.getByRole("dialog").locator(".task-scope");
    await scope.waitFor();
    expect(await scope.textContent()).toContain("作者关键词：Argyrodite");
    expect(w.env.modelCalls).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("leads to the extension's page, says how a Zotero library comes in, and takes what is dropped on the page into the folder chosen there, an export after its format was seen (page specs “添加文献 · 其他方式”)", async () => {
  let folder = "";
  const w = await nextWorkspace({
    path: "/?view=disc",
    ready: ".intake-card",
    core: { metadata: { lookup_ports: [], topic_search_ports: [] } },
    setup: async (env) => {
      folder = parseFolderNode(
        await env.app.folders.manage({
          operation: "create",
          request: { name: "合成路径", parent_id: null, position: null },
        }),
      ).folder_id;
    },
  });
  try {
    const page = w.page;
    const zotero = page.getByRole("button", { name: "从 Zotero 导入" });
    expect(await zotero.getAttribute("aria-expanded")).toBe("false");
    await zotero.click();
    await page
      .getByText("由 Agent 完成，分类层级、笔记与批注一并导入。")
      .waitFor();
    // The folder is chosen for what is named and what is dropped alike.
    await page.getByRole("button", { name: "不放入文件夹" }).click();
    const dialog = page.getByRole("dialog", {
      name: "放入文件夹",
      exact: true,
    });
    await dialog
      .getByRole("button", { name: /文件夹/u })
      .and(page.locator('[aria-haspopup="listbox"]'))
      .click();
    await page.getByRole("option", { name: "合成路径", exact: true }).click();
    await dialog.getByRole("button", { name: "选定此文件夹" }).click();
    await page.getByRole("button", { name: "放入：合成路径" }).waitFor();
    const created: { format: string; folder_ids?: string[] }[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/v1/intake/batches")
        created.push(request.postDataJSON().request);
    });
    const drop = (type: "dragover" | "drop", names: Record<string, string>) =>
      page.locator(".intake-page").evaluate(
        (target, [kind, files]) => {
          const transfer = new DataTransfer();
          for (const [name, content] of Object.entries(files))
            transfer.items.add(new File([content], name));
          target.dispatchEvent(
            new DragEvent(kind, {
              bubbles: true,
              cancelable: true,
              dataTransfer: transfer,
              clientX: 600,
              clientY: 400,
            }),
          );
        },
        [type, names] as const,
      );
    // The synthetic PDF is ASCII, so its text is its bytes.
    const pdf = {
      "one.pdf": Buffer.from(
        paperPdf("A dropped paper", "10.5555/dropped"),
      ).toString("latin1"),
    };
    await drop("dragover", pdf);
    await expect
      .poll(() => page.locator(".file-drop-label").textContent())
      .toContain("松开导入到「合成路径」");
    await drop("drop", pdf);
    await expect
      .poll(() => page.locator("[data-fresh]").innerText(), {
        timeout: 30_000,
      })
      .toContain("已入库 1 篇");
    expect(await page.locator("[data-fresh]").textContent()).toContain(
      "到「合成路径」",
    );
    // An export waits for its format; the page is not left.
    await drop("drop", {
      "library.bib": "@article{a,title={Dropped record},doi={10.5555/bib}}",
    });
    const plan = page.getByRole("group", { name: "本次放入" });
    await plan.getByText("library.bib", { exact: true }).waitFor();
    expect(created).toHaveLength(1);
    await page.getByRole("button", { name: "继续", exact: true }).click();
    await expect.poll(() => page.locator("[data-fresh]").count()).toBe(2);
    await expect.poll(() => plan.count()).toBe(0);
    expect(created.map((r) => [r.format, r.folder_ids])).toEqual([
      ["file", [folder]],
      ["bibtex", [folder]],
    ]);
    // Saving a web page is set up elsewhere, one press away.
    await page.getByRole("button", { name: "在网页上收藏" }).click();
    const setup = page.getByRole("region", { name: "浏览器扩展", exact: true });
    await setup
      .getByRole("button", { name: "下载安装包", exact: true })
      .waitFor();
    expect(new URL(page.url()).searchParams.get("setting")).toBe("agents");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("takes any scan limit of at least 1, 50,000 included, as the discovery's scan_limit, and sends citation limits only when filled in (ADR 0022 §3, ADR 0064)", async () => {
  const w = await nextWorkspace({ path: "/?view=disc", ready: ".intake-card" });
  try {
    const page = w.page;
    const { bodies: discoveries } = await routeDiscovery(page);
    await page.getByRole("tab", { name: "按主题查找" }).click();
    await page.getByRole("textbox", { name: "主题或检索式" }).fill("halide");
    const limit = page.getByRole("textbox", { name: "每个来源最多" });
    await limit.fill("50000");
    await limit.press("Tab");
    await page.getByRole("button", { name: "开始查找", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "确认发现文献" });
    await dialog.getByText("每个来源最多 50000 条").waitFor();
    await dialog.getByRole("button", { name: "开始查找", exact: true }).click();
    await expect.poll(() => discoveries.length).toBe(1);
    expect(discoveries[0]).toMatchObject({
      query: "halide",
      scan_limit: 50000,
    });
    // Citation expansion is bounded by depth: 1 by default, and its count
    // limits are left out unless filled in, meaning no limit (ADR 0064).
    await page.getByRole("tab", { name: "指定文献" }).click();
    await page.getByRole("button", { name: "从引用关系扩展" }).click();
    await page
      .getByText("自种子向外扩展的引用层数。", { exact: true })
      .waitFor();
    await page
      .getByRole("searchbox", { name: "种子文献", exact: true })
      .fill(w.env.parseRequest.literature_id);
    await page
      .getByRole("listbox", { name: "匹配的文献" })
      .getByRole("option")
      .first()
      .click();
    expect(
      await page
        .getByRole("textbox", { name: "层数", exact: true })
        .inputValue(),
    ).toBe("1");
    for (const name of ["结果上限", "扫描上限"]) {
      const field = page.getByRole("textbox", { name, exact: true });
      expect(await field.inputValue()).toBe("");
      // Optional limits have no plus and minus buttons (design core rule 11).
      expect(
        await page
          .locator(".ui-field", { has: field })
          .getByRole("button", { name: "增加" })
          .count(),
      ).toBe(0);
    }
    expect(
      await page
        .locator(".ui-field", {
          has: page.getByRole("textbox", { name: "层数", exact: true }),
        })
        .getByRole("button", { name: "增加" })
        .count(),
    ).toBe(1);
    await page.getByRole("button", { name: "开始扩展", exact: true }).click();
    const expand = page.getByRole("dialog", { name: "确认发现文献" });
    await expand.getByText("处理范围：1 篇种子 · 1 层 · 不限条数").waitFor();
    await expand.getByRole("button", { name: "开始扩展", exact: true }).click();
    await expect.poll(() => discoveries.length).toBe(2);
    expect(discoveries[1]).toEqual({
      kind: "citation",
      seed_literature_ids: [w.env.parseRequest.literature_id],
      direction: "references",
      max_depth: 1,
    });
    await page.getByRole("button", { name: "开始扩展", exact: true }).waitFor();
    const depth = page.getByRole("textbox", { name: "层数", exact: true });
    await depth.fill("3");
    await depth.press("Tab");
    const cited = page.getByRole("textbox", { name: "扫描上限", exact: true });
    await cited.fill("50000");
    await cited.press("Tab");
    await page.getByRole("button", { name: "开始扩展", exact: true }).click();
    await expand
      .getByText("处理范围：1 篇种子 · 3 层 · 每个来源最多 50,000 条")
      .waitFor();
    await expand.getByRole("button", { name: "开始扩展", exact: true }).click();
    await expect.poll(() => discoveries.length).toBe(3);
    expect(discoveries[2]).toEqual({
      kind: "citation",
      seed_literature_ids: [w.env.parseRequest.literature_id],
      direction: "references",
      max_depth: 3,
      scan_limit: 50000,
    });
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

it("reads a citation expansion's null limits back as 不限 in the task details (ADR 0064)", async () => {
  const w = await nextWorkspace({ path: "/?view=disc", ready: ".intake-card" });
  try {
    const job = await w.env.app.processingTasks!.submit({
      schema_version: 1,
      idempotency_key: "web-citation-unbounded",
      operations: [
        {
          operation: "acquire-metadata",
          request: {
            kind: "citation",
            seed_literature_ids: [w.env.parseRequest.literature_id],
            direction: "references",
            max_depth: 2,
            result_limit: null,
            providers: [{ source: "openalex", scan_limit: null }],
          },
        },
      ],
    });
    await w.page.goto(
      `${w.origin}/?view=task&task=${encodeURIComponent(job.job_id)}`,
    );
    const head = w.page.locator(".task-head");
    await head.getByRole("button", { name: "更多", exact: true }).click();
    await w.page.getByRole("menuitem", { name: "范围", exact: true }).click();
    const scope = w.page.getByRole("dialog").getByLabel("扩展范围");
    await scope.waitFor();
    expect(await scope.locator("dd").allTextContents()).toEqual([
      "2 层",
      "不限",
      "不限",
    ]);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
