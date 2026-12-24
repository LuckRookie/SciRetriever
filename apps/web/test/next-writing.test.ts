import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parseLiterature } from "@sciretriever/contracts";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";
import { nextWorkspace } from "./next-workspace-fixture.js";
import {
  editor,
  endOf,
  manuscriptPath,
  saved,
  withWriting,
} from "./writing-page-fixture.js";

// Page specs “写作”, over the writing service in memory.
let w: Awaited<ReturnType<typeof nextWorkspace>>;
let pdf: Buffer;
beforeAll(async () => {
  pdf = await readFile("tests/fixtures/writing/sample.pdf");
  w = await nextWorkspace();
  const id = "00000000-0000-0000-0000-000000920001";
  await w.env.app.database.putLiterature(
    parseLiterature({
      ...FIXTURE_LITERATURE,
      literature_id: id,
      meta_literature_id: "00000000-0000-0000-0000-000000820001",
      metadata: {
        ...FIXTURE_LITERATURE.metadata,
        title: "Magnetic edge states of ribbons",
        venue: "Nature",
        publication_year: 2018,
        authors: [
          {
            kind: "person",
            display_name: "Michael Slota",
            given_name: "Michael",
            family_name: "Slota",
            orcid: null,
            affiliations: [],
          },
        ],
        identifiers: [{ namespace: "doi", value: "10.5555/slota" }],
      },
    }),
  );
  await w.env.app.database.collectLiteratures([id]);
}, 120_000);
afterAll(async () => {
  await w?.close();
});

it("lists, creates, imports, deletes and restores manuscripts", () =>
  withWriting(w, async ({ page, service }) => {
    await page.goto(`${w.origin}/?view=write`);
    await page.getByText("还没有稿件。").waitFor();
    await page.getByRole("button", { name: "新建稿件" }).first().click();
    // An empty page at once, with the cursor in it.
    await editor(page).waitFor();
    await page.locator(".cm-editor.cm-focused").waitFor();
    await page.keyboard.type("Ribbons 纳米带");
    await expect
      .poll(() =>
        [...service.manuscripts.values()].map((one) =>
          service.text(one, "main.tex").toString(),
        ),
      )
      .toEqual([
        "\\documentclass{article}\n\n\\begin{document}\nRibbons 纳米带\n\\end{document}\n",
      ]);

    await page
      .getByRole("button", { name: "写作", exact: true })
      .first()
      .click();
    await page.getByLabel("选择 Overleaf 项目的 zip").setInputFiles({
      name: "Edges.zip",
      mimeType: "application/zip",
      buffer: Buffer.from("PK"),
    });
    const skipped = page.getByRole("dialog", { name: "有 2 个文件没有导入" });
    await skipped.getByText("main.aux").waitFor();
    await skipped.getByRole("button", { name: "知道了" }).click();
    await editor(page).waitFor();
    expect(await page.locator("[data-paper-tab]").count()).toBe(2);

    await page
      .getByRole("button", { name: "写作", exact: true })
      .first()
      .click();
    const rows = page.getByRole("table", { name: "稿件" }).getByRole("row");
    await expect.poll(() => rows.count()).toBe(3);
    await page.getByRole("button", { name: "未命名稿件的操作" }).click();
    await page.getByRole("menuitem", { name: "删除" }).click();
    await expect.poll(() => rows.count()).toBe(2);
    // Its tab goes with it.
    expect(await page.locator("[data-paper-tab]").count()).toBe(1);
    await page.getByRole("button", { name: "撤销" }).click();
    await expect.poll(() => rows.count()).toBe(3);
    expect([...service.manuscripts.values()].map((one) => one.deleted)).toEqual(
      [null, null],
    );
  }));

it("says which files can be made here", () =>
  withWriting(w, async ({ page, service }) => {
    const item = service.add("Files", { "main.tex": "Words.\n" });
    await page.goto(manuscriptPath(w, item.id));
    await page.getByRole("button", { name: "新建或上传文件" }).click();
    await page.getByRole("menuitem", { name: "新建文本文件…" }).click();
    await page.getByRole("textbox", { name: "文件名" }).fill("latex.cfg");
    await page.keyboard.press("Enter");
    await page
      .getByRole("dialog")
      .getByText("这里只能新建 .tex、.bib")
      .waitFor();
  }));

it("has no 写作 where the service does not write", async () => {
  expect(
    await w.page.getByRole("button", { name: "写作", exact: true }).count(),
  ).toBe(0);
  await w.page.goto(`${w.origin}/?view=write`);
  await w.page.getByText("当前入口不提供这项操作").waitFor();
});

