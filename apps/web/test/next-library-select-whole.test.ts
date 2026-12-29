import { expect, it } from "vitest";
import { parseLiterature } from "@sciretriever/contracts";
import {
  nextWorkspace,
  searchLibrary,
  selectAllLoaded,
  showAllLibraryStatuses,
} from "./next-workspace-fixture.js";
import { captureLightDark } from "./next-feature-capture-fixture.js";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";

const id = (n: number) =>
  `00000000-0000-0000-0052-${String(n).padStart(12, "0")}`;

it("counts 获取 PDF by how it is submitted: the filter's preview for the whole scope, every paper named otherwise (page specs “连续选择与选择栏”)", async () => {
  // 52 papers with only a bibliography, two of them already tried without a
  // PDF found: one page more than the list loads at once.
  const w = await nextWorkspace({
    setup: async (env) => {
      for (let n = 0; n < 52; n++)
        await env.app.database.putLiterature(
          parseLiterature({
            ...FIXTURE_LITERATURE,
            literature_id: id(n),
            meta_literature_id: id(100 + n),
            metadata: {
              ...FIXTURE_LITERATURE.metadata,
              title: `Sweep paper ${String(n).padStart(2, "0")}`,
              identifiers: [],
            },
          }),
        );
      await env.app.database.collectLiteratures(
        Array.from({ length: 52 }, (_, n) => id(n)),
      );
      for (const n of [3, 40])
        await env.app.database.setAutomaticPdfExhaustion(id(n));
    },
  });
  try {
    const page = w.page;
    await showAllLibraryStatuses(page);
    await searchLibrary(page, "Sweep");
    await page
      .locator(".paper-row", { hasText: "Sweep paper" })
      .first()
      .waitFor();
    await selectAllLoaded(page);
    await page.getByRole("button", { name: /^选择全部 52 篇/u }).click();
    const bar = page.getByRole("region", { name: "文献选择" });
    await expect.poll(() => bar.textContent()).toContain("已选 52 篇");
    // The whole filter goes as a query, which skips the two without a PDF
    // found: the number is the preview's, not the 52 without a PDF.
    expect(await bar.textContent()).toContain("只有书目 52");
    const acquire = bar.getByRole("button", { name: /^获取 PDF/u });
    await expect.poll(() => acquire.textContent()).toBe("获取 PDF 50");
    await acquire.click();
    const dialog = page.getByRole("dialog", { name: "获取 PDF", exact: true });
    await expect
      .poll(() => dialog.textContent())
      .toContain("2 篇已标记没找到 PDF");
    await page.keyboard.press("Escape");
    await expect.poll(() => dialog.count()).toBe(0);
    // One paper fewer: the rest are named, and named papers are all fetched.
    const first = page.locator(".paper-row").first().getByRole("checkbox");
    await first.focus();
    await first.press("Space");
    await expect.poll(() => bar.textContent()).toContain("已选 51 篇");
    await expect.poll(() => acquire.textContent()).toBe("获取 PDF 51");
    // Named papers: the task's scope counts them from its fixed counts.
    await acquire.click();
    await dialog.getByRole("button", { name: "高级选项", exact: true }).click();
    await dialog
      .getByRole("checkbox", { name: "保存后立即执行", exact: true })
      .press("Space");
    await dialog
      .getByRole("button", { name: "获取 51 篇", exact: true })
      .click();
    await dialog.getByRole("button", { name: "查看任务", exact: true }).click();
    await page
      .locator(".task-head")
      .getByRole("button", { name: "更多", exact: true })
      .click();
    await page.getByRole("menuitem", { name: "范围", exact: true }).click();
    await expect
      .poll(() => page.locator(".task-scope").textContent())
      .toContain("51 篇指定文献");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("reads a preview of only the front of a large scope as a lower bound, and lets none found there still be submitted (task 166)", async () => {
  const w = await nextWorkspace({
    setup: async (env) => {
      for (let n = 0; n < 3; n++)
        await env.app.database.putLiterature(
          parseLiterature({
            ...FIXTURE_LITERATURE,
            literature_id: id(200 + n),
            meta_literature_id: id(300 + n),
            metadata: {
              ...FIXTURE_LITERATURE.metadata,
              title: `Bounded paper ${n}`,
              identifiers: [],
            },
          }),
        );
      await env.app.database.collectLiteratures([id(200), id(201), id(202)]);
    },
  });
  try {
    const page = w.page;
    // The service read only the front of the scope: none there, two skipped.
    let preview = {
      matched: 2,
      process: 0,
      skipped_has_pdf: 0,
      skipped_unavailable: 2,
      over_limit: 0,
      count_truncated: true,
    };
    await page.route(
      (url) => url.pathname.endsWith("/query/acquire-pdf-preview"),
      async (route) => {
        const response = await route.fetch();
        const value = await response.json();
        await route.fulfill({ response, json: { ...value, result: preview } });
      },
    );
    // The whole library is the scope; the preview above stands for its front.
    await showAllLibraryStatuses(page);
    await page
      .locator(".paper-row", { hasText: "Bounded paper" })
      .first()
      .waitFor();
    // The menu's items settle once the scope's counts arrive; open it again
    // if they rearranged under the pointer.
    const dialog = page.getByRole("dialog", { name: "获取 PDF", exact: true });
    await expect
      .poll(
        async () => {
          if (await dialog.isVisible()) return true;
          await page.keyboard.press("Escape");
          await page.getByRole("button", { name: /^批量操作/u }).click();
          await page
            .getByRole("menuitem", { name: "获取 PDF…", exact: true })
            .click({ timeout: 2000 })
            .catch(() => undefined);
          return dialog.isVisible();
        },
        { timeout: 20000 },
      )
      .toBe(true);
    const scope = dialog.locator(".acquire-scope");
    await expect.poll(() => scope.textContent()).toContain("提交时确定");
    expect(await scope.textContent()).toContain("至少 2 篇已标记没找到 PDF");
    expect(await dialog.getByTestId("acquire-bounded").textContent()).toContain(
      "完整范围里可能还有",
    );
    expect(await dialog.textContent()).not.toContain("无待获取");
    const bounded = dialog.getByRole("button", {
      name: "按完整范围获取",
      exact: true,
    });
    expect(await bounded.isDisabled()).toBe(false);
    await captureLightDark(page, "fe-c-acquire-bounded-none-1440");
    // Some found in the front: a lower bound, unless the cap is reached.
    preview = { ...preview, matched: 7, process: 5 };
    const cap = dialog.getByRole("textbox", { name: "本次最多" });
    await cap.fill("9");
    await expect.poll(() => scope.textContent()).toContain("至少 5 篇");
    expect(await bounded.count()).toBe(1);
    await cap.fill("5");
    await dialog
      .getByRole("button", { name: "获取 5 篇", exact: true })
      .waitFor();
    expect(await scope.textContent()).not.toContain("至少 5 篇");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);
