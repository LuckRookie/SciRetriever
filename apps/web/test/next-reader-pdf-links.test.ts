import { join } from "node:path";
import type { Page } from "playwright";
import { parseFolderNode } from "@sciretriever/contracts";
import { expect, it } from "vitest";
import {
  FIXTURE_DOI,
  FIXTURE_TITLE,
} from "../../server/src/workbench/synthetic-fixture.js";
import { nextWorkspace } from "./next-workspace-fixture.js";

/**
 * The links of the original PDF page (reading-experience 3.5 “链接”): the
 * file's own Link annotations. A link to a place in the file previews that
 * place's block as a picture, with a reference entry's DOI and library
 * line, and jumps there with the line beside it and the way back; a web
 * link shows its address (a DOI in the library adds “库里有这篇 · 打开”)
 * and opens in a new tab; a `file:` link is no link. Their menus, Esc,
 * the region tool and a drag over a link keep their own behaviour.
 */
const SHOTS = process.env.SCIRETRIEVER_PDF_LINKS_SHOTS;
const SEE = "See reference [1] for the method.",
  WEB = "Published as the fixture's DOI record.",
  FILE = "A local file link that is no link.",
  ENTRY = "[1] A. Author, A reference title, J. Test 12 (2020) 34.",
  REFERENCE_DOI = "10.5555/reference.absent";
const SECRET = "file:///tmp/not-a-link.txt";

/**
 * Two pages: on page 1 a link to the named place `ref1` on page 2, a link
 * to the fixture's DOI and a `file:` link; on page 2 the reference entry.
 */
function linkedPdf(): Uint8Array {
  const esc = (v: string) =>
    v.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
  const first = `BT /F1 14 Tf 40 740 Td (${esc(FIXTURE_TITLE)}) Tj 0 -24 Td (DOI: ${esc(FIXTURE_DOI)}) Tj ET BT /F1 12 Tf 40 600 Td (${esc(SEE)}) Tj 0 -40 Td (${esc(WEB)}) Tj 0 -40 Td (${esc(FILE)}) Tj ET`,
    second = `BT /F1 12 Tf 40 700 Td (${esc(ENTRY)}) Tj ET`;
  const link = (rect: string, action: string) =>
    `<< /Type /Annot /Subtype /Link /Rect [${rect}] /Border [0 0 0] ${action} >>`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R /Names << /Dests 8 0 R >> >>",
    "<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R /Annots [9 0 R 10 0 R 11 0 R] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(first)} >>\nstream\n${first}\nendstream`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>",
    `<< /Length ${Buffer.byteLength(second)} >>\nstream\n${second}\nendstream`,
    "<< /Names [(ref1) [6 0 R /XYZ 40 716 null]] >>",
    link("38 594 230 614", "/Dest (ref1)"),
    link(
      "38 554 260 574",
      `/A << /S /URI /URI (https://doi.org/${esc(FIXTURE_DOI)}) >>`,
    ),
    link("38 514 240 534", `/A << /S /URI /URI (${SECRET}) >>`),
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
  return new Uint8Array(Buffer.from(body));
}

/**
 * The served version's last segment is placed as the reference entry on
 * page 2, and a reading of the reference list names it with its DOI: the
 * reads a parsed paper with a references step returns.
 */
