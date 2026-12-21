import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { textAccount } from "../src/app/strings.js";
import { readerPanel, readerTool } from "./reader-controls.js";
import { nextWorkspace, themeShots } from "./next-workspace-fixture.js";

/**
 * The information tab says what a reader asks of the material
 * (reading-experience 1.4 item 5, design core rule 8, Owner 2026-12-12):
 * no technical details, no section-role list; the figures are in the
 * outline (1.6), the original's references in “关联” (3.7), and the
 * identifiers in “更多 → 复制诊断信息” (1.3).
 */
const SHOT = process.env.SCIRETRIEVER_READER_INFORMATION_SHOT;

describe("the material's text line (spec 1.4 item 5)", () => {
  const status = (agent: number, manual: number, layer: number) => ({
    blocks: { agent, manual },
    total_pages: 12,
    text_layer_pages: layer,
    last_manual_edit: manual
      ? { actor_label: "张三", at: "2026-12-01T08:00:00Z" }
      : null,
  });
  it("counts the paragraphs the Agent and people changed, never the parsed blocks", () => {
    expect(
      textAccount({
        level: "proofread",
        long: null,
        status: status(101, 0, 12),
        imageOnlyPages: null,
      }),
    ).toEqual({
      sentence: "已逐页对照 PDF 校对，Agent 改了 101 处，无人工修改",
      scanned: null,
    });
    const edited = textAccount({
      level: "proofread",
      long: null,
      status: status(3, 2, 10),
      imageOnlyPages: null,
    });
    expect(edited.sentence).toMatch(
      /^已逐页对照 PDF 校对，Agent 改了 3 处，人工改了 2 处，最近一次：张三 · .+$/u,
    );
    expect(edited.scanned).toBe("其中 2 页没有自带文字，文字由识别得到");
    // Before the account is read: the level alone.
    expect(
      textAccount({
        level: "proofread",
        long: null,
        status: null,
        imageOnlyPages: null,
      }).sentence,
    ).toBe("已逐页对照 PDF 校对");
  });
  it("says a draft and a long document in their own words", () => {
    expect(
      textAccount({
        level: "draft",
        long: null,
        status: null,
        imageOnlyPages: 3,
      }),
    ).toEqual({
      sentence: "全文未校对",
      scanned: "其中 3 页没有自带文字，文字由识别得到",
    });
    expect(
      textAccount({
        level: "draft",
        long: null,
        status: null,
        imageOnlyPages: 0,
      }).scanned,
    ).toBeNull();
    expect(
      textAccount({
        level: "proofread",
        long: { pages: 287 },
        status: status(0, 0, 12),
        imageOnlyPages: null,
      }).sentence,
    ).toBe("长文档（287 页）· 未逐页校对");
  });
});

