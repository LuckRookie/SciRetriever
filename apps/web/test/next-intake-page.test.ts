import { expect, it } from "vitest";
import { parseFolderNode } from "@sciretriever/contracts";
import {
  FIXTURE_DOI,
  FIXTURE_TITLE,
} from "../../server/src/workbench/synthetic-fixture.js";
import {
  finishIntake,
  startIntake,
} from "../../server/src/literature/intake.js";
import { lookupSources, work } from "./lookup-sources-fixture.js";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { shoot } from "./page-shots.js";

const shots = process.env.SCIRETRIEVER_WEB_INTAKE_SHOTS;
const WIDTHS = [390, 1280, 2000];
const LONG =
  "Escorted free energy simulations: improving convergence by reducing dissipation in nonequilibrium switching between metastable states of flexible molecules, with an account of the variance of the work and of the cost of every estimator that was compared";
const NAMED = work(LONG, "10.5555/page-long"),
  OTHER = work("Thermodynamic metrics and optimal paths", "10.5555/page-other"),
  SEARCHED = work(
    "Nonequilibrium equality for free energy differences",
    "10.5555/page-searched",
  );
type Workspace = Awaited<ReturnType<typeof nextWorkspace>>;

/** A batch of named lines from someone else, taken in before the page opens. */
async function addedBy(
  env: Workspace["env"],
  lines: string,
  actor: Parameters<Workspace["env"]["app"]["importSessions"]["create"]>[1],
  folders: readonly string[] = [],
) {
  const { importSessions } = env.app;
  const { batch_id: id } = await importSessions.create(
    {
      format: "lookup",
      source: null,
      scope: "Synthetic",
      folder_ids: [...folders],
    },
    actor,
  );
  await importSessions.putData(id, 0, lines);
  await importSessions.preview(id);
  await expect
    .poll(async () => (await importSessions.status(id)).state, {
      timeout: 30_000,
    })
    .toBe("finished");
  return id;
}

it("says beside each line what it was read as, adds the ones it can, and keeps the one to be changed; the new row shows its progress, then its result, and gives the lines not recognized back (page specs “添加文献”)", async () => {
  let release = () => {};
  let hold: Promise<void> | null = null;
  const sources = lookupSources(
    [NAMED, OTHER, SEARCHED],
    () => hold ?? Promise.resolve(),
  );
  const w = await nextWorkspace({
    path: "/?view=disc",
    ready: ".intake-card",
    core: sources.core,
  });
  try {
    const page = w.page;
    const recent = page.getByRole("region", { name: "最近添加", exact: true });
    await recent.getByText("尚无添加记录", { exact: true }).waitFor();
    await shoot(page, shots, "empty", WIDTHS);
    await page.setViewportSize({ width: 1440, height: 900 });

    const box = page.getByRole("textbox", {
      name: "DOI、网址或完整标题，每行一篇",
    });
    const marks = page.getByRole("list", { name: "逐行识别结果" });
    const count = page.locator("#intake-lines-count");
    const add = page.getByRole("button", { name: /^加入/u });
    expect(await add.isDisabled()).toBe(true);
    await box.fill(
      [
        `https://doi.org/${FIXTURE_DOI}`,
        "https://arxiv.org/abs/2410.02711",
        LONG,
        "https://www.sciencedirect.com/science/article/pii/S0021979724",
        "10.5555/page-long",
        `doi:${FIXTURE_DOI}`,
        "",
      ].join("\n"),
    );
    await expect
      .poll(() => marks.locator(".intake-line-mark").allInnerTexts())
      .toEqual([
        "第 1 行：\n库里已有",
        "第 2 行：\narXiv",
        "第 3 行：\n标题",
        "第 4 行：\n无法识别的网址，请改用 DOI",
        "第 5 行：\nDOI",
        "第 6 行：\n重复",
      ]);
    expect(await count.innerText()).toBe("可识别 4 行 · 1 行重复 · 1 行需修改");
    // A line is as high beside the box as in it, however it wraps.
    const heights = () =>
      page.evaluate(() => {
        const area = document.querySelector<HTMLTextAreaElement>(
          ".intake-lines textarea",
        )!;
        return [area.scrollHeight, area.clientHeight];
      });
    for (const width of [390, 700, 1280, 2000]) {
      await page.setViewportSize({ width, height: 900 });
      const [inside, outside] = await heights();
      expect(inside, `${width} px`).toBe(outside);
    }
    await shoot(page, shots, "lines", WIDTHS);
    await page.setViewportSize({ width: 1440, height: 900 });
    // The library's paper opens from its line.
    expect(
      await marks.getByRole("link", { name: "库里已有" }).getAttribute("href"),
    ).toContain("literature=");
    // The count leads to the line to be changed.
    await page.getByRole("button", { name: "1 行需修改" }).click();
    expect(
      await box.evaluate((area: HTMLTextAreaElement) =>
        area.value.slice(area.selectionStart, area.selectionEnd),
      ),
    ).toBe("https://www.sciencedirect.com/science/article/pii/S0021979724");

    hold = new Promise<void>((resolve) => (release = resolve));
    await add.click();
    // The person stays; only what is still to be changed is in the box.
    await expect
      .poll(() => box.inputValue())
      .toBe("https://www.sciencedirect.com/science/article/pii/S0021979724\n");
    expect(new URL(page.url()).searchParams.get("session")).toBeNull();
    const row = recent.getByRole("listitem");
    await expect.poll(() => row.innerText()).toContain("正在识别 1 / 4");
    expect(await row.getAttribute("data-fresh")).toBe("true");
    expect(await row.innerText()).toMatch(/本人[\s\S]*\d+ 秒/u);
    expect(
      await row.getByRole("progressbar").getAttribute("aria-valuemax"),
    ).toBe("4");
    await row.getByRole("button", { name: /^取消/u }).waitFor();
    await shoot(page, shots, "running", WIDTHS);
    await page.setViewportSize({ width: 1440, height: 900 });
    release();
    hold = null;
    await expect
      .poll(() => row.innerText(), { timeout: 30_000 })
      .toContain("已入库 2 篇 · 1 行未识别");
    expect(await row.textContent()).toContain("等 2 篇");
    expect(await row.textContent()).toContain("1 篇原已在库");
    await shoot(page, shots, "done", WIDTHS);
    await page.setViewportSize({ width: 1440, height: 900 });
    // The arXiv line nobody knew goes back under the one still there.
    await row.getByRole("button", { name: "修改 1 行", exact: true }).click();
    await expect
      .poll(() => box.inputValue())
      .toBe(
        "https://www.sciencedirect.com/science/article/pii/S0021979724\nhttps://arxiv.org/abs/2410.02711\n",
      );
    expect(await box.evaluate((area) => area === document.activeElement)).toBe(
      true,
    );
    // Its name opens the batch page; the way back is this page.
    await row.getByRole("link", { name: new RegExp(FIXTURE_TITLE) }).click();
    await page
      .getByRole("region", { name: "批次", exact: true })
      .getByRole("button", { name: "返回添加文献" })
      .click();
    await recent.waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    release();
    await w.close();
  }
}, 180_000);

