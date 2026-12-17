import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  parseLiterature,
  type LiteratureId,
  type MetaLiteratureId,
} from "@sciretriever/contracts";
import type { Application } from "../../server/src/bootstrap/application.js";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";
import {
  libraryStatus,
  nextWorkspace,
  showAllLibraryStatuses,
} from "./next-workspace-fixture.js";

const id = (n: number) =>
  `00000000-0000-0000-0061-${String(n).padStart(12, "0")}`;
const SOFTWARE = "Repo code toolkit";
const PAPER = "Repo missing paper";
const softwareId = id(1) as LiteratureId,
  paperId = id(2) as LiteratureId;
const COLUMNS_KEY = "sciretriever:react:sciretriever:library:columns:v1";
const DISPLAY_KEY = "sciretriever:react:sciretriever:library:display:v1";

/**
 * A software item and an ordinary paper, both without a PDF, as a Zotero
 * import leaves them (literature materials 4.5): the first's source record is
 * a `computerProgram` with no publication form and no identifier.
 */
async function seed(app: Application) {
  for (const [n, title, sourceType, form, doi] of [
    [1, SOFTWARE, "computerProgram", null, null],
    [2, PAPER, "journalArticle", "journal-article", "10.5555/repo.2"],
  ] as const) {
    const literatureId = id(n) as LiteratureId;
    const literature = parseLiterature({
      ...FIXTURE_LITERATURE,
      literature_id: literatureId,
      meta_literature_id: id(100 + n) as MetaLiteratureId,
      metadata: {
        ...FIXTURE_LITERATURE.metadata,
        title,
        publication_form: form,
        identifiers: doi ? [{ namespace: "doi", value: doi }] : [],
      },
    });
    await app.database.putLiterature(literature);
    await app.observations.publish({
      source_type: sourceType,
      source_type_mapping_version: "zotero-v1",
      observation_id: id(500 + n),
      provenance: {
        provenance_id: id(600 + n),
        source_kind: "metadata-provider",
        source_name: "zotero",
        source_record_id: `REPO${n}`,
        observed_at: "2026-12-17T00:00:00Z",
        input_sha256: "a".repeat(64),
        parameters_sha256: null,
      },
      metadata: literature.metadata,
      version_role: "other",
      reference_count: null,
      cited_by_count: null,
      declared_keywords: [],
      reference_texts: [],
    });
    const snapshot = (await app.database.currentFacts(literatureId))!
      .metadata_snapshot;
    await app.observations.accept(
      id(500 + n),
      literatureId,
      snapshot.revision,
      snapshot.sha256,
    );
    await app.database.collectLiteratures([literatureId]);
  }
}

/**
 * Page specs “界面用词”: a software item reads “代码”, a quiet badge in the
 * secondary colour and no status colour (design core rule 5), and offers no
 * “获取 PDF”: not on the row, in the preview, or in the selection's count.
 * The quick filter still counts it under “只有书目”.
 */
