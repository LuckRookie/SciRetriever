import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { SharedViewPayload } from "@sciretriever/contracts";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { nextWorkspace } from "./next-workspace-fixture.js";

/**
 * 共同视野 (page specs “整体信息架构”, “进行中” last bullet, “设置 → Agent
 * 与扩展”; product interface 4.6), against the service itself: the page
 * hands it what it shows, an Agent's “给你看” waits in “进行中” until opened
 * or dismissed, and the setting turns the view off.
 */
const SHOTS = process.env.SCIRETRIEVER_SHARED_VIEW_SHOTS;
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};
const AGENT = "mcp:web-key";
type Sent = {
  view_id: string;
  view: SharedViewPayload;
  status: number;
  enabled: boolean | null;
};
/** What the page sent to the service, with its answer. */
function sentViews(page: Page) {
  const sent: Sent[] = [];
  page.on("response", async (response) => {
    const request = response.request();
    if (
      request.method() !== "POST" ||
      new URL(request.url()).pathname !== "/api/shared-view"
    )
      return;
    const body = request.postDataJSON() as Omit<Sent, "status" | "enabled">;
    const answer = (await response.json().catch(() => null)) as {
      enabled?: boolean;
    } | null;
    sent.push({
      ...body,
      status: response.status(),
      enabled: answer?.enabled ?? null,
    });
  });
  return sent;
}
/** The last view the service took. */
const last = (sent: Sent[]) =>
  sent.filter((s) => s.enabled === true).at(-1)?.view ?? null;
const sectionTab = (page: Page, name: string) =>
  page
    .getByRole("navigation", { name: "设置分区" })
    .getByRole("link", { name, exact: true });

