import type { Page } from "playwright";
import {
  layoutItem,
  layoutPage,
  letterPoints,
  translatedLayout,
} from "./stored-translation.js";

export const PDF_PAGE_1_SHEET = '.reading-pdf-page[data-pdf-page="1"]';
export const PDF_PAGE_1_SPANS = `${PDF_PAGE_1_SHEET} .textLayer span`;

type Box = [number, number, number, number];

async function spanUnionBox(
  page: Page,
  starts: string[],
  options: { pad: number; round: boolean; leafSpansOnly: boolean },
): Promise<Box> {
  return page.evaluate(
    ({ sheetSel, spansSel, starts, pad, round, leafSpansOnly }) => {
      const sheet = document.querySelector(sheetSel)!.getBoundingClientRect();
      const boxes = [...document.querySelectorAll<HTMLElement>(spansSel)]
        .filter((s) => !leafSpansOnly || !s.querySelector("span"))
        .filter((s) => starts.some((w) => (s.textContent ?? "").startsWith(w)))
        .map((s) => s.getBoundingClientRect());
      const scale = (v: number, origin: number, size: number) => {
        const raw = ((v - origin) / size) * 1000;
        return round ? Math.round(raw) : raw;
      };
      return [
        scale(Math.min(...boxes.map((b) => b.left)), sheet.left, sheet.width) -
          pad,
        scale(Math.min(...boxes.map((b) => b.top)), sheet.top, sheet.height) -
          pad,
        scale(Math.max(...boxes.map((b) => b.right)), sheet.left, sheet.width) +
          pad,
        scale(
          Math.max(...boxes.map((b) => b.bottom)),
          sheet.top,
          sheet.height,
        ) + pad,
      ] as [number, number, number, number];
    },
    {
      sheetSel: PDF_PAGE_1_SHEET,
      spansSel: PDF_PAGE_1_SPANS,
      starts,
      ...options,
    },
  );
}

/** The padded, rounded box of page 1 spans starting with each of `starts`, in 0–1000 coordinates. */
export const regionOf = (page: Page, starts: string[]) =>
  spanUnionBox(page, starts, { pad: 2, round: true, leafSpansOnly: false });

/** The union, in US-letter page points, of page 1 leaf spans starting with one of `starts`. */
export const pointsOf = async (page: Page, starts: string[]): Promise<Box> =>
  letterPoints(
    await spanUnionBox(page, starts, {
      pad: 0,
      round: false,
      leafSpansOnly: true,
    }),
  );

interface FulltextPageRequest {
  literature_id: string;
  page_index: number;
}

/** Intercept `/api/translation/fulltext/page` and fulfill with the given blocks (and optional alignments). */
export function serveFulltextPage(
  page: Page,
  build:
    | unknown[]
    | ((request: FulltextPageRequest) => {
        blocks: unknown[];
        alignments?: Record<string, unknown>;
      }),
) {
  return page.route(
    (url) => url.pathname === "/api/translation/fulltext/page",
    async (route) => {
      const request = route.request().postDataJSON() as FulltextPageRequest;
      const body =
        typeof build === "function" ? build(request) : { blocks: build };
      await route.fulfill({
        json: {
          page: {
            literature_id: request.literature_id,
            page_index: request.page_index,
            target_language: "zh-Hans",
            model: null,
            saved: true,
            state: "complete",
            ...body,
          },
        },
      });
    },
  );
}

/** Set up the standard two-group translated layout (`top` covering Synthetic+DOI, `below` covering Version). */
export async function setupTitleAndVersionLayout(
  page: Page,
  belowRegion?: readonly number[],
) {
  const title = letterPoints(await regionOf(page, ["Synthetic"]));
  const doi = letterPoints(await regionOf(page, ["DOI"]));
  const version = letterPoints(
    belowRegion ?? (await regionOf(page, ["Version"])),
  );
  await translatedLayout(page, {
    pages: [
      layoutPage(1, [
        {
          box: [title[0], title[1], 560, doi[3] + 4],
          items: [
            layoutItem("top", [title, doi], {
              right_x: 560,
              font_size: 14,
              line_pitch: 24,
            }),
          ],
        },
        {
          box: [version[0], version[1], 560, version[3] + 12],
          items: [
            layoutItem("below", [version], { right_x: 560, font_size: 14 }),
          ],
        },
      ]),
    ],
  });
}

/** Intercept `navigator.clipboard.writeText` in page init scripts without touching the host clipboard. */
export async function installClipboardCapture(page: Page) {
  await page.addInitScript(() => {
    const list: string[] = [];
    (window as unknown as { copied: string[] }).copied = list;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (text: string) => {
          list.push(text);
          return Promise.resolve();
        },
      },
    });
  });
  return () =>
    page.evaluate(() => (window as unknown as { copied: string[] }).copied);
}
