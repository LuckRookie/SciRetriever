import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { fullTextStrings } from "../src/app/strings.js";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { readerBall, readerLanguage, readerPanel } from "./reader-controls.js";
import { storedTranslation } from "./stored-translation.js";

/**
 * Plan 28 block 08 (reading-experience 9, ADR 0068): the full text's three
 * readings over the library's stored translation, as served replies give it.
 * Screenshots go to SCIRETRIEVER_TRANSLATION_SHOTS when it is set.
 */
const SHOTS = process.env.SCIRETRIEVER_TRANSLATION_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};
const TEXT = [
  "# Measurements",
  "The measured energy was 4.2 eV.",
  ...Array.from(
    { length: 22 },
    (_, i) =>
      `Paragraph ${i}: the values were measured under the stated conditions, each with its uncertainty and the method that gave it.`,
  ),
  "$$E = h \\nu$$",
  "## Context",
  "A separate discussion.",
  ...Array.from(
    { length: 8 },
    (_, i) => `Closing ${i}: what the measurements mean for the comparison.`,
  ),
].join("\n\n");
const KEY = "sciretriever:react:sciretriever:reader:text-mode:v1";
const sheet = ".reader-view:not([hidden])[data-view='doc']";
/** The 译 ball (reading-experience 1.9): 译 while the original shows, 原 while the translation does. */
const ball = (page: Page) => readerBall(page, "translate");
const says = async (page: Page) => (await ball(page).innerText()).trim();
const section = (page: Page, text: string) =>
  page
    .locator(`${sheet} article > section[data-byte-start]`)
    .filter({ hasText: text })
    .first();
const headerView = (page: Page) =>
  page.locator(`${sheet} .reader-page-header-view`);
/** Waits for the full text to show the reading `mode`. */
const shows = (page: Page, mode: string) =>
  page.locator(`${sheet} article[data-text-mode="${mode}"]`).waitFor();

