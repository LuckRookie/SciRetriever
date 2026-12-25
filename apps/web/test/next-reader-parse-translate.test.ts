import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { draftPdf, formDraft, proofreadDraft } from "./draft-fixture.js";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { readerBall, readerLanguage, readerView } from "./reader-controls.js";
import {
  layoutItem,
  layoutPage,
  pagesPdf,
  storedTranslation,
  translatedLayout,
} from "./stored-translation.js";

/**
 * ADR 0089: a paper is parsed and translated at once. The full text comes
 * up in the open reader, what is translated shows as it comes, with the
 * place kept, and what is read is said to come from an unproofread text.
 * Screenshots go to SCIRETRIEVER_READ_FIRST_SHOTS when it is set.
 */
const SHOTS = process.env.SCIRETRIEVER_READ_FIRST_SHOTS;
async function shot(page: Page, name: string, widths = [1440, 2000]) {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  const size = page.viewportSize()!;
  for (const width of widths) {
    await page.setViewportSize({ width, height: width === 2000 ? 1100 : 900 });
    await page.waitForTimeout(700);
    await page.screenshot({ path: join(SHOTS, `${name}-${width}.png`) });
  }
  await page.setViewportSize(size);
  await page.waitForTimeout(300);
}

/** A paper's paragraphs with their translations. */
const PAPER: readonly (readonly [string, string])[] = [
  [
    "Cooling rate and grain size in cast aluminium alloys",
    "冷却速率与铸造铝合金的晶粒尺寸",
  ],
  [
    "Grain size sets the strength of a cast alloy, and the cooling rate sets the grain size. How far one can be predicted from the other is still open, because most reported rates are averages over a whole casting.",
    "晶粒尺寸决定铸造合金的强度，而冷却速率决定晶粒尺寸。由其中一个能在多大程度上预测另一个，至今尚无定论，因为已报道的速率大多是整个铸件的平均值。",
  ],
  [
    "We cast plates of four thicknesses in the same mould material and recorded the temperature at nine points in each plate. The local rate was taken from the slope just above the solidus.",
    "我们用同一种铸型材料浇铸了四种厚度的板材，并在每块板的九个位置记录温度。局部冷却速率取固相线以上一段的斜率。",
  ],
  [
    "The mean grain diameter fell from 210 to 38 micrometres as the local rate rose from 0.4 to 22 kelvin per second. A power law with an exponent of minus 0.41 describes all thirty-six points.",
    "局部冷却速率由 0.4 K/s 升至 22 K/s 时，平均晶粒直径由 210 μm 降至 38 μm。指数为 −0.41 的幂律可以描述全部三十六个数据点。",
  ],
  [
    "Points near the mould wall lie above the curve. There the melt was still moving when it froze, and the measured slope mixes conduction with the heat carried by the flow.",
    "靠近型壁的数据点位于曲线上方。该处熔体凝固时仍在流动，测得的斜率同时包含热传导与流动带走的热量。",
  ],
  [
    "Averaging the rate over the plate, as earlier work did, spreads the same data over a factor of three. The disagreement between earlier exponents is of this size.",
    "若像以往工作那样对整块板取平均速率，同一组数据的离散会达到三倍，此前各项研究所得指数之间的分歧正与此相当。",
  ],
  [
    "The local rate is therefore enough to predict the grain size away from the wall. Within two millimetres of it, the flow has to be measured as well.",
    "因此在远离型壁处，仅凭局部冷却速率即可预测晶粒尺寸；距型壁两毫米以内，还必须同时测量流动。",
  ],
];
const TEXT = [
  `# ${PAPER[0]![0]}`,
  ...PAPER.slice(1).map(([source]) => source),
].join("\n\n");
const WORDS = PAPER.map(([, translation]) => translation);

/** The paper as a two-page PDF: where each of its lines stands. */
const LINE = 15,
  SIZE = 11;
function wrap(text: string, width = 84): string[] {
  const lines: string[] = [];
  for (const word of text.split(" "))
    if (lines.length && `${lines.at(-1)} ${word}`.length <= width)
      lines[lines.length - 1] += ` ${word}`;
    else lines.push(word);
  return lines;
}
const placed = (() => {
  const out: { page: number; y: number; lines: string[]; size: number }[] = [];
  PAPER.forEach(([source], i) => {
    const page = i < 4 ? 1 : 2,
      before = out.filter((p) => p.page === page).at(-1),
      y = before ? before.y - before.lines.length * LINE - 24 : 700;
    out.push({ page, y, lines: wrap(source), size: i ? SIZE : 17 });
  });
  return out;
})();
/** The PDF with the lines of the paragraphs `kept` says; the others are gone. */
const paperPdf = (kept: (index: number) => boolean) =>
  pagesPdf(
    [1, 2].map((page) =>
      placed.flatMap((p, i) =>
        p.page === page && kept(i)
          ? p.lines.map(
              (text, n) =>
                `BT /F1 ${p.size} Tf 78 ${p.y - n * LINE} Td (${text}) Tj ET`,
            )
          : [],
      ),
    ),
  );