it("hands the service the page's view: the library's chosen papers, the paper read and its place, the settings section; nothing once turned off", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page,
      sent = sentViews(page);
    await page.setViewportSize({ width: 1568, height: 900 });
    await page.reload();
    await page.locator(".paper-row").first().waitFor();
    // The library: the page, its address, nothing chosen yet.
    await expect.poll(() => last(sent)?.page).toBe("lib");
    const first = sent[0]!;
    expect(first.view_id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(first.view.address).toMatch(/^\/(?:\?|$)/u);
    expect(first.view.address).not.toContain("client_id=");
    // Choosing a paper is sent within the half second.
    await page
      .locator(`.paper-row[data-literature-id="${missingId}"]`)
      .getByRole("checkbox")
      .check({ force: true });
    await expect.poll(() => last(sent)?.library?.selection?.count).toBe(1);
    expect(last(sent)!.library!.selection!.literature_ids).toEqual([missingId]);
    expect(last(sent)!.reading).toBeNull();
    await page.keyboard.press("Escape");

    // The reader: the paper, its material and view, the reading line's place.
    await page
      .locator(
        `.paper-row[data-literature-id="${FIXTURE_LITERATURE.literature_id}"]`,
      )
      .locator(".paper-open")
      .dblclick();
    await page.locator(".reader-workspace").waitFor();
    await expect
      .poll(() => last(sent)?.reading?.literature_id, { timeout: 20_000 })
      .toBe(FIXTURE_LITERATURE.literature_id);
    await expect
      .poll(() => last(sent)?.reading?.anchor, { timeout: 20_000 })
      .toBeTruthy();
    const reading = last(sent)!.reading!;
    expect(last(sent)!.page).toBe("reader");
    expect(reading.material === "pdf" || reading.material === "document").toBe(
      true,
    );
    expect(reading.anchor!.kind).toBe(
      reading.material === "pdf" ? "pdf" : "document",
    );
    expect(last(sent)!.library).toBeNull();
    // The same tab keeps its number through a reload.
    const id = first.view_id;
    await page.reload();
    await page.locator(".reader-workspace").waitFor();
    await expect.poll(() => sent.at(-1)?.view_id).toBe(id);

    // Settings: the section's id only.
    await page.goto(`${w.origin}/?view=set`);
    await page.locator(".settings-content").waitFor();
    await sectionTab(page, "Agent 与扩展").click();
    await expect.poll(() => last(sent)?.settings).toBe("agents");
    expect(last(sent)!.reading).toBeNull();
    // The switch row, on by default, and when an Agent last read.
    const block = page.locator(".settings-shared-view");
    const toggle = block.getByRole("switch", {
      name: "让 Agent 看到当前页面",
    });
    const reads = block
      .locator(".ui-row", { hasText: "读取记录" })
      .locator(".ui-row-value");
    expect(await toggle.isChecked()).toBe(true);
    await expect.poll(() => reads.textContent()).toBe("尚无");
    await block.scrollIntoViewIfNeeded();
    await shot(page, "settings-shared-view-on");
    // Every view the page sent, the service took.
    expect(sent.filter((s) => s.status !== 200)).toEqual([]);
    // An Agent reads it: this tab, on the settings page, its section.
    const read = await w.sharedView.queryViews({}, AGENT);
    expect(read.enabled).toBe(true);
    expect(read.views).toHaveLength(1);
    expect(read.views[0]).toMatchObject({
      view_id: id,
      current: true,
      page: "set",
      settings: "agents",
      reading: null,
    });

    // Off, saved as it flips: the service holds and takes nothing.
    await toggle.click({ force: true });
    await expect.poll(() => w.sharedView.getSettings().enabled).toBe(false);
    expect(await toggle.isChecked()).toBe(false);
    await block.locator(".ui-save-note", { hasText: "已保存" }).waitFor();
    await shot(page, "settings-shared-view-off");
    const taken = sent.filter((s) => s.enabled === true).length;
    await sectionTab(page, "外观与阅读").click();
    await page.waitForTimeout(1500);
    expect(sent.filter((s) => s.enabled === true).length).toBe(taken);
    expect((await w.sharedView.queryViews({}, AGENT)).views).toEqual([]);
    // On again: sent at once.
    await sectionTab(page, "Agent 与扩展").click();
    await toggle.click({ force: true });
    await expect
      .poll(() => sent.filter((s) => s.enabled === true).length)
      .toBeGreaterThan(taken);
    // Read by an Agent: when, by rule 6.
    await page.reload();
    await sectionTab(page, "Agent 与扩展").click();
    await expect.poll(() => reads.textContent()).toMatch(/^最近 \d\d:\d\d$/u);
    expect(sent.filter((s) => s.status !== 200)).toEqual([]);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);

/** Opens “进行中” from its chip, once a “给你看” has come in. */
async function openFromChip(page: Page) {
  const chip = page.locator(".progress-chip", { hasText: "项待查看" });
  await chip.waitFor({ timeout: 20_000 });
  await chip.click();
  await page.getByRole("region", { name: "进行中" }).waitFor();
}

it("shows an Agent's “给你看” as an item that waits for you, opens it only when asked, and folds it when answered anywhere", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const show = (target: unknown, note: string) =>
      w.sharedView.createShow({ target, note }, AGENT);
    const paperShow = await show(
      { kind: "literature", literature_id: FIXTURE_LITERATURE.literature_id },
      "这一篇的第 3 节就是你问的那个表。",
    );
    const scopeShow = await show(
      {
        kind: "scope",
        // “有全文” is a material level (ADR 0086 §2); READY is 整理完成.
        query: {
          min_material_level: "text",
          publication_year_from: 2020,
          publication_year_to: 2024,
        },
      },
      "有全文的这几篇。",
    );
    const addressShow = await show(
      { kind: "address", address: "/?view=task" },
      "任务在这里。",
    );
    const status = (showId: string) =>
      w.sharedView.listShows().shows.find((s) => s.show_id === showId)?.status;
    await page.setViewportSize({ width: 1568, height: 900 });
    await page.reload();
    await page.locator(".paper-row").first().waitFor();
    const area = page.getByRole("region", { name: "进行中" });
    const item = (title: string) =>
      area.getByRole("listitem", { name: title, exact: true });
    const paper = item(`Agent 展示 · 《${FIXTURE_LITERATURE.metadata.title}》`);
    const scopeTitle =
      "Agent 展示 · 文献库 · 有全文 · 起始年份：2020 · 结束年份：2024";
    // On the library “进行中” is folded to its chip above the 找 ball
    // (page specs “找”球): pressed, it opens and stays while the pointer is
    // on it.
    await openFromChip(page);
    await paper.waitFor({ timeout: 20_000 });
    // Two lines, the time it was sent, and 打开 · 不用了.
    expect(await paper.getAttribute("data-kind")).toBe("waiting");
    expect(await paper.textContent()).toContain(
      "这一篇的第 3 节就是你问的那个表。",
    );
    expect(await paper.locator(".progress-item-since").textContent()).toMatch(
      /^\d\d:\d\d 发来$/u,
    );
    expect(
      await paper
        .locator(".progress-item-actions .ui-button")
        .allTextContents(),
    ).toEqual(["打开", "忽略"]);
    await item(scopeTitle).waitFor();
    await item("Agent 展示 · 任务").waitFor();
    // The page went nowhere by itself.
    expect(new URL(page.url()).searchParams.get("literature")).toBeNull();
    await shot(page, "progress-shared-show");

    // 打开: the paper opens as a reading tab; the show is answered.
    await paper.getByRole("button", { name: "打开", exact: true }).click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("literature"))
      .toBe(FIXTURE_LITERATURE.literature_id);
    await expect.poll(() => status(paperShow.show_id)).toBe("opened");
    await paper.waitFor({ state: "detached" });
    // On the reader “进行中” is its chip above the balls; opened when asked.
    await area.waitFor({ state: "detached" });
    await page.locator(".reader-progress-slot .progress-chip").click();
    // 不用了: answered, and it folds.
    await item(scopeTitle)
      .getByRole("button", { name: "忽略", exact: true })
      .click();
    await expect.poll(() => status(scopeShow.show_id)).toBe("dismissed");
    await item(scopeTitle).waitFor({ state: "detached" });
    // Answered in another tab: it folds here at the next read.
    w.sharedView.resolveShow({
      show_id: addressShow.show_id,
      action: "opened",
    });
    await item("Agent 展示 · 任务").waitFor({
      state: "detached",
      timeout: 20_000,
    });
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);