it("cites from the library into the text and the .bib, and leaves the text alone when it fails", () =>
  withWriting(w, async ({ page, service }) => {
    const item = await service.sample();
    await page.goto(manuscriptPath(w, item.id));
    await endOf(page, "These two effects");
    await page.keyboard.type(" Seen~\\cite{edge");
    const list = page.getByRole("listbox", { name: "引用的文献" });
    const paper = list.getByRole("option", { name: /Magnetic edge states/u });
    await paper.waitFor();
    // What the manuscript has comes first, and is the one chosen.
    const first = list.getByRole("option").first();
    expect(await first.textContent()).toContain("Feldner2011");
    expect(await first.getAttribute("aria-selected")).toBe("true");
    await page.keyboard.press("ArrowDown");
    expect(await paper.getAttribute("aria-selected")).toBe("true");

    service.refuseCite = "writing-citation-invalid";
    await page.keyboard.press("Enter");
    await page
      .getByRole("alert")
      .filter({ hasText: "这篇文献的书目不完整" })
      .waitFor();
    expect(service.text(item, "main.tex").toString()).toContain(
      "Seen~\\cite{edge}",
    );

    service.refuseCite = null;
    await page.keyboard.press("Enter");
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toContain("Seen~\\cite{Slota2018}");
    expect(service.text(item, "refs.bib").toString()).toContain("{Slota2018,");
    await expect.poll(() => list.count()).toBe(0);
  }));

it("writes an error under its line and goes to it, from another file too", () =>
  withWriting(w, async ({ page, service }) => {
    const item = await service.sample();
    service.compiled(item, { pdf, pages: 1 }, "2026-12-24T06:26:00Z");
    await page.goto(manuscriptPath(w, item.id));
    await editor(page).waitFor();
    await page.getByRole("button", { name: "refs.bib", exact: true }).click();
    await page.locator(".cm-line", { hasText: "@article{Son2006" }).waitFor();
    service.compiled(item, {
      problems: [
        {
          severity: "error",
          file: "main.tex",
          line: 26,
          message: "少了一个右花括号 }。",
          original: "! Missing } inserted.",
        },
      ],
    });
    await page.getByText(/下面是 .+ 编译的/u).waitFor();
    await page.getByRole("button", { name: /第 26 行 ?有错/u }).click();
    const note = page.locator(".tex-problem");
    await note.getByText("! Missing } inserted.").waitFor();
    const line = (await page
      .locator(".cm-line", { hasText: "E_g(w)" })
      .boundingBox())!;
    expect(
      Math.abs((await note.boundingBox())!.y - (line.y + line.height)),
    ).toBeLessThan(3);
    // It moves with its line, and goes when a compile finds nothing wrong.
    // What is typed on that line stays on it: the next one is not drawn up.
    const text = service.text(item, "main.tex"),
      before = text.toString();
    await page.keyboard.press("Home");
    await page.keyboard.type("% note\nx");
    await expect
      .poll(() => text.toString())
      .toBe(before.replace("E_g(w)=", "% note\nxE_g(w)="));
    expect((await note.boundingBox())!.y).toBeGreaterThan(line.y + line.height);
    service.compiled(item, { pdf, pages: 1 });
    await expect.poll(() => note.count()).toBe(0);
  }));

