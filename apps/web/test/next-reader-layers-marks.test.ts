import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { readerPanel } from "./reader-controls.js";
import { LAYERS_TEXT, storedLayers } from "./stored-layers.js";

/**
 * Reading-experience 3.3.6: the reader's marks and find on 概览 and 脉络.
 * Marks are drawn on the author's words a layer shows, made there at the
 * full text's place, and counted in the margin where the words are not
 * shown; find looks in the whole text and never leaves 概览 by itself.
 */
const SHOTS = process.env.SCIRETRIEVER_LAYERS_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};
const sheet = ".reader-view:not([hidden])[data-view='doc']";
/** The leaf of 概览 or 脉络 shown; the other keeps its own out of sight. */
const leaf = `${sheet} .rl-leaf:not([hidden])`;
const PDF_MARK = "00000000-0000-4000-8000-0000000000c1";
/** ¶8's last sentence as the PDF's text layer gives it: the formula as plain words. */
const PDF_WORDS =
  "Kissinger analysis gave Ea = 138 to 171 kJ mol−1 at four heating rates.";
const view = (page: Page, name: string) =>
  page
    .getByRole("tablist", { name: "阅读详略" })
    .getByRole("tab", { name, exact: true });
const shows = (page: Page, layer: string) =>
  page.locator(`${sheet}[data-layer="${layer}"]`).waitFor();
const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector(".rl-stage > *"));
/** Selects `words` in the first element under `root` holding them, as a person would. */
const select = (page: Page, root: string, words: string) =>
  page.evaluate(
    ({ root, words }: { root: string; words: string }) => {
      const host = [...document.querySelectorAll<HTMLElement>(root)].find(
        (el) => (el.textContent ?? "").includes(words),
      )!;
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      let text = walker.nextNode() as Text | null;
      while (text && !text.data.includes(words))
        text = walker.nextNode() as Text | null;
      const at = text!.data.indexOf(words);
      const range = document.createRange();
      range.setStart(text!, at);
      range.setEnd(text!, at + words.length);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
      host.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      host.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    },
    { root, words },
  );
/** The words each drawn mark covers, and whether it lies on 概览's or 脉络's page. */
const drawn = (page: Page) =>
  page.evaluate(() =>
    [...CSS.highlights.keys()]
      .filter((k) => /^mark-(?!hot|flash|preview)/u.test(k))
      .flatMap((k) =>
        [...CSS.highlights.get(k)!].map((r) => {
          const range = r as Range;
          const el =
            range.startContainer instanceof Element
              ? range.startContainer
              : range.startContainer.parentElement;
          return {
            text: range.toString(),
            leaf: !!el?.closest(".rl-leaf"),
          };
        }),
      ),
  );

