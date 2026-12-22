import type { Locator, Page, Request } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parseLiterature } from "@sciretriever/contracts";
import {
  FIXTURE_DOI,
  FIXTURE_LITERATURE,
} from "../../server/src/workbench/synthetic-fixture.js";
import {
  openPage,
  paper,
  query,
  searchPath,
  searchWorkspace,
  text,
  TITLES,
} from "./search-evidence-fixture.js";

// Page specs “‘找’球”: what the library has already, from one real library.
let w: Awaited<ReturnType<typeof searchWorkspace>>;
const ARXIV = {
  id: "00000000-0000-0000-0000-000000910001",
  title: "Learning to plan routes with graph networks",
};
/** Found by a discovery run, not taken into the library until a case does. */
const CANDIDATE = {
  id: "00000000-0000-0000-0000-000000910003",
  title: "Enzymatic routes to azo dyes",
  doi: "10.5555/azo-dyes",
};
beforeAll(async () => {
  w = await searchWorkspace();
  for (const [at, { id, title, identifier }] of [
    { ...ARXIV, identifier: { namespace: "arxiv", value: "2401.01234" } },
    { ...CANDIDATE, identifier: { namespace: "doi", value: CANDIDATE.doi } },
  ].entries())
    await w.env.app.database.putLiterature(
      parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: id,
        meta_literature_id: `00000000-0000-0000-0000-00000081000${at + 1}`,
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title,
          identifiers: [identifier],
        },
      }),
    );
  await w.env.app.database.collectLiteratures([ARXIV.id]);
}, 120_000);
afterAll(async () => {
  await w?.close();
});

interface Asked {
  text: string | null;
  identifiers: { namespace: string; value: string }[];
  collection_scope?: string;
  match_in?: string;
}
const SEARCH = "/api/v1/query/search";
const isSearch = (url: URL) => url.pathname === SEARCH;
const asked = (request: Request) =>
  (request.postDataJSON() as { request: { query: Asked } }).request.query;
/** The ball opened on a page of its own, with the searches it asks for. */
const withBall = (
  use: (f: {
    page: Page;
    panel: Locator;
    box: Locator;
    held: Locator;
    papers: Locator;
    lines: Locator;
    hint: Locator;
    add: Locator;
    paste: (lines: readonly string[]) => Promise<void>;
    searches: Asked[];
  }) => Promise<void>,
  viewport?: { width: number; height: number },
  path = "/",
) =>
  openPage(
    w,
    path,
    async (page) => {
      await page.locator(".paper-row").first().waitFor();
      const panel = page.locator(".find-panel"),
        box = panel.locator("input");
      await page.locator(".find-ball").click();
      await soon(() =>
        box.evaluate((el) => el === document.activeElement),
      ).toBe(true);
      const searches: Asked[] = [];
      page.on("request", (request) => {
        if (isSearch(new URL(request.url()))) searches.push(asked(request));
      });
      const held = panel.locator(".find-held");
      await use({
        page,
        panel,
        box,
        held,
        papers: held.getByRole("listitem"),
        lines: panel.locator(".find-lines li"),
        hint: panel.locator(".find-hint"),
        add: panel.getByRole("button", { name: /^加入/u }),
        paste: (lines) =>
          box.evaluate((el, value) => {
            const data = new DataTransfer();
            data.setData("text/plain", value);
            el.dispatchEvent(
              new ClipboardEvent("paste", {
                clipboardData: data,
                bubbles: true,
                cancelable: true,
              }),
            );
          }, lines.join("\n")),
        searches,
      });
    },
    viewport,
  );
const soon = <T>(read: () => T | Promise<T>) =>
  expect.poll(read, { timeout: 20_000 });
const opened = (page: Page) =>
  new URL(page.url()).searchParams.get("literature");
const focused = (locator: Locator) =>
  locator.evaluate((el) => el === document.activeElement);

