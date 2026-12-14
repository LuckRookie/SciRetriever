import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { ballPair, readerToLibrary, reopenPaper } from "./reader-controls.js";
import {
  LAYERS_PARAGRAPHS,
  LAYERS_KEYWORDS,
  LAYERS_POINTS,
  LAYERS_SECTIONS,
  LAYERS_TABLE_NOTE,
  LAYERS_TEXT,
  storedLayers,
} from "./stored-layers.js";

/**
 * Plan 28 block 09 (reading-experience 3, ADR 0070, 0073): the annotated copy
 * over served replies, one note for every paragraph and one line for every
 * section: the notes on the full text, 脉络, 概览, 导图 and going between
 * them. Screenshots go to SCIRETRIEVER_LAYERS_SHOTS when it is set.
 */
const SHOTS = process.env.SCIRETRIEVER_LAYERS_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};
const sheet = ".reader-view:not([hidden])[data-view='doc']";
/** The leaf of 概览 or 脉络 shown; the other keeps its own out of sight. */
const leaf = `${sheet} .rl-leaf:not([hidden])`;
/** A stop of the depth bar under the reading copy. */
const view = (page: Page, name: string) =>
  page
    .getByRole("tablist", { name: "阅读详略" })
    .getByRole("tab", { name, exact: true });
const mapButton = (page: Page) =>
  page.getByRole("button", { name: "导图", exact: true });
const ball = (page: Page, id: "read" | "translate") =>
  page.locator(`.reader-ball-row[data-ball="${id}"] .reader-ball`);
const shows = (page: Page, layer: string) =>
  page.locator(`${sheet}[data-layer="${layer}"]`).waitFor();
const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector(".rl-stage > *"));