it("draws, makes and counts marks and finds on 概览 and 脉络 (reading-experience 3.3.6)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => {
      env.setText(LAYERS_TEXT);
      // A mark made on the PDF in a paragraph with a formula (¶8): the PDF's
      // words, a PDF place only (2.5, 3.3.6).
      const db = new DatabaseSync(join(env.home, "catalog.sqlite"));
      try {
        const paper = env.parseRequest.literature_id;
        const pdf = db
          .prepare(
            "SELECT a.sha256 FROM literature_assets la JOIN assets a USING(asset_id) WHERE la.literature_id=? AND la.role='primary-pdf'",
          )
          .get(paper) as { sha256: string };
        const now = new Date().toISOString();
        db.prepare(
          "INSERT INTO reading_marks VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,?,?,NULL,?,NULL)",
        ).run(
          PDF_MARK,
          paper,
          "highlight",
          "blue",
          "",
          PDF_WORDS,
          "",
          "",
          pdf.sha256,
          1,
          "[[10,20,200,12]]",
          now,
          now,
          "test",
        );
      } finally {
        db.close();
      }
    },
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await storedLayers(page, { translated: false });
    await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await shows(page, "full");
    await expect
      .poll(() => page.locator(`${sheet} .rl-side .rl-pi`).count())
      .toBeGreaterThan(0);
    // Two marks in the full text, in the first paragraph: one on the words
    // its note rests on (脉络 shows them), one on words it does not show.
    const bar = page.getByRole("toolbar", { name: "选中文字" });
    await select(
      page,
      `${sheet} article > section[data-byte-start]`,
      "Earlier reports measured only",
    );
    await bar.waitFor();
    await page.keyboard.press("3");
    // The mark made on the PDF is drawn on its paragraph, over the formula.
    await expect
      .poll(async () => (await drawn(page)).map((d) => d.text).join(" "))
      .toContain("Kissinger analysis gave");
    await expect.poll(async () => (await drawn(page)).length).toBe(2);
    await select(
      page,
      `${sheet} article > section[data-byte-start]`,
      "prepared in two steps",
    );
    await bar.waitFor();
    await page.keyboard.press("3");
    await expect.poll(async () => (await drawn(page)).length).toBe(3);

    // 脉络: the first is drawn on its quote line; the second is counted
    // beside the paragraph's note, and a press opens the paragraph in place.
    await view(page, "脉络").click();
    await shows(page, "outline");
    await settled(page);
    // The words on 脉络's lines: the first mark, and the PDF's mark on ¶8's
    // quote line with its formula.
    const onLeaf = async () =>
      (await drawn(page))
        .filter((d) => d.leaf)
        .map((d) => (d.text.startsWith("Kissinger") ? "Kissinger" : d.text))
        .sort();
    await expect
      .poll(onLeaf)
      .toEqual(["Earlier reports measured only", "Kissinger"]);
    const count = page.locator(
      `${sheet} .rl-side .rl-pi[data-point="1"] .rl-pi-c`,
    );
    await expect.poll(() => count.textContent()).toBe("批注 1");
    await shot(page, "B-outline-marks");
    await count.click();
    const opened = page.locator(`${leaf} .rl-gang[data-point="1"] .rl-para`);
    await opened.first().waitFor();
    await expect
      .poll(onLeaf)
      .toEqual([
        "Earlier reports measured only",
        "Kissinger",
        "prepared in two steps",
      ]);
    // The count stays while the paragraph is open.
    expect(await count.textContent()).toBe("批注 1");
    await shot(page, "B-outline-opened");
    await page.keyboard.press("Escape");
    await expect.poll(() => opened.count()).toBe(0);

    // A mark made on 脉络's quote line is the full text's mark.
    await select(
      page,
      `${leaf} .rl-mu-s[data-ev="2:0"]`,
      "can be raised together",
    );
    await bar.waitFor();
    await page.keyboard.press("3");
    await expect
      .poll(async () => (await drawn(page)).map((d) => d.text))
      .toContain("can be raised together");

    // 概览: the first paragraph is not a trunk note: its two marks count
    // beside the heading of its block.
    await view(page, "概览").click();
    await shows(page, "overview");
    await settled(page);
    const head = page.locator(`${sheet} .rl-side .rl-pi-sec .rl-pi-c`).first();
    await expect.poll(() => head.textContent()).toBe("批注 2");
    // ¶8, a trunk note's paragraph: the PDF's mark counted beside it.
    await expect
      .poll(() =>
        page
          .locator(`${sheet} .rl-side .rl-pi[data-point="4"] .rl-pi-c`)
          .textContent(),
      )
      .toBe("批注 1");
    await shot(page, "B-overview-marks");
    // No right margin: the counts stand in the small line above the note,
    // after its number (a section's under its heading); a press opens the
    // paragraph in place.
    await page.setViewportSize({ width: 390, height: 844 });
    const inLine = page.locator(
      `${leaf} .rl-gang[data-point="4"] > .rl-pi-n-in .rl-pi-c`,
    );
    await expect.poll(() => inLine.textContent()).toBe("批注 1");
    await expect
      .poll(() =>
        page
          .locator(`${leaf} .rl-pi-n-in[data-count-beside] .rl-pi-c`)
          .first()
          .textContent(),
      )
      .toBe("批注 2");
    const sameLine = await page
      .locator(`${leaf} .rl-gang[data-point="4"]`)
      .evaluate((gang) => {
        const no = gang
            .querySelector(":scope > .rl-gang-no")!
            .getBoundingClientRect(),
          count = gang
            .querySelector(":scope > .rl-pi-n-in")!
            .getBoundingClientRect(),
          note = gang
            .querySelector(":scope > .rl-gang-t")!
            .getBoundingClientRect();
        return {
          beside: count.left > no.right,
          line:
            Math.abs(count.top + count.height / 2 - (no.top + no.height / 2)) <
            6,
          above: count.bottom <= note.top + 1,
        };
      });
    expect(sameLine).toEqual({ beside: true, line: true, above: true });
    await page
      .locator(`${leaf} .rl-pi-n-in[data-count-beside]`)
      .first()
      .scrollIntoViewIfNeeded();
    await shot(page, "B-overview-390-section");
    await inLine.scrollIntoViewIfNeeded();
    await shot(page, "B-overview-390");
    await inLine.click();
    await page
      .locator(`${leaf} .rl-gang[data-point="4"] .rl-para`)
      .first()
      .waitFor();
    await shot(page, "B-overview-390-opened");
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1440, height: 900 });

    // Find: the whole text's words. On 概览 a match in a paragraph it does
    // not set is counted and offered on 脉络, not gone to.
    await page.getByRole("button", { name: "查找…", exact: true }).click();
    const search = page.getByRole("searchbox", { name: "查找…", exact: true });
    await search.fill("onset temperature");
    await search.press("Enter");
    const status = page.locator(".reader-find [role=status]");
    await expect
      .poll(() => status.textContent())
      .toMatch(/^\d+ \/ \d+另有 \d+ 处位于未纳入概览的段落中，在脉络中查看$/u);
    // A floating layer: the paper is not pushed down.
    const layer = page.locator(".reader-find");
    expect(await layer.evaluate((el) => getComputedStyle(el).position)).toBe(
      "fixed",
    );
    // It stands below the running head: nothing there is covered.
    const headBottom = await page
      .locator(`${sheet} .reader-page-header`)
      .evaluate((h) => h.getBoundingClientRect().bottom);
    await expect
      .poll(() => layer.evaluate((el) => el.getBoundingClientRect().top))
      .toBeGreaterThanOrEqual(headBottom);
    expect(
      await page
        .getByRole("button", { name: "查找…", exact: true })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(page.url()).toContain("layer=overview");
    await shot(page, "B-overview-find");
    await shot(page, "F-overview-find");
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, "F-overview-find-390");
    await page.setViewportSize({ width: 1440, height: 900 });
    await status.getByRole("button", { name: "在脉络中查看" }).click();
    await shows(page, "outline");
    await settled(page);
    await expect.poll(() => status.textContent()).toMatch(/^\d+ \/ \d+$/u);
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...(CSS.highlights.get("find-hit") ?? [])].map((r) =>
            (r as Range).toString().toLowerCase(),
          ),
        ),
      )
      .toContain("onset temperature");
    await shot(page, "B-outline-find");
    // The mark made on 脉络 lies in the full text, at its place.
    await view(page, "全文").click();
    await shows(page, "full");
    await settled(page);
    await expect
      .poll(async () =>
        (await drawn(page)).filter((d) => !d.leaf).map((d) => d.text),
      )
      .toContain("can be raised together");
    // 全文 finds again with the same term; the count stands alone.
    await expect.poll(() => status.textContent()).toMatch(/^(–|\d+) \/ \d+$/u);
    await shot(page, "F-full-find");
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, "F-full-find-390");
    await page.setViewportSize({ width: 1440, height: 900 });
    // Esc in the layer closes it; the place stays.
    await search.focus();
    const place = await page
      .locator(
        ".reader-view:not([hidden]) .reading-scroll, .reader-engine-body:not(.reader-beside)",
      )
      .first()
      .evaluate((el) => el.scrollTop);
    await search.press("Escape");
    await expect
      .poll(() => page.locator(".reader-find").isVisible())
      .toBe(false);
    expect(
      await page
        .locator(
          ".reader-view:not([hidden]) .reading-scroll, .reader-engine-body:not(.reader-beside)",
        )
        .first()
        .evaluate((el) => el.scrollTop),
    ).toBe(place);

    // Below 1440 px the right panel floats over the desk (1.4): the balls
    // stand 16 px left of it and the depth bar ends before it (1.9), both
    // reachable with the panel open.
    await page.setViewportSize({ width: 1280, height: 900 });
    await readerPanel(page);
    await page.locator(".reader-information-floating").waitFor();
    await page.waitForTimeout(400);
    const clear = await page.evaluate(() => {
      const panel = document
        .querySelector(".reader-information-floating")!
        .getBoundingClientRect();
      const at = (el: Element) => {
        const r = el.getBoundingClientRect();
        return {
          gap: Math.round(panel.left - r.right),
          reachable: el.contains(
            document.elementFromPoint(
              r.left + r.width / 2,
              r.top + r.height / 2,
            ),
          ),
        };
      };
      return {
        balls: [
          ...document.querySelectorAll(".reader-ball-row .reader-ball"),
        ].map(at),
        bar: at(document.querySelector(".reader-depth")!),
      };
    });
    expect(clear.balls.length).toBeGreaterThan(0);
    for (const ball of clear.balls)
      expect(ball).toEqual({ gap: 16, reachable: true });
    expect(clear.bar.gap).toBeGreaterThanOrEqual(16);
    expect(clear.bar.reachable).toBe(true);
    await shot(page, "panel-floating-1280");
    expect(errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180_000);