it("marks a software item “代码” on its row and in the table's material column, and never offers to fetch its PDF", async () => {
  const w = await nextWorkspace({ setup: (env) => seed(env.app) });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 1000 });
    await showAllLibraryStatuses(page);
    const row = (title: string) =>
      page.getByRole("article", { name: title, exact: true });
    await row(SOFTWARE).waitFor();
    // The badge: “代码”, no status colour and no dot.
    const badge = row(SOFTWARE).locator(".paper-status");
    expect(await badge.innerText()).toBe("代码");
    expect(await badge.getAttribute("data-tone")).toBe(null);
    const look = await badge.evaluate((el) => {
      const own = getComputedStyle(el),
        probe = document.createElement("span");
      probe.style.color = "var(--fg3)";
      probe.style.background = "var(--tag-bg)";
      el.parentElement!.append(probe);
      const want = getComputedStyle(probe);
      const result = {
        color: own.color === want.color,
        ground: own.backgroundColor === want.backgroundColor,
        dot: getComputedStyle(el, "::before").display,
      };
      probe.remove();
      return result;
    });
    expect(look).toEqual({ color: true, ground: true, dot: "none" });
    // The ordinary paper with only a bibliography stays quiet.
    expect(await row(PAPER).locator(".paper-status").count()).toBe(0);
    const shots = await mkdtemp(join(tmpdir(), "sciretriever-software-"));
    await page.screenshot({ path: join(shots, "library-software-row.png") });

    // The row's menu: “获取 PDF” for the paper only.
    const menuHas = async (title: string) => {
      await row(title).locator(".paper-citation").click({ button: "right" });
      const menu = page.getByRole("menu");
      await menu.waitFor();
      const has = await menu
        .getByRole("menuitem", { name: "获取 PDF", exact: true })
        .count();
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached" });
      return has;
    };
    expect(await menuHas(PAPER)).toBe(1);
    expect(await menuHas(SOFTWARE)).toBe(0);

    // The preview: its material is “代码”, and there is no “获取 PDF”.
    await row(SOFTWARE).locator(".paper-citation").click();
    const preview = page.getByRole("region", { name: "文献预览" });
    await preview
      .getByRole("heading", { name: SOFTWARE, exact: true })
      .waitFor();
    expect(
      await preview.locator(".bibliography-material .paper-status").innerText(),
    ).toBe("代码");
    expect(
      await preview
        .getByRole("button", { name: "获取 PDF", exact: true })
        .count(),
    ).toBe(0);
    await row(PAPER).locator(".paper-citation").click();
    await preview.getByRole("heading", { name: PAPER, exact: true }).waitFor();
    await preview
      .getByRole("button", { name: "获取 PDF", exact: true })
      .waitFor();

    // Both selected: “获取 PDF 1”, the software item left out of the count.
    for (const title of [SOFTWARE, PAPER]) {
      const check = row(title).getByRole("checkbox");
      await check.focus();
      await check.press("Space");
    }
    const bar = page.getByRole("region", { name: "文献选择" });
    await expect.poll(() => bar.textContent()).toContain("已选 2 篇");
    const acquire = bar.getByRole("button", { name: /^获取 PDF/u });
    await expect.poll(() => acquire.textContent()).toBe("获取 PDF 1");
    await page.keyboard.press("Escape");

    // The quick filter “只有书目” still holds it.
    await libraryStatus(page, "只有书目");
    await row(SOFTWARE).waitFor();
    await row(PAPER).waitFor();
    await showAllLibraryStatuses(page);

    // The table's material column says the same.
    await page.evaluate(
      ([display, columns]) => {
        localStorage.setItem(display, "table");
        localStorage.setItem(
          columns,
          JSON.stringify({ columns: ["author", "material"], widths: {} }),
        );
      },
      [DISPLAY_KEY, COLUMNS_KEY] as const,
    );
    await page.reload();
    const cell = (title: string) =>
      page
        .getByRole("row", { name: title, exact: true })
        .locator("[data-column='material']");
    await cell(SOFTWARE).waitFor();
    expect(await cell(SOFTWARE).innerText()).toBe("代码");
    expect(await cell(PAPER).innerText()).toBe("");
    await page.screenshot({ path: join(shots, "library-software-table.png") });
    console.info(`Software item screenshots: ${shots}`);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90_000);

/**
 * Page specs “获取任务详情”: the software item is one row “跳过 · 代码，不找
 * PDF” with no channel line; the block's sentence adds “跳过 1 篇（代码）”;
 * the split and the reasons count the other paper only. The events are the
 * ones production writes: the paper's attempt and PDF result, and the
 * software item's skip before any channel.
 */