it("shows the notes beside the full text and the other layers of an annotated copy (reading-experience 3)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(LAYERS_TEXT),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    const errors: string[] = [];
    page.on("pageerror", (error) => {
      errors.push(error.message);
      console.log("PAGEERROR", error.message, error.stack);
    });
    page.on("console", (m) => {
      if (m.type() === "error") console.log("CONSOLE", m.text());
    });
    await storedLayers(page, { translated: false, keywords: "author" });
    await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await shows(page, "full");
    // 全文: every paragraph's note in the margin, its sentences wrapped
    // where they lie, a stroke on the rule beside each.
    await expect
      .poll(() => page.locator(`${sheet} .rl-side .rl-pi`).count())
      .toBe(LAYERS_POINTS.length);
    const evidence = LAYERS_POINTS.reduce((n, p) => n + p.evidence.length, 0);
    const primary = LAYERS_POINTS.filter((p) => p.primary).length;
    expect(await page.locator(`${sheet} .rl-ev[data-f^="ev:"]`).count()).toBe(
      evidence,
    );
    expect(await page.locator(`${sheet} .rl-stroke`).count()).toBe(evidence);
    // A note is named by its paragraph's ¶n in the left margin: no number
    // at a sentence's end; a primary paragraph's ¶n and note have a filled ring.
    expect(await page.locator(`${sheet} .rl-ev[data-no]`).count()).toBe(0);
    expect(
      await page
        .locator(`${sheet} .rl-ev`)
        .evaluateAll((els) =>
          els.filter(
            (el) => getComputedStyle(el, "::after").content !== "none",
          ),
        )
        .then((found) => found.length),
    ).toBe(0);
    expect(
      await page.locator(`${sheet} article > section[data-point]`).count(),
    ).toBe(LAYERS_POINTS.length);
    expect(
      await page.locator(`${sheet} article > section[data-rl-main]`).count(),
    ).toBe(primary);
    expect(await page.locator(`${sheet} .rl-side .rl-pi .rl-dot`).count()).toBe(
      primary,
    );
    // Relations name a paragraph: “依据 ¶2”, “承接 ¶6”.
    const relations = await page
      .locator(`${sheet} .rl-side .rl-pi-x`)
      .allTextContents();
    expect(relations.join(" ")).toContain("依据 ¶2");
    expect(relations.join(" ")).toContain("承接 ¶6");
    expect(relations.join(" ")).not.toMatch(/(?:依据|承接|总结|解释) \d/u);
    // Each note stands beside its paragraph's first line, or below it when
    // the note before takes that place; never above it.
    const offsets = await page
      .locator(`${sheet} .rl-side .rl-pi`)
      .evaluateAll((notes) =>
        notes.map((n) => {
          const block = document.querySelector<HTMLElement>(
            `.reading-article > section[data-point="${(n as HTMLElement).dataset.point}"]`,
          )!;
          return (
            n.getBoundingClientRect().top - block.getBoundingClientRect().top
          );
        }),
      );
    expect(offsets.every((d) => d > -4)).toBe(true);
    expect(Math.abs(offsets.at(-1)!)).toBeLessThan(16);
    // A paragraph and its note light together.
    await page.locator(`${sheet} article > section[data-point]`).nth(2).hover();
    await expect
      .poll(() => page.locator(`${sheet} .rl-side .rl-pi.rl-lit`).count())
      .toBe(1);
    // The author's text is unchanged.
    const first = await page
      .locator(`${sheet} article > section[data-byte-start]`)
      .nth(1)
      .evaluate((el) => el.textContent);
    expect(first).toContain(
      "Earlier reports measured only the onset temperature.",
    );
    expect(first).not.toMatch(/\d\s*$/u);
    // A quote that is part of its sentence (ADR 0074): the marks and the
    // pen on the rule are the quote's, not the whole sentence's.
    const part = LAYERS_POINTS[3]!.evidence[0]!;
    expect(
      (
        await page
          .locator(`${sheet} article .rl-ev[data-ev="4:0"]`)
          .allTextContents()
      ).join(""),
    ).toBe(part.text);
    const pen = await page.evaluate((root) => {
      const at = document.querySelector(root)!;
      const spans = [
        ...at.querySelectorAll<HTMLElement>('article .rl-ev[data-ev="4:0"]'),
      ];
      const stroke = at.querySelector('.rl-stroke[data-point="4"]')!;
      const head = spans[0]!.getClientRects()[0]!,
        tail = [...spans.at(-1)!.getClientRects()].at(-1)!;
      const r = stroke.getBoundingClientRect();
      return [r.top - head.top, tail.bottom - r.bottom];
    }, sheet);
    expect(pen.every((d) => Math.abs(d - 6) < 2)).toBe(true);
    // A table's note (ADR 0074 §2) is set under its table as a note, not
    // as a paragraph with a ¶ number.
    const tableNote = page.locator(`${sheet} article > section`, {
      hasText: LAYERS_TABLE_NOTE,
    });
    expect(await tableNote.getAttribute("class")).toContain(
      "reading-figure-note",
    );
    expect(await tableNote.getAttribute("data-paragraph")).toBeNull();
    expect(
      await tableNote.evaluate(
        (n) => n.previousElementSibling?.querySelector("table") !== null,
      ),
    ).toBe(true);
    await shot(page, "01-full");
    // 书眉 (reading-experience 3.1): the section being read in the middle,
    // its PDF page at the right, two rules under it; 卷末 under the text.
    const head = page.locator(`${sheet} .reader-page-header`);
    await expect
      .poll(() => head.locator(".reader-page-header-section").textContent())
      .toBe("1. Salts and their structures");
    const paged = await page
      .locator(`${sheet} article > section[data-page]`)
      .count();
    if (paged)
      expect(
        await head.locator(".reader-page-header-folio").textContent(),
      ).toMatch(/^第 \d+ 页$/u);
    expect(
      await head.evaluate((h) => getComputedStyle(h).backgroundImage),
    ).toContain("linear-gradient");
    const end = page.locator(`${sheet} > .reading-colophon`);
    await end.scrollIntoViewIfNeeded();
    expect(await end.textContent()).toBe(
      `全文 · 已校对 · 批语 ${LAYERS_POINTS.length} 条 · 图表 1 件`,
    );
    await expect
      .poll(() => head.locator(".reader-page-header-section").textContent())
      .toBe("3. Conclusions");
    await shot(page, "A-full-end");
    await page
      .locator(`${sheet} article > section`)
      .first()
      .scrollIntoViewIfNeeded();
    // 脉络: every body paragraph, as its 纲 (with its reason) and 目, or as
    // it is; every section's line under its heading.
    await view(page, "脉络").click();
    await shows(page, "outline");
    await settled(page);
    expect(await page.locator(`${leaf} .rl-gang`).count()).toBe(
      LAYERS_POINTS.length,
    );
    expect(await page.locator(`${leaf} .rl-plain`).count()).toBe(
      LAYERS_PARAGRAPHS.length - LAYERS_POINTS.length,
    );
    expect(
      await page.locator(`${leaf} .rl-col > :is(.rl-gang, .rl-plain)`).count(),
    ).toBe(LAYERS_PARAGRAPHS.length);
    expect(
      (await page.locator(`${leaf} .rl-plain`).first().textContent())?.trim(),
    ).toBe("¶5All measurements were repeated three times.");
    expect(await page.locator(`${leaf} .rl-reason`).count()).toBe(
      LAYERS_POINTS.length,
    );
    // The head is the overview's: the same keywords under the title.
    expect(
      await page.locator(`${leaf} .rl-kw .rl-kw-w`).allTextContents(),
    ).toEqual(LAYERS_KEYWORDS.author.map(([en]) => en));
    const lines = await page.locator(`${leaf} .rl-sline`).allTextContents();
    expect(lines).toEqual(
      Object.values(LAYERS_SECTIONS).map((s) => s.statement),
    );
    expect(await page.locator(`${leaf} .rl-h + .rl-sline`).count()).toBe(
      lines.length,
    );
    expect(await page.locator(`${leaf} .rl-mu-s`).count()).toBe(evidence);
    // Places that do not follow one another have one “…” between them:
    // the line's own when the quote before ends inside its sentence (¶7),
    // else a faint line of its own (¶8, ¶10).
    expect(
      await page
        .locator(`${leaf} .rl-mu-s.rl-gap`)
        .evaluateAll((ls) => ls.map((l) => (l as HTMLElement).dataset.ev)),
    ).toEqual(["5:1", "6:1"]);
    // The table's note is not a paragraph: not set in 脉络's column.
    expect(
      (await page.locator(`${leaf} .rl-col`).textContent()) ?? "",
    ).not.toContain(LAYERS_TABLE_NOTE);
    // A quote that begins or ends inside its sentence (ADR 0074) has the
    // same faint “…” there: before and after, before only, after only.
    const cut = (line: string) =>
      page
        .locator(`${sheet} ${line} > span:not(.rl-pn)`)
        .first()
        .evaluate((s) => [
          getComputedStyle(s, "::before").content,
          getComputedStyle(s, "::after").content,
        ]);
    const both = ['"…"', '"…"'],
      before = ['"…"', "none"],
      after = ["none", '"…"'],
      none = ["none", "none"];
    expect(await cut('.rl-mu-s[data-ev="4:0"]')).toEqual(both);
    expect(await cut('.rl-mu-s[data-ev="5:0"]')).toEqual(before);
    expect(await cut('.rl-mu-s[data-ev="6:1"]')).toEqual(after);
    expect(await cut('.rl-mu-s[data-ev="1:0"]')).toEqual(none);
    expect(
      await page.locator(`${leaf} .rl-mu-s[data-ev="4:0"]`).textContent(),
    ).toBe(part.text);
    const numbers = await page
      .locator(`${leaf} .rl-gang > .rl-gang-no`)
      .allTextContents();
    expect(numbers.every((n) => /^¶\d+$/u.test(n))).toBe(true);
    expect(
      await page.locator(`${leaf} .rl-gang > .rl-gang-no.rl-ring`).count(),
    ).toBe(primary);
    expect(page.url()).toContain("layer=outline");
    await shot(page, "02-outline");
    await expect
      .poll(() => page.locator(`${sheet} .reader-page-header-view`).innerText())
      .toBe(`脉络 · 批语 ${LAYERS_POINTS.length} 条 · 基于已校对的全文`);
    await shot(page, "E-outline-head");
    await page
      .locator(`${leaf} .rl-mu-s.rl-gap`)
      .first()
      .scrollIntoViewIfNeeded();
    await shot(page, "02-outline-gap");
    // 概览 (reading-experience 3.2): 脉络 folded to its trunk, with a head
    // and a tail. The title, the authors' keywords, the 提要; each section's
    // heading and line, its trunk notes as 脉络's 纲, each with the line it
    // rests on; the data and the limits as paragraphs.
    await view(page, "概览").click();
    await shows(page, "overview");
    await settled(page);
    expect(await page.locator(`${leaf} .rl-gang`).count()).toBe(primary);
    expect(await page.locator(`${leaf} .rl-oh`).allTextContents()).toEqual([
      "提要",
      "数据",
      "局限",
    ]);
    const leafText = (await page.locator(`${leaf}`).textContent()) ?? "";
    expect(leafText).not.toContain("看全部");
    expect(leafText).not.toContain("精读建议");
    expect(leafText).not.toContain("纲目");
    expect(await page.locator(`${leaf} table`).count()).toBe(0);
    // One rule under the head, above 提要; the next before the tail.
    expect(
      await page
        .locator(`${leaf} .rl-col > :is(.rl-title-end, .rl-orule)`)
        .evaluateAll((rs) =>
          rs.map((r) => r.nextElementSibling?.className ?? ""),
        ),
    ).toEqual(["rl-osec", "rl-osec"]);
    // The authors' keywords, printed text, a faint “·” between them.
    const keywords = page.locator(`${leaf} .rl-kw`);
    expect(await keywords.locator(".rl-kw-h").textContent()).toBe("关键词");
    expect(await keywords.locator(".rl-kw-w").allTextContents()).toEqual(
      LAYERS_KEYWORDS.author.map(([en]) => en),
    );
    expect(await keywords.getAttribute("class")).toBe("rl-kw");
    expect(
      await keywords
        .locator(".rl-kw-w")
        .nth(1)
        .evaluate((w) => getComputedStyle(w, "::before").content),
    ).toBe('"·"');
    // Each section: its heading as 脉络 writes it, its line under it.
    const heads = await page
      .locator(`${leaf} .rl-col > .rl-h`)
      .allTextContents();
    expect(heads).toHaveLength(3);
    expect(heads[1]).toContain("Thermal behaviour");
    expect(
      await page
        .locator(`${leaf} .rl-col > .rl-h + .rl-sline`)
        .allTextContents(),
    ).toEqual(Object.values(LAYERS_SECTIONS).map((s) => s.statement));
    // Under “2. Thermal behaviour”, its two trunk notes, each with one line
    // and its reason, as in 脉络.
    const second = await page
      .locator(`${leaf} .rl-col > .rl-h`)
      .nth(1)
      .evaluate((row) => {
        const out: string[] = [];
        for (
          let n = row.nextElementSibling;
          n && !n.matches(".rl-h");
          n = n.nextElementSibling
        )
          if (n.matches(".rl-gang"))
            out.push(
              n.querySelectorAll(".rl-mu-s").length +
                ":" +
                (n as HTMLElement).dataset.point,
            );
        return out;
      });
    expect(second).toEqual(["1:4", "1:5"]);
    expect(await page.locator(`${leaf} .rl-gang .rl-reason`).count()).toBe(
      primary,
    );
    // Beside each trunk note its kind and only the relations to the trunk:
    // ¶4 rests on a note that is not on this leaf, ¶6 sums up ¶4 and ¶5.
    const besides = await page
      .locator(`${sheet} .rl-side .rl-pi[data-point]`)
      .evaluateAll((ns) =>
        Object.fromEntries(
          ns.map((n) => [(n as HTMLElement).dataset.point, n.textContent]),
        ),
      );
    expect(Object.keys(besides).sort()).toEqual(["2", "4", "5", "6"]);
    expect(besides["4"]).toBe("结果");
    expect(besides["5"]).not.toContain("承接");
    expect(besides["6"]).toMatch(/^结论总结 ¶\d+、¶\d+解释 ¶\d+$/u);
    // The line a main note rests on is its first quote, cut the same way,
    // and set flush, not stretched to the measure.
    expect(await cut('.rl-gang[data-point="4"] .rl-mu-s')).toEqual(both);
    expect(await cut('.rl-gang[data-point="5"] .rl-mu-s')).toEqual(before);
    expect(await cut('.rl-gang[data-point="2"] .rl-mu-s')).toEqual(none);
    expect(
      await page
        .locator(`${leaf} .rl-gang[data-point="4"] .rl-mu-s`)
        .textContent(),
    ).toBe(part.text);
    expect(
      await page
        .locator(`${leaf} .rl-gang[data-point="4"] .rl-mu-s`)
        .evaluate((l) => getComputedStyle(l).textAlign),
    ).toBe("start");
    // The data: one paragraph, each quantity and value with its ¶n.
    const tail = page.locator(`${leaf} .rl-osec`);
    expect(await tail.nth(1).locator(".rl-ti").textContent()).toMatch(
      /^Onset temperature 196–248 °C¶\d+; Decomposition enthalpy 1\.9–2\.6 kJ·g⁻¹¶\d+; Impact sensitivity 8 to >40 J¶\d+\.$/u,
    );
    // The limits the authors write, each with its ¶n; beside them their
    // kind, as beside a note.
    const limits = tail.nth(2).locator(".rl-ti");
    expect(await limits.textContent()).toMatch(
      /^Only six salts with one anion were studied¶\d+\. Long-term ageing was not measured¶\d+\.$/u,
    );
    expect(
      await page
        .locator(`${sheet} .rl-side .rl-pi[data-beside="limits"]`)
        .textContent(),
    ).toBe("局限");
    // Each trunk note's kind and relations stand beside it, the limits'
    // kind beside the limits, once the layer has changed.
    const beside = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>(".rl-side .rl-pi")].map(
        (a) => {
          const at = document.querySelector(
            a.dataset.beside
              ? `.rl-leaf:not([hidden]) [data-beside="${a.dataset.beside}"]`
              : `.rl-leaf:not([hidden]) .rl-gang[data-point="${a.dataset.point}"]`,
          )!;
          return a.getBoundingClientRect().top - at.getBoundingClientRect().top;
        },
      ),
    );
    expect(beside).toHaveLength(primary + 1);
    expect(beside.every((d) => d > 0 && d < 16)).toBe(true);
    await page.locator(`${leaf} .rl-title`).scrollIntoViewIfNeeded();
    await shot(page, "03-overview");
    // The running head says the layer and what it rests on (spec 1.2).
    await expect
      .poll(() => page.locator(`${sheet} .reader-page-header-view`).innerText())
      .toBe("概览 · 基于已校对的全文");
    await shot(page, "E-overview-head");
    // The same 卷末 closes 概览; the running head follows the note read.
    expect(
      await page.locator(`${leaf} .rl-col .reading-colophon`).textContent(),
    ).toBe(`全文 · 已校对 · 批语 ${LAYERS_POINTS.length} 条 · 图表 1 件`);
    await expect
      .poll(() =>
        page.locator(`${sheet} .reader-page-header-section`).textContent(),
      )
      .toBe("1. Salts and their structures");
    await page.locator(`${leaf} .rl-gang`).last().scrollIntoViewIfNeeded();
    await shot(page, "03-overview-trunk");
    // A ¶n opens its paragraph under its block, in place.
    await tail.nth(1).locator(".rl-src a").first().click();
    await tail.nth(1).locator(":scope > .rl-para").waitFor();
    expect(page.url()).toContain("layer=overview");
    expect(
      await tail.nth(1).locator(":scope > .rl-para").textContent(),
    ).toContain("Thermogravimetric analysis showed");
    await shot(page, "03-overview-source");
    await tail.nth(1).locator(".rl-src a").first().click();
    await expect
      .poll(() => tail.nth(1).locator(":scope > .rl-para").count())
      .toBe(0);
    // A click opens more in place (reading-experience 3.2, 3.3): a main note
    // to its sentences or its paragraph, and the reader stays on 概览.
    const opened = `${sheet} :is(.rl-para, .rl-more)`;
    await page.locator(`${leaf} .rl-gang-t`).nth(1).click();
    await page.locator(opened).first().waitFor();
    expect(page.url()).toContain("layer=overview");
    await page.locator(`${leaf} .rl-gang-t`).nth(1).click();
    await expect.poll(() => page.locator(opened).count()).toBe(0);
    // 脉络: a sentence opens to its whole paragraph, marked; a click on it
    // closes it; Esc closes everything opened.
    await view(page, "脉络").click();
    await shows(page, "outline");
    await settled(page);
    const line = page.locator(`${leaf} .rl-mu-s[data-start]`).nth(3);
    // On screen first: the click must not scroll the page under it.
    await line.scrollIntoViewIfNeeded();
    const top = await line.evaluate((n) => n.getBoundingClientRect().top);
    await line.click();
    const para = page.locator(`${leaf} .rl-para`);
    await para.first().waitFor();
    expect(page.url()).toContain("layer=outline");
    expect(await para.locator(".rl-ev").count()).toBeGreaterThan(0);
    expect(
      Math.abs(
        (await para.first().evaluate((n) => n.getBoundingClientRect().top)) -
          top,
      ),
    ).toBeLessThan(2);
    await shot(page, "04-opened-in-place");
    await para.first().click();
    await expect.poll(() => para.count()).toBe(0);
    await line.click();
    await para.first().waitFor();
    await page.keyboard.press("Escape");
    await expect.poll(() => para.count()).toBe(0);
    // A quote that is part of its sentence opens to its paragraph with the
    // quote marked, not the sentence around it.
    const partLine = page.locator(`${leaf} .rl-mu-s[data-ev="4:0"]`);
    await partLine.scrollIntoViewIfNeeded();
    await partLine.click();
    await para.first().waitFor();
    await settled(page);
    expect(
      (
        await para.first().locator('.rl-ev[data-ev="4:0"]').allTextContents()
      ).join(""),
    ).toBe(part.text);
    expect(await para.first().textContent()).toContain(
      "The measured values are on average 12 % below the computed ones, and the gap grows",
    );
    await page.keyboard.press("Escape");
    await expect.poll(() => para.count()).toBe(0);
    // Opened, then 全文 by the bar: the full text at that paragraph.
    await line.click();
    await para.first().waitFor();
    await view(page, "脉络").click();
    await expect.poll(() => para.count()).toBe(0);
    await line.click();
    await para.first().waitFor();
    await view(page, "全文").click();
    await shows(page, "full");
    await settled(page);
    await shot(page, "04-back-to-full");
    // 导图
    await mapButton(page).click();
    await shows(page, "map");
    expect(await mapButton(page).getAttribute("aria-pressed")).toBe("true");
    await expect
      .poll(() => page.locator(`${sheet} .rl-mn-leaf`).count())
      .toBe(LAYERS_POINTS.length);
    // A node per paragraph, “¶n” and its label; each section its line's label.
    const nodes = await page
      .locator(`${sheet} .rl-mn-leaf .rl-no`)
      .allTextContents();
    expect(nodes.every((n) => /^¶\d+$/u.test(n))).toBe(true);
    expect(await page.locator(`${sheet} .rl-mn-leaf.rl-main`).count()).toBe(
      primary,
    );
    expect(
      await page.locator(`${sheet} .rl-mn-sec .rl-sl`).allTextContents(),
    ).toEqual(Object.values(LAYERS_SECTIONS).map((s) => s.label));
    await page.locator(`${sheet} .rl-mn-leaf`).nth(4).hover();
    await page.locator(`${sheet} .rl-ms-t`).waitFor();
    await expect
      .poll(() => page.locator(`${sheet} .rl-ms-sl`).textContent())
      .toBe(LAYERS_SECTIONS["2. Thermal behaviour"].statement);
    expect(await page.locator(`${sheet} .rl-ms-t .rl-reason`).count()).toBe(1);
    // A quote inside its sentence has its “…” in the panel too.
    await page.locator(`${sheet} .rl-mn-leaf[data-leaf="4"]`).hover();
    await expect
      .poll(() =>
        page
          .locator(`${sheet} .rl-ms-h .rl-gang-no`)
          .getAttribute("data-point"),
      )
      .toBe("4");
    expect(await cut(".rl-ms-mu p")).toEqual(both);
    expect(
      await page.locator(`${sheet} .rl-ms-h .rl-gang-no`).textContent(),
    ).toMatch(/^¶\d+$/u);
    // One engine for the paper, whatever layer it shows.
    expect(await page.locator(".rl-map").count()).toBe(1);
    await shot(page, "05-map");
    // A collapsed section says how many paragraphs it holds.
    const lastSection = page.locator(`${sheet} .rl-mn-sec`).last();
    await lastSection.click();
    await expect
      .poll(() => lastSection.locator(".rl-more").textContent())
      .toBe("余 1 段");
    await shot(page, "05-map-collapsed");
    await lastSection.click();
    await expect.poll(() => lastSection.locator(".rl-more").count()).toBe(0);
    await page.locator(`${sheet} .rl-mn-leaf`).nth(4).click();
    await shows(page, "outline");
    await view(page, "全文").click();
    await shows(page, "full");
    await settled(page);
    // Esc closes 导图 back to where it was opened (3.3.4, 1.8.6).
    await mapButton(page).click();
    await shows(page, "map");
    await page.keyboard.press("Escape");
    await shows(page, "full");
    expect(page.url()).not.toContain("layer=");
    expect(errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180_000);