const widthOf = (text: string, size: number) => text.length * size * 0.44;
const boxes = (index: number) =>
  placed[index]!.lines.map((text, n) => {
    const { y, size } = placed[index]!,
      base = 792 - (y - n * LINE);
    return [
      78,
      base - size * 0.75,
      Math.min(534, 78 + widthOf(text, size)),
      base + size * 0.25,
    ] as [number, number, number, number];
  });

/** The page's own list has the task. */
const listed = async (page: Page, job: string) => {
  await page.waitForResponse(
    async (r) =>
      new URL(r.url()).pathname === "/api/tasks" &&
      (await r.text()).includes(job),
    { timeout: 20_000 },
  );
};
const line = (page: Page) =>
  page.locator(".reader-view:not([hidden]) .reader-page-header-line-text");
const view = ".reader-view:not([hidden])[data-view='doc']";
const block = (page: Page, text: string) =>
  page
    .locator(`${view} article > section[data-byte-start]`)
    .filter({ hasText: text })
    .first();

it("reads an unproofread text while it is being translated: paragraphs come in their place, the text and the reading line stay, and the note says what it was translated from with 校对全文 (ADR 0089)", async () => {
  const w = await nextWorkspace({ ready: "body", setup: draftPdf });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    const fake = await storedTranslation(page, {
      state: "partial",
      words: WORDS,
    });
    fake.from = "draft";
    fake.live = { done: 3, units: 16 };
    await formDraft(w, TEXT);
    await page.evaluate(() =>
      localStorage.setItem(
        "sciretriever:react:sciretriever:reader:text-mode:v1",
        "translation",
      ),
    );
    await page.goto(`${w.origin}/?literature=${missingId}&reader=doc`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    const article = page.locator(`${view} article`);
    await expect
      .poll(() => article.getAttribute("data-text-mode"))
      .toBe("translation");
    // How far it is, where the header says states; the ball can be pressed.
    await expect.poll(() => line(page).innerText()).toBe("正在翻译 3 / 16 段");
    expect(
      await readerBall(page, "translate").getAttribute("aria-disabled"),
    ).toBeNull();
    // Done: read in translation. Not yet: the original, nothing said of it.
    const second = block(page, PAPER[2]![0]),
      fifth = block(page, PAPER[5]![0]);
    expect(await second.locator(".reading-translation").innerText()).toBe(
      WORDS[2],
    );
    expect(await fifth.locator(":scope > p").isVisible()).toBe(true);
    expect(await fifth.locator(".reading-translation").count()).toBe(0);
    expect(await page.locator(`${view} .reading-untranslated`).count()).toBe(0);
    const note = page.locator(`${view} .reading-long-document`);
    expect(await note.innerText()).toMatch(
      /^译自未校对的全文：可能有误；以 PDF 为准\s*校对全文$/u,
    );
    await shot(page, "reader-doc-translating");

    // More comes: in its place, the text not built again, the line kept.
    await article.evaluate((el) => ((el as HTMLElement).dataset.kept = "yes"));
    await fifth.evaluate((el) => {
      const body = el.closest<HTMLElement>(".reading-scroll")!;
      body.scrollTop +=
        el.getBoundingClientRect().top -
        body.getBoundingClientRect().top -
        body.clientHeight * 0.26;
    });
    await page.waitForTimeout(300);
    const top = () => fifth.evaluate((el) => el.getBoundingClientRect().top);
    const before = await top();
    // Text selected in a paragraph not translated yet, being read closely.
    const fourth = block(page, PAPER[4]![0]);
    await fourth.evaluate((el) =>
      getSelection()!.selectAllChildren(el.querySelector(":scope > p")!),
    );
    const selected = () => page.evaluate(() => getSelection()!.toString());
    expect(await selected()).toContain("Points near the mould wall");
    fake.live = { done: 5, units: 16 };
    await expect
      .poll(() => line(page).innerText(), { timeout: 20_000 })
      .toBe("正在翻译 5 / 16 段");
    await block(page, PAPER[3]![0]).locator(".reading-translation").waitFor();
    await page.waitForTimeout(300);
    // It stays as it is, with the selection, until that is let go.
    expect(await fourth.locator(".reading-translation").count()).toBe(0);
    expect(await selected()).toContain("Points near the mould wall");
    await page.evaluate(() => getSelection()!.removeAllRanges());
    await fourth.locator(".reading-translation").waitFor();
    await page.waitForTimeout(300);
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2);
    expect(await article.getAttribute("data-kept")).toBe("yes");

    // Finished: every paragraph, and the header has nothing left to say.
    fake.live = null;
    fake.state = "complete";
    await fifth.locator(".reading-translation").waitFor({ timeout: 20_000 });
    await expect.poll(() => line(page).count()).toBe(0);
    expect(await article.getAttribute("data-kept")).toBe("yes");
    await shot(page, "reader-doc-translated");

    // The original of the same text, and the way to have it proofread.
    await readerLanguage(page, "original");
    await expect
      .poll(() => note.innerText())
      .toMatch(/^全文 · 未校对：文字可能含解析错误；以 PDF 为准\s*校对全文$/u);
    await note.getByRole("button", { name: "校对全文" }).click();
    const dialog = page.getByRole("dialog", { name: "解析全文" });
    await dialog.waitFor();
    expect(
      await dialog
        .getByRole("tab", { name: "解析并校对" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);

it("shows the first full text in the reader that is open on the PDF, without a reload and without touching the PDF (ADR 0089)", async () => {
  const w = await nextWorkspace({ ready: "body", setup: draftPdf });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${w.origin}/?literature=${missingId}`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await expect.poll(() => line(page).innerText()).toBe("尚未生成读本");
    expect(await readerBall(page, "read").count()).toBe(0);
    const sheet = page.locator('.reading-pdf-page[data-pdf-page="1"]').first();
    await sheet.locator("canvas").first().waitFor();
    await sheet.evaluate((el) => ((el as HTMLElement).dataset.kept = "yes"));
    // The page sees the task before it ends, as one that parses a real PDF.
    await formDraft(w, TEXT, (job) => listed(page, job));
    await readerBall(page, "read").waitFor({ timeout: 45_000 });
    await expect.poll(() => line(page).count()).toBe(0);
    expect(await sheet.getAttribute("data-kept")).toBe("yes");
    // It is the paper's first text, no “new version” of one.
    expect(await page.getByText("有新版本文本").count()).toBe(0);
    await readerView(page, "doc");
    await block(page, PAPER[1]![0]).waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);

it("lays the PDF's translated page out again as more of it is translated, its clean page and its words changing together (ADR 0089)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    // The fixture parses every PDF to as many pages.
    core: {
      pageCount: 2,
      sourcePdf: pagesPdf(
        ["one", "two"].map((n) => [`BT /F1 12 Tf 78 700 Td (Page ${n}) Tj ET`]),
      ),
    },
    setup: async (env) => {
      await env.app.maintenance!.ingestPdf({
        literature_id: missingId,
        bytes: paperPdf(() => true),
      });
    },
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    const fake = await storedTranslation(page, {
      state: "partial",
      words: WORDS,
    });
    fake.from = "draft";
    let done = 2;
    const live = (n: number) => {
      done = n;
      fake.live = { done: n, units: 16 };
    };
    live(2);
    await page.route(
      (url) => url.pathname === "/api/translation/fulltext",
      (route) =>
        route.fulfill({
          json: {
            summary: {
              literature_id: missingId,
              target_language: "zh-Hans",
              page_count: 2,
              pages: [0, 1].map((page_index) => ({
                page_index,
                blocks: 4,
                saved: true,
              })),
              state: fake.state,
              ...(fake.live ? { in_progress: true } : {}),
              source_level: "draft",
            },
          },
        }),
    );
    await page.route(
      (url) => url.pathname === "/api/translation/fulltext/page",
      async (route) => {
        const { page_index } = route.request().postDataJSON() as {
          page_index: number;
        };
        await route.fulfill({
          json: {
            page: {
              literature_id: missingId,
              page_index,
              target_language: "zh-Hans",
              model: null,
              saved: true,
              state: fake.state,
              ...(fake.live ? { in_progress: true } : {}),
              source_level: "draft",
              blocks: PAPER.flatMap(([source, translation], i) =>
                placed[i]!.page === page_index + 1
                  ? [
                      {
                        leaf_id: `p${i}`,
                        type: i ? "text" : "title",
                        role: i ? "body" : "title",
                        region: null,
                        placement: "text-layer",
                        source,
                        translation: i < done ? translation : null,
                      },
                    ]
                  : [],
              ),
            },
          },
        });
      },
    );
    let hold: Promise<void> | null = null;
    const asked = await translatedLayout(page, {
      key: () => done.toString(16).padStart(64, "0"),
      held: async () => {
        await hold;
      },
      pages: () =>
        [1, 2].map((n) =>
          layoutPage(
            n,
            placed.flatMap((p, i) => {
              if (p.page !== n || i >= done) return [];
              const lines = boxes(i);
              return [
                {
                  box: [78, lines[0]![1], 534, lines.at(-1)![3] + 8] as [
                    number,
                    number,
                    number,
                    number,
                  ],
                  items: [
                    layoutItem(`p${i}`, lines, {
                      right_x: 534,
                      font_size: p.size,
                      line_pitch: LINE,
                      bold: !i,
                      align: i ? "justify" : "left",
                    }),
                  ],
                },
              ];
            }),
          ),
        ),
      clean: () => paperPdf((i) => i >= done),
    });
    await formDraft(w, TEXT);
    await page.goto(`${w.origin}/?literature=${missingId}&reader=pdf`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await expect.poll(() => line(page).innerText()).toBe("正在翻译 2 / 16 段");
    await readerLanguage(page, "bilingual");
    const twin = page.locator(
      '.reading-pdf-page[data-pdf-page="1"] > .ft-twin',
    );
    const words = (i: number) => twin.locator(`[data-leaf-id="p${i}"]`);
    await words(1).waitFor();
    expect(await words(2).count()).toBe(0);
    expect(await twin.locator(".ft-unplaced, .ft-kept").count()).toBe(0);
    const header = page.locator(
      ".reader-view:not([hidden]) .reader-page-header",
    );
    expect(await header.innerText()).toContain("译自未校对的全文");
    await header.getByRole("button", { name: "校对全文" }).waitFor();
    await shot(page, "reader-pdf-translating");

    // The third paragraph is done. Its clean page is on its way: the page
    // keeps what it had, and changes all at once when that is there.
    let release!: () => void;
    hold = new Promise((resolve) => (release = resolve));
    const clean = asked.clean.length;
    await words(1).evaluate((el) => ((el as HTMLElement).dataset.kept = "yes"));
    live(3);
    await expect
      .poll(() => asked.clean.length, { timeout: 20_000 })
      .toBeGreaterThan(clean);
    await page.waitForTimeout(500);
    expect(await words(1).isVisible()).toBe(true);
    expect(await words(2).count()).toBe(0);
    release();
    hold = null;
    await words(2).waitFor();
    expect(await words(2).innerText()).toBe(WORDS[2]);
    expect(await words(1).count()).toBe(1);

    // To the end: the other page follows when it is turned to.
    fake.live = null;
    fake.state = "complete";
    done = PAPER.length;
    await words(3).waitFor({ timeout: 20_000 });
    await expect.poll(() => line(page).count()).toBe(0);
    await page
      .locator('.reading-pdf-page[data-pdf-page="2"]')
      .first()
      .evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page
      .locator('.reading-pdf-page[data-pdf-page="2"] [data-leaf-id="p6"]')
      .first()
      .waitFor({ timeout: 20_000 });
    await page
      .locator('.reading-pdf-page[data-pdf-page="1"]')
      .first()
      .evaluate((el) => el.scrollIntoView({ block: "start" }));
    await shot(page, "reader-pdf-translated");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 150_000);

it("offers the proofread text when it comes, and 切换 stays at the paragraph being read (ADR 0089)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    layers: false,
    setup: draftPdf,
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    const text = [
      "# Long draft",
      ...Array.from(
        { length: 30 },
        (_, i) => `Draft paragraph ${i}: ${PAPER[1 + (i % 6)]![0]}`,
      ),
    ].join("\n\n");
    await formDraft(w, text);
    await page.goto(`${w.origin}/?literature=${missingId}&reader=doc`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    const read = block(page, "Draft paragraph 17:");
    await read.evaluate((el) => {
      const body = el.closest<HTMLElement>(".reading-scroll")!;
      body.scrollTop +=
        el.getBoundingClientRect().top -
        body.getBoundingClientRect().top -
        body.clientHeight * 0.28;
    });
    await page.waitForTimeout(600);
    const top = () => read.evaluate((el) => el.getBoundingClientRect().top);
    const before = await top();
    await proofreadDraft(w, (job) => listed(page, job));
    await expect
      .poll(() => line(page).allInnerTexts(), { timeout: 30_000 })
      .toEqual(["有新版本文本。"]);
    // Only offered: the text read stays where it is, unproofread as it was.
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2);
    const level = page.locator(`${view} .reader-page-header-view`);
    expect(await level.innerText()).toBe("全文 · 未校对");
    await page.getByRole("button", { name: "切换", exact: true }).click();
    await expect
      .poll(() => level.innerText(), { timeout: 20_000 })
      .toBe("全文 · 已校对");
    await page.waitForTimeout(600);
    // The same paragraph is still at the reading line.
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(60);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);