it("reads the full text in 原文, 译文 and 对照, keeps the place and the choice, finds what shows and downloads all three (reading-experience 9)", async () => {
  // A paper without reading layers: the readings of spec 9 on the plain
  // sheet (an annotated copy's margin holds the machine's notes).
  const w = await nextWorkspace({
    ready: "body",
    layers: false,
    setup: async (env) => env.setText(TEXT),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    const fake = await storedTranslation(page);
    const asked: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname === "/api/translation"
      )
        asked.push(request.url());
    });
    await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    // One ball minds the language: it can be pressed, and says where a click goes.
    await expect
      .poll(() => ball(page).getAttribute("aria-disabled"))
      .toBeNull();
    expect(await says(page)).toBe("译");
    await shows(page, "original");
    expect(await page.locator(`${sheet} .reading-translation`).count()).toBe(0);
    await expect.poll(() => headerView(page).innerText()).toBe("全文 · 已校对");

    // 译文: translated paragraphs show their translation, the one left
    // untranslated its original with “未译”, the formula stays once.
    await readerLanguage(page, "translation");
    await shows(page, "translation");
    expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBe(
      "translation",
    );
    await expect
      .poll(() => headerView(page).innerText())
      .toBe("全文 · 已校对 · 译文（机器翻译）");
    const first = section(page, "Paragraph 3:");
    await first.locator(".reading-translation").waitFor();
    expect(await first.locator(":scope > p").isVisible()).toBe(false);
    const translated = first.locator(".reading-translation");
    expect(
      await translated.evaluate((el) => {
        const style = getComputedStyle(el),
          probe = document.createElement("span");
        probe.style.color = "var(--fg2)";
        probe.style.fontFamily = "var(--sans)";
        el.append(probe);
        const want = getComputedStyle(probe);
        const same =
          style.color === want.color && style.fontFamily === want.fontFamily;
        probe.remove();
        return same && el.getAttribute("data-origin") === "machine";
      }),
    ).toBe(true);
    const untranslated = page
      .locator(`${sheet} section[data-translation="missing"]`)
      .first();
    await untranslated.waitFor();
    expect(
      await untranslated.locator(".reading-untranslated").innerText(),
    ).toBe("未译");
    expect(await untranslated.locator(":scope > p").isVisible()).toBe(true);
    const formula = page.locator(`${sheet} section:has(.katex-display)`);
    expect(await formula.count()).toBe(1);
    expect(await formula.locator(".reading-translation").count()).toBe(0);
    expect(await formula.isVisible()).toBe(true);
    await shot(page, "translation-light");

    // The choice is this browser's: it holds after a reload.
    await page.reload();
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await shows(page, "translation");
    expect(await says(page)).toBe("原");

    // 对照 keeps the paragraph at the reading line where it was (spec 4.2).
    await readerLanguage(page, "original");
    await shows(page, "original");
    const target = section(page, "Paragraph 14:");
    const placeAtLine = () =>
      target.evaluate((el) => {
        const body = el.closest<HTMLElement>(".reading-scroll")!,
          header = el
            .closest(".reader-view")!
            .querySelector<HTMLElement>(".reader-page-header")!;
        const top = body.getBoundingClientRect().top + header.offsetHeight,
          line = top + 0.28 * (body.clientHeight - header.offsetHeight),
          box = el.getBoundingClientRect();
        body.scrollTop += box.top + box.height / 2 - line;
      });
    await placeAtLine();
    await page.waitForTimeout(200);
    const before = await target.evaluate(
      (el) => el.getBoundingClientRect().top,
    );
    await readerLanguage(page, "bilingual");
    await shows(page, "bilingual");
    await page.waitForTimeout(200);
    const after = await target.evaluate((el) => el.getBoundingClientRect().top);
    expect(Math.abs(after - before)).toBeLessThanOrEqual(2);
    await expect
      .poll(() => headerView(page).innerText())
      .toBe("全文 · 已校对 · 对照");
    // Above the original, below its translation; a heading's translation one size smaller.
    const pair = await section(page, "Paragraph 14:").evaluate((el) => {
      const original = el.querySelector(":scope > p")!.getBoundingClientRect(),
        translation = el
          .querySelector(".reading-translation")!
          .getBoundingClientRect();
      return { original: original.bottom, translation: translation.top };
    });
    expect(pair.translation).toBeGreaterThanOrEqual(pair.original);
    const heading = section(page, "Context");
    const sizes = await heading.evaluate((el) => ({
      original: parseFloat(
        getComputedStyle(el.querySelector(":is(h1,h2,h3,h4,h5,h6)")!).fontSize,
      ),
      translation: parseFloat(
        getComputedStyle(el.querySelector(".reading-translation-heading")!)
          .fontSize,
      ),
    }));
    expect(sizes.translation).toBeLessThan(sizes.original);
    await shot(page, "bilingual-light");
    // The old-paper theme, the same 对照.
    await page.evaluate(() =>
      localStorage.setItem(
        "sciretriever:react:sciretriever:theme:v1",
        "oldbook",
      ),
    );
    await page.reload();
    await shows(page, "bilingual");
    await section(page, "Paragraph 3:").scrollIntoViewIfNeeded();
    await shot(page, "bilingual-oldbook");
    await page.evaluate(() =>
      localStorage.setItem("sciretriever:react:sciretriever:theme:v1", "light"),
    );
    await page.reload();
    await shows(page, "bilingual");

    // Find looks in what shows: the translation in 对照, not in 原文.
    await page.getByRole("button", { name: "查找…", exact: true }).click();
    const field = page.locator(".reader-find input");
    await field.fill("段落译文");
    await field.press("Enter");
    const status = page.locator(".reader-find [role='status']").first();
    await expect.poll(() => status.innerText()).toMatch(/^1 \/ \d+$/u);
    await readerLanguage(page, "original");
    await shows(page, "original");
    await expect.poll(() => status.innerText()).toContain("无结果");
    await page.getByRole("button", { name: "查找…", exact: true }).click();

    // A marked paragraph read in translation: “批注 1” in its margin, and
    // pressed, 对照 at that paragraph. The translation reading takes no marks.
    await page.evaluate(() => {
      const block = [
        ...document.querySelectorAll<HTMLElement>(
          ".reader-view:not([hidden]) article > section[data-byte-start]",
        ),
      ].find((b) => /Paragraph 5:/u.test(b.textContent ?? ""))!;
      block.scrollIntoView({ block: "center" });
      const text = block.querySelector("p")!.firstChild as Text;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 11);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
      block.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      block.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    });
    const bar = page.getByRole("toolbar", { name: "选中文字" });
    await bar.locator(".mark-swatch").first().click();
    await expect
      .poll(() => page.evaluate(() => CSS.highlights.size))
      .toBeGreaterThan(0);
    await readerLanguage(page, "translation");
    await shows(page, "translation");
    const sign = section(page, "Paragraph 5:").locator(
      ".reading-translation-marks",
    );
    await expect.poll(() => sign.innerText()).toBe("批注 1");
    await shot(page, "translation-marks");
    await sign.click();
    await shows(page, "bilingual");
    expect(await ball(page).getAttribute("data-paired")).toBe("true");
    expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBe(
      "bilingual",
    );

    // 下载全文: 原文, 译文 and 对照, read from the stored translation.
    await page.getByRole("button", { name: "更多", exact: true }).click();
    await page
      .getByRole("menuitem", { name: fullTextStrings.download, exact: true })
      .click();
    const submenu = page.getByRole("menu").last();
    expect(await submenu.getByRole("menuitem").allInnerTexts()).toEqual([
      "原文",
      "译文",
      "对照",
    ]);
    const download = page.waitForEvent("download");
    await submenu.getByRole("menuitem", { name: "译文", exact: true }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe(`${id}.zh-Hans.md`);
    expect(await readFile((await file.path())!, "utf8")).toContain("机器译文");
    expect(fake.slices).toContain("translation");
    // No model was asked for any of it.
    expect(asked).toEqual([]);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

it("says why there is no translation, reads the original meanwhile without forgetting the choice, and turns the PDF's 对照翻译 off or reads the stored pages (reading-experience 9)", async () => {
  const w = await nextWorkspace({ ready: "body" });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    const fake = await storedTranslation(page, { state: "none" });
    await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await page.evaluate((key) => localStorage.setItem(key, "translation"), KEY);
    // The fixture's text is proofread: parsed before translating was a step.
    const parsedBefore = "解析全文时尚未翻译；重新解析全文后可生成译文";
    for (const [state, reason] of [
      ["none", parsedBefore],
      ["same-language", "本文献原文即为简体中文"],
      ["stale", "全文已修改，译文尚未更新；重新解析全文后可更新译文"],
    ] as const) {
      fake.state = state;
      await page.reload();
      await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
      await shows(page, "original");
      // The ball is dimmed and says why.
      await expect
        .poll(() => ball(page).getAttribute("aria-disabled"))
        .toBe("true");
      expect(await says(page)).toBe("译");
      expect(await ball(page).getAttribute("title")).toBe(reason);
      if (state === "none") await shot(page, "no-translation");
      // The choice stays: a paper with a translation opens in it.
      expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBe(
        "translation",
      );
      // Only the original to download.
      await page.getByRole("button", { name: "更多", exact: true }).click();
      const item = page.getByRole("menuitem", {
        name: fullTextStrings.download,
        exact: true,
      });
      await item.waitFor();
      expect(await item.getAttribute("aria-haspopup")).toBeNull();
      await page.keyboard.press("Escape");
    }

    // The PDF: the same ball, dimmed with the same reason; the side panel
    // has no switch for the translated pages any more.
    fake.state = "none";
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await expect
      .poll(() => ball(page).getAttribute("aria-disabled"))
      .toBe("true");
    expect(await ball(page).getAttribute("title")).toBe(parsedBefore);
    const panel = await readerPanel(page, "翻译");
    expect(
      await panel
        .getByRole("button", { name: "对照翻译", exact: true })
        .count(),
    ).toBe(0);
    expect(
      await panel
        .getByRole("button", { name: "翻译当前所在的节", exact: true })
        .count(),
    ).toBe(0);
    await shot(page, "pdf-no-translation");

    // With a stored translation the choice kept in this browser (译文) reads
    // the pages at once: no confirmation, no model.
    const asked: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && path === "/api/translation")
        asked.push(path);
    });
    fake.state = "complete";
    const pageRead = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname === "/api/translation/fulltext/page",
    );
    // ADR 0083: the translated pages' layout, read once for the version and language.
    const layouts: URL[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === "/api/translation/fulltext/layout")
        layouts.push(url);
    });
    await page.reload();
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    const body = (await pageRead).postDataJSON() as {
      target_language: string;
      force: boolean;
    };
    expect(body.target_language).toBe("zh-Hans");
    expect(body.force).toBe(false);
    expect(await page.getByRole("dialog", { name: "翻译全文" }).count()).toBe(
      0,
    );
    await page.locator(".ft-twin[data-state='ready']").first().waitFor();
    expect(await says(page)).toBe("原");
    expect(layouts.length).toBe(1);
    expect(layouts[0]!.searchParams.get("target_language")).toBe("zh-Hans");
    expect(layouts[0]!.searchParams.get("document_version_id")).toMatch(/\S/u);
    // The server here holds no translation to lay out: the page keeps its
    // original and says so, with no translation drawn over it.
    expect(await page.locator(".ft-twin .ft-kept").first().innerText()).toBe(
      "此页无法替换原文",
    );
    expect(await page.locator(".ft-twin .ft-block").count()).toBe(0);
    // The pair: each page with its translated page beside it.
    await readerLanguage(page, "bilingual");
    await expect
      .poll(() => ball(page).getAttribute("data-paired"))
      .toBe("true");
    // Not read again for the same version and language.
    expect(layouts.length).toBe(1);
    await shot(page, "pdf-bilingual");
    expect(asked).toEqual([]);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

