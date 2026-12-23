import { expect, it } from "vitest";
import { parseFolderNode } from "@sciretriever/contracts";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FIXTURE_DOI,
  FIXTURE_TITLE,
} from "../../server/src/workbench/synthetic-fixture.js";
import { lookupSources, work } from "./lookup-sources-fixture.js";
import { nextWorkspace } from "./next-workspace-fixture.js";

const UNIQUE = work(
    "A uniquely titled synthetic survey",
    "10.5555/lookup-unique",
  ),
  TWIN_A = work("Twin titled synthetic article", "10.5555/twin-a"),
  TWIN_B = work(
    "Twin titled synthetic article",
    "10.5555/twin-b",
    "openalex",
    "Other",
  );

it("finds named papers line by line and takes them in: recognized, in the library with what they were taken in as, possible works left out with their candidates, refused (page specs “添加文献 · 指定文献”)", async () => {
  const sources = lookupSources([UNIQUE, TWIN_A, TWIN_B]);
  const w = await nextWorkspace({
    path: "/?view=disc",
    ready: ".intake-form",
    core: sources.core,
  });
  try {
    const page = w.page;
    await page.getByRole("tab", { name: "指定文献", exact: true }).click();
    const panel = page.getByRole("tabpanel");
    const box = panel.getByRole("textbox", {
      name: "每行一篇：DOI、文献的网址，或完整的标题。",
    });
    const find = panel.getByRole("button", {
      name: "查找文献",
      exact: true,
    });
    const count = panel.locator(".intake-lookup-count");
    await expect.poll(() => count.textContent()).toBe("0 行");
    expect(await find.isDisabled()).toBe(true);
    // Over 200 non-empty lines the count turns into the limit, and nothing goes.
    await box.fill(
      Array.from({ length: 201 }, (_, i) => `10.5555/many-${i}`).join("\n"),
    );
    await expect
      .poll(() => count.textContent())
      .toBe("一次最多 200 行，请分批");
    expect(await find.isDisabled()).toBe(true);
    // Four lines, a blank one between them not counted.
    await box.fill(
      [
        `https://doi.org/${UNIQUE.metadata.identifiers[0]!.value}`,
        `doi:${FIXTURE_DOI}`,
        "",
        "Twin titled synthetic article",
        "https://example.org/some/article",
      ].join("\n"),
    );
    await expect.poll(() => count.textContent()).toBe("4 行");
    // What the page asks the service, to tell its reads of the batch.
    const sent: { path: string; body: string }[] = [];
    page.on("request", (request) =>
      sent.push({
        path: new URL(request.url()).pathname,
        body: request.postData() ?? "",
      }),
    );
    await find.click();

    const view = page.getByRole("region", { name: "批次", exact: true });
    await view
      .getByRole("heading", { name: "指定文献", exact: true })
      .waitFor();
    const part = (name: string) =>
      view.getByRole("region", {
        name: new RegExp(`^${name}（\\d+）$`, "u"),
      });
    // Recognized, the batch is taken in by itself (ADR 0079): no
    // confirmation, no choosing among possible works.
    await view
      .locator(".intake-batch-state .ui-badge")
      .filter({ hasText: /^(已完成|部分完成)$/u })
      .waitFor({ timeout: 30_000 });
    expect(
      await view.getByRole("button", { name: "确认入库", exact: true }).count(),
    ).toBe(0);
    // The report puts each line in its own part, by line number, with the
    // paper it was taken in as: title, first author, year.
    const named = {
      unique:
        /^1\s+https:\/\/doi\.org\/10\.5555\/lookup-unique\s+A uniquely titled synthetic survey · Ada Tester · 2026$/u,
      fixture: new RegExp(
        `^2\\s+doi:${FIXTURE_DOI.replace(/\./gu, "\\.")}\\s+${FIXTURE_TITLE} · Fixture Author · 2026$`,
        "u",
      ),
    };
    await expect
      .poll(() => part("已识别的").locator("li").innerText(), {
        timeout: 20_000,
      })
      .toMatch(named.unique);
    expect(await part("已在库的").locator("li").innerText()).toMatch(
      named.fixture,
    );
    // The twin title has two possible works: left out, its candidates shown.
    const twins = part("可能匹配 · 未入库，补充 DOI 后可重新加入").locator(
      "li",
    );
    expect(await twins.innerText()).toMatch(
      /^4\s+Twin titled synthetic article\s+候选：.*Ada (Tester|Other)/u,
    );
    expect(await part("未导入的内容").locator("li").innerText()).toMatch(
      /^5\s+https:\/\/example\.org\/some\/article\s+不支持此网址/u,
    );
    expect(await view.getByRole("region", { name: /^未识别/u }).count()).toBe(
      0,
    );
    // The library line was matched there: no source was asked about it.
    expect(sources.calls.some((call) => call.includes(FIXTURE_DOI))).toBe(
      false,
    );
    await view.getByRole("button", { name: /^获取全文 \d+ 篇$/u }).waitFor();
    const shots = await mkdtemp(join(tmpdir(), "sciretriever-lookup-report-"));
    await page.setViewportSize({ width: 2000, height: 1100 });
    await page.screenshot({
      path: join(shots, "lookup-report.png"),
      fullPage: true,
    });
    console.info(`Lookup report screenshot: ${shots}`);
    // Ended, the batch is read no more (its status and its preview), once
    // the reads that see the end are in: this page's and the progress area's.
    const batchId = new URL(page.url()).searchParams.get("session")!;
    const batchReads = () =>
      sent.filter(
        ({ path, body }) =>
          path === `/api/v1/intake/batches/${batchId}/preview` ||
          (path === "/api/v1/query/intake-batches" &&
            body.includes('"get"') &&
            body.includes(batchId)),
      ).length;
    await page.waitForTimeout(2_500);
    const read = batchReads();
    await page.waitForTimeout(3_500);
    expect(batchReads()).toBe(read);
    // Reloaded, the papers are read again by their ids, not from the lines.
    await page.reload();
    await expect
      .poll(() => part("已识别的").locator("li").innerText(), {
        timeout: 20_000,
      })
      .toMatch(named.unique);
    expect(await part("已在库的").locator("li").innerText()).toMatch(
      named.fixture,
    );

    // The papers named are in the library now: two found, two left out.
    const id = new URL(page.url()).searchParams.get("session")!;
    const report = await w.env.app.importSessions.report(id, null, 200);
    const added = report.items.filter((item) => item.literature_id);
    expect(added.map((item) => item.line?.number).sort()).toEqual([1, 2]);
    const dois = await Promise.all(
      added.map(async (item) =>
        (
          await w.env.app.library.detail(item.literature_id!)
        ).literature.metadata.identifiers
          .map((i) => i.value)
          .join(","),
      ),
    );
    expect(dois.sort()).toEqual([FIXTURE_DOI, "10.5555/lookup-unique"].sort());
    await view.getByRole("button", { name: "更多", exact: true }).click();
    await page
      .getByRole("menuitem", { name: "在文献库查看", exact: true })
      .click();
    await expect.poll(() => page.locator(".paper-row").count()).toBe(2);

    // Withdrawn, then named again: the paper is restored and named the same,
    // and its title opens it.
    await w.env.app.importSessions.withdraw(id);
    await page.goto(`${w.origin}/?view=disc`);
    await page.getByRole("tab", { name: "指定文献", exact: true }).click();
    await box.fill(`https://doi.org/${UNIQUE.metadata.identifiers[0]!.value}`);
    await find.click();
    await view
      .locator(".intake-batch-state .ui-badge")
      .filter({ hasText: /^(已完成|部分完成)$/u })
      .waitFor({ timeout: 30_000 });
    const again = new URL(page.url()).searchParams.get("session")!;
    expect(again).not.toBe(id);
    expect(
      (await w.env.app.importSessions.report(again, null, 200)).items.map(
        (item) => item.disposition,
      ),
    ).toEqual(["restored"]);
    await expect
      .poll(() => part("已识别的").locator("li").innerText(), {
        timeout: 20_000,
      })
      .toMatch(named.unique);
    const unique = added.find((item) => item.line?.number === 1)!;
    await part("已识别的")
      .getByRole("button", { name: "A uniquely titled synthetic survey" })
      .click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("literature"))
      .toBe(unique.literature_id);
    expect(w.env.modelCalls).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

it("puts the papers named into the folder chosen beside 查找文献: new and already in the library alike; the batch page says where under its title and opens the folder; a folder deleted before the papers came in is said so (page specs “添加文献 · 指定文献”)", async () => {
  const OTHER = work("Another synthetic paper", "10.5555/lookup-other");
  // Recognition can be held, to delete the folder meanwhile.
  let hold: Promise<void> | null = null;
  const sources = lookupSources(
    [UNIQUE, OTHER],
    () => hold ?? Promise.resolve(),
  );
  const ids = { new: "", gone: "" };
  const w = await nextWorkspace({
    path: "/?view=disc",
    ready: ".intake-form",
    core: sources.core,
    setup: async (env) => {
      const create = async (name: string, parent_id: string | null) =>
        parseFolderNode(
          await env.app.folders.manage({
            operation: "create",
            request: { name, parent_id, position: null },
          }),
        ).folder_id;
      ids.new = await create("new", await create("合成路径", null));
      ids.gone = await create("gone", null);
    },
  });
  try {
    const page = w.page;
    await page.getByRole("tab", { name: "指定文献", exact: true }).click();
    const panel = page.getByRole("tabpanel");
    const box = panel.getByRole("textbox", {
      name: "每行一篇：DOI、文献的网址，或完整的标题。",
    });
    const find = panel.getByRole("button", { name: "查找文献", exact: true });
    const choose = async (option: string, from: string, to: string) => {
      await panel.getByRole("button", { name: `文件夹：${from}` }).click();
      const dialog = page.getByRole("dialog", {
        name: "放入文件夹",
        exact: true,
      });
      await dialog
        .getByRole("button", { name: /文件夹/u })
        .and(page.locator('[aria-haspopup="listbox"]'))
        .click();
      await page.getByRole("option", { name: option, exact: true }).click();
      await dialog
        .getByRole("button", { name: "选定此文件夹", exact: true })
        .click();
      await dialog.waitFor({ state: "detached" });
      await panel.getByRole("button", { name: `文件夹：${to}` }).waitFor();
    };
    const view = page.getByRole("region", { name: "批次", exact: true });
    const ended = () =>
      view
        .locator(".intake-batch-state .ui-badge")
        .filter({ hasText: /^(已完成|部分完成)$/u })
        .waitFor({ timeout: 30_000 });
    const members = async (id: string) =>
      (
        await w.env.app.library.search({
          query: { folder: { id, include_descendants: false } },
          limit: 50,
        })
      ).items
        .map((item) => item.literature.metadata.identifiers[0]?.value)
        .sort();

    // None by default.
    await choose("合成路径 / new", "不放入文件夹", "合成路径 › new");
    await box.fill(
      [
        `https://doi.org/${UNIQUE.metadata.identifiers[0]!.value}`,
        `doi:${FIXTURE_DOI}`,
      ].join("\n"),
    );
    const sent = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === "/api/v1/intake/batches",
    );
    await find.click();
    expect((await sent).postDataJSON().request.folder_ids).toEqual([ids.new]);
    await ended();
    const where = view.locator(".intake-batch-folders");
    await expect
      .poll(() => where.textContent())
      .toBe("放进文件夹「合成路径 › new」");
    await expect
      .poll(() => members(ids.new))
      .toEqual([FIXTURE_DOI, "10.5555/lookup-unique"].sort());
    // The name opens the folder.
    await where.getByRole("button", { name: "合成路径 › new" }).click();
    await expect.poll(() => decodeURIComponent(page.url())).toContain(ids.new);
    await expect.poll(() => page.locator(".paper-row").count()).toBe(2);

    // Left and come back: none again. The folder goes while the line is
    // recognized: the paper is taken in, put nowhere, and the page says so.
    await page.goto(`${w.origin}/?view=disc`);
    await page.getByRole("tab", { name: "指定文献", exact: true }).click();
    await panel.getByRole("button", { name: "文件夹：不放入文件夹" }).waitFor();
    await choose("gone", "不放入文件夹", "gone");
    let release = () => {};
    hold = new Promise<void>((resolve) => (release = resolve));
    await box.fill("https://doi.org/10.5555/lookup-other");
    await find.click();
    await view
      .getByRole("heading", { name: "指定文献", exact: true })
      .waitFor();
    await w.env.app.folders.manage({
      operation: "delete",
      request: { folder_id: ids.gone },
    });
    release();
    await ended();
    await expect
      .poll(() => view.locator(".intake-batch-header").innerText())
      .toContain("文件夹已删除，没有放入");
    expect(await where.count()).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180_000);
