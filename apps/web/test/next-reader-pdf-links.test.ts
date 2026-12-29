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
 * link shows its address (a DOI in the library adds “已在文献库 · 打开文献”)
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
      // The version has an annotation, as the segments say when it does.
      value.result.annotation_id = "a".repeat(64);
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
        { timeout: 20_000 },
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
      .toBe("已在文献库 · 打开文献");
    await shot(page, "external-preview");
    await page.mouse.click(outer.x, outer.y);
    expect(await opened()).toEqual([
      [`https://doi.org/${FIXTURE_DOI}`, "_blank", "noopener,noreferrer"],
    ]);

    // 5. The menus: “跳转到目标位置”; “打开链接”“复制链接地址”.
    await page.mouse.click(inner.x, inner.y, { button: "right" });
    const menu = page.getByRole("menu");
    await page.waitForTimeout(250);
    await shot(page, "internal-menu");
    await menu.getByRole("menuitem", { name: "跳转到目标位置" }).click();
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
        { timeout: 20_000 },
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
      .toContain("加入文献库失败：本文献的参考文献已更新");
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
    await expect.poll(() => add.textContent()).toBe("打开文献");
    await expect
      .poll(() => toast.locator("span").first().textContent())
      .toBe("已加入《A reference title》");
    expect(
      await toast
        .getByRole("button")
        .evaluateAll((all) => all.map((b) => b.textContent?.trim())),
    ).toEqual(["撤回", "放入「含能材料」", "获取 PDF", ""]);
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
    await expect.poll(() => add.textContent()).toBe("打开文献");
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
    await expect.poll(() => add.textContent()).toBe("打开文献");
    const into = page.waitForRequest(
      (r) =>
        r.url().includes("/api/v1/maintenance/folders") &&
        (r.postData() ?? "").includes('"operation":"add"'),
    );
    await toast.getByRole("button", { name: "放入「含能材料」" }).click();
    expect(
      (
        (await into).postDataJSON() as {
          request: { request: Record<string, unknown> };
        }
      ).request.request,
    ).toEqual({ folder_id: folder, literature_ids: [paper] });
    await expect
      .poll(() => toast.locator("span").first().textContent())
      .toBe("已将《A reference title》放入「含能材料」");
    await hover();
    replies.push(result("collected", null));
    await add.click();
    release();
    await expect.poll(() => add.textContent()).toBe("打开文献");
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
    await expect.poll(() => add.textContent()).toBe("查找此文献…");
    await addShot(page, "no-doi");
    await add.click();
    const box = page.getByRole("textbox", {
      name: "DOI、网址或完整标题，每行一篇",
    });
    await expect
      .poll(() => box.inputValue())
      .toBe(`${ENTRY.replace("[1] ", "")}\n`);
    expect(
      await page.getByRole("tab", { name: "指定文献", selected: true }).count(),
    ).toBe(1);
    await addShot(page, "lookup-filled");
  } finally {
    await w.close();
  }
}, 120_000);

/** Shots of the targets found by name and words (plan of 2026-12-03, round 2). */
const FOUND_SHOTS = process.env.SCIRETRIEVER_PDF_LINKS2_SHOTS;
const foundShot = async (page: Page, name: string) => {
  if (FOUND_SHOTS)
    await page.screenshot({ path: join(FOUND_SHOTS, `${name}.png`) });
};
const PARAGRAPHS = [
  "Paragraph one stands for the first figure.",
  "Paragraph two stands for its caption.",
  "Paragraph three stands for the second figure.",
  "Paragraph four stands for its caption.",
  "Paragraph five is reference thirty-seven.",
  "Paragraph six is reference thirty-eight.",
  "Paragraph seven is reference thirty-nine.",
  "Paragraph eight is reference forty.",
];
const LINKED_DOI = "10.5555/linked.title";
const REF38 = "(38) Mastalerz, M. A test entry that wraps",
  REF38_DOI = "10.5555/reference.thirtyeight";
/**
 * As ACS writes them: every destination the whole page (FitR), named
 * `mk:fig1`, `mk:fig2`, `mk:ref38`; two more found by their words, “Fig. 2”
 * and a bare “39” whose destination points at the top of the reference
 * list's page. Page 2 has two figures with captions under them, page 3 the
 * reference list.
 */