it(
  "lists the library's first three papers for the words written, a match in the full text too, and leads to all of them",
  () =>
    withBall(async ({ page, panel, box, held, papers, searches }) => {
      const before = (await panel.boundingBox())!.height;
      await box.fill("retrosynthesis");
      await soon(() => papers.count()).toBe(3);
      // Asked as the palette asks, of the library alone.
      expect(searches).toEqual([
        expect.objectContaining({
          text: "retrosynthesis",
          match_in: "all",
          collection_scope: "collected",
        }),
      ]);
      expect(await held.getByRole("status").textContent()).toBe("库里 7 篇");
      // Emptied, the panel is as it was.
      await box.fill("");
      expect(await held.count()).toBe(0);
      expect((await panel.boundingBox())!.height).toBe(before);
      // Only in this paper's text.
      await box.fill("transition state prediction");
      await soon(() => papers.count()).toBe(1);
      expect(await text(papers)).toBe(
        `${TITLES.flow} Fixture Author · Nature · 2025 已校对`,
      );
      expect(await held.getByRole("link", { name: "全部列出" }).count()).toBe(
        0,
      );
      // Another tab by the middle button; here by a press.
      const [tab] = await Promise.all([
        page.context().waitForEvent("page"),
        papers.getByRole("link").click({ button: "middle" }),
      ]);
      await soon(() => opened(tab)).toBe(paper.flow);
      await tab.close();
      expect(opened(page)).toBeNull();
      await papers.getByRole("link").click();
      await soon(() => opened(page)).toBe(paper.flow);
      // Back in the library, what was written is still there.
      await page.goBack();
      await page.locator(".find-ball").click();
      await soon(() => box.inputValue()).toBe("transition state prediction");
      await box.fill("retrosynthesis");
      await held.getByRole("link", { name: "全部列出" }).click();
      await soon(() => query(page)).toMatchObject({
        text: "retrosynthesis",
        match_in: "all",
        collection_scope: "collected",
      });
      await soon(() => page.locator(".paper-row").count()).toBe(7);
      expect(await page.getByRole("dialog").count()).toBe(0);
    }),
  120_000,
);

it(
  "reads a DOI as itself, and says one line when the library has nothing",
  () =>
    withBall(async ({ box, held, papers, hint, add, searches }) => {
      await box.fill(`https://doi.org/${FIXTURE_DOI}`);
      await soon(() => papers.count()).toBe(1);
      expect(await text(papers)).toContain(FIXTURE_LITERATURE.metadata.title!);
      expect(searches).toEqual([
        expect.objectContaining({
          text: null,
          identifiers: [{ namespace: "doi", value: FIXTURE_DOI }],
          collection_scope: "collected",
        }),
      ]);
      expect(await hint.textContent()).toBe("其中 1 篇库里已有，加入时不重复");
      await box.fill("10.5555/not-in-the-library");
      await soon(() => text(held)).toBe("库里没有找到");
      expect((await held.boundingBox())!.height).toBeLessThanOrEqual(24);
      expect(await add.textContent()).toBe("加入 1 篇");
    }),
  120_000,
);

it(
  "does not count a candidate as in the library",
  () =>
    withBall(async ({ box, held, papers }) => {
      // Papers first, so that “none” is the answer to the candidate's title.
      await box.fill("retrosynthesis");
      await soon(() => papers.count()).toBe(3);
      await box.fill("Biocatalytic retrosynthesis");
      await soon(() => text(held)).toBe("库里没有找到");
    }),
  120_000,
);