it("reads an annotated copy in translation (reading-experience 3.3.2, 9)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(LAYERS_TEXT),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() =>
      localStorage.setItem(
        "sciretriever:react:sciretriever:reader:text-mode:v1",
        "translation",
      ),
    );
    const fake = await storedLayers(page, {
      translated: true,
      keywords: "machine",
    });
    await page.goto(`${w.origin}/?literature=${id}&reader=doc&layer=outline`);
    await shows(page, "outline");
    expect(fake.asked).toContain("bilingual");
    await expect
      .poll(() => page.locator(`${leaf} .rl-gang-t`).first().textContent())
      .toContain("六种三唑盐");
    // The line, the reason and the plain paragraph in the translation.
    expect(await page.locator(`${leaf} .rl-sline`).first().textContent()).toBe(
      LAYERS_SECTIONS["1. Salts and their structures"].zh,
    );
    expect(
      await page.locator(`${leaf} .rl-gang .rl-reason`).first().textContent(),
    ).toBe(LAYERS_POINTS[0]!.reasonZh);
    expect(
      await page.locator(`${leaf} .rl-plain`).first().textContent(),
    ).toContain("所有测量都重复了三次。");
    // The evidence is the translated quote, not its sentence's translation
    // (ADR 0074), cut where the original is.
    const part = LAYERS_POINTS[3]!.evidence[0]!;
    const quoteCut = (line: string) =>
      page
        .locator(`${sheet} ${line} > span:not(.rl-pn)`)
        .first()
        .evaluate((s) => [
          getComputedStyle(s, "::before").content,
          getComputedStyle(s, "::after").content,
        ]);
    expect(
      await page.locator(`${leaf} .rl-mu-s[data-ev="4:0"]`).textContent(),
    ).toBe(part.zh);
    expect(await quoteCut('.rl-mu-s[data-ev="4:0"]')).toEqual(['"…"', '"…"']);
    await shot(page, "06-outline-translation");
    await view(page, "概览").click();
    await shows(page, "overview");
    await settled(page);
    expect(
      await page.locator(`${leaf} .rl-col > .rl-sline`).first().textContent(),
    ).toBe(LAYERS_SECTIONS["1. Salts and their structures"].zh);
    // Keywords the model wrote are not the paper's: no line (Owner
    // 2026-11-30, the machine restates the paper, never adds to it).
    expect(await page.locator(`${leaf} .rl-kw`).count()).toBe(0);
    const tail = page.locator(`${leaf} .rl-osec .rl-ti`);
    expect(await tail.nth(1).textContent()).toMatch(
      /^起始温度 196–248 °C¶\d+；分解焓 1\.9–2\.6 kJ·g⁻¹¶\d+；撞击感度 8 to >40 J¶\d+。$/u,
    );
    expect(await tail.nth(2).textContent()).toMatch(
      /^只研究了阴离子相同的六种盐¶\d+。没有测长期老化¶\d+。$/u,
    );
    expect(
      await page
        .locator(`${leaf} .rl-gang[data-point="4"] .rl-mu-s`)
        .textContent(),
    ).toBe(part.zh);
    await shot(page, "07-overview-translation");
    await expect
      .poll(() => page.locator(`${sheet} .reader-page-header-view`).innerText())
      .toBe("概览 · 基于已校对的全文 · 译文（机器翻译）");
    await view(page, "全文").click();
    await shows(page, "full");
    await settled(page);
    await expect
      .poll(() =>
        page.locator(`${sheet} .rl-side .rl-pi-t`).first().textContent(),
      )
      .toContain("六种三唑盐");
    expect(
      (
        await page
          .locator(`${sheet} article .rl-ev[data-ev="4:0"]`)
          .allTextContents()
      ).join(""),
    ).toBe(part.zh);
    await shot(page, "08-full-translation");
  } finally {
    await w.close();
  }
}, 180_000);

