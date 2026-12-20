import { expect, it } from "vitest";
import type { Page } from "playwright";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { readerPanel } from "./reader-controls.js";
import { captureLightDark } from "./next-feature-capture-fixture.js";

/**
 * People's tags (ADR 0086 §3, page specs “标签格”“词表”): added and removed
 * in a library row's tag cell or the paper's 编辑标签 with no evidence or
 * reason, a new name becoming a tag not in the vocabulary; the vocabulary
 * page lists those in the same table, filtered apart, to be taken in or
 * merged into a vocabulary tag. The service is the real one.
 */
const DISPLAY_KEY = "sciretriever:react:sciretriever:library:display:v1";
const COLUMNS_KEY = "sciretriever:react:sciretriever:library:columns:v1";

/** The tags' editor of one row, opened from its tag cell. */
async function openCell(page: Page, id: string) {
  const row = page.locator(`.paper-row[data-literature-id="${id}"]`);
  await row.hover();
  await row.getByRole("button", { name: "编辑标签", exact: true }).click();
  return page.getByRole("dialog", { name: "编辑标签", exact: true });
}

it("adds and removes a paper's tags in the table's tag cell, and the vocabulary filters, takes in and merges the new ones", async () => {
  const w = await nextWorkspace({ ready: ".library-page" });
  try {
    const page = w.page;
    const tags = w.env.app.tags;
    const id = w.env.parseRequest.literature_id;
    const before = (await tags.assignment(id))!.items;
    const model = before.find((i) => i.origin !== "manual")!;
    const modelName = (await tags.get(model.tag_id))!.tag.name_en;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(
      ([display, columns]) => {
        localStorage.setItem(display!, "table");
        localStorage.setItem(
          columns!,
          JSON.stringify({
            columns: ["author", "year", "tags", "added", "material"],
            widths: {},
          }),
        );
      },
      [DISPLAY_KEY, COLUMNS_KEY],
    );
    await page.reload();
    let editor = await openCell(page, id);
    const chips = editor.getByRole("list", { name: "本文献的标签" });
    // The model's tag carries how many passages it cites; no “人工/模型”.
    const cited = model.evidence.reduce((n, e) => n + e.segment_ids.length, 0);
    await expect
      .poll(() =>
        chips
          .getByRole("listitem")
          .filter({ hasText: modelName })
          .locator(".tag-chip-evidence")
          .textContent(),
      )
      .toBe(String(cited));
    expect(await editor.getByText(/人工|模型/u).count()).toBe(0);

    // A new name, typed and Enter: a person's tag, no evidence, no reason.
    const field = editor.getByRole("textbox", { name: "添加标签" });
    await field.fill("Hand picked");
    await editor.getByRole("button", { name: "添加“Hand picked”" }).waitFor();
    await field.press("Enter");
    await chips.getByText("Hand picked", { exact: true }).waitFor();
    const added = (await tags.assignment(id))!.items.find(
      (i) => !before.some((b) => b.tag_id === i.tag_id),
    )!;
    expect(added).toMatchObject({
      origin: "manual",
      evidence: [],
      reason: "",
      locked: true,
    });
    // The model's tag kept its origin and evidence (no whole-list rewrite).
    expect(
      (await tags.assignment(id))!.items.find((i) => i.tag_id === model.tag_id),
    ).toMatchObject({ origin: model.origin, evidence: model.evidence });
    const free = (await tags.get(added.tag_id))!.tag;
    expect(free.controlled).toBe(false);
    // A second one by picking the suggestion of an existing tag.
    await tags.change({
      mutation: {
        op: "create",
        tag: {
          name_zh: "",
          name_en: "Vocabulary target",
          aliases: [],
          definition: { includes: "Vocabulary target", excludes: "" },
          parent_id: null,
          category: null,
          kind: "topic",
        },
      },
      expected_version: (await tags.state()).version,
      reason: "synthetic vocabulary",
    });
    await field.fill("Vocabulary tar");
    await editor
      .getByRole("button", { name: "Vocabulary target", exact: true })
      .click();
    await chips.getByText("Vocabulary target", { exact: true }).waitFor();
    await captureLightDark(page, "fe-d-library-tag-cell-1440");

    // ✕ removes one at once, and keeps it from coming back.
    await chips
      .getByRole("button", { name: "移除标签“Vocabulary target”" })
      .click();
    await expect
      .poll(() => chips.getByText("Vocabulary target").count())
      .toBe(0);
    const after = (await tags.assignment(id))!;
    expect(after.items.map((i) => i.tag_id)).toContain(added.tag_id);
    await field.press("Escape");
    await expect.poll(() => editor.count()).toBe(0);
    // The cell itself now names the new tag.
    await page
      .locator(`.paper-row[data-literature-id="${id}"] .tags-cell-text`)
      .filter({ hasText: "Hand picked" })
      .waitFor();

    // 词表: one table; the filter shows only the tags not in it.
    await page.goto(`${w.origin}/?view=tags`);
    const table = page.locator(".vocabulary-table");
    await table.getByRole("button", { name: modelName, exact: true }).waitFor();
    await page
      .getByRole("group", { name: "标签范围" })
      .getByRole("button", { name: "未收入词表的标签", exact: true })
      .click();
    await expect
      .poll(() => table.getByRole("button", { name: modelName }).count())
      .toBe(0);
    await table.getByText("未收入词表的标签", { exact: true }).waitFor();
    await table
      .getByRole("button", { name: "Hand picked", exact: true })
      .click();
    const card = page.getByRole("region", { name: "标签详情" });
    await card.getByText("1 篇使用").waitFor();
    await captureLightDark(page, "fe-d-vocabulary-free-1440");
    // 收入词表: a definition, and it is a vocabulary tag.
    await card.getByRole("button", { name: "收入词表", exact: true }).click();
    await card
      .getByRole("textbox", { name: "定义（必填）" })
      .fill("Picked by hand");
    // The parents are the vocabulary's own, though the list shows none of them.
    await card
      .getByRole("button", { name: /上级标签/u })
      .and(page.locator('[aria-haspopup="listbox"]'))
      .click();
    await page
      .getByRole("option", { name: "Vocabulary target", exact: true })
      .click();
    await card
      .getByRole("button", { name: "收入词表", exact: true })
      .last()
      .click();
    await expect
      .poll(async () => (await tags.get(added.tag_id))!.tag.controlled)
      .toBe(true);
    const target = (await tags.list({ query: "Vocabulary target" })).items[0]!;
    expect((await tags.get(added.tag_id))!.tag.parent_id).toBe(target.tag_id);

    // Another person's tag merged into a vocabulary tag.
    editor = await (async () => {
      await page.goto(`${w.origin}/`);
      return openCell(page, id);
    })();
    await editor.getByRole("textbox", { name: "添加标签" }).fill("Stray");
    await editor.getByRole("textbox", { name: "添加标签" }).press("Enter");
    await editor.getByText("Stray", { exact: true }).waitFor();
    const stray = (await tags.list({ query: "Stray" })).items[0]!;
    await page.goto(`${w.origin}/?view=tags`);
    await page
      .getByRole("group", { name: "标签范围" })
      .getByRole("button", { name: "未收入词表的标签", exact: true })
      .click();
    await table.getByRole("button", { name: "Stray", exact: true }).click();
    await card
      .getByRole("button", { name: "并入词表标签", exact: true })
      .click();
    await card.getByRole("combobox", { name: "词表标签" }).fill("Vocabulary");
    await page
      .getByRole("option", { name: "Vocabulary target", exact: true })
      .click();
    await card.getByRole("button", { name: "并入", exact: true }).click();
    await expect
      .poll(async () => (await tags.get(stray.tag_id))!.tag.status)
      .toBe("merged");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("adds a person's tag to a paper without full text, and shows what the model's tags cite", async () => {
  const w = await nextWorkspace({ ready: ".library-page" });
  try {
    const page = w.page;
    const tags = w.env.app.tags;
    await page.setViewportSize({ width: 1440, height: 900 });
    // No full text, nothing proofread: a person tags it all the same.
    await page.goto(`${w.origin}/?literature=${missingId}&reader=pdf`);
    await readerPanel(page);
    await page.getByRole("button", { name: "编辑标签", exact: true }).click();
    const editor = page.getByRole("region", { name: "文献标签编辑" });
    await editor.getByText("尚无标签。").waitFor();
    const field = editor.getByRole("textbox", { name: "添加标签" });
    await field.fill("Unread topic");
    await field.press("Enter");
    await editor.getByText("Unread topic", { exact: true }).waitFor();
    expect((await tags.assignment(missingId))!.items).toMatchObject([
      { origin: "manual", evidence: [], reason: "", rank: 1 },
    ]);
    await editor.getByRole("button", { name: "移除", exact: true }).click();
    await editor.getByText("尚无标签。").waitFor();
    expect((await tags.assignment(missingId))?.items ?? []).toEqual([]);

    // The parsed paper: the model's tag opens the passages it cites.
    const id = w.env.parseRequest.literature_id;
    await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await readerPanel(page);
    await page.getByRole("button", { name: "编辑标签", exact: true }).click();
    await editor
      .getByRole("button", { name: "查看依据", exact: true })
      .first()
      .click();
    await editor
      .locator(".tag-assignment-evidence blockquote")
      .first()
      .waitFor();
    await field.fill("Second look");
    await field.press("Enter");
    await editor.getByText("Second look", { exact: true }).waitFor();
    await captureLightDark(page, "fe-d-paper-tags-1440");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);