function acsPdf(): Uint8Array {
  const text = (x: number, top: number, words: string, size = 12) =>
    `BT /F1 ${size} Tf ${x} ${792 - top} Td (${words.replaceAll("(", "\\(").replaceAll(")", "\\)")}) Tj ET`;
  const first = [
    text(40, 80, "Figure 1"),
    text(40, 120, "Figure 2"),
    text(40, 160, "Results"),
    text(100, 156, "38", 8),
    text(40, 200, "Fig. 2"),
    text(40, 240, "Entries"),
    text(100, 236, "39", 8),
  ].join(" ");
  const second = [
    "0.75 0.82 0.95 rg 49 492 514 237 re f",
    "0 0 0 rg",
    text(49, 318, "Figure 1. First figure of the test."),
    "0.95 0.8 0.75 rg 49 112 514 268 re f",
    "0 0 0 rg",
    text(49, 700, "Figure 2. Second figure of the test."),
  ].join(" ");
  const third = [
    text(40, 100, "(37) Earlier, A. An earlier entry. J. Test 2019."),
    text(40, 120, REF38),
    text(52, 134, "onto a second line. J. Test 2020, 1."),
    text(40, 154, "(39) Later, B. An entry without a DOI."),
    text(40, 174, "(40) Doi, C. A linked title on the entry."),
  ].join(" ");
  const link = (rect: string, dest: string) =>
    `<< /Type /Annot /Subtype /Link /Rect [${rect}] /Border [0 0 0] /Dest (${dest}) >>`;
  const box = (x: number, top: number, w: number) =>
    `${x - 2} ${792 - top - 4} ${x + w} ${792 - top + 12}`;
  const whole = (page: number) => `[${page} 0 R /FitR 0 0 612 792]`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R /Names << /Dests 10 0 R >> >>",
    "<< /Type /Pages /Kids [3 0 R 6 0 R 8 0 R] /Count 3 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R /Annots [11 0 R 12 0 R 13 0 R 14 0 R 15 0 R] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(first)} >>\nstream\n${first}\nendstream`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>",
    `<< /Length ${Buffer.byteLength(second)} >>\nstream\n${second}\nendstream`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 9 0 R /Annots [16 0 R] >>",
    `<< /Length ${Buffer.byteLength(third)} >>\nstream\n${third}\nendstream`,
    `<< /Names [(mk:fig1) ${whole(6)} (mk:fig2) ${whole(6)} (mk:ref38) ${whole(8)} (x7) ${whole(6)} (zz9) [8 0 R /XYZ null 792 null]] >>`,
    link(box(40, 80, 50), "mk:fig1"),
    link(box(40, 120, 50), "mk:fig2"),
    link(box(100, 156, 10), "mk:ref38"),
    link(box(40, 200, 34), "x7"),
    link(box(100, 236, 10), "zz9"),
    // As ACS lays one on each entry's title: a doi.org link with a query.
    `<< /Type /Annot /Subtype /Link /Rect [${box(110, 174, 200)}] /Border [0 0 0] /A << /S /URI /URI (https://doi.org/${LINKED_DOI}?urlappend=%3Fref%3DPDF&jav=VoR&rel=cite-as) >> >>`,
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
 * The structure as a parse of such a paper gives it: the figures' blocks
 * (the second one's region running over its caption), and the three
 * entries sharing one imprecise region, as on the real paper.
 */
async function acsStructure(page: Page, delay: { ms: number }) {
  const ids: string[] = [];
  const places: Record<number, { page: number; region: number[] }> = {
    1: { page: 2, region: [80, 80, 920, 380] },
    2: { page: 2, region: [80, 80, 920, 380] },
    3: { page: 2, region: [80, 520, 920, 900] },
    4: { page: 2, region: [80, 520, 920, 900] },
    5: { page: 3, region: [50, 50, 950, 300] },
    6: { page: 3, region: [50, 50, 950, 300] },
    7: { page: 3, region: [50, 50, 950, 300] },
    8: { page: 3, region: [50, 50, 950, 300] },
  };
  await page.route(
    (url) => url.pathname === "/api/v1/query/document-segments",
    async (route) => {
      const response = await route.fetch();
      const value = await response.json();
      const segments = value.result.segments as Record<string, unknown>[];
      const asked = (
        route.request().postDataJSON() as {
          request: { section_id: string | null; cursor: string | null };
        }
      ).request;
      // The heading and the paragraphs open the version, as the whole list
      // gives them; a section's own read keeps the same places.
      if (!ids.length && asked.section_id === null && asked.cursor === null)
        segments.forEach((s, at) => {
          if (at <= PARAGRAPHS.length) ids[at] = String(s.segment_id);
        });
      segments.forEach((s) => {
        const i = ids.indexOf(String(s.segment_id));
        const place = places[i];
        if (place)
          Object.assign(s, {
            ...place,
            locate: "region",
            continuation_regions: [],
          });
      });
      // The version has an annotation, as the segments say when it does.
      value.result.annotation_id = "d".repeat(64);
      await route.fulfill({ response, json: value });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/v1/query/document-annotation",
    async (route) => {
      await new Promise((done) => setTimeout(done, delay.ms));
      const request = route.request().postDataJSON() as {
        request: { document_version_id: string };
      };
      const hex = (c: string) => c.repeat(64);
      const [, f1, c1, f2, c2, r37, r38, r39, r40] = ids;
      const annotation = {
        schema_version: 2,
        annotation_id: hex("d"),
        document_version_id: request.request.document_version_id,
        part: "main",
        arrangement_id: hex("e"),
        method: { generator: "arrangement-v1", method_sha256: hex("f") },
        manual_revision: 0,
        sections: [
          {
            section_id: "body",
            role: "results-discussion",
            role_source: "arrangement",
            source_leaf_ids: [],
            locked: false,
          },
          {
            section_id: "references",
            role: "references",
            role_source: "arrangement",
            source_leaf_ids: [],
            locked: false,
          },
        ],
        segment_roles: [
          ...[f1, c1, f2, c2].map((id) => ({
            segment_id: id,
            section_id: "body",
            role: "results-discussion",
          })),
          ...[r37, r38, r39, r40].map((id) => ({
            segment_id: id,
            section_id: "references",
            role: "references",
          })),
        ],
        figures: [
          {
            object_segment_id: f1,
            caption_segment_id: c1,
            caption_segment_ids: [c1],
            kind: "figure",
            label: null,
            page: 1,
          },
          {
            object_segment_id: f2,
            caption_segment_id: c2,
            caption_segment_ids: [c2],
            kind: "figure",
            label: null,
            page: 1,
          },
        ],
        references: [
          {
            reference_index: 0,
            text: "(37) Earlier, A. An earlier entry. J. Test 2019.",
            segment_ids: [r37],
            doi: null,
          },
          {
            reference_index: 1,
            text: `${REF38} onto a second line. J. Test 2020, 1.`,
            segment_ids: [r38],
            doi: REF38_DOI,
          },
          {
            reference_index: 2,
            text: "(39) Later, B. An entry without a DOI.",
            segment_ids: [r39],
            doi: null,
          },
          {
            reference_index: 3,
            text: "(40) Doi, C. A linked title on the entry.",
            segment_ids: [r40],
            doi: null,
          },
        ],
        body_content_leaf_ids: [],
      };
      await route.fulfill({
        json: {
          protocol_version: 1,
          result: {
            annotation_id: hex("d"),
            text: JSON.stringify(annotation),
            continuation: null,
          },
        },
      });
    },
  );
}
/** The preview's picture: what it shows, where. */
const pictured = (page: Page) =>
  page.locator(".pdf-link-preview .pdf-link-shot").evaluate((el) => ({
    kind: (el as HTMLElement).dataset.kind,
    page: Number((el as HTMLElement).dataset.page),
    region: (el as HTMLElement).dataset.region!.split(",").map(Number),
    width: el.querySelector("canvas")!.getBoundingClientRect().width,
    height: el.querySelector("canvas")!.getBoundingClientRect().height,
  }));

it("finds what a link names when every destination is the whole page: figures without captions, one reference entry; feedback, and the reference entry's menu (spec 3.5, 1.8.2)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    setup: async (env) => env.setText(`# Links\n\n${PARAGRAPHS.join("\n\n")}`),
    core: { sourcePdf: acsPdf(), pageCount: 3 },
  });
  try {
    const page = w.page,
      paper = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() => {
      const copied: string[] = [];
      Object.assign(window, { copied });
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
    // The structure comes late the first time: the preview says it is fetching.
    const delay = { ms: 1500 };
    await acsStructure(page, delay);
    await page.goto(`${w.origin}/?literature=${paper}&reader=pdf`);
    const internal = page.locator(
      '.reading-pdf-page[data-pdf-page="1"] .pdf-link[data-link="internal"]',
    );
    await internal.first().waitFor({ state: "attached" });
    expect(await internal.count()).toBe(5);
    const hover = async (i: number) => {
      await page.mouse.move(10, 10);
      await expect
        .poll(() => page.locator(".pdf-link-preview").count())
        .toBe(0);
      const box = (await internal.nth(i).boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      return box;
    };

    // 1. Feedback: the hand and the tint at once, under the pointer itself;
    // the preview says “正在获取…” until its picture is drawn.
    const fig1 = await hover(0);
    await expect
      .poll(() => internal.nth(0).getAttribute("data-hover"))
      .toBe("");
    expect(
      await page.evaluate(
        ({ x, y }) => getComputedStyle(document.elementFromPoint(x, y)!).cursor,
        { x: fig1.x + fig1.width / 2, y: fig1.y + fig1.height / 2 },
      ),
    ).toBe("pointer");
    expect(
      await internal
        .nth(0)
        .evaluate((a) => getComputedStyle(a).backgroundColor),
    ).not.toBe("rgba(0, 0, 0, 0)");
    const loading = page.locator(".pdf-link-preview .pdf-link-loading");
    await expect.poll(() => loading.textContent()).toBe("正在获取…");
    await foundShot(page, "loading");
    delay.ms = 0;

    // 2. `mk:fig1` on a whole-page FitR: the first figure, without its caption.
    const one = await pictured(page);
    expect(one.kind).toBe("figure");
    expect(one.page).toBe(2);
    expect(one.region).toEqual([80, 80, 920, 380]);
    expect(one.width).toBeLessThanOrEqual(480);
    expect(one.height).toBeLessThanOrEqual(900 * 0.6);
    await foundShot(page, "figure-1");

    // `mk:fig2`: the second figure, cut where its caption begins.
    await hover(1);
    const two = await pictured(page);
    expect(two.kind).toBe("figure");
    expect(two.region[1]).toBe(520);
    expect(two.region[3]).toBeGreaterThan(840);
    expect(two.region[3]).toBeLessThan(872);
    await foundShot(page, "figure-2");
    // “Fig. 2” under an unknown name: found by its words.
    await hover(3);
    expect((await pictured(page)).region).toEqual(two.region);

    // 3. `mk:ref38`: entry 38 alone, from its number to the next entry's.
    await hover(2);
    const ref = await pictured(page);
    expect(ref.kind).toBe("reference");
    expect(ref.page).toBe(3);
    // (38) starts at 120 pt, (39) at 154 pt from the top of 792.
    expect(ref.region[1]).toBeGreaterThan(130);
    expect(ref.region[1]).toBeLessThan(145);
    expect(ref.region[3]).toBeGreaterThan(165);
    expect(ref.region[3]).toBeLessThan(185);
    await expect
      .poll(() =>
        page.locator(".pdf-link-preview .pdf-link-line a").textContent(),
      )
      .toBe(REF38_DOI);
    await page
      .locator(".pdf-link-preview")
      .getByRole("button", { name: "加入文献库" })
      .waitFor();
    await foundShot(page, "reference-38");
    // A bare “39” whose destination is the top of the list's page: entry 39.
    await hover(4);
    const ref39 = await pictured(page);
    expect(ref39.kind).toBe("reference");
    expect(ref39.region[1]).toBeGreaterThan(175);
    await page
      .locator(".pdf-link-preview")
      .getByRole("button", { name: "查找此文献…" })
      .waitFor();

    // 4. Pressed, the tint one step deeper; the jump says where, with 返回.
    const at = await hover(1);
    const before = at.y;
    await page.mouse.down();
    expect(await internal.nth(1).getAttribute("data-pressed")).toBe("");
    await page.mouse.up();
    const toast = page.locator(".ui-toast");
    await expect
      .poll(() => toast.locator("span").first().textContent())
      .toBe("已跳到第 2 页");
    await page
      .locator('.reading-pdf-page[data-pdf-page="2"] .reading-pdf-locator')
      .first()
      .waitFor();
    await foundShot(page, "jumped");
    await toast.getByRole("button", { name: "返回" }).click();
    await expect
      .poll(
        async () => Math.abs((await internal.nth(1).boundingBox())!.y - before),
        { timeout: 20_000 },
      )
      .toBeLessThan(40);

    // 5. Right-click a reference entry on the PDF: its own menu.
    await page.mouse.move(10, 10);
    const entry38 = page
      .locator('.reading-pdf-page[data-pdf-page="3"] .textLayer span')
      .filter({ hasText: "Mastalerz" })
      .first();
    await page
      .locator('.reading-pdf-page[data-pdf-page="3"]')
      .evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page
      .locator('.reading-pdf-page[data-pdf-page="3"][data-rendered="true"]')
      .waitFor();
    await entry38.waitFor();
    const menu = page.getByRole("menu");
    const items = () =>
      menu
        .getByRole("menuitem")
        .evaluateAll((all) => all.map((m) => m.textContent?.trim()));
    // The second line of entry 38 belongs to it as well.
    const second = page
      .locator('.reading-pdf-page[data-pdf-page="3"] .textLayer span')
      .filter({ hasText: "onto a second line" })
      .first();
    // Its own part only (spec 1.8.2), its first item once looked up.
    await expect
      .poll(async () => {
        await page.keyboard.press("Escape");
        const b = (await second.boundingBox())!;
        await page.mouse.click(b.x + 20, b.y + b.height / 2, {
          button: "right",
        });
        await menu.waitFor();
        return (await items()).includes("复制参考文献");
      })
      .toBe(true);
    await expect
      .poll(items)
      .toEqual(["加入文献库", "复制参考文献", "复制 DOI"]);
    await page.waitForTimeout(250);
    await foundShot(page, "reference-menu");
    await menu.getByRole("menuitem", { name: "复制参考文献" }).click();
    await expect
      .poll(() =>
        page.evaluate(() => (window as unknown as { copied: string[] }).copied),
      )
      .toEqual([`${REF38} onto a second line. J. Test 2020, 1.`]);
    // Entry 39 has no DOI: 核对 in 指定文献, no DOI to copy.
    const later = page
      .locator('.reading-pdf-page[data-pdf-page="3"] .textLayer span')
      .filter({ hasText: "(39)" })
      .first();
    const b39 = (await later.boundingBox())!;
    await page.mouse.click(b39.x + 30, b39.y + b39.height / 2, {
      button: "right",
    });
    await menu.waitFor();
    expect(await items()).toEqual(["查找此文献…", "复制参考文献"]);
    await page.keyboard.press("Escape");

    // Entry 40 has a doi.org link on its title (with ACS's query): the
    // entry's items first, its DOI from the link without the query, then
    // the link's own items. The link reaches past the entry's words; a
    // right-click on its far end is still on the entry.
    const linked = page.locator(
      '.reading-pdf-page[data-pdf-page="3"] .pdf-link[data-link="external"]',
    );
    await linked.waitFor({ state: "attached" });
    const onTitle = (await linked.boundingBox())!;
    await expect.poll(() => menu.count()).toBe(0);
    await page.mouse.click(
      onTitle.x + onTitle.width - 4,
      onTitle.y + onTitle.height / 2,
      { button: "right" },
    );
    await menu.waitFor();
    await expect
      .poll(items)
      .toEqual([
        "加入文献库",
        "复制参考文献",
        "复制 DOI",
        "打开链接",
        "复制链接地址",
      ]);
    await page.waitForTimeout(250);
    await foundShot(page, "reference-under-link-menu");
    await menu.getByRole("menuitem", { name: "复制 DOI" }).click();
    await expect
      .poll(() =>
        page.evaluate(() => (window as unknown as { copied: string[] }).copied),
      )
      .toContain(LINKED_DOI);
    // Hovered, the link's preview gives the entry's line under its address.
    await page.mouse.move(10, 10);
    await page.mouse.move(
      onTitle.x + onTitle.width / 2,
      onTitle.y + onTitle.height / 2,
    );
    const address = page.locator('.pdf-link-preview[data-link="external"]');
    await expect
      .poll(() => address.locator(".pdf-link-line a").textContent())
      .toBe(LINKED_DOI);
    expect(await address.locator(".pdf-link-address").textContent()).toContain(
      "?urlappend=",
    );
    // Added, the request carries the DOI read from the link (materials
    // 6.4.15), and only then: entry 38's own DOI is the parsed one.
    const added: unknown[] = [];
    await page.route(
      (url) => url.pathname === "/api/library/add-from-reference",
      async (route) => {
        added.push(route.request().postDataJSON());
        await route.fulfill({
          json: {
            result: {
              outcome: "in-library",
              literature_id: paper,
              batch_id: null,
              title: null,
            },
          },
        });
      },
    );
    const box = (await address.boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + 10, { steps: 4 });
    await address.getByRole("button", { name: "加入文献库" }).click();
    await expect
      .poll(() => added)
      .toEqual([
        {
          literature_id: paper,
          reference_id: `${"d".repeat(64)}:3`,
          doi: LINKED_DOI,
        },
      ]);
    await page.mouse.move(10, 10);
    const b38 = (await second.boundingBox())!;
    await page.mouse.click(b38.x + 20, b38.y + b38.height / 2, {
      button: "right",
    });
    await menu.getByRole("menuitem", { name: "加入文献库" }).click();
    await expect
      .poll(() => added[1])
      .toEqual({ literature_id: paper, reference_id: `${"d".repeat(64)}:1` });

    // 6. In the reading copy the entry is its block.
    await page.goto(`${w.origin}/?literature=${paper}&reader=doc`);
    // The paragraph's first copy is the entry's segment.
    const block = page
      .locator(".reader-view:not([hidden]) [data-byte-start]:visible")
      .filter({ hasText: PARAGRAPHS[5]! })
      .first();
    await block.waitFor();
    await block.scrollIntoViewIfNeeded();
    await expect
      .poll(async () => {
        if (await menu.count()) await page.keyboard.press("Escape");
        await expect.poll(() => menu.count()).toBe(0);
        const b = (await block.boundingBox())!;
        await page.mouse.click(b.x + 30, b.y + b.height / 2, {
          button: "right",
        });
        await menu.waitFor();
        return (await items()).includes("复制参考文献");
      })
      .toBe(true);
    // The same menu as on the PDF: the entry's own part only.
    await expect
      .poll(items)
      .toEqual(["加入文献库", "复制参考文献", "复制 DOI"]);
    await menu.getByRole("menuitem", { name: "复制 DOI" }).click();
    await expect
      .poll(() =>
        page.evaluate(() => (window as unknown as { copied: string[] }).copied),
      )
      .toContain(REF38_DOI);
  } finally {
    await w.close();
  }
}, 180_000);

const MENU_SHOTS = process.env.SCIRETRIEVER_PDF_LINKS4_SHOTS;
/** The acs paper open on its reference list's page at `percent`, nothing hovered yet. */
async function acsListAt(
  percent: number,
  before?: (page: Page) => Promise<void>,
) {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    setup: async (env) => env.setText(`# Links\n\n${PARAGRAPHS.join("\n\n")}`),
    core: { sourcePdf: acsPdf(), pageCount: 3 },
  });
  const page = w.page;
  await page.setViewportSize({ width: 1440, height: 900 });
  await acsStructure(page, { ms: 300 });
  await before?.(page);
  // The structure is read once the full text is found, which the reader
  // seeks after the PDF's first page is drawn (spec 6.3).
  const structureRead = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/v1/query/document-annotation",
  );
  await page.goto(
    `${w.origin}/?literature=${w.env.parseRequest.literature_id}&reader=pdf`,
  );
  await page.locator('[data-pdf-page="1"][data-rendered="true"]').waitFor();
  await page.mouse.move(700, 450);
  const header = page.locator(
    ".reader-view:not([hidden]) .reader-page-header-view",
  );
  await expect
    .poll(
      async () => {
        const now = Number(/(\d+)%/u.exec(await header.innerText())?.[1]);
        if (now !== percent)
          await page.keyboard.press(
            now < percent || !now ? "Control+Equal" : "Control+Minus",
          );
        return now;
      },
      { interval: 150 },
    )
    .toBe(percent);
  await page
    .locator('.reading-pdf-page[data-pdf-page="3"]')
    .evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page
    .locator('.reading-pdf-page[data-pdf-page="3"][data-rendered="true"]')
    .waitFor();
  await page
    .locator(
      '.reading-pdf-page[data-pdf-page="3"] .pdf-link[data-link="external"]',
    )
    .waitFor({ state: "attached" });
  await page
    .locator('.reading-pdf-page[data-pdf-page="3"] .textLayer span')
    .filter({ hasText: "Mastalerz" })
    .first()
    .waitFor();
  await (await structureRead).finished();
  await page.waitForTimeout(200);
  const menu = page.getByRole("menu");
  const items = () =>
    menu
      .getByRole("menuitem")
      .evaluateAll((all) => all.map((m) => m.textContent?.trim()));
  return { w, page, menu, items };
}