async function referenceList(
  page: Page,
  entryDoi: { doi: string | null } = { doi: REFERENCE_DOI },
) {
  let entry: string | null = null;
  await page.route(
    (url) => url.pathname === "/api/v1/query/document-segments",
    async (route) => {
      const response = await route.fetch();
      const value = await response.json();
      const segments = value.result.segments as Record<string, unknown>[];
      const last = segments.at(-1);
      if (last) {
        Object.assign(last, {
          page: 2,
          region: [50, 80, 950, 140],
          locate: "region",
          continuation_regions: [],
        });
        entry = String(last.segment_id);
      }
      await route.fulfill({ response, json: value });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/v1/query/document-annotation",
    async (route) => {
      const request = route.request().postDataJSON() as {
        request: { document_version_id: string };
      };
      const hex = (c: string) => c.repeat(64);
      const annotation = {
        schema_version: 2,
        annotation_id: hex("a"),
        document_version_id: request.request.document_version_id,
        part: "main",
        arrangement_id: hex("b"),
        method: { generator: "arrangement-v1", method_sha256: hex("c") },
        manual_revision: 0,
        sections: [
          {
            section_id: "references",
            role: "references",
            role_source: "arrangement",
            source_leaf_ids: [],
            locked: false,
          },
        ],
        segment_roles: entry
          ? [
              {
                segment_id: entry,
                section_id: "references",
                role: "references",
              },
            ]
          : [],
        figures: [],
        references: entry
          ? [
              {
                reference_index: 0,
                text: ENTRY,
                segment_ids: [entry],
                doi: entryDoi.doi,
              },
            ]
          : [],
        body_content_leaf_ids: [],
      };
      await route.fulfill({
        json: {
          protocol_version: 1,
          result: {
            annotation_id: hex("a"),
            text: JSON.stringify(annotation),
            continuation: null,
          },
        },
      });
    },
  );
}

const linkOf = (page: Page, kind: "internal" | "external") =>
  page.locator(
    `.reading-pdf-page[data-pdf-page="1"] .pdf-link[data-link="${kind}"]`,
  );
const centre = async (page: Page, kind: "internal" | "external") => {
  const box = (await linkOf(page, kind).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
};
/** Where the words of a line are on page 1. */
const lineAt = async (page: Page, words: string) => {
  const span = page
    .locator('.reading-pdf-page[data-pdf-page="1"] .textLayer span')
    .filter({ hasText: words.slice(0, 16) })
    .first();
  return (await span.boundingBox())!;
};
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};

it("lays the PDF's own links over the original page: previews, jumps and opens them (spec 3.5 链接)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    core: { sourcePdf: linkedPdf(), pageCount: 2 },
  });
  try {
    const page = w.page,
      paper = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() => {
      const opened: string[][] = [],
        copied: string[] = [];
      Object.assign(window, { opened, copied });
      window.open = (
        url?: string | URL,
        target?: string,
        features?: string,
      ) => {
        opened.push([String(url), target ?? "", features ?? ""]);
        return null;
      };
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: (text: string) => {
            copied.push(text);
            return Promise.resolve();
          },
        },
      });
    });
    const opened = () =>
      page.evaluate(() => (window as unknown as { opened: string[][] }).opened);
    await referenceList(page);
    await page.goto(`${w.origin}/?literature=${paper}&reader=pdf`);
    await linkOf(page, "internal").waitFor({ state: "attached" });

    // 1. The file's links: one inside the file, one to the web; `file:` is none.
    expect(await linkOf(page, "internal").count()).toBe(1);
    expect(await linkOf(page, "external").count()).toBe(1);
    expect(
      await page
        .locator(".pdf-link")
        .evaluateAll((all) => all.map((a) => a.getAttribute("href"))),
    ).not.toContain(SECRET);
    // Over the `file:` line: no hand, no preview, a click opens nothing.
    const file = await lineAt(page, FILE);
    await page.mouse.move(file.x + 20, file.y + file.height / 2);
    await page.waitForTimeout(450);
    expect(await page.locator(".pdf-link-preview").count()).toBe(0);
    expect(
      await page
        .locator('.reading-pdf-page[data-pdf-page="1"][data-link-hover]')
        .count(),
    ).toBe(0);
    await page.mouse.click(file.x + 20, file.y + file.height / 2);
    await page.waitForTimeout(150);
    expect(await opened()).toEqual([]);

    // 2. A link inside the file: after ~300 ms the picture of its target's
    // block, the reference's DOI and the way to add it (not in the library).
    const inner = await centre(page, "internal");
    await page.mouse.move(inner.x, inner.y);
    expect(
      await page
        .locator('.reading-pdf-page[data-pdf-page="1"]')
        .evaluate((el) => getComputedStyle(el).cursor),
    ).toBe("pointer");
    const preview = page.locator('.pdf-link-preview[data-link="internal"]');
    await preview.locator(".pdf-link-shot canvas").waitFor();
    const width = await preview
      .locator(".pdf-link-shot canvas")
      .evaluate((c) => c.getBoundingClientRect().width);
    expect(width).toBeGreaterThan(200);
    expect(width).toBeLessThanOrEqual(480);
    await expect
      .poll(() => preview.locator(".pdf-link-line a").textContent())
      .toBe(REFERENCE_DOI);
    await preview.getByRole("button", { name: "加入文献库" }).waitFor();
    await shot(page, "internal-preview");
    // Into the preview it stays; Esc closes it.
    const inside = (await preview.boundingBox())!;
    await page.mouse.move(inside.x + 20, inside.y + 10, { steps: 4 });
    await page.waitForTimeout(400);
    expect(await preview.count()).toBe(1);
    await page.keyboard.press("Escape");
    expect(await preview.count()).toBe(0);
    // Away from the link it goes after 200 ms.
    await page.mouse.move(inner.x, inner.y);
    await preview.waitFor();
    await page.mouse.move(inner.x, inner.y + 200);
    await expect.poll(() => preview.count()).toBe(0);

    // 3. A click that does not move jumps: page 2 with the line beside the
    // entry, and Alt+← goes back.
    const before = inner.box.y;
    await page.mouse.move(inner.x, inner.y);
    await page.mouse.click(inner.x, inner.y);
    await page
      .locator(
        '.reading-pdf-page[data-pdf-page="2"] .reading-pdf-locator:not([data-fading])',
      )
      .waitFor();
    await shot(page, "jumped");
    expect(await preview.count()).toBe(0);
    await page.keyboard.press("Alt+ArrowLeft");
    await expect
      .poll(
        async () =>
          Math.abs((await linkOf(page, "internal").boundingBox())!.y - before),
        { timeout: 5000 },
      )
      .toBeLessThan(40);

    // 4. A web link: its whole address on one line, the host in the text
    // colour; the paper of its DOI is in the library. A click opens a new tab.
    const outer = await centre(page, "external");
    await page.mouse.move(outer.x, outer.y);
    const address = page.locator('.pdf-link-preview[data-link="external"]');
    await address.locator(".pdf-link-address").waitFor();
    expect(await address.locator(".pdf-link-address").textContent()).toBe(
      `https://doi.org/${FIXTURE_DOI}`,
    );
    expect(await address.locator(".pdf-link-address b").textContent()).toBe(
      "doi.org",
    );
    await expect
      .poll(() => address.locator(".pdf-link-line").textContent())
      .toBe("库里有这篇 · 打开");
    await shot(page, "external-preview");
    await page.mouse.click(outer.x, outer.y);
    expect(await opened()).toEqual([
      [`https://doi.org/${FIXTURE_DOI}`, "_blank", "noopener,noreferrer"],
    ]);

    // 5. The menus: “跳到此处”; “打开链接”“复制链接地址”.
    await page.mouse.click(inner.x, inner.y, { button: "right" });
    const menu = page.getByRole("menu");
    await page.waitForTimeout(250);
    await shot(page, "internal-menu");
    await menu.getByRole("menuitem", { name: "跳到此处" }).click();
    await page
      .locator(
        '.reading-pdf-page[data-pdf-page="2"] .reading-pdf-locator:not([data-fading])',
      )
      .waitFor();
    await page.keyboard.press("Alt+ArrowLeft");
    await expect
      .poll(
        async () =>
          Math.abs((await linkOf(page, "internal").boundingBox())!.y - before),
        { timeout: 5000 },
      )
      .toBeLessThan(40);
    const web = await centre(page, "external");
    await page.mouse.click(web.x, web.y, { button: "right" });
    expect(
      await menu
        .getByRole("menuitem")
        .evaluateAll((all) => all.map((m) => m.textContent?.trim())),
    ).toEqual(["打开链接", "复制链接地址"]);
    await page.waitForTimeout(250);
    await shot(page, "external-menu");
    await menu.getByRole("menuitem", { name: "复制链接地址" }).click();
    await expect
      .poll(() =>
        page.evaluate(() => (window as unknown as { copied: string[] }).copied),
      )
      .toEqual([`https://doi.org/${FIXTURE_DOI}`]);

    // 6. A drag from a link selects its words and opens nothing.
    const words = await lineAt(page, WEB);
    await page.mouse.move(words.x + 2, words.y + words.height / 2);
    await page.mouse.down();
    await page.mouse.move(words.x + 120, words.y + words.height / 2, {
      steps: 6,
    });
    await page.mouse.up();
    expect(
      await page.evaluate(() => getSelection()?.toString().length ?? 0),
    ).toBeGreaterThan(5);
    await page.waitForTimeout(150);
    expect((await opened()).length).toBe(1);
    await page.evaluate(() => getSelection()?.removeAllRanges());
    await page.keyboard.press("Escape");

    // 7. With the region tool links do not answer.
    await page.mouse.move(10, 10);
    await page.keyboard.press("r");
    await expect
      .poll(() =>
        page.locator(".reader-engine-body[data-mark-tool='region']").count(),
      )
      .toBeGreaterThan(0);
    const still = await centre(page, "internal");
    await page.mouse.move(still.x, still.y);
    await page.waitForTimeout(450);
    expect(await page.locator(".pdf-link-preview").count()).toBe(0);
    await page.keyboard.press("r");
  } finally {
    await w.close();
  }
}, 120_000);