it("moves between layers by hand with Alt and the wheel, and puts notes under their paragraphs on a narrow sheet (reading-experience 3.3.1, 3.4)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(LAYERS_TEXT),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await storedLayers(page, { translated: false });
    await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await shows(page, "full");
    await expect
      .poll(() => page.locator(`${sheet} .rl-side .rl-pi`).count())
      .toBe(LAYERS_POINTS.length);
    // Down with Alt held is farther: toward 脉络; it can stop half way.
    await page.mouse.move(600, 500);
    await page.keyboard.down("Alt");
    for (const part of [1, 2, 3]) {
      await page.mouse.wheel(0, 90);
      await page.waitForTimeout(60);
      await shot(page, `09-by-hand-${part}`);
    }
    expect(await page.locator(".rl-stage > *").count()).toBeGreaterThan(0);
    await page.mouse.wheel(0, 120);
    await page.keyboard.up("Alt");
    await settled(page);
    await shows(page, "outline");
    expect(page.url()).toContain("layer=outline");
    // Up again, a little: back where it was.
    await page.keyboard.down("Alt");
    await page.mouse.wheel(0, -60);
    await page.keyboard.up("Alt");
    await settled(page);
    await shows(page, "outline");
    // A narrow sheet has no margin for notes: each stands under its paragraph.
    await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await page.setViewportSize({ width: 900, height: 900 });
    await shows(page, "full");
    await expect
      .poll(() => page.locator(`${sheet} article .rl-pi.rl-below`).count())
      .toBe(LAYERS_POINTS.length);
    await shot(page, "10-narrow-full");
    await view(page, "脉络").click();
    await shows(page, "outline");
    await settled(page);
    await shot(page, "11-narrow-outline");
    // 概览 without a margin.
    await view(page, "概览").click();
    await shows(page, "overview");
    await settled(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, "11-narrow-overview-390");
    await view(page, "全文").click();
    await shows(page, "full");
    await settled(page);
    await shot(page, "A-full-390");
    // A narrow sheet (1.1): a note's paragraph has its ¶n in a line above
    // it, inside the paper; another paragraph's number is not shown.
    const numbered = await page
      .locator(`${sheet} article > section[data-paragraph]`)
      .evaluateAll((els) =>
        els.map((el) => {
          const b = getComputedStyle(el, "::before");
          return {
            note: el.hasAttribute("data-point"),
            content: b.content,
            position: b.position,
          };
        }),
      );
    expect(numbered.filter((n) => n.note).length).toBeGreaterThan(0);
    for (const n of numbered)
      if (n.note)
        expect([n.content.startsWith('"¶'), n.position]).toEqual([
          true,
          "static",
        ]);
      else expect(n.content).toBe("none");
    const trunk = page
      .locator(`${sheet} article > section[data-rl-main]`)
      .first();
    await trunk.scrollIntoViewIfNeeded();
    expect((await trunk.boundingBox())!.x).toBeGreaterThanOrEqual(0);
    await shot(page, "E-full-390");
    // 脉络 on a narrow sheet (1.1): a note's number stands in a line above
    // it, a trunk note's in its filled ring.
    await view(page, "脉络").click();
    await shows(page, "outline");
    await settled(page);
    const ring = page.locator(`${leaf} .rl-gang > .rl-gang-no.rl-ring`).first();
    await ring.scrollIntoViewIfNeeded();
    expect(await ring.isVisible()).toBe(true);
    expect(await ring.evaluate((r) => getComputedStyle(r).position)).toBe(
      "static",
    );
    const ringBox = (await ring.boundingBox())!;
    const noteBox = (await page
      .locator(`${leaf} .rl-gang.rl-main .rl-gang-t`)
      .first()
      .boundingBox())!;
    expect(ringBox.x).toBeGreaterThanOrEqual(0);
    expect(ringBox.y + ringBox.height).toBeLessThanOrEqual(noteBox.y + 1);
    // Numbered headings are set by their number: “2.” as “1.”.
    expect(
      await page
        .locator(`${leaf} .rl-col > .rl-h`)
        .evaluateAll((hs) => hs.map((h) => h.tagName)),
    ).toEqual(["H2", "H2", "H2"]);
    await shot(page, "D-outline-390");
    await page.locator(`${leaf} .rl-title`).scrollIntoViewIfNeeded();
    await shot(page, "E-outline-head-390");
    await view(page, "概览").click();
    await shows(page, "overview");
    await settled(page);
    await page.locator(`${leaf} .rl-gang`).last().scrollIntoViewIfNeeded();
    await shot(page, "11-narrow-overview-390-trunk");
    await page.locator(`${leaf} .rl-osec`).last().scrollIntoViewIfNeeded();
    await shot(page, "11-narrow-overview-390-tail");
  } finally {
    await w.close();
  }
}, 180_000);