it("gives a reference entry its own part only, on its words and on the link laid on its title, at 160% (spec 1.8.2)", async () => {
  const { w, page, menu, items } = await acsListAt(160);
  try {
    // The page drawn and its structure read: the first right-click is the entry's.
    const linked = page.locator(
      '.reading-pdf-page[data-pdf-page="3"] .pdf-link[data-link="external"]',
    );
    const title = (await linked.boundingBox())!;
    for (const x of [title.x + title.width / 2, title.x + title.width - 4]) {
      await page.mouse.click(x, title.y + title.height / 2, {
        button: "right",
      });
      await menu.waitFor();
      await expect
        .poll(items)
        .toEqual([
          "加入文献库",
          "复制参考文献",
          "复制 DOI",
          "打开链接",
          "复制链接地址",
        ]);
      await page.keyboard.press("Escape");
      await expect.poll(() => menu.count()).toBe(0);
    }
    // Entry 37 has no DOI: nothing to look up, its part at once.
    const first = (await page
      .locator('.reading-pdf-page[data-pdf-page="3"] .textLayer span')
      .filter({ hasText: "(37)" })
      .first()
      .boundingBox())!;
    await page.mouse.click(first.x + 40, first.y + first.height / 2, {
      button: "right",
    });
    await menu.waitFor();
    expect(await items()).toEqual(["查找此文献…", "复制参考文献"]);
    await page.keyboard.press("Escape");
    await expect.poll(() => menu.count()).toBe(0);
    // Entry 38, as the shot shows it.
    const line = (await page
      .locator('.reading-pdf-page[data-pdf-page="3"] .textLayer span')
      .filter({ hasText: "Mastalerz" })
      .first()
      .boundingBox())!;
    await page.mouse.click(line.x + line.width - 30, line.y + line.height / 2, {
      button: "right",
    });
    await menu.waitFor();
    await expect
      .poll(items)
      .toEqual(["加入文献库", "复制参考文献", "复制 DOI"]);
    await page.waitForTimeout(300);
    if (MENU_SHOTS)
      await page.screenshot({
        path: join(MENU_SHOTS, "reference-menu-160.png"),
      });
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180_000);

it("opens a reference entry's menu at once with “正在查询文献库…” while its paper is looked up, then 加入文献库 in place, at the latest after 1.5 s (spec 1.8.2)", async () => {
  const { w, page, menu, items } = await acsListAt(160);
  try {
    // The library answers late: first in 0.8 s, then in 4 s.
    const slow = { ms: 800 };
    await page.route(
      (url) => url.pathname.endsWith("/search"),
      async (route) => {
        if (route.request().postData()?.includes('"doi"'))
          await new Promise((done) => setTimeout(done, slow.ms));
        await route.continue().catch(() => undefined);
      },
    );
    const line = (await page
      .locator('.reading-pdf-page[data-pdf-page="3"] .textLayer span')
      .filter({ hasText: "Mastalerz" })
      .first()
      .boundingBox())!;
    const open = async () => {
      if (await menu.count()) await page.keyboard.press("Escape");
      await expect.poll(() => menu.count()).toBe(0);
      await page.mouse.click(line.x + 40, line.y + line.height / 2, {
        button: "right",
      });
      await menu.waitFor();
      return Date.now();
    };
    await open();
    // At once: the entry's part, its first item waiting and not to be chosen.
    expect(await items()).toEqual([
      "正在查询文献库…",
      "复制参考文献",
      "复制 DOI",
    ]);
    const looking = menu.getByRole("menuitem", { name: "正在查询文献库…" });
    expect(await looking.getAttribute("aria-disabled")).toBe("true");
    await page.waitForTimeout(300);
    if (MENU_SHOTS)
      await page.screenshot({
        path: join(MENU_SHOTS, "reference-looking.png"),
      });
    const before = (await menu.boundingBox())!;
    // Found: the same item, in place; the menu has not moved.
    await expect
      .poll(items)
      .toEqual(["加入文献库", "复制参考文献", "复制 DOI"]);
    const after = (await menu.boundingBox())!;
    expect(after.x).toBe(before.x);
    expect(after.y).toBe(before.y);

    // No answer in 1.5 s: 加入文献库 all the same.
    slow.ms = 4000;
    const at = await open();
    expect((await items())[0]).toBe("正在查询文献库…");
    await expect
      .poll(async () => (await items())[0], { timeout: 20_000 })
      .toBe("加入文献库");
    const waited = Date.now() - at;
    expect(waited).toBeGreaterThan(1200);
    expect(waited).toBeLessThan(3500);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180_000);

it("reads the structure again after a failed read, after a pause and one request at a time, then finds the entries (spec 1.8.2)", async () => {
  // The reader's own read of the annotation (not the 结构 panel's, which
  // has its own retries) fails the first time; the next ones answer.
  const asked: number[] = [];
  const { w, page, menu, items } = await acsListAt(160, async (page) => {
    await page.addInitScript(() => {
      const fetch = window.fetch;
      window.fetch = function (this: Window, input, init) {
        const url = String(input);
        return fetch.call(
          this,
          url.includes("document-annotation") &&
            new Error().stack?.includes("queryFn")
            ? `${url}${url.includes("?") ? "&" : "?"}panel=1`
            : input,
          init,
        );
      } as typeof window.fetch;
    });
    await page.route(
      (url) =>
        url.pathname === "/api/v1/query/document-annotation" &&
        !url.searchParams.has("panel"),
      async (route) => {
        asked.push(Date.now());
        if (asked.length === 1)
          await route.fulfill({
            status: 503,
            json: { code: "unavailable", reason: "service-unavailable" },
          });
        else await route.fallback();
      },
    );
  });
  try {
    await expect.poll(() => asked.length).toBeGreaterThanOrEqual(1);
    const line = (await page
      .locator('.reading-pdf-page[data-pdf-page="3"] .textLayer span')
      .filter({ hasText: "Mastalerz" })
      .first()
      .boundingBox())!;
    // Right-clicks while the read pauses ask nothing; once it is over, the
    // structure is read again and entry 38 has its own menu.
    await expect
      .poll(
        async () => {
          if (await menu.count()) await page.keyboard.press("Escape");
          await expect.poll(() => menu.count()).toBe(0);
          await page.mouse.click(line.x + 40, line.y + line.height / 2, {
            button: "right",
          });
          await menu.waitFor();
          return (await items()).includes("复制参考文献");
        },
        { timeout: 20_000, interval: 400 },
      )
      .toBe(true);
    await expect
      .poll(items)
      .toEqual(["加入文献库", "复制参考文献", "复制 DOI"]);
    expect(asked.length).toBe(2);
    expect(asked[1]! - asked[0]!).toBeGreaterThanOrEqual(2500);
    // Kept once read: no further request.
    await page.keyboard.press("Escape");
    await page.mouse.click(line.x + 40, line.y + line.height / 2, {
      button: "right",
    });
    await menu.waitFor();
    expect(asked.length).toBe(2);
    expect(w.errors.filter((e) => !/Failed to load resource/u.test(e))).toEqual(
      [],
    );
  } finally {
    await w.close();
  }
}, 180_000);
