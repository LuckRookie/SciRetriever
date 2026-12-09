import { expect, it } from "vitest";
import type { Page, Request } from "playwright";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { workbenchPdf } from "../../server/src/workbench/synthetic-fixture.js";

/**
 * On the reader page “进行中” stays folded to its chip (page specs “进行中”,
 * Owner 2026-12-07): the chip says “已完成 1” once the upload has ended,
 * and pressed it shows the result.
 */
async function readerResult(page: Page, timeout?: number) {
  const chip = page.locator(".reader-progress-slot .progress-chip");
  await chip.getByText("已完成 1").waitFor(timeout ? { timeout } : {});
  await chip.click();
}
/** PDF uploads the page sent: the intake supplement route, or the old one. */
function uploads(page: Page) {
  const sent: { path: string; name: string | null }[] = [];
  page.on("request", (request: Request) => {
    const path = new URL(request.url()).pathname;
    if (
      path === "/api/v1/maintenance/ingest-pdf" ||
      /^\/api\/v1\/intake\/literatures\/[^/]+\/pdf$/u.test(path)
    ) {
      const name = request.headers()["x-sciretriever-file-name"];
      sent.push({ path, name: name ? decodeURIComponent(name) : null });
    }
  });
  return sent;
}
/**
 * Over the 16 MiB the page used to refuse: a valid PDF with a long comment
 * after its header, its cross-reference moved to match. (Padding after
 * %%EOF hides `startxref` from MuPDF, which then repairs the file, and a
 * repaired file is refused like an interrupted download.)
 */
const large = () => {
  const base = Buffer.from(workbenchPdf("10.5555/upload-large")).toString(
      "latin1",
    ),
    header = "%PDF-1.4\n",
    pad = `%${"x".repeat(17 * 1024 * 1024)}\n`;
  if (!base.startsWith(header)) throw new Error("unexpected fixture header");
  const rest = base
    .slice(header.length)
    .replace(
      /^(\d{10}) 00000 n /gmu,
      (_, at: string) =>
        `${String(Number(at) + pad.length).padStart(10, "0")} 00000 n `,
    )
    .replace(
      /startxref\n(\d+)/u,
      (_, at: string) => `startxref\n${Number(at) + pad.length}`,
    );
  return Buffer.from(header + pad + rest, "latin1");
};

it("uploads a PDF from the reader's “更多” through intake: streamed, over 16 MiB, into the day's supplement batch, never the old route (product interface 2.4.2)", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const sent = uploads(page);
    await page.goto(`${w.origin}/?literature=${missingId}&reader=pdf`);
    await page.getByRole("button", { name: "更多", exact: true }).click();
    await page.getByRole("menuitem", { name: "上传 PDF", exact: true }).click();
    const bytes = large();
    await page.getByLabel("PDF 文件", { exact: true }).setInputFiles({
      name: "large paper.pdf",
      mimeType: "application/pdf",
      buffer: bytes,
    });
    expect((await w.env.app.library.detail(missingId)).primary_pdf).toBeNull();
    await page.getByRole("button", { name: "上传 PDF", exact: true }).click();
    await readerResult(page, 60_000);
    await page.getByText("已补充 PDF", { exact: true }).first().waitFor();
    expect(sent).toEqual([
      {
        path: `/api/v1/intake/literatures/${missingId}/pdf`,
        name: "large paper.pdf",
      },
    ]);
    const pdf = (await w.env.app.library.detail(missingId)).primary_pdf;
    expect(pdf?.asset.size_bytes).toBe(bytes.length);
    // It went into the day's open supplement batch.
    const batches = (await w.env.app.library.intakeBatches({
      operation: "list",
      request: { limit: 20, cursor: null },
    })) as unknown as { items: { label: string }[] };
    expect(batches.items.map((b) => b.label)).toContain(
      `补充文件 ${new Date().toLocaleDateString("en-CA")}`,
    );
    expect(w.env.modelCalls).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("says why a supplement was refused and keeps the paper as it was", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const sent = uploads(page);
    await page.goto(`${w.origin}/?literature=${missingId}&reader=pdf`);
    await page.getByRole("button", { name: "更多", exact: true }).click();
    await page.getByRole("menuitem", { name: "上传 PDF", exact: true }).click();
    await page.getByLabel("PDF 文件", { exact: true }).setInputFiles({
      name: "not-a-paper.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("<html>Sign in to read</html>"),
    });
    await page.getByRole("button", { name: "上传 PDF", exact: true }).click();
    await readerResult(page);
    await page.getByText("此文件不是可接受的 PDF。").waitFor();
    expect(sent.map((r) => r.path)).toEqual([
      `/api/v1/intake/literatures/${missingId}/pdf`,
    ]);
    expect((await w.env.app.library.detail(missingId)).primary_pdf).toBeNull();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("accepts a PDF from the workspace's advanced tools through intake as well", async () => {
  const w = await nextWorkspace({
    path: "/?view=set&setting=advanced",
    ready: ".maintenance-rows",
  });
  try {
    const page = w.page;
    // 系统 → 维护工具: the tool opens in its row.
    await page
      .getByRole("button", { name: "采用与解析材料", exact: true })
      .click();
    await page.locator("#maintenance-pdf").waitFor({ state: "attached" });
    const sent = uploads(page);
    // The paper is picked from the library; a pasted number finds it too.
    await page
      .getByRole("searchbox", { name: "文献", exact: true })
      .fill(missingId);
    await page
      .getByRole("listbox", { name: "匹配的文献" })
      .getByRole("option")
      .first()
      .click();
    const bytes = large();
    await page.locator("#maintenance-pdf").setInputFiles({
      name: "paper.pdf",
      mimeType: "application/pdf",
      buffer: bytes,
    });
    await page.getByRole("button", { name: "采用 PDF", exact: true }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "采用 PDF", exact: true })
      .click();
    await page
      .getByText("PDF 已上传，归入今日「补充文件」批次；原有材料保留。")
      .first()
      .waitFor({ timeout: 60_000 });
    expect(sent).toEqual([
      {
        path: `/api/v1/intake/literatures/${missingId}/pdf`,
        name: "paper.pdf",
      },
    ]);
    expect(
      (await w.env.app.library.detail(missingId)).primary_pdf?.asset.size_bytes,
    ).toBe(bytes.length);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);