/**
 * A “给你看” naming one mark, sent and opened from “进行中”. Each in a
 * workspace of its own: a mark shown on the other material gains that
 * material's anchor (the reader places it), and then has both.
 */
async function openShownMark(
  material: "pdf" | "document",
  check: (w: Awaited<ReturnType<typeof nextWorkspace>>) => Promise<void>,
) {
  const w = await nextWorkspace();
  try {
    const page = w.page,
      paperId = w.env.parseRequest.literature_id;
    const version = (await w.env.app.documentRead.default({
      literature_id: paperId,
      asset_id: w.env.parseRequest.asset_id,
      asset_sha256: w.env.parseRequest.asset_sha256,
    }))!.default!.document_version_id;
    const segment = (
      await w.env.app.documentRead.segments({
        document_version_id: version,
        section_id: null,
        limit: 100,
        cursor: null,
      })
    ).segments.find((s) => s.kind === "text")!;
    const mark = (await w.env.app.marks.manage({
      operation: "create",
      request: {
        literature_id: paperId,
        kind: "highlight",
        color: "green",
        quote: "Synthetic",
        ...(material === "pdf"
          ? {
              pdf: {
                sha256: w.env.parseRequest.asset_sha256,
                page: 1,
                rects: [[72, 72, 200, 14]],
              },
            }
          : {
              document: {
                document_version_id: version,
                start_utf8: segment.start_utf8,
                end_utf8: segment.end_utf8,
              },
            }),
      },
    })) as { mark_id: string };
    const sent = await w.sharedView.createShow(
      {
        target: {
          kind: "literature",
          literature_id: paperId,
          location: { mark_id: mark.mark_id },
        },
        note: "这条划线就是那个数。",
      },
      AGENT,
    );
    // The full text's flash is a highlight, gone within the second: kept here.
    await page.addInitScript(() => {
      const flashes: string[] = [];
      (window as unknown as { flashes: string[] }).flashes = flashes;
      const set = HighlightRegistry.prototype.set;
      HighlightRegistry.prototype.set = function (name, highlight) {
        if (name === "mark-flash")
          for (const range of highlight) flashes.push(String(range));
        return set.call(this, name, highlight);
      };
    });
    await page.setViewportSize({ width: 1568, height: 900 });
    await page.reload();
    await page.locator(".paper-row").first().waitFor();
    await openFromChip(page);
    const item = page
      .getByRole("region", { name: "进行中" })
      .getByRole("listitem", {
        name: `Agent 展示 · 《${FIXTURE_LITERATURE.metadata.title}》`,
        exact: true,
      });
    await item.waitFor({ timeout: 20_000 });
    await item.getByRole("button", { name: "打开", exact: true }).click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("literature"))
      .toBe(paperId);
    await check(w);
    await expect
      .poll(
        () =>
          w.sharedView.listShows().shows.find((s) => s.show_id === sent.show_id)
            ?.status,
      )
      .toBe("opened");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}
const reader = (w: { page: Page }) =>
  new URL(w.page.url()).searchParams.get("reader");

it("opens a “给你看” of a mark with only a PDF anchor in the PDF, the mark flashing on its page", async () => {
  await openShownMark("pdf", async (w) => {
    await expect.poll(() => reader(w)).toBe("pdf");
    await w.page
      .locator(
        '.reading-pdf-page[data-pdf-page="1"] .mark-flash[data-color="green"]',
      )
      .first()
      .waitFor({ state: "attached", timeout: 20_000 });
  });
}, 120_000);

it("opens a “给你看” of a mark with only a full-text anchor in the full text, the mark's passage flashing", async () => {
  await openShownMark("document", async (w) => {
    await expect.poll(() => reader(w)).toBe("doc");
    const flashes = () =>
      w.page.evaluate(
        () => (window as unknown as { flashes: string[] }).flashes,
      );
    await expect.poll(flashes, { timeout: 20_000 }).toHaveLength(1);
    const [flashed] = await flashes();
    expect(flashed!.trim().length).toBeGreaterThan(0);
    // The passage flashed is in the full text shown.
    const shown = await w.page
      .locator(".reader-engine:not([hidden]) .reader-view:not([hidden])")
      .innerText();
    expect(shown.replace(/\s+/gu, " ")).toContain(
      flashed!.trim().replace(/\s+/gu, " ").slice(0, 20),
    );
  });
}, 120_000);
