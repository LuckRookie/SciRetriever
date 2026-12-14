import { expect, it } from "vitest";
import { parseLiterature } from "@sciretriever/contracts";
import {
  nextWorkspace,
  searchLibrary,
  selectAllLoaded,
  showAllLibraryStatuses,
} from "./next-workspace-fixture.js";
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
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);