it(
  "has a paper as soon as it is taken into the library on the page",
  () =>
    withBall(
      async ({ page, panel, box, held, papers, lines, paste }) => {
        await paste([`doi:${CANDIDATE.doi}`, "PMID: 12345"]);
        await box.fill(CANDIDATE.title);
        await soon(() => text(held)).toBe("库里没有找到");
        expect(await lines.count()).toBe(2);
        const mark = panel.getByRole("link", { name: "库里已有" });
        expect(await mark.count()).toBe(0);
        const row = page.locator(".paper-row", { hasText: CANDIDATE.title });
        await row.hover();
        await row
          .getByRole("button", { name: "加入文献库", exact: true })
          .click();
        await row.getByText("已加入", { exact: true }).waitFor();
        await page.locator(".find-ball").click();
        await soon(() => papers.count()).toBe(1);
        expect(await text(papers)).toContain(CANDIDATE.title);
        await soon(() => mark.count()).toBe(1);
        // Its own detail as well: the reader does not offer to take it in.
        await papers.getByRole("link").click();
        await soon(() => opened(page)).toBe(CANDIDATE.id);
        await page.getByRole("button", { name: "更多", exact: true }).click();
        await page.getByRole("menuitem", { name: "移出文献库…" }).waitFor();
      },
      undefined,
      searchPath(CANDIDATE.title),
    ),
  120_000,
);

it(
  "asks nothing for an address it cannot read, and shows nothing of it",
  () =>
    withBall(async ({ page, box, held, papers, hint, searches }) => {
      await box.fill("retrosynthesis");
      await soon(() => papers.count()).toBe(3);
      await box.fill("https://publisher.example.org/retrosynthesis");
      await soon(() => hint.textContent()).toBe("1 行认不出，加入时跳过");
      expect(await held.count()).toBe(0);
      await page.waitForTimeout(600);
      expect(await held.count()).toBe(0);
      expect(searches.length).toBe(1);
    }),
  120_000,
);

it(
  "gives the box the focus back when the paper that had it leaves the list",
  () =>
    withBall(async ({ page, box, held, papers }) => {
      await box.fill("retrosynthesis");
      await soon(() => papers.count()).toBe(3);
      // Each answer is held until the arrows have gone into the one before.
      let release = () => {};
      let gate = Promise.resolve();
      await page.route(isSearch, async (route) => {
        await gate;
        await route.continue().catch(() => undefined);
      });
      for (const [words, then] of [
        ["robotic platform", TITLES.cited],
        ["superconducting qubits", "库里没有找到"],
      ] as const) {
        gate = new Promise<void>((resolve) => (release = resolve));
        const sent = page.waitForRequest((request) =>
          isSearch(new URL(request.url())),
        );
        await box.fill(words);
        await sent;
        await box.press("ArrowUp");
        expect(await focused(papers.last().getByRole("link"))).toBe(true);
        release();
        await soon(() => text(held)).toContain(then);
        expect(await focused(box)).toBe(true);
      }
    }),
  120_000,
);

it(
  "keeps the year whole where the line is too narrow for the journal",
  () =>
    withBall(
      async ({ box, papers }) => {
        await box.fill("shared benchmarks");
        await papers.first().waitFor();
        const cut = await papers
          .first()
          .locator(".paper-line-citation")
          .evaluate((line) => {
            const [source, year] = [...line.children] as HTMLElement[];
            const inside = (el: Element) =>
              el.getBoundingClientRect().right <=
              line.getBoundingClientRect().right + 1;
            return {
              source: source!.scrollWidth > source!.clientWidth,
              year: year?.textContent,
              inside:
                !!year && inside(year) && year.scrollWidth <= year.offsetWidth,
            };
          });
        expect(cut).toEqual({ source: true, year: " · 2025", inside: true });
      },
      { width: 340, height: 844 },
    ),
  120_000,
);

