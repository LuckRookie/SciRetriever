import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { workbenchPdf } from "../../server/src/workbench/synthetic-fixture.js";
import { libraryStatus, nextWorkspace } from "./next-workspace-fixture.js";

/**
 * Page specs “把文件拖进文献库导入”: files dropped on the library list (not
 * on a row) go in by the same intake as 找文献 → 文件 — a file batch, its
 * files sent, the papers recognized — and a card at the bottom right says
 * what was found, with 确认入库 and 打开批次. In a folder the confirmed
 * papers go into it. A drop on a row stays that row's supplement PDF.
 */
const SHOTS = process.env.SCIRETRIEVER_LIBRARY_DROP_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};
/** Drags `files` over `target` and, unless `hold`, drops them there. */
async function dropFiles(
  target: Locator,
  files: { name: string; bytes: number[] }[],
  hold = false,
) {
  await target.evaluate(
    (element, { files, hold }) => {
      const transfer = new DataTransfer();
      for (const f of files)
        transfer.items.add(
          new File([new Uint8Array(f.bytes)], f.name, {
            type: "application/pdf",
          }),
        );
      const at = { bubbles: true, cancelable: true, dataTransfer: transfer };
      element.dispatchEvent(new DragEvent("dragenter", at));
      element.dispatchEvent(new DragEvent("dragover", at));
      if (!hold) element.dispatchEvent(new DragEvent("drop", at));
    },
    { files, hold },
  );
}
/** A one-page PDF of its own title and DOI (the fixture's has the library's title). */
function paperPdf(title: string, doi: string): number[] {
  const esc = (v: string) =>
    v.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
  const content = `BT /F1 14 Tf 40 740 Td (${esc(title)}) Tj 0 -24 Td (DOI: ${esc(doi)}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [i, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body));
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .map((o) => `${String(o).padStart(10, "0")} 00000 n `)
    .join(
      "\n",
    )}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return [...Buffer.from(body)];
}
const pdf = (doi: string) => [...workbenchPdf(doi)];

it("imports PDFs dropped on the library list through a file batch, into the folder shown, and leaves a drop on a row to its supplement PDF", async () => {
  // No metadata sources: the files are recognized from themselves at once.
  const w = await nextWorkspace({
    core: { metadata: { lookup_ports: [], topic_search_ports: [] } },
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    await libraryStatus(page, "全部");
    // The list area reaches the page's foot: dropped below the last row.
    const list = page.locator(".library-results-region");
    await expect
      .poll(() => page.locator(".paper-row").count())
      .toBeGreaterThan(1);
    const before = await page
      .locator(".library-scroll")
      .getAttribute("data-total");

    // 1. Two PDFs held over the list: the layer says what a release does.
    const two = [
      {
        name: "drop-a.pdf",
        bytes: paperPdf("Triazole salts dropped first", "10.5555/drop-a"),
      },
      {
        name: "drop-b.pdf",
        bytes: paperPdf("Tetrazole salts dropped second", "10.5555/drop-b"),
      },
    ];
    await dropFiles(list, two, true);
    const layer = page.locator(".library-drop-layer");
    await expect.poll(() => layer.textContent()).toBe("松开即导入 2 个文件");
    await shot(page, "library-drop-layer");
    await page.keyboard.press("Escape");
    await layer.waitFor({ state: "detached" });
    // …released: a batch, the card follows it.
    await dropFiles(list, two);
    const card = page.getByRole("status", { name: "拖入导入" });
    await expect
      .poll(() => card.locator(".library-drop-line").textContent(), {
        timeout: 30_000,
      })
      .toMatch(/^认出 2 篇，其中 0 篇已在文献库；0 篇需要你决定$/u);
    await card.getByRole("button", { name: "打开批次", exact: true }).waitFor();
    await shot(page, "library-drop-card");
    await card.getByRole("button", { name: "确认入库", exact: true }).click();
    await expect
      .poll(() => card.locator(".library-drop-line").textContent(), {
        timeout: 30_000,
      })
      .toBe("已入库 2 篇");
    await expect
      .poll(() => page.locator(".library-scroll").getAttribute("data-total"))
      .toBe(String(Number(before) + 2));
    // Still in the library.
    expect(new URL(page.url()).searchParams.get("session")).toBeNull();
    await card.getByRole("button", { name: "关闭", exact: true }).click();

    // 2. In a folder: the confirmed paper goes into it too.
    const folders = page.getByRole("group", {
      name: "文献文件夹",
      exact: true,
    });
    await folders.getByRole("button", { name: "新建文件夹" }).click();
    const create = page.getByRole("dialog", {
      name: "新建文件夹",
      exact: true,
    });
    await create
      .getByRole("textbox", { name: "文件夹名称", exact: true })
      .fill("拖入");
    await create.getByRole("button", { name: "创建", exact: true }).click();
    await create.waitFor({ state: "detached" });
    await folders.getByRole("button", { name: /^拖入/ }).click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("query") ?? "")
      .toContain("folder");
    const one = [
      {
        name: "drop-c.pdf",
        bytes: paperPdf("Furazan salts dropped in a folder", "10.5555/drop-c"),
      },
    ];
    await dropFiles(list, one, true);
    await expect.poll(() => layer.textContent()).toBe("松开即导入到「拖入」");
    await dropFiles(list, one);
    await expect
      .poll(() => card.locator(".library-drop-line").textContent(), {
        timeout: 30_000,
      })
      .toMatch(/^认出 1 篇/u);
    await card.getByRole("button", { name: "确认入库", exact: true }).click();
    await expect
      .poll(() => card.locator(".library-drop-line").textContent(), {
        timeout: 30_000,
      })
      .toBe("已入库 1 篇，放进了「拖入」");
    await expect
      .poll(() => page.locator(".paper-row").count(), { timeout: 15_000 })
      .toBe(1);
    await shot(page, "library-drop-folder");
    await card.getByRole("button", { name: "关闭", exact: true }).click();

    // 3. A drop on a row is that paper's supplement PDF, as before: no batch.
    await page.goto(`${w.origin}/`);
    await libraryStatus(page, "全部");
    const row = page.getByRole("article", {
      name: "Unparsed source",
      exact: true,
    });
    await row.waitFor();
    await dropFiles(row, [{ name: "fixture.pdf", bytes: pdf("10.1234/row") }]);
    await page.getByRole("dialog", { name: "补充 PDF", exact: true }).waitFor();
    expect(await card.count()).toBe(0);
    expect(await layer.count()).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 240_000);