/** The version's structure: two figures on page 1 and one reference with a DOI. */
async function structure(page: Page) {
  await page.route(
    (url) => url.pathname === "/api/v1/query/document-annotation",
    async (route) => {
      const request = route.request().postDataJSON() as {
        request: { document_version_id: string };
      };
      const hex = (c: string) => c.repeat(64);
      const section = (section_id: string, role: string) => ({
        section_id,
        role,
        role_source: "arrangement",
        source_leaf_ids: [],
        locked: false,
      });
      const annotation = {
        schema_version: 2,
        annotation_id: hex("a"),
        document_version_id: request.request.document_version_id,
        part: "main",
        arrangement_id: hex("b"),
        method: { generator: "arrangement-v1", method_sha256: hex("c") },
        manual_revision: 0,
        sections: [
          section("results", "results-discussion"),
          section("references", "references"),
        ],
        segment_roles: [
          {
            segment_id: "f1",
            section_id: "results",
            role: "results-discussion",
          },
          {
            segment_id: "t1",
            section_id: "results",
            role: "results-discussion",
          },
          { segment_id: "r1", section_id: "references", role: "references" },
        ],
        figures: [
          {
            object_segment_id: "f1",
            caption_segment_id: null,
            caption_segment_ids: [],
            kind: "figure",
            label: "Figure 1",
            page: 0,
          },
          {
            object_segment_id: "t1",
            caption_segment_id: null,
            caption_segment_ids: [],
            kind: "table",
            label: null,
            page: 0,
          },
        ],
        references: [
          {
            reference_index: 0,
            text: "A. Author, An earlier measurement, J. Test 12 (2020) 34.",
            segment_ids: ["r1"],
            doi: "10.5555/earlier.measurement",
          },
        ],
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

it("answers what a reader asks in 信息, lists figures in the outline and the original's references in 关联, and copies the diagnostics from 更多 (spec 1.3, 1.4, 1.6, 3.7)", async () => {
  const w = await nextWorkspace({ ready: "body" });
  try {
    const id = w.env.parseRequest.literature_id;
    await structure(w.page);
    // The proofread text's account: people changed two paragraphs; one page
    // of the PDF has no text of its own.
    await w.page.route(
      (url) => url.pathname === "/api/v1/query/reading-status",
      async (route) => {
        const response = await route.fetch();
        const value = await response.json();
        value.result.blocks = { parser: 611, agent: 7, manual: 2 };
        value.result.text_layer_pages = value.result.total_pages - 1;
        value.result.last_manual_edit = {
          actor: null,
          actor_label: "本机用户",
          at: "2026-12-01T08:00:00Z",
        };
        await route.fulfill({ response, json: value });
      },
    );
    // Lane 2 (layers, translation, alignment) still running: a quiet note
    // beside the material level, never “正在解析全文” (ADR 0086 §2).
    await w.page.route(
      (url) => url.pathname === "/api/v1/query/read",
      async (route) => {
        const response = await route.fetch();
        const value = await response.json();
        if (value.detail) value.detail.lane2_running = true;
        await route.fulfill({ response, json: value });
      },
    );
    await w.page.addInitScript(() => {
      const copied: string[] = [];
      (window as unknown as { copied: string[] }).copied = copied;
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
    await w.page.setViewportSize({ width: 1600, height: 1000 });
    await w.page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await w.page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    const info = await readerPanel(w.page, "信息");
    const archive = info.locator(".reader-info-archive");
    await expect
      .poll(() => archive.innerText())
      .toContain("Agent 改了 7 处，人工改了 2 处，最近一次：本机用户 · ");
    // The material level first, in the status colours (design core rule 5).
    const level = archive.locator(".reader-material-level");
    expect(await level.locator(".paper-status").innerText()).toMatch(
      /^已校对/u,
    );
    expect(await level.locator(".paper-status").getAttribute("data-tone")).toBe(
      "done",
    );
    expect(await level.innerText()).toContain("译文与配号仍在生成");
    await themeShots(
      w.page,
      process.env.SCIRETRIEVER_FE_E_SHOTS,
      "fe-e-reader",
      {
        "fe-e-reader-information": info,
      },
    );
    const text = await archive.innerText();
    expect(text).toMatch(/原始 PDF · \d+ 页/u);
    expect(text).toContain("已逐页对照 PDF 校对");
    expect(text).toContain("其中 1 页没有自带文字，文字由识别得到");
    // The layers' row is there (it was never passed before, Owner
    // 2026-12-12): the fixture's paper is too short for them (spec 3.9).
    expect(text).toContain("概览与脉络：这篇太短，不提供概览与脉络");
    // No parsed block counts, no technical details, no section roles.
    expect(text).not.toContain("611");
    expect(text).not.toContain("解析");
    for (const gone of ["技术详情", "章节角色", "文字来源", "图表资源"])
      expect(await info.innerText()).not.toContain(gone);
    // 语言 is the language's name, not its code (“en”).
    const language = info
      .locator(".reader-fields > div")
      .filter({ has: w.page.locator("dt", { hasText: /^语言$/u }) });
    expect(await language.locator("dd").innerText()).toBe("英语");
    expect(await info.getByRole("button", { name: "技术详情" }).count()).toBe(
      0,
    );
    await info.getByRole("button", { name: "编辑书目", exact: true }).waitFor();
    await info
      .getByRole("button", { name: "重新处理…", exact: true })
      .waitFor();
    if (SHOT) await info.screenshot({ path: SHOT });

    // 目录: “图表 · 2” after the headings; a figure opens the PDF on its page.
    await readerTool(w.page, "显示目录");
    const outline = w.page.getByRole("navigation", {
      name: "文档目录",
      exact: true,
    });
    const figures = outline.getByRole("region", { name: "图表" });
    await figures.getByRole("heading", { name: "图表 · 2" }).waitFor();
    expect(
      await figures.locator(".reader-outline-entry").allInnerTexts(),
    ).toEqual(["Figure 1 · 第 1 页", "表 1 · 第 1 页"]);
    await figures
      .getByRole("button", { name: "Figure 1 · 第 1 页", exact: true })
      .click();
    await expect
      .poll(() => {
        const url = new URL(w.page.url());
        return [
          url.searchParams.get("reader"),
          url.searchParams.get("page"),
        ].join("|");
      })
      .toBe("pdf|1");

    // 关联: the original's references, folded under their count.
    const relations = await readerPanel(w.page, "关联");
    const references = relations.getByRole("region", {
      name: "原文参考文献",
    });
    await references
      .getByRole("button", { name: "原文参考文献 · 1", exact: true })
      .click();
    await references.getByText("An earlier measurement").waitFor();
    await references
      .getByRole("button", { name: "在文献库中查找", exact: true })
      .waitFor();

    // 更多: “复制诊断信息” last before “键盘快捷键”.
    await w.page.getByRole("button", { name: "更多", exact: true }).click();
    const items = await w.page.getByRole("menuitem").allInnerTexts();
    const at = items.findIndex((item) => item.startsWith("复制诊断信息"));
    expect(at).toBeGreaterThan(0);
    expect(items[at + 1]).toMatch(/^键盘快捷键/u);
    expect(at + 2).toBe(items.length);
    await w.page
      .getByRole("menuitem", { name: "复制诊断信息", exact: true })
      .click();
    await w.page.getByText("已复制诊断信息", { exact: true }).waitFor();
    const copied = await w.page.evaluate(
      () => (window as unknown as { copied: string[] }).copied,
    );
    const diagnostics = JSON.parse(copied.at(-1)!) as Record<string, unknown>;
    expect(diagnostics.literature_id).toBe(id);
    expect(diagnostics.metadata_revision).toEqual(expect.any(Number));
    expect(diagnostics.metadata_sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(diagnostics.document_version_id).toEqual(expect.any(String));
    expect(diagnostics.representation_sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(w.errors).toEqual([]);
  } finally {
    await w.page.unrouteAll({ behavior: "wait" });
    await w.close();
  }
}, 120000);