it(
  "marks the lines the library has, by one request however many lines there are, and says what 加入 does with them",
  () =>
    withBall(
      async ({ page, panel, box, lines, hint, add, paste, searches }) => {
        const link = (line: string) =>
          lines
            .filter({ hasText: line })
            .getByRole("link", { name: "库里已有" });
        await paste([
          `doi:${FIXTURE_DOI}`,
          "arXiv:2401.01234v2",
          "10.5555/not-in-the-library",
          TITLES.flow,
          "https://example.org/a",
        ]);
        await link("arXiv").waitFor();
        expect(
          await panel.getByRole("link", { name: "库里已有" }).count(),
        ).toBe(2);
        expect(await link(FIXTURE_DOI).count()).toBe(1);
        // The title is not asked about.
        expect(
          searches.map((search) => [search.text, search.identifiers.length]),
        ).toEqual([[null, 3]]);
        expect(await hint.textContent()).toBe(
          "其中 2 篇库里已有，加入时不重复；1 行认不出",
        );
        expect(await add.textContent()).toBe("加入 4 篇");
        // Taking a line away asks nothing.
        await box.press("Backspace");
        await soon(() => hint.textContent()).toBe(
          "其中 2 篇库里已有，加入时不重复",
        );
        await paste(Array.from({ length: 196 }, (_, i) => `PMID: ${7000 + i}`));
        await soon(() => add.textContent()).toBe("加入 200 篇");
        await soon(() => searches.length).toBe(2);
        await soon(() => link("arXiv").count()).toBe(1);
        // One line too many: nothing can be handed on, and nothing is asked.
        await box.fill("PMID: 9999");
        await box.press("Enter");
        await soon(() => lines.count()).toBe(201);
        await page.waitForTimeout(600);
        expect(
          searches.filter((search) => search.identifiers.length > 1).length,
        ).toBe(2);
        await link("arXiv").click();
        await soon(() => opened(page)).toBe(ARXIV.id);
      },
    ),
  120_000,
);

it(
  "keeps to the last words written, and the answer before until theirs is there",
  () =>
    withBall(async ({ page, box, held, papers }) => {
      await box.fill("Transformers for organic");
      await soon(() => papers.count()).toBe(1);
      let release = () => {};
      const later = new Promise<void>((resolve) => (release = resolve));
      const failed: string[] = [];
      page.on("requestfailed", (request) => {
        if (isSearch(new URL(request.url())))
          failed.push(asked(request).text ?? "");
      });
      await page.route(isSearch, async (route) => {
        await later;
        await route.continue().catch(() => undefined);
      });
      for (const words of ["robotic", "robotic platform"]) {
        const sent = page.waitForRequest(
          (request) =>
            isSearch(new URL(request.url())) && asked(request).text === words,
        );
        await box.fill(words);
        await sent;
        expect(await text(papers)).toContain(TITLES.abstracted);
      }
      await soon(() => failed).toEqual(["robotic"]);
      release();
      await soon(() => text(papers)).toContain(TITLES.cited);
      // Emptied and written again: nothing of the words before.
      await box.fill("");
      await box.press("z");
      expect(await held.count()).toBe(0);
      await soon(() => text(held)).toBe("库里没有找到");
    }),
  120_000,
);

it(
  "walks up into the papers and back down to the box by the arrows, as they stand on the page; Enter opens one, and in the box still takes the line",
  () =>
    withBall(async ({ page, box, papers, lines }) => {
      await box.fill("retrosynthesis");
      await papers.nth(2).waitFor();
      const link = (at: number) => papers.nth(at).getByRole("link");
      // The last stands next to the box, for the arrows and for Tab.
      for (const [up, down] of [
        ["ArrowUp", "ArrowDown"],
        ["Shift+Tab", "Tab"],
      ] as const) {
        await box.press(up);
        expect(await focused(link(2))).toBe(true);
        await page.keyboard.press(down);
        expect(await focused(box)).toBe(true);
      }
      // ↓ in the box goes nowhere.
      await box.press("ArrowDown");
      expect(await focused(box)).toBe(true);
      await page.keyboard.press("Enter");
      await soon(() => lines.count()).toBe(1);
      expect(opened(page)).toBeNull();
      await box.fill("retrosynthesis");
      await papers.nth(2).waitFor();
      const first = await link(0).getAttribute("href");
      for (const key of ["ArrowUp", "ArrowUp", "ArrowUp", "ArrowUp", "Enter"])
        await page.keyboard.press(key);
      await soon(() => opened(page)).toBe(
        new URL(first!, page.url()).searchParams.get("literature"),
      );
    }),
  120_000,
);