/** What the reader asks of the library around adding a reference. */
const ADD_SHOTS = process.env.SCIRETRIEVER_ADD_REFERENCE_SHOTS;
const addShot = async (page: Page, name: string) => {
  if (ADD_SHOTS)
    await page.screenshot({ path: join(ADD_SHOTS, `${name}.png`) });
};

it("adds a reference entry from the preview in one step, with its prompt, and checks one without a DOI in 指定文献 (spec 3.5, materials 6.4.15)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    core: { sourcePdf: linkedPdf(), pageCount: 2 },
  });
  try {
    const page = w.page,
      paper = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    const entryDoi: { doi: string | null } = { doi: REFERENCE_DOI };
    await referenceList(page, entryDoi);
    // The paper read is in one folder: the prompt offers to put it there.
    const folder = parseFolderNode(
      await w.env.app.folders.manage({
        operation: "create",
        request: { name: "含能材料" },
      }),
    ).folder_id;
    await w.env.app.folders.manage({
      operation: "add",
      request: { folder_id: folder, literature_ids: [paper] },
    });
    // The service's side of 6.4.15, answered here one reply at a time.
    const asked: { path: string; body: unknown }[] = [];
    const replies: { status: number; json: unknown }[] = [];
    // Each reply waits for its release, whichever comes first.
    let released = 0,
      served = 0;
    const waiting: (() => void)[] = [];
    const release = () => {
      released++;
      waiting.shift()?.();
    };
    await page.route(
      (url) => url.pathname === "/api/library/add-from-reference",
      async (route) => {
        asked.push({
          path: "add",
          body: route.request().postDataJSON() as unknown,
        });
        // The press is seen waiting before the reply comes.
        if (released <= served)
          await new Promise<void>((done) => waiting.push(done));
        served++;
        const reply = replies.shift()!;
        await route.fulfill({ status: reply.status, json: reply.json });
      },
    );
    await page.route(
      (url) =>
        /^\/api\/v1\/intake\/batches\/[^/]+\/withdraw$/u.test(url.pathname) ||
        url.pathname === "/api/v1/maintenance/library-uncollect",
      async (route) => {
        const path = new URL(route.request().url()).pathname;
        asked.push({ path, body: route.request().postDataJSON() as unknown });
        await route.fulfill({
          json: {
            protocol_version: 1,
            result: path.endsWith("library-uncollect")
              ? { target_count: 1, removed: 1, folder_members_removed: 0 }
              : { batch_id: "batch-1" },
          },
        });
      },
    );
    const result = (outcome: string, batch: string | null) => ({
      status: 200,
      json: {
        result: {
          outcome,
          literature_id: paper,
          batch_id: batch,
          title: "A reference title",
        },
      },
    });
    await page.goto(`${w.origin}/?literature=${paper}&reader=pdf`);
    await linkOf(page, "internal").waitFor({ state: "attached" });
    const preview = page.locator('.pdf-link-preview[data-link="internal"]');
    const hover = async () => {
      await page.mouse.move(10, 10);
      await expect.poll(() => preview.count()).toBe(0);
      const at = await centre(page, "internal");
      await page.mouse.move(at.x, at.y);
      await preview.locator(".pdf-link-line button").waitFor();
      // Into the preview, where it stays.
      const box = (await preview.boundingBox())!;
      await page.mouse.move(box.x + 20, box.y + 10, { steps: 4 });
    };
    const toast = page.locator(".ui-toast");
    const add = preview.locator(".pdf-link-line button");

    // 1. Refused: the button comes back, the prompt says why.
    await hover();
    replies.push({ status: 404, json: { code: "reference-not-found" } });
    await add.click();
    await expect.poll(() => add.textContent()).toBe("正在加入…");
    expect(await add.isDisabled()).toBe(true);
    await addShot(page, "adding");
    release();
    await expect
      .poll(() => toast.textContent())
      .toContain("没有加入文献库：这篇的参考文献已经变了");
    await expect.poll(() => add.textContent()).toBe("加入文献库");
    expect(await add.isDisabled()).toBe(false);
    await toast.getByRole("button", { name: "关闭提示" }).click();
    await hover();
    expect(asked[0]).toEqual({
      path: "add",
      body: {
        literature_id: paper,
        reference_id: `${"a".repeat(64)}:0`,
      },
    });

    // 2. Added: the line opens it; the prompt offers 撤回, the folder of the
    // paper read and 获取 PDF; 撤回 withdraws the batch.
    replies.push(result("added", "batch-1"));
    await add.click();
    release();
    await expect.poll(() => add.textContent()).toBe("打开");
    await expect
      .poll(() => toast.locator("span").first().textContent())
      .toBe("已加入《A reference title》");
    expect(
      await toast
        .getByRole("button")
        .evaluateAll((all) => all.map((b) => b.textContent?.trim())),
    ).toEqual(["撤回", "放进《含能材料》", "获取 PDF", ""]);
    await addShot(page, "added");
    await toast.getByRole("button", { name: "撤回" }).click();
    await expect
      .poll(() => asked.at(-1))
      .toEqual({
        path: "/api/v1/intake/batches/batch-1/withdraw",
        body: { protocol_version: 1, request: {} },
      });
    await expect
      .poll(() => toast.locator("span").first().textContent())
      .toBe("已撤回《A reference title》");
    // The line offers it again.
    await hover();
    await expect.poll(() => add.textContent()).toBe("加入文献库");

    // 3. A candidate collected: 撤回 takes it out of the library again.
    replies.push(result("collected", null));
    await add.click();
    release();
    await expect.poll(() => add.textContent()).toBe("打开");
    await toast.getByRole("button", { name: "撤回" }).click();
    await expect
      .poll(() => asked.at(-1))
      .toEqual({
        path: "/api/v1/maintenance/library-uncollect",
        body: {
          protocol_version: 1,
          request: {
            selector: { kind: "literatures", literature_ids: [paper] },
          },
        },
      });

    // Into the folder of the paper read, with the folders' own write; and
    // 获取 PDF opens the library's dialog for the added paper.
    await hover();
    replies.push(result("collected", null));
    await add.click();
    release();
    await expect.poll(() => add.textContent()).toBe("打开");
    const into = page.waitForRequest(
      (r) =>
        r.url().includes("/api/v1/maintenance/folders") &&
        (r.postData() ?? "").includes('"operation":"add"'),
    );
    await toast.getByRole("button", { name: "放进《含能材料》" }).click();
    expect(
      (
        (await into).postDataJSON() as {
          request: { request: Record<string, unknown> };
        }
      ).request.request,
    ).toEqual({ folder_id: folder, literature_ids: [paper] });
    await expect
      .poll(() => toast.locator("span").first().textContent())
      .toBe("已把《A reference title》放进《含能材料》");
    await hover();
    replies.push(result("collected", null));
    await add.click();
    release();
    await expect.poll(() => add.textContent()).toBe("打开");
    await toast.getByRole("button", { name: "获取 PDF" }).click();
    await page.getByRole("dialog", { name: "获取 PDF" }).waitFor();
    await addShot(page, "acquire");
    // The press on the prompt closed the preview; Esc closes the dialog
    // alone, right away (spec 1.8.6).
    expect(await preview.count()).toBe(0);
    await page.keyboard.press("Escape");
    await expect
      .poll(() => page.getByRole("dialog", { name: "获取 PDF" }).count())
      .toBe(0);
    expect(await page.locator(".reading-pdf-page").count()).toBeGreaterThan(0);

    // 4. Without a DOI: “去‘指定文献’核对” opens 指定文献 with the entry filled in.
    entryDoi.doi = null;
    await page.reload();
    await linkOf(page, "internal").waitFor({ state: "attached" });
    await hover();
    expect(await preview.locator(".pdf-link-line a").count()).toBe(0);
    await expect.poll(() => add.textContent()).toBe("去‘指定文献’核对");
    await addShot(page, "no-doi");
    await add.click();
    const box = page.getByRole("textbox", {
      name: "每行一篇：DOI、文献的网址，或完整的标题。",
    });
    await expect.poll(() => box.inputValue()).toBe(ENTRY.replace("[1] ", ""));
    expect(
      await page.getByRole("tab", { name: "指定文献", selected: true }).count(),
    ).toBe(1);
    await addShot(page, "lookup-filled");
  } finally {
    await w.close();
  }
}, 120_000);