it("lists only what came into the library, whoever added it, and topic searches under their own form; all batches are one press away (page specs “添加文献 · 最近添加”)", async () => {
  const sources = lookupSources([NAMED, OTHER, SEARCHED]);
  let folder = "";
  const w = await nextWorkspace({
    path: "/?view=disc",
    ready: ".intake-card",
    core: sources.core,
    setup: async (env) => {
      folder = parseFolderNode(
        await env.app.folders.manage({
          operation: "create",
          request: { name: "自由能预测", parent_id: null, position: null },
        }),
      ).folder_id;
      await addedBy(
        env,
        "10.5555/page-other\n10.5555/page-long",
        { kind: "local", origin: "mcp" },
        [folder],
      );
      await addedBy(env, "10.5555/page-long\nAn unknown synthetic title", {
        kind: "local",
        origin: "web",
      });
      // Searches after them: an Agent's do not push them off the list.
      for (let at = 0; at < 20; at++) {
        const id = await startIntake(
          env.app.database,
          "topic",
          at
            ? `synthetic topic ${at}`
            : "sequential nucleophilic aromatic substitution polyhalogenated pyridine pyrimidine regioselectivity",
          { query: `synthetic topic ${at}`, year_from: 2016, year_to: 2026 },
          "mcp",
        );
        if (at === 19)
          await env.app.identity.observe(SEARCHED, { intake_batch_id: id });
        await finishIntake(env.app.database, id, "completed");
      }
    },
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    const list = (name: string) =>
      page.getByRole("region", { name, exact: true }).getByRole("listitem");
    const added = list("最近添加");
    await expect.poll(() => added.count()).toBe(2);
    expect(await added.first().innerText()).toContain(
      "已入库 1 篇 · 1 行未识别",
    );
    expect(await added.first().innerText()).toContain("本人");
    const agent = await added.last().textContent();
    expect(agent).toContain("Thermodynamic metrics and optimal paths 等 2 篇");
    expect(agent).toContain("到「自由能预测」");
    expect(agent).toContain("已入库 2 篇");
    expect(agent).toContain("Agent");
    // Nothing here was added just now.
    expect(await page.locator("[data-fresh]").count()).toBe(0);
    // One line from 1300 px on, the columns at one place; no sideways scroll.
    const lefts = (part: string) =>
      page
        .locator(`.ui-outcome-${part}`)
        .evaluateAll((cells) => [
          ...new Set(cells.map((cell) => cell.getBoundingClientRect().left)),
        ]);
    for (const part of ["name", "result", "by", "at"])
      expect(await lefts(part), part).toHaveLength(1);
    for (const width of [390, 1280, 1300, 2000]) {
      await page.setViewportSize({ width, height: 900 });
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        ),
        `${width} px`,
      ).toBeLessThanOrEqual(0);
      const [name, result] = await Promise.all(
        ["name", "result"].map((part) =>
          added.first().locator(`.ui-outcome-${part}`).boundingBox(),
        ),
      );
      // “等 2 篇” is on the title's own line, not above or below it.
      const [title, tail] = await Promise.all(
        ["a", ".ui-outcome-tail"].map((part) =>
          added.last().locator(`.ui-outcome-name > ${part}`).boundingBox(),
        ),
      );
      if (title!.height < 30)
        expect(
          Math.abs(title!.y + title!.height / 2 - (tail!.y + tail!.height / 2)),
          `${width} px`,
        ).toBeLessThan(2.5);
      // However long the title, two lines of it.
      expect(name!.height, `${width} px`).toBeLessThan(80);
      expect(result!.y > name!.y + name!.height - 1, `${width} px`).toBe(
        width < 1300,
      );
    }
    await shoot(page, shots, "recent", WIDTHS);
    await page.setViewportSize({ width: 1440, height: 900 });

    // A title is a title; looking for it as a topic is asked for.
    const box = page.getByRole("textbox", {
      name: "DOI、网址或完整标题，每行一篇",
    });
    await box.fill("chemoselectivity benchmark dataset functional group");
    await page.getByRole("button", { name: "按主题查找这一行" }).click();
    const topic = page.getByRole("textbox", { name: "主题或检索式" });
    expect(await topic.inputValue()).toBe(
      "chemoselectivity benchmark dataset functional group",
    );
    expect(
      await page
        .getByRole("tab", { name: "按主题查找" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    const searched = list("以前的查找");
    await expect.poll(() => searched.count()).toBe(5);
    const latest = await searched.first().innerText();
    expect(latest).toContain("synthetic topic 19");
    expect(latest).toContain("2016–2026");
    expect(latest).toContain("命中 1 篇 · 文献池新增 1 篇");
    expect(await searched.nth(1).innerText()).toContain("无结果");
    // On a phone the fields stay in their card.
    await page.setViewportSize({ width: 390, height: 900 });
    const right = async (selector: string) => {
      const box = await page.locator(selector).last().boundingBox();
      return box!.x + box!.width;
    };
    expect(await right(".intake-range input")).toBeLessThan(
      await right(".intake-card"),
    );
    await shoot(page, shots, "topic", WIDTHS);
    await page.setViewportSize({ width: 1440, height: 900 });
    // The address keeps the form.
    await page.reload();
    await topic.waitFor();

    // Every batch, both kinds and 早期入库, a page at a time; a batch page goes back to it.
    await page.getByRole("button", { name: "全部批次记录" }).click();
    const all = list("批次记录");
    await expect.poll(() => all.count()).toBe(20);
    await page.getByRole("button", { name: "更早的批次" }).click();
    await expect.poll(() => all.count()).toBe(23);
    await shoot(page, shots, "records", WIDTHS);
    await page.setViewportSize({ width: 1440, height: 900 });
    await all.getByRole("link", { name: /^Thermodynamic metrics/u }).click();
    await page.getByRole("button", { name: "返回批次记录" }).click();
    await all.first().waitFor();
    // From there too, the lines not recognized go into the box.
    await all.getByRole("button", { name: "修改 1 行", exact: true }).click();
    await expect
      .poll(() => box.inputValue())
      .toBe("An unknown synthetic title\n");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180_000);

it("sends 201 to 300 lines as two batches, one after the other, into the folder chosen (page specs “添加文献 · 指定文献”)", async () => {
  const sources = lookupSources([]);
  const w = await nextWorkspace({
    path: "/?view=disc",
    ready: ".intake-card",
    core: sources.core,
  });
  try {
    const page = w.page;
    const box = page.getByRole("textbox", {
      name: "DOI、网址或完整标题，每行一篇",
    });
    const line = (i: number) => `10.5555/many-${i}`;
    await box.fill(Array.from({ length: 260 }, (_, i) => line(i)).join("\n"));
    await expect
      .poll(() => page.locator("#intake-lines-count").innerText())
      .toBe("共 260 行，将分 2 批加入");
    const sent: string[][] = [];
    page.on("request", (request) => {
      if (/\/batches\/[^/]+\/data$/u.test(new URL(request.url()).pathname))
        sent.push(String(request.postDataJSON().request.data).split("\n"));
    });
    await page.getByRole("button", { name: "加入 260 篇" }).click();
    await expect
      .poll(() => sent.map((lines) => lines.length))
      .toEqual([200, 60]);
    expect(sent.flat()).toEqual(Array.from({ length: 260 }, (_, i) => line(i)));
    await expect.poll(() => box.inputValue()).toBe("");
    await expect
      .poll(() => page.locator("[data-fresh]").count(), { timeout: 20_000 })
      .toBe(2);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180_000);
