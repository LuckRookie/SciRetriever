import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { LAYERS_PARAGRAPHS, LAYERS_TEXT } from "./stored-layers.js";

/**
 * The full text numbers its paragraphs as the reads do (technical 04 §3.5,
 * reading-experience 3.4): a paragraph's number is its first segment's
 * place in the version, from 1. A paragraph joined from two segments
 * counts both, and an empty object segment between two blocks counts,
 * though neither makes a block of its own.
 */
interface Segment {
  segment_id: string;
  kind: string;
  section_id: string | null;
  start_utf8: number;
  end_utf8: number;
}
const utf8 = (s: string) => new TextEncoder().encode(s).length;

it("numbers each paragraph by its first segment, as the reads do (technical 04 §3.5)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(LAYERS_TEXT),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    const first = LAYERS_PARAGRAPHS[0]!;
    // Where the first paragraph's second sentence begins, in the text.
    const split = utf8(
      LAYERS_TEXT.slice(0, LAYERS_TEXT.indexOf("Earlier reports measured")),
    );
    let served: Segment[] = [];
    await page.route(
      (url) => url.pathname === "/api/v1/query/document-segments",
      async (route) => {
        const response = await route.fetch();
        const value = await response.json();
        const list = value.result.segments as Segment[];
        const before = list.length;
        const at = list.findIndex(
          (s) => s.start_utf8 < split && s.end_utf8 > split,
        );
        if (at > 0) {
          const s = list[at]!,
            heading = list[at - 1]!;
          // The paragraph joined from two segments (two pages, say), and
          // an empty object segment before it.
          list.splice(
            at,
            1,
            { ...s, end_utf8: split },
            { ...s, segment_id: `${s.segment_id}-b`, start_utf8: split },
          );
          if (heading.end_utf8 < s.start_utf8)
            list.splice(at, 0, {
              segment_id: "fixture-empty-object",
              kind: "image",
              section_id: s.section_id,
              start_utf8: heading.end_utf8,
              end_utf8: s.start_utf8,
            });
        }
        value.result.total += list.length - before;
        served = list;
        await route.fulfill({ response, json: value });
      },
    );
    await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    const article = page.locator(".reader-view:not([hidden]) article");
    await article.locator("section[data-paragraph]").first().waitFor();
    expect(served.some((s) => s.segment_id === "fixture-empty-object")).toBe(
      true,
    );
    const numberOf = (text: string) =>
      article
        .locator("section[data-byte-start]", { hasText: text })
        .first()
        .getAttribute("data-paragraph");
    // The heading is ¶1, the empty object ¶2, the joined paragraph ¶3 and
    // ¶4; the next paragraph is ¶5.
    expect(await numberOf(first.slice(0, 40))).toBe("3");
    expect(await numberOf(LAYERS_PARAGRAPHS[1]!.slice(0, 40))).toBe("5");
    // Every numbered block carries its first segment's number.
    const blocks = await article
      .locator("section[data-paragraph]")
      .evaluateAll((els) =>
        els.map((el) => [
          Number((el as HTMLElement).dataset.byteStart),
          Number((el as HTMLElement).dataset.byteEnd),
          Number((el as HTMLElement).dataset.paragraph),
        ]),
      );
    for (const [start, end, n] of blocks)
      expect(n).toBe(
        served.findIndex((s) => s.start_utf8 < end! && s.end_utf8 > start!) + 1,
      );
  } finally {
    await w.close();
  }
}, 120_000);