it("shows the 翻译 tab for the library's translation where no translation service is set up: no model and no selection, “翻译本段” and the PDF's 对照翻译 from the library (plan 28 block 08)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    setup: async (env) => env.setText(TEXT),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await storedTranslation(page, { state: "complete" });
    await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await expect
      .poll(() => ball(page).getAttribute("aria-disabled"))
      .toBeNull();
    const panel = await readerPanel(page, "翻译");
    await panel.getByText(fullTextStrings.storedOnly).waitFor();
    expect(await panel.getByLabel("模型").count()).toBe(0);
    expect(await panel.getByText("在选区旁显示划词翻译").count()).toBe(0);
    // “翻译本段” shows the library's translation of the paragraph.
    const paragraph = section(page, "Paragraph 3:");
    await paragraph.click({ button: "right", position: { x: 40, y: 8 } });
    const menu = page.locator(".ui-context-menu");
    await menu.getByRole("menuitem", { name: "翻译本段" }).click();
    await panel.getByText(/段落译文 \d+：/u).waitFor();
    await panel.getByText(fullTextStrings.stored, { exact: true }).waitFor();
    // The menu closes once it has acted.
    await menu.waitFor({ state: "detached" });
    // The PDF reads the same translation beside its pages.
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await readerLanguage(page, "bilingual");
    await page.locator(".ft-twin[data-state='ready']").first().waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

it("reads translations in the language chosen in 更多 → 译文语言, and offers to translate a paper that lacks it (ADR 0072)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(TEXT),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await storedTranslation(page, { state: "complete" });
    const asked: unknown[] = [];
    await page.route(
      (url) => url.pathname === "/api/v1/maintenance/document-translate",
      async (route) => {
        const request = (route.request().postDataJSON() as { request: unknown })
          .request;
        asked.push(request);
        await route.fulfill({
          json: {
            protocol_version: 1,
            result: {
              literature_id: id,
              target_language: "ja",
              outcome: "queued",
              state: null,
              job: { job_id: "fixture-job" },
            },
          },
        });
      },
    );
    await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await readerLanguage(page, "translation");
    await shows(page, "translation");
    // 更多 → 译文语言: the nine languages, the one read now checked.
    await page.getByRole("button", { name: "更多", exact: true }).click();
    await page.getByRole("menuitem", { name: /^译文语言/u }).click();
    const items = page.locator(".ui-menu").last().getByRole("menuitem");
    await expect.poll(() => items.count()).toBeGreaterThanOrEqual(9);
    expect(
      await page
        .locator(".ui-menu")
        .last()
        .locator('[data-checked="true"]')
        .innerText(),
    ).toContain("简体中文");
    await shot(page, "language-menu");
    // The Japanese state cannot be read at first: said so, with 重试, never
    // taken for “no translation” (F17).
    let describeFails = true;
    await page.route(
      (url) => url.pathname === "/api/v1/query/document-describe",
      (route) =>
        describeFails
          ? route.fulfill({ status: 503, json: { error: "unavailable" } })
          : route.fallback(),
    );
    await page
      .locator(".ui-menu")
      .last()
      .getByRole("menuitem", { name: /日本語/u })
      .click();
    await page
      .getByText("无法读取本文献的译文与阅读层状态。", { exact: true })
      .waitFor();
    expect(await ball(page).getAttribute("title")).toContain(
      "无法读取译文状态",
    );
    describeFails = false;
    // The text's own reading in the new language failed with it and says
    // so on the page; each is read again by its own 重试.
    await page
      .locator(".reader-page-header-action", { hasText: "重试" })
      .click();
    await page
      .locator(".reader-surface .ui-error-notice")
      .getByRole("button", { name: "重试", exact: true })
      .click();
    await page
      .getByText("无法读取本文献的译文与阅读层状态。", { exact: true })
      .waitFor({ state: "detached" });
    // This paper has no Japanese: the ball says why, the line under the header offers it.
    await expect
      .poll(() => ball(page).getAttribute("title"))
      .toContain("日本語");
    const offer = page.getByRole("button", { name: "翻译本文献", exact: true });
    await offer.waitFor();
    await shot(page, "language-missing");
    // The estimate cannot be read: the dialog says so, as the others do,
    // and the translation can still start (F10).
    await page.route(
      (url) => url.pathname === "/api/v1/query/usage-estimate",
      (route) => route.fulfill({ status: 503, json: { error: "unavailable" } }),
    );
    // The task fails once the test lets it (F09).
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route(
      (url) => url.pathname === "/api/tasks/fixture-job",
      async (route) => {
        await released;
        await route
          .fulfill({
            json: {
              task: {
                job: { job_id: "fixture-job", status: "failed" },
                start_requested: true,
                targets: [],
                results: [],
                skipped: [],
                failures: [],
                events: [],
                runtime_failure: null,
              },
            },
          })
          .catch(() => undefined);
      },
    );
    await offer.click();
    const dialog = page.getByRole("dialog", { name: "翻译为日本語" });
    await dialog.waitFor();
    await dialog
      .getByText("当前无法预估 token。仍可确认启动，实际用量记录在任务中。", {
        exact: true,
      })
      .waitFor();
    await dialog
      .getByRole("button", { name: "翻译为日本語", exact: true })
      .click();
    await expect.poll(() => asked.length).toBe(1);
    expect(asked[0]).toEqual({ literature_id: id, target_language: "ja" });
    await page.getByText("正在翻译为日本語", { exact: true }).waitFor();
    expect(await offer.count()).toBe(0);
    // It failed: the page no longer says it is translating, and offers it again.
    release();
    await offer.waitFor({ timeout: 30_000 });
    expect(
      await page.getByText("正在翻译为日本語", { exact: true }).count(),
    ).toBe(0);
    // Back to the library's language: its translation reads again.
    await page.getByRole("button", { name: "更多", exact: true }).click();
    await page.getByRole("menuitem", { name: /^译文语言/u }).click();
    await page
      .locator(".ui-menu")
      .last()
      .getByRole("menuitem", { name: /简体中文/u })
      .click();
    await expect
      .poll(() => ball(page).getAttribute("aria-disabled"))
      .toBeNull();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

it("writes “批注 n” below its paragraph on an annotated copy read in translation, clear of the machine's notes, and pressing it goes to 对照 (reading-experience 9, Owner 2026-12-07)", async () => {
  // The workspace's paper has its reading layers: the right margin holds
  // the machine's notes.
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(TEXT),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await storedTranslation(page);
    await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await page
      .locator(`${sheet}[data-annotated="true"] .rl-side .rl-pi`)
      .first()
      .waitFor();
    await shows(page, "original");
    // A mark on paragraph 5's first words.
    await page.evaluate(() => {
      const block = [
        ...document.querySelectorAll<HTMLElement>(
          ".reader-view:not([hidden]) article > section[data-byte-start]",
        ),
      ].find((b) => /Paragraph 5:/u.test(b.textContent ?? ""))!;
      block.scrollIntoView({ block: "center" });
      const walker = document.createTreeWalker(
        block.querySelector("p")!,
        NodeFilter.SHOW_TEXT,
      );
      let text = walker.nextNode() as Text | null;
      while (text && text.data.trim().length < 8)
        text = walker.nextNode() as Text | null;
      const range = document.createRange();
      const at = text!.data.search(/\S/u);
      range.setStart(text!, at);
      range.setEnd(text!, at + 8);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
      block.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      block.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    });
    await page
      .getByRole("toolbar", { name: "选中文字" })
      .locator(".mark-swatch")
      .first()
      .click();
    await expect
      .poll(() => page.evaluate(() => CSS.highlights.size))
      .toBeGreaterThan(0);
    await readerLanguage(page, "translation");
    await shows(page, "translation");
    const paragraph = section(page, "Paragraph 5:");
    const sign = paragraph.locator(".reading-translation-marks");
    await expect.poll(() => sign.innerText()).toBe("批注 1");
    // Below the paragraph's text, inside the column, clear of every note.
    const boxes = await page.evaluate((sheet) => {
      const view = document.querySelector<HTMLElement>(sheet)!;
      const block = [
        ...view.querySelectorAll<HTMLElement>(
          "article > section[data-byte-start]",
        ),
      ].find((b) => /Paragraph 5:/u.test(b.textContent ?? ""))!;
      const box = (el: Element) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      };
      return {
        sign: box(block.querySelector(".reading-translation-marks")!),
        text: box(block.querySelector(".reading-translation") ?? block),
        column: box(view.querySelector(".reading-article")!),
        notes: [...view.querySelectorAll(".rl-side > .rl-pi")].map(box),
      };
    }, sheet);
    expect(boxes.sign.top).toBeGreaterThanOrEqual(boxes.text.bottom - 1);
    expect(boxes.sign.right).toBeLessThanOrEqual(boxes.column.right + 1);
    for (const note of boxes.notes)
      expect(
        boxes.sign.right <= note.left ||
          boxes.sign.left >= note.right ||
          boxes.sign.bottom <= note.top ||
          boxes.sign.top >= note.bottom,
      ).toBe(true);
    // Pressed, 对照 at that paragraph.
    await sign.click();
    await shows(page, "bilingual");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

it("puts the PDF's pages back where they were, as wide, when a pair ends: 读 beside the full text, and 原/译 beside the translated pages (reading-experience 1.9)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(TEXT),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1600, height: 900 });
    await storedTranslation(page, { state: "complete" });
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    const pdfPage = page
      .locator(
        ".reader-surface > .reader-engine-body:not(.reader-beside) .reader-view:not([hidden]) .reading-pdf-page",
      )
      .first();
    await page
      .locator('.reading-pdf-page[data-rendered="true"]')
      .first()
      .waitFor();
    const place = async () => {
      const box = (await pdfPage.boundingBox())!;
      return { left: box.x, width: box.width };
    };
    const before = await place();
    const back = async () => {
      await expect
        .poll(async () => {
          const now = await place().catch(() => null);
          return (
            !!now &&
            Math.abs(now.left - before.left) <= 2 &&
            Math.abs(now.width - before.width) <= 2
          );
        })
        .toBe(true);
    };
    // 读 doubled: the PDF beside the full text; pressed again, the PDF alone.
    const read = readerBall(page, "read");
    await read.dblclick();
    const beside = page.locator(
      ".reader-surface[data-paired] > .reader-beside",
    );
    await beside.waitFor();
    await page.waitForTimeout(500);
    await read.click();
    await beside.waitFor({ state: "detached" });
    await back();
    // 原/译 on the PDF: the translated pages beside; taken back, the pages
    // stand where and as wide as before.
    await page.waitForTimeout(500);
    await readerLanguage(page, "bilingual");
    await page.locator(".ft-twin").first().waitFor();
    expect((await place()).width).toBeLessThan(before.width - 100);
    await page.waitForTimeout(500);
    await readerLanguage(page, "original");
    await expect.poll(() => page.locator(".ft-twin").count()).toBe(0);
    await back();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);