it("opens on the PDF and swaps or pairs with the two balls (reading-experience 1.9, ADR 0071)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(LAYERS_TEXT),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await storedLayers(page, { translated: true });
    // No view in the address: a paper with a PDF opens on its PDF.
    await page.goto(`${w.origin}/?literature=${id}`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await expect.poll(() => page.url()).toContain("reader=pdf");
    await expect.poll(() => ball(page, "read").textContent()).toBe("读");
    expect(await page.getByRole("tablist", { name: "阅读详略" }).count()).toBe(
      0,
    );
    await shot(page, "12-pdf-first");
    // 读: the reading copy at the full text, the depth bar under it; the ball says 看.
    await ball(page, "read").click();
    await shows(page, "full");
    await expect.poll(() => ball(page, "read").textContent()).toBe("看");
    await view(page, "全文").waitFor();
    // 译: one click swaps to the translation, a double click pairs the two.
    const mode = () =>
      page
        .locator(`${sheet} article.reading-article`)
        .getAttribute("data-text-mode");
    expect(await ball(page, "translate").textContent()).toBe("译");
    await ball(page, "translate").click();
    await expect.poll(mode).toBe("translation");
    expect(await ball(page, "translate").textContent()).toBe("原");
    await page.waitForTimeout(500);
    await ball(page, "translate").dblclick();
    await expect.poll(mode).toBe("bilingual");
    expect(await ballPair(ball(page, "translate"))).toEqual(["原", "译"]);
    await shot(page, "13-balls-bilingual");
    // One more click takes the pair back to what showed before it.
    await page.waitForTimeout(500);
    await ball(page, "translate").click();
    await expect.poll(mode).toBe("translation");
    // The depth is kept for the paper: 看, then 读 again, comes back to it.
    await view(page, "脉络").click();
    await shows(page, "outline");
    await settled(page);
    await ball(page, "read").click();
    await expect.poll(() => page.url()).toContain("reader=pdf");
    await ball(page, "read").click();
    await shows(page, "outline");
  } finally {
    await w.close();
  }
}, 180_000);