it("writes a skipped software item apart in a PDF task's details: its own row, “跳过 1 篇（代码）”, outside the split", async () => {
  let job = "";
  const w = await nextWorkspace({
    setup: async (env) => {
      const app = env.app;
      await seed(app);
      job = (
        await app.jobService!.create({
          target_kind: "selector",
          goal: "pdf",
          selector: {
            kind: "literatures",
            literature_ids: [softwareId, paperId],
          },
          policy_version: "software-fixture",
          policy: { max_retries: 0 },
          idempotency_key: "software-task-detail",
        })
      ).job_id;
      const event = (kind: string, payload: unknown) =>
        app.jobs!.appendEvent({
          event_id: randomUUID(),
          job_id: job,
          sequence: -1,
          kind,
          payload,
          created_at: new Date().toISOString(),
        });
      const targets = await app.jobs!.listTargets(job, 10);
      const target = (literature: string) =>
        targets.find((t) => t.literature_id === literature)!;
      await app.jobs!.updateJob(job, "running");
      // The software item: settled before any channel.
      await app.jobs!.updateTarget(
        target(softwareId).target_id,
        "skipped",
        "skipped",
      );
      await event("attempt-skipped", {
        target_id: target(softwareId).target_id,
        attempt_id: randomUUID(),
        failure: null,
        skipped_reason: "software-item",
      });
      // The paper: one channel tried, nothing obtained.
      const started = new Date(Date.now() - 12_000).toISOString(),
        finished = new Date(Date.now() - 4_000).toISOString();
      const paper = target(paperId);
      await event("acquisition-attempt", {
        target_id: paper.target_id,
        attempt_id: randomUUID(),
        literature_id: paperId,
        attempt: {
          stage: "public-web",
          source: "doi-landing",
          started_at: started,
          finished_at: finished,
          requested: true,
          result: "miss",
        },
      });
      await event("pdf-source-result", {
        target_id: paper.target_id,
        result: {
          schema_version: 1,
          literature_id: paperId,
          finished_at: finished,
          result: "not-obtained",
          source: null,
          stage: null,
          receipt_id: null,
          technical_details: { diagnostics: [] },
        },
      });
      await app.jobs!.updateTarget(paper.target_id, "skipped", "skipped");
      await app.jobs!.updateJob(job, "completed", new Date().toISOString());
    },
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`${w.origin}/?view=task&task=${job}`);
    const panel = page.getByRole("region", { name: "任务详情" });
    const papers = panel.getByRole("region", { name: "逐篇结果" });
    await papers.waitFor({ timeout: 20_000 });
    expect(await panel.locator(".task-summary-headline").innerText()).toBe(
      "已获取 0 篇 PDF，未获取 1 篇，跳过 1 篇（代码）",
    );
    // The split and its legend count the paper alone.
    const split = panel.locator(".task-split");
    expect(await split.getAttribute("aria-label")).toBe("未获取 1 篇");
    expect(await split.locator("i").count()).toBe(1);
    expect(
      await split
        .locator("i[data-missed]")
        .evaluate((el) => (el as HTMLElement).style.width),
    ).toBe("100%");
    expect(await panel.locator(".task-split-legend").innerText()).toMatch(
      /^未获取\s*1$/u,
    );
    const facts = await panel.locator(".task-summary-facts").innerText();
    expect(facts).toMatch(/未获取的原因\s*各渠道均未获取 1 篇$/u);
    // One row each; the software item's has no channel line.
    const rows = papers.getByRole("listitem");
    expect(await rows.count()).toBe(2);
    const software = rows.filter({ hasText: SOFTWARE });
    await expect
      .poll(() => software.locator(".task-paper-outcome").innerText())
      .toBe("跳过 · 代码，不找 PDF");
    expect(await software.locator(".task-paper-path").count()).toBe(0);
    const paper = rows.filter({ hasText: PAPER });
    expect(await paper.locator(".task-paper-outcome").innerText()).toBe(
      "未获取 · 各渠道均未获取",
    );
    expect(await paper.locator(".task-paper-path").count()).toBe(1);
    // The skip itself, under “未处理”, in the same words.
    await panel
      .getByRole("button", { name: "未处理 1 项", exact: true })
      .click();
    await panel
      .getByText("跳过 · 代码，不找 PDF", { exact: true })
      .nth(1)
      .waitFor();
    const shots = await mkdtemp(join(tmpdir(), "sciretriever-software-task-"));
    await page.screenshot({ path: join(shots, "task-detail-software.png") });
    console.info(`Software task screenshot: ${shots}`);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90_000);