it("keeps the PDF's place through a new version, and goes between it and the source", () =>
  withWriting(w, async ({ page, service }) => {
    const item = await service.sample();
    service.compiled(item, { pdf, pages: 1 });
    // Short enough for the page to scroll in it.
    await page.setViewportSize({ width: 1440, height: 700 });
    await page.goto(manuscriptPath(w, item.id));
    const picture = page.locator(
      ".reader-view:not([hidden]) .reading-pdf-page[data-picture]",
    );
    await picture.waitFor();
    const scroll = page.locator(".writing-output .reading-scroll");
    await scroll.evaluate((body) => body.scrollTo(0, 130));
    await page.waitForTimeout(300);
    // Every frame while the next version comes in has a drawn page.
    await page.evaluate(() => {
      const seen = { blank: 0, at: new Set<number>(), done: false };
      Object.assign(window, { seen });
      const look = () => {
        const body = document.querySelector(".writing-output .reading-scroll")!;
        if (
          !body.querySelector(
            ".reader-view:not([hidden]) .reading-pdf-page[data-picture]",
          )
        )
          seen.blank++;
        seen.at.add(Math.round(body.scrollTop));
        if (!seen.done) requestAnimationFrame(look);
      };
      look();
    });
    const old = await page
      .locator(".reader-view:not([hidden])")
      .elementHandle();
    service.compiled(item, { pdf, pages: 1 });
    await expect
      .poll(() => old!.evaluate((view) => view.isConnected))
      .toBe(false);
    const seen = await page.evaluate(() => {
      const { seen } = window as unknown as {
        seen: { blank: number; at: Set<number>; done: boolean };
      };
      seen.done = true;
      return { blank: seen.blank, at: [...seen.at] };
    });
    expect(seen).toEqual({ blank: 0, at: [130] });
    // The notes come over it and go: neither read nor drawn again.
    const reads = () =>
      service.requests.filter((one) => one.includes("/pdf/")).length;
    const before = reads();
    await page.getByRole("tab", { name: "批注" }).click();
    await page.getByText("还没有批注。选中一段字就能写。").waitFor();
    await page.getByRole("tab", { name: "成稿" }).click();
    await picture.waitFor();
    expect(await scroll.evaluate((body) => body.scrollTop)).toBe(130);
    expect(reads()).toBe(before);

    // A point of the PDF → its line, and back to a lit place.
    service.source = { file_id: service.fileId(item, "main.tex"), line: 19 };
    await picture.dblclick({ position: { x: 120, y: 330 } });
    await page
      .locator(".cm-activeLine", { hasText: "We describe the" })
      .waitFor();
    const asked = service.requests.find((one) => one.includes("/source?"))!;
    expect(asked).toMatch(/page=1&x=\d+\.\d\d&y=\d+\.\d\d$/u);
    service.place = [{ page: 1, x: 80, y: 300, width: 200, height: 12 }];
    await page.keyboard.press("Control+Enter");
    await page.locator(".writing-pdf-light").waitFor();
  }));

it("keeps the cursor and the undo steps of each tab", () =>
  withWriting(w, async ({ page, service }) => {
    const one = service.add("One", { "main.tex": "aaa\nbbb\nccc\n" }),
      two = service.add("Two", { "main.tex": "ddd\n" });
    await page.goto(manuscriptPath(w, two.id));
    await editor(page).waitFor();
    await page.goto(manuscriptPath(w, one.id));
    await endOf(page, "bbb");
    await page.keyboard.type("-x");
    await page.locator("[data-paper-tab]", { hasText: "Two" }).click();
    await page.locator(".cm-line", { hasText: "ddd" }).waitFor();
    await page.locator("[data-paper-tab]", { hasText: "One" }).click();
    await page.locator(".cm-activeLine", { hasText: "bbb-x" }).waitFor();
    await editor(page).focus();
    await page.keyboard.type("y");
    await expect
      .poll(() => service.text(one, "main.tex").toString())
      .toBe("aaa\nbbb-xy\nccc\n");
    await page.keyboard.press("Control+z");
    await page.keyboard.press("Control+z");
    await expect
      .poll(() => service.text(one, "main.tex").toString())
      .toBe("aaa\nbbb\nccc\n");
  }));

it("types without a wait in a file of ten thousand lines", () =>
  withWriting(w, async ({ page, service }) => {
    const text = `\\begin{document}\n${Array.from({ length: 2500 }, (_, i) => `\\section{Part ${i}}\nThe gap of a ribbon of width $w_{${i}}$ is $\\frac{a}{w}$, as \\cite{Son2006} shows for every edge.\n\n% note ${i}\n`).join("")}\\end{document}\n`;
    const item = service.add("Long", { "main.tex": text });
    await page.goto(manuscriptPath(w, item.id));
    await editor(page).waitFor();
    await editor(page).focus();
    await page.keyboard.press("Control+End");
    await page.keyboard.press("ArrowUp");
    await page.waitForTimeout(1500);
    const took = await page.evaluate(async () => {
      const content = document
        .querySelector(".writing-editor")!
        .shadowRoot!.querySelector<HTMLElement>(".cm-content")!;
      content.focus();
      const times: number[] = [];
      for (let i = 0; i < 60; i++) {
        const start = performance.now();
        document.execCommand("insertText", false, i % 6 ? "e" : " ");
        await new Promise((resolve) => requestAnimationFrame(resolve));
        times.push(performance.now() - start);
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      return times.sort((a, b) => a - b);
    });
    const median = took[30]!,
      slowest = took.at(-1)!;
    console.log(
      `typing in 10,000 lines: median ${median.toFixed(1)} ms, slowest ${slowest.toFixed(1)} ms`,
    );
    // A key and its frame; a busy machine is given room.
    expect(median).toBeLessThan(50);
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
  }));