it("puts the PDF beside the reading copy with a double click on 读, each page following the other (reading-experience 1.9)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(LAYERS_TEXT),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1600, height: 900 });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await storedLayers(page, { translated: true });
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await expect.poll(() => ball(page, "read").textContent()).toBe("读");
    // What moves when the pages pair (1.9: the new page slides in).
    await page.evaluate(() => {
      const moved: string[] = [];
      (window as unknown as { moved: string[] }).moved = moved;
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (...args) {
        moved.push((this as Element).className);
        return animate.apply(this, args);
      };
    });
    // A double click: the PDF on the left, the reading copy on the right.
    await ball(page, "read").dblclick();
    const left = page.locator(".reader-surface[data-paired] > .reader-beside");
    await left.waitFor();
    const moved = await page.evaluate(
      () => (window as unknown as { moved: string[] }).moved,
    );
    expect(moved.some((c) => c.includes("reader-beside"))).toBe(true);
    expect(
      moved.some(
        (c) => c.includes("reader-engine-body") && !c.includes("reader-beside"),
      ),
    ).toBe(true);
    await left
      .locator('.reading-pdf-page[data-rendered="true"]')
      .first()
      .waitFor();
    await shows(page, "full");
    expect(await ballPair(ball(page, "read"))).toEqual(["看", "读"]);
    const leftBox = await left.boundingBox();
    const rightBox = await page
      .locator(
        ".reader-surface[data-paired] > .reader-engine-body:not(.reader-beside)",
      )
      .boundingBox();
    expect(leftBox!.width).toBeGreaterThan(500);
    expect(rightBox!.x).toBeGreaterThan(leftBox!.x + leftBox!.width - 1);
    // The left page has its own header (1.9).
    await expect
      .poll(() => left.locator(".reader-page-header").first().textContent())
      .toMatch(/PDF · 第 \d+ \/ \d+ 页/u);
    // The depth bar stands under the reading copy.
    await view(page, "脉络").click();
    await shows(page, "outline");
    await settled(page);
    await shot(page, "14-pair-outline");
    await shot(page, "C-pair-outline");
    // On 脉络 the reading copy follows the PDF: its note nearest the page's
    // reading line comes to the reading line (1.9).
    const main = page.locator(
      ".reader-surface[data-paired] > .reader-engine-body:not(.reader-beside)",
    );
    const before = await main.evaluate((el) => el.scrollTop);
    await left.dispatchEvent("wheel");
    await left.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect
      .poll(() => main.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(before);
    await shows(page, "outline");
    await left.evaluate((el) => {
      el.scrollTop = 0;
    });
    await main.evaluate((el) => {
      el.scrollTop = 0;
    });
    // Pressing a sentence shows its place on the PDF; the reading copy stays.
    await page.locator(`${leaf} .rl-mu-s`).first().click();
    await page.locator(".reader-beside .reading-pdf-locator").waitFor();
    await shows(page, "outline");
    // 译 beside the PDF (ADR 0072): both pages in translation; 原/译 keeps
    // the original on the left and the translation on the right.
    const text = () =>
      page
        .locator(`${sheet} article.reading-article`)
        .getAttribute("data-text-mode");
    const twin = left.locator(".ft-twin[data-state='ready']");
    await page.waitForTimeout(500);
    await ball(page, "translate").click();
    await expect.poll(text).toBe("translation");
    await twin.first().waitFor();
    await shot(page, "15-pair-translation");
    await page.waitForTimeout(500);
    const row = page.locator('.reader-ball-row[data-ball="translate"]');
    await row.hover();
    await row.locator(".reader-ball-pair").click();
    await expect
      .poll(() => ballPair(ball(page, "translate")))
      .toEqual(["原", "译"]);
    await expect.poll(() => twin.count()).toBe(0);
    expect(await text()).toBe("translation");
    await shot(page, "16-pair-original-left-translation-right");
    await row.locator(".reader-ball-pair").click();
    await expect.poll(() => ballPair(ball(page, "translate"))).toBe(null);
    expect(await ball(page, "translate").getAttribute("data-paired")).toBe(
      null,
    );
    if ((await ball(page, "translate").textContent()) === "原") {
      await page.waitForTimeout(500);
      await ball(page, "translate").click();
    }
    await expect.poll(text).toBe("original");
    // The handle moves the edge, within 30 % to 70 %.
    const handle = page.locator(".reader-pair-handle");
    await handle.focus();
    for (let i = 0; i < 20; i++) await page.keyboard.press("ArrowRight");
    expect(await handle.getAttribute("aria-valuenow")).toBe("70");
    await handle.dblclick();
    expect(await handle.getAttribute("aria-valuenow")).toBe("50");
    // The pair is kept for the paper.
    await page.reload();
    await left.waitFor();
    // One more click takes the pair back to what showed before it: the PDF.
    await page.waitForTimeout(500);
    await ball(page, "read").click();
    await expect.poll(() => page.url()).toContain("reader=pdf");
    await expect.poll(() => left.count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180_000);

it("reads layers published after the paper was first opened in the session (reading-experience 3.9)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(LAYERS_TEXT),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    // Opened while the paper is being parsed: the text is there, its layers
    // come a step later on the same version (technical 04 §9.3).
    const fake = await storedLayers(page, { state: "none", translated: false });
    await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await page.locator(`${sheet} article`).waitFor();
    expect(await page.getByRole("tablist", { name: "阅读详略" }).count()).toBe(
      0,
    );
    fake.state = "complete";
    // Back to the paper in the same session: the notes are there and the
    // depth bar and 导图 work, not only shown.
    await readerToLibrary(page);
    await reopenPaper(page, "Synthetic literature workbench");
    await expect
      .poll(() => page.locator(`${sheet} .rl-side .rl-pi`).count(), {
        timeout: 20_000,
      })
      .toBe(LAYERS_POINTS.length);
    await view(page, "概览").click();
    await shows(page, "overview");
    await settled(page);
    await mapButton(page).click();
    await shows(page, "map");
  } finally {
    await w.close();
  }
}, 180_000);

it("reads the full text when the layers' read is refused (reading-experience 3.9)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(LAYERS_TEXT),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    // `describe` says the layers are complete, but their read answers 409.
    await storedLayers(page, { translated: false });
    let refused = 0;
    await page.route(
      (url) => url.pathname === "/api/v1/query/document-layers",
      async (route) => {
        refused += 1;
        await route.fulfill({
          status: 409,
          json: {
            error: {
              code: "layers-unavailable",
              details: { state: "none", reason: null },
            },
          },
        });
      },
    );
    await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await page
      .getByText("未读取到概览与脉络，已按全文显示。", { exact: true })
      .waitFor();
    expect(refused).toBeGreaterThan(0);
    // The original text is all there, with no notes and no depth bar.
    const article = page.locator(`${sheet} article`);
    for (const paragraph of LAYERS_PARAGRAPHS)
      await expect
        .poll(() => article.textContent())
        .toContain(paragraph.slice(0, 60));
    expect(await page.locator(`${sheet} .rl-pi`).count()).toBe(0);
    expect(await page.getByRole("tablist", { name: "阅读详略" }).count()).toBe(
      0,
    );
  } finally {
    await w.close();
  }
}, 180_000);
