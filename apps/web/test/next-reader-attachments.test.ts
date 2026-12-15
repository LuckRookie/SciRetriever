import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import type { Page, Request } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { paperPdf } from "./paper-pdf-fixture.js";
import { readerBall } from "./reader-controls.js";

type Env = Parameters<
  NonNullable<Parameters<typeof nextWorkspace>[0]>["setup"] & {}
>[0];
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const shots = process.env.SCIRETRIEVER_WEB_F2_SHOTS;
async function shoot(page: Page, name: string) {
  if (!shots) return;
  await mkdir(shots, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(shots, `f2-${name}.png`) });
}

/** A PNG of a soft two-colour gradient, w × h. */
function png(w: number, h: number): Buffer {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const b of bytes) c = table[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(body));
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  header[9] = 2;
  const rows: number[] = [];
  for (let y = 0; y < h; y++) {
    rows.push(0);
    for (let x = 0; x < w; x++)
      rows.push(
        200 + Math.round((40 * x) / w),
        190 + Math.round((30 * y) / h),
        170,
      );
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const csv = [
  "sample,density,detonation_velocity",
  ...Array.from(
    { length: 1005 },
    (_, i) => `S-${i + 1},${(1.7 + (i % 30) / 100).toFixed(2)},${8000 + i}`,
  ),
].join("\n");
const snapshot = `<!doctype html><html><head><title>出版社页面</title><style>body{font:16px/1.6 serif;margin:24px;color:#333}h1{font-size:22px}</style></head><body><h1>Supporting Information</h1><p>Synthesis and characterization of the compounds discussed in the paper.</p><img src="https://example.org/tracker.png" alt=""><script>document.body.dataset.ran = "yes";</script></body></html>`;
/** What the fixture paper holds besides its PDF, written by the service. */
const FILES: readonly [string, Buffer][] = [
  ["数据表.csv", Buffer.from(csv)],
  ["说明.txt", Buffer.from("补充说明。\n第二行。")],
  [
    "实验记录.md",
    Buffer.from("# 实验记录\n\n- 第一步：称量。\n- 第二步：溶解。\n"),
  ],
  ["结构图.png", png(640, 360)],
  ["出版社页面.html", Buffer.from(snapshot)],
  ["附录.pdf", Buffer.from(paperPdf("Supporting information", "10.1/si"))],
  ["原始数据.bin", Buffer.from([0, 1, 2, 3, 4, 5, 6, 7])],
];
async function fill(env: Env) {
  const id = env.parseRequest.literature_id;
  await env.app.notes.manage({
    operation: "create",
    request: { literature_id: id, title: "读书笔记", body: "第一条。" },
  });
  for (const [name, bytes] of FILES) {
    const begin = (await env.app.attachments.manage({
      operation: "upload-begin",
      request: {
        literature_id: id,
        file_name: name,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        byte_size: bytes.length,
      },
    })) as { upload_id: string };
    await env.app.attachments.manage({
      operation: "upload-append",
      request: {
        upload_id: begin.upload_id,
        offset: 0,
        bytes_base64: bytes.toString("base64"),
      },
    });
    await env.app.attachments.manage({
      operation: "add-file",
      request: { upload_id: begin.upload_id },
    });
    await pause(20);
  }
  await env.app.attachments.manage({
    operation: "add-link",
    request: {
      literature_id: id,
      url: "https://example.org/dataset",
      label: "数据集",
    },
  });
}
const param = (page: Page, key: string) =>
  new URL(page.url()).searchParams.get(key);
const tab = (page: Page) =>
  page
    .getByRole("complementary", { name: "右侧面板" })
    .locator(".attachments-tab");
const row = (page: Page, name: string) =>
  tab(page).locator(".attachments-row", { hasText: name });
async function rowMenu(page: Page, name: string, item: string) {
  await row(page, name).hover();
  await row(page, name)
    .getByRole("button", { name: `操作：${name}` })
    .click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

it("lists a paper's attachments in its side panel and opens each kind as a leaf on the desk, in the text's place or beside it (page specs “附件”, reading-experience 3.10)", async () => {
  let id = "";
  const w = await nextWorkspace({
    setup: async (env) => {
      id = env.parseRequest.literature_id;
      await fill(env);
    },
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 2000, height: 1100 });
    await page.goto(`${w.origin}/?literature=${id}&side=attachments`);
    const panel = page.getByRole("complementary", { name: "右侧面板" });
    await panel.getByRole("tab", { name: "附件 9", selected: true }).waitFor();
    expect(
      await panel
        .getByRole("tab")
        .evaluateAll((all) => all.map((t) => t.textContent)),
    ).toEqual(expect.arrayContaining(["信息", "附件 9"]));
    expect(
      await tab(page)
        .locator(".attachments-group > h3")
        .evaluateAll((all) => all.map((h) => h.textContent)),
    ).toEqual(["笔记 1", "文件 7", "链接 1"]);
    // Files newest first; each says what it is, how large, and when.
    expect(
      await tab(page)
        .locator('.attachments-group[aria-label="文件"] .attachments-name')
        .allTextContents(),
    ).toEqual(FILES.map(([name]) => name).reverse());
    expect(
      await row(page, "结构图.png")
        .locator(".attachments-detail")
        .textContent(),
    ).toMatch(/^图片 · [\d.]+ KB · .+加入$/u);
    expect(
      await row(page, "出版社页面.html")
        .locator(".attachments-detail")
        .textContent(),
    ).toMatch(/^网页快照 · /u);
    // A snapshot's mark is a page, not the link's.
    const mark = (name: string) =>
      row(page, name).locator("svg").first().innerHTML();
    expect(await mark("出版社页面.html")).not.toBe(await mark("数据集"));
    await shoot(page, "tab");

    // A leaf comes and goes without the text read again or the balls set up
    // again: the desk is no part of the material (1.9).
    const readBall = readerBall(page, "read");
    await readBall.waitFor();
    await readBall.evaluate((ball) => ball.setAttribute("data-probe", "kept"));
    const textReads: string[] = [];
    const countRead = (request: Request) => {
      if (/\/query\/(material-evidence|document-default)$/u.test(request.url()))
        textReads.push(request.url());
    };
    page.on("request", countRead);

    // A table, alone in the text's place: at most 1,000 rows.
    await row(page, "数据表.csv").locator(".attachments-open").click();
    await expect.poll(() => param(page, "attachment")).toMatch(/^file:/u);
    expect(param(page, "leaf")).toBeNull();
    const leaf = page.locator('.reader-leaf[data-placement="alone"]');
    await leaf.locator("tbody tr").first().waitFor();
    expect(await leaf.locator("tbody tr").count()).toBe(1000);
    await leaf.getByText("仅显示前 1,000 行，共 1,005 行").waitFor();
    await leaf.getByText("附件 · 数据表.csv").waitFor();
    expect(await row(page, "数据表.csv").getAttribute("data-current")).toBe(
      "true",
    );
    // Alone on the desk: 读 and 译 as usual (1.9), no 导图; 目录 and 高亮
    // say why not.
    await expect
      .poll(() =>
        page
          .locator(".reader-ball-row")
          .evaluateAll((rows) =>
            rows.map((r) => (r as HTMLElement).dataset.ball),
          ),
      )
      .toEqual(["read", "translate"]);
    expect(await page.getByRole("button", { name: "导图" }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "目录" }).isDisabled()).toBe(
      true,
    );
    await shoot(page, "csv");
    // 查找 searches the table on the desk.
    await page.getByRole("button", { name: "查找…", exact: true }).click();
    const search = page.getByRole("searchbox", { name: "查找…", exact: true });
    await search.fill("8016");
    await search.press("Enter");
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...(CSS.highlights.get("find-hit") ?? [])].map((range) =>
            (range as Range).toString(),
          ),
        ),
      )
      .toEqual(["8016"]);
    await page.keyboard.press("Escape");
    await leaf.getByRole("button", { name: "回到正文" }).click();
    await expect.poll(() => param(page, "attachment")).toBeNull();
    await leaf.waitFor({ state: "detached" });
    page.off("request", countRead);
    expect(textReads).toEqual([]);
    expect(await readBall.getAttribute("data-probe")).toBe("kept");

    // The PDF: the PDF view, its own header.
    await row(page, "附录.pdf").locator(".attachments-open").click();
    const pdfLeaf = page.locator('.reader-leaf[data-kind="pdf"]');
    await pdfLeaf
      .locator('.reading-pdf-page[data-rendered="true"]')
      .first()
      .waitFor();
    await pdfLeaf.getByText(/第 1 \/ 1 页/u).waitFor();
    await pdfLeaf.getByText("附件 · 附录.pdf").waitFor();
    await shoot(page, "pdf-alone");
    // Alone, the zoom keys act on the leaf.
    const pageWidth = () =>
      pdfLeaf
        .locator(".reading-pdf-page")
        .first()
        .evaluate((e) => e.getBoundingClientRect().width);
    const zoomShown = () =>
      pdfLeaf.locator(".reader-page-header-view").innerText();
    const fit = await pageWidth();
    expect(await zoomShown()).toContain("适合宽度");
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    await page.keyboard.press("Control+Equal");
    await page.keyboard.press("Control+Equal");
    await expect.poll(zoomShown).toMatch(/· \d+%$/u);
    await expect.poll(pageWidth).toBeGreaterThan(fit + 10);
    await page.keyboard.press("Control+0");
    await expect.poll(zoomShown).toContain("适合宽度");
    await expect
      .poll(async () => Math.round(await pageWidth()))
      .toBe(Math.round(fit));
    // 更多 → 下载此附件, while a leaf is on the desk.
    await page.getByRole("button", { name: "更多", exact: true }).click();
    await page.getByRole("menuitem", { name: "下载此附件" }).waitFor();
    await page.keyboard.press("Escape");
    // Beside the text: its own header and a close button.
    await rowMenu(page, "附录.pdf", "与正文并排");
    await expect.poll(() => param(page, "leaf")).toBe("beside");
    const desk = page.locator('.reader-surface[data-leaf="beside"]');
    await desk.waitFor();
    const [text, right] = await Promise.all([
      desk.locator("> .reader-engine-body:not(.reader-beside)").boundingBox(),
      pdfLeaf.boundingBox(),
    ]);
    expect(text!.width).toBeGreaterThan(400);
    expect(right!.x).toBeGreaterThanOrEqual(text!.x + text!.width);
    await pdfLeaf
      .locator('.reading-pdf-page[data-rendered="true"]')
      .first()
      .waitFor();
    await shoot(page, "pdf-beside");
    await pdfLeaf.getByRole("button", { name: "关闭附件" }).click();
    await expect.poll(() => param(page, "attachment")).toBeNull();

    // A web snapshot: no scripts, nothing from outside.
    await row(page, "出版社页面.html").locator(".attachments-open").click();
    const frame = page.locator(".reader-leaf-snapshot iframe");
    await frame.waitFor();
    expect(await frame.getAttribute("sandbox")).toBe("allow-same-origin");
    await page
      .frameLocator(".reader-leaf-snapshot iframe")
      .getByRole("heading", { name: "Supporting Information" })
      .waitFor();
    expect(
      await page
        .frameLocator(".reader-leaf-snapshot iframe")
        .locator("body")
        .getAttribute("data-ran"),
    ).toBeNull();
    await page
      .getByText("网页快照 · 保存于", { exact: false })
      .first()
      .waitFor();
    await shoot(page, "snapshot");

    // An image: pressed, its own size; pressed again, the column's.
    await row(page, "结构图.png").locator(".attachments-open").click();
    const plate = page.locator(".reader-leaf-plate");
    await plate
      .getByText("结构图.png · 640 × 360 · ", { exact: false })
      .waitFor();
    await plate.getByRole("button", { name: "实际大小" }).click();
    expect(await plate.getAttribute("data-actual")).toBe("true");
    await plate.getByRole("button", { name: "适合宽度" }).click();
    await shoot(page, "image");
    // 读 pressed with a leaf alone: back to the text first, then the swap.
    await readBall.click();
    await expect.poll(() => param(page, "attachment")).toBeNull();
    await expect.poll(() => param(page, "reader")).toBe("doc");
    await plate.waitFor({ state: "detached" });

    // Text that is Markdown, read only.
    await row(page, "实验记录.md").locator(".attachments-open").click();
    await page
      .locator(".reader-leaf-markdown")
      .getByRole("heading", { name: "实验记录" })
      .waitFor();

    // Any other format: a file card.
    await row(page, "原始数据.bin").locator(".attachments-open").click();
    await page.getByText("此格式不能在网页中预览").waitFor();
    await page
      .locator(".reader-leaf-card")
      .getByRole("button", { name: "下载" })
      .waitFor();
    await shoot(page, "file-card");
    // A reload keeps the leaf on the desk (the address holds it).
    await page.reload();
    await page.getByText("此格式不能在网页中预览").waitFor();

    // Removed while on the desk: the leaf goes, 撤销 brings the file back.
    await rowMenu(page, "原始数据.bin", "移除");
    await page.getByText("已移除「原始数据.bin」").waitFor();
    await expect.poll(() => param(page, "attachment")).toBeNull();
    await page.getByRole("button", { name: "撤销" }).click();
    await row(page, "原始数据.bin").waitFor();

    // 添加链接…: http and https only.
    await tab(page).getByRole("button", { name: "添加" }).click();
    await page.getByRole("menuitem", { name: "添加链接…" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("地址").fill("ftp://example.org/x");
    await dialog.getByText("地址须以 http:// 或 https:// 开头").waitFor();
    await dialog.getByLabel("地址").fill("https://example.org/si");
    await dialog.getByLabel("名称").fill("补充材料页");
    await dialog.getByRole("button", { name: "添加" }).click();
    await row(page, "补充材料页").waitFor();

    // A file added from this computer.
    await tab(page)
      .locator('input[type="file"]')
      .setInputFiles({
        name: "新增说明.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("新的说明。"),
      });
    await row(page, "新增说明.txt").waitFor();

    // 设为主 PDF…: what changes, said before it is done.
    await rowMenu(page, "附录.pdf", "设为主 PDF…");
    const confirm = page.getByRole("dialog", {
      name: "将「附录.pdf」设为主 PDF",
    });
    await confirm
      .getByText(/全文、概览、脉络与译文须按新的主 PDF 重新解析/u)
      .waitFor();
    await shoot(page, "set-primary");
    await confirm.getByRole("button", { name: "设为主 PDF" }).click();
    await page.getByText("已将「附录.pdf」设为主 PDF").waitFor();
    await expect.poll(() => param(page, "reader")).toBe("pdf");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 240_000);

it("folds a two-page text to its left page beside a leaf and brings the pair back; on a narrow desk a leaf only replaces the text; a library child's right-click menu is the tab's (page specs “打开”)", async () => {
  let id = "";
  const w = await nextWorkspace({
    setup: async (env) => {
      id = env.parseRequest.literature_id;
      await fill(env);
    },
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 2000, height: 1100 });
    // The PDF and the reading copy side by side.
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await readerBall(page, "read").dblclick();
    const left = page.locator(".reader-surface[data-paired] > .reader-beside");
    await left
      .locator('.reading-pdf-page[data-rendered="true"]')
      .first()
      .waitFor();
    // A leaf beside it: the pair folds to its left page.
    await page.goto(
      `${w.origin}/?literature=${id}&reader=doc&side=attachments`,
    );
    await row(page, "结构图.png").waitFor();
    await rowMenu(page, "结构图.png", "与正文并排");
    const desk = page.locator(
      '.reader-surface[data-paired][data-leaf="beside"]',
    );
    await desk.waitFor();
    await page.locator(".reader-leaf-plate img").waitFor();
    expect(await left.isVisible()).toBe(true);
    // The 读 ball says what the left page shows: the PDF, no pair.
    expect(await readerBall(page, "read").textContent()).toBe("读");
    expect(
      await desk
        .locator("> .reader-engine-body:not(.reader-beside)")
        .isVisible(),
    ).toBe(false);
    await shoot(page, "pair-beside");
    await page.getByRole("button", { name: "关闭附件" }).click();
    await page
      .locator(".reader-surface[data-paired]:not([data-leaf])")
      .waitFor();
    expect(
      await page
        .locator(
          ".reader-surface[data-paired] > .reader-engine-body:not(.reader-beside)",
        )
        .isVisible(),
    ).toBe(true);

    // Narrower than 1100 px of desk: “与正文并排” says why it cannot.
    await page.setViewportSize({ width: 900, height: 900 });
    await row(page, "附录.pdf").hover();
    await row(page, "附录.pdf")
      .getByRole("button", { name: "操作：附录.pdf" })
      .click();
    expect(
      await page
        .getByRole("menuitem", { name: /与正文并排/u })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    await page.keyboard.press("Escape");
    await row(page, "出版社页面.html").locator(".attachments-open").click();
    await page.locator('.reader-leaf[data-placement="alone"] iframe').waitFor();
    await shoot(page, "narrow");

    // The library: a child's right-click menu; the primary PDF's is short.
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`${w.origin}/`);
    const paper = page.locator(`.paper-row[data-literature-id="${id}"]`);
    await paper.locator(".paper-expand").click();
    const children = paper.locator(".paper-child");
    await children.first().waitFor();
    await children.first().click({ button: "right" });
    const items = () =>
      page
        .getByRole("menuitem")
        .evaluateAll((all) => all.map((m) => m.textContent?.trim()));
    await expect.poll(items).toEqual(["打开", "下载"]);
    await page.keyboard.press("Escape");
    const pdfChild = paper.locator(".paper-child", { hasText: "附录.pdf" });
    await pdfChild.click({ button: "right" });
    await expect
      .poll(items)
      .toEqual(["打开", "与正文并排", "下载", "改名…", "设为主 PDF…", "移除"]);
    await page.keyboard.press("Escape");
    // A file opens in the paper's tab, in the text's place.
    await pdfChild.click();
    await expect.poll(() => param(page, "literature")).toBe(id);
    await expect.poll(() => param(page, "attachment")).toMatch(/^file:/u);
    await page
      .locator(
        '.reader-leaf[data-kind="pdf"] .reading-pdf-page[data-rendered="true"]',
      )
      .first()
      .waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 240_000);