it(
  "keeps the box and the buttons where they are while papers come, change and go",
  () =>
    withBall(async ({ page, panel, box, held, papers, add }) => {
      const places = async () =>
        (await Promise.all([box, add].map((part) => part.boundingBox()))).map(
          (at) => Math.round(at!.y + at!.height),
        );
      // Grown out of the ball first.
      await page.waitForTimeout(700);
      const before = await places(),
        top = (await panel.boundingBox())!.y;
      await box.fill("retrosynthesis");
      await soon(() => papers.count()).toBe(3);
      expect(await places()).toEqual(before);
      expect((await panel.boundingBox())!.y).toBeLessThan(top);
      await box.fill("transition state prediction");
      await soon(() => papers.count()).toBe(1);
      expect(await places()).toEqual(before);
      await box.fill(`https://doi.org/${FIXTURE_DOI}`);
      await soon(() => text(papers)).toContain(
        FIXTURE_LITERATURE.metadata.title!,
      );
      expect(await places()).toEqual(before);
      await box.fill("superconducting qubits");
      await soon(() => text(held)).toBe("库里没有找到");
      expect(await places()).toEqual(before);
      await box.fill("");
      await soon(() => held.count()).toBe(0);
      expect(await places()).toEqual(before);
    }),
  120_000,
);

it(
  "says nothing when the library cannot be asked, and 加入 works as before",
  () =>
    withBall(async ({ page, box, held, hint, lines, add, paste }) => {
      let tried = 0;
      await page.route(isSearch, (route) => {
        tried++;
        return route.abort("failed");
      });
      await box.fill("retrosynthesis model");
      await soon(() => tried).toBe(1);
      await box.fill("");
      await paste([`doi:${FIXTURE_DOI}`, "PMID: 12345"]);
      await soon(() => tried).toBe(2);
      await page.waitForTimeout(300);
      expect(await held.count()).toBe(0);
      expect(await hint.textContent()).toBe("回车或粘贴多行，逐行放进上面");
      const batch = page.waitForRequest((request) =>
        /\/intake\/batches\/[^/]+\/data$/u.test(
          new URL(request.url()).pathname,
        ),
      );
      await add.click();
      expect((await batch).postDataJSON()).toMatchObject({
        request: { data: `doi:${FIXTURE_DOI}\nPMID: 12345` },
      });
      await soon(() => lines.count()).toBe(0);
    }),
  120_000,
);

it(
  "stays within a low window: the papers scroll, the box and the buttons stay in view",
  () =>
    withBall(
      async ({ page, panel, box, held, papers, add, paste }) => {
        await paste(
          Array.from({ length: 12 }, (_, i) => `Synthetic title number ${i}`),
        );
        await box.fill("retrosynthesis");
        await soon(() => papers.count()).toBe(3);
        const scrolls = (part: Locator) =>
          part.evaluate((el) => el.scrollHeight > el.clientHeight + 1);
        for (const height of [560, 440]) {
          await page.setViewportSize({ width: 1280, height });
          await soon(() => scrolls(held)).toBe(true);
          expect(await scrolls(panel)).toBe(false);
          const frame = (await panel.boundingBox())!;
          expect(frame.y).toBeGreaterThanOrEqual(0);
          for (const part of [box, add]) {
            const at = (await part.boundingBox())!;
            expect(at.y).toBeGreaterThan(frame.y);
            expect(at.y + at.height).toBeLessThan(frame.y + frame.height);
          }
        }
      },
      { width: 1280, height: 560 },
    ),
  120_000,
);
