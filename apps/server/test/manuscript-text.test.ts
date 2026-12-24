import type { WritingAgentManuscript } from "@sciretriever/contracts";
import { describe, expect, it } from "vitest";
import { placesIn } from "../src/mcp/manuscript/citations.js";
import { Draft, sectionLine } from "../src/mcp/manuscript/draft.js";
import { locate } from "../src/mcp/manuscript/quote.js";
import { countCitations } from "../src/writing/latex.js";

const draftOf = (text: string) =>
  new Draft({
    manuscript: {
      files: [{ file_id: "0", path: "main.tex", kind: "text" }],
      main_file: "0",
    },
    texts: [{ file_id: "0", text }],
  } as unknown as WritingAgentManuscript);
/** Seconds of the process that serves everybody; far above what it takes. */
const LONGEST = 5_000;
function inTime<T>(work: () => T): T {
  const at = performance.now();
  const done = work();
  expect(performance.now() - at).toBeLessThan(LONGEST);
  return done;
}

describe("a manuscript written to be slow holds nobody up", () => {
  it.each([
    "\\cite[",
    "\\section[",
    "\\ref[",
    "\\bibitem[",
    "\\cite[a]\\cite[",
  ])(
    "of nothing but %s",
    (piece) => {
      const text = piece.repeat(Math.ceil((240 * 1024) / piece.length));
      inTime(() => {
        const draft = draftOf(text);
        expect(draft.sections.map(sectionLine)).toEqual([]);
        expect(placesIn(draft.whole)).toEqual([]);
        expect(
          countCitations([
            { file_id: "0", path: "main.tex", kind: "text", text },
          ] as unknown as Parameters<typeof countCitations>[0]),
        ).toEqual({ cited: 0, missing: 0 });
      });
    },
    120_000,
  );

  it("of a thousand sentences without a paragraph", () => {
    const text = Array.from(
      { length: 7_000 },
      (_, i) =>
        `Sentence ${i} says so \\cite{key${i}}. Then another one, ${"which is long, ".repeat(5)}follows.\n`,
    ).join("");
    const places = inTime(() => placesIn(draftOf(text).whole));
    expect(places).toHaveLength(7_000);
    expect(places[4_321]).toMatchObject({
      line: 4_322,
      sentence: "Sentence 4321 says so \\cite{key4321}.",
    });
  }, 120_000);

  it("where a quote stands nearly everywhere", () => {
    const text = "The energy of the compound was measured here.\n".repeat(
      22_000,
    );
    const draft = draftOf(text);
    for (const line of [undefined, 5_000])
      inTime(() =>
        expect(() => locate(draft, "e", undefined, line)).toThrow(/有 \d+ 处/u),
      );
  }, 120_000);
});

describe("the line that tells one place from another", () => {
  const draft = draftOf("a b\nx\na b\ny a b\na b\nlast a b");
  it("may be any that the quote is on", () => {
    expect(locate(draft, "a b", undefined, 3)).toMatchObject({
      at: 6,
      line: 3,
    });
    expect(locate(draft, "a b", undefined, 6)).toMatchObject({ line: 6 });
    for (const line of [4, 5])
      expect(locate(draft, "a b\na b", undefined, line).line).toBe(4);
    expect(locate(draft, "b\nx\na", undefined, 2).line).toBe(1);
  });
  it("is no help when nothing or too much is there", () => {
    expect(() => locate(draft, "a b", undefined, 2)).toThrow("第 2 行没有");
    expect(() => locate(draft, "a b", undefined, 99)).toThrow("第 99 行没有");
    expect(() => locate(draftOf("a a\na"), "a", undefined, 1)).toThrow(
      "第 1 行就有 2 处",
    );
  });
});
