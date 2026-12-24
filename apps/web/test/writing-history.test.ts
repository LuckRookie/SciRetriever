import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import type { WritingChange, WritingVersion } from "@sciretriever/contracts";
import {
  entryLine,
  entryTime,
  historyEntries,
  lineNumbers,
  shownText,
  unchangedLines,
} from "../src/app/features/writing/history.js";
import {
  PERSON_COLOURS,
  initial,
  personColours,
} from "../src/app/features/writing/persons.js";

const zhou = { account_id: "z", display_name: "周琳" },
  chen = { account_id: "c", display_name: "陈伟" };
type FileCount = WritingVersion["files"][number];
const file = (path: string, more: Partial<FileCount> = {}): FileCount => ({
  file_id: path,
  path,
  state: "changed",
  inserted: 0,
  deleted: 0,
  ...more,
});
/** Local times of one day, as “9:40” or “9:35-9:40”. */
const at = (clock: string, day = 24) => {
  const [hour, minute] = clock.split(":").map(Number);
  return new Date(2026, 11, day, hour, minute).toISOString();
};
const version = (
  number: number,
  time: string,
  more: Partial<WritingVersion> = {},
): WritingVersion => {
  const [from, to = from] = time.split("-") as [string, string?];
  return {
    version: number,
    from: at(from),
    at: at(to!),
    name: null,
    reason: "written",
    restored: null,
    by: [zhou],
    files: [file("main.tex", { inserted: 10, deleted: 2 })],
    ...more,
  };
};

it("makes one line of versions less than half an hour apart", () => {
  const versions = [
    version(1, "9:00", { reason: "imported" }),
    version(2, "9:05-9:10"),
    version(3, "9:39-9:44", { by: [chen, zhou] }),
    // Half an hour on: another line.
    version(4, "10:14-10:20"),
    version(5, "10:21-10:25", { name: "给导师看" }),
    version(6, "10:26-10:30"),
    version(7, "10:31", {
      reason: "restored",
      restored: { version: 3, file_id: null, change: false },
    }),
    version(8, "10:32-10:36"),
  ].reverse();
  const entries = historyEntries(versions);
  expect(entries.map(({ from, to }) => [from, to])).toEqual([
    [7, 8],
    [6, 7],
    [5, 6],
    [4, 5],
    [3, 4],
    [1, 3],
    [0, 1],
  ]);
  const together = entries[5]!;
  expect(entryTime(together)).toBe("09:05–09:44");
  expect(together.by).toEqual([zhou, chen]);
  expect(entryLine(together, versions)).toBe("main.tex 加 20 字，删 4 字");
  expect(entryLine(entries[1]!, versions)).toMatch(/^恢复到 .*09:44$/u);
  expect(entryLine(entries[6]!, versions)).toBe("从 Overleaf 导入");
});

it("does not put two days in one line", () => {
  const night = version(2, "23:50-23:58"),
    morning = {
      ...version(3, "0:05-0:10"),
      from: at("0:05", 25),
      at: at("0:10", 25),
    };
  expect(historyEntries([morning, night])).toHaveLength(2);
});

it("says what changed in a line", () => {
  const say = (...files: FileCount[]) =>
    entryLine(historyEntries([version(2, "9:00", { files })])[0]!, []);
  expect(say(file("main.tex", { inserted: 1200 }))).toBe(
    "main.tex 加 1,200 字",
  );
  expect(say(file("figures/gap.pdf"))).toBe("换了 figures/gap.pdf");
  expect(
    say(
      file("refs.bib", { state: "added", inserted: 9 }),
      file("a.tex", { deleted: 20 }),
    ),
  ).toBe("a.tex 删 20 字；加了 refs.bib");
  expect(say(file("sections/a.tex"))).toBe("移动了 sections/a.tex");
  expect(
    say(file("a.tex"), file("b.tex", { inserted: 3 }), file("c.pdf")),
  ).toBe("b.tex 等 3 个文件");
  // Added in one version and deleted in the next: nothing is left of it.
  expect(
    historyEntries([
      version(3, "9:10", { files: [file("x.tex", { state: "deleted" })] }),
      version(2, "9:00", { files: [file("x.tex", { state: "added" })] }),
    ]),
  ).toEqual([]);
});

const run = (kind: WritingChange["kind"], text: string): WritingChange => ({
  kind,
  text,
  by: kind === "keep" ? null : "z",
});
it("keeps what was deleted in the text, and numbers the lines as they became", () => {
  const { text, runs, places } = shownText([
    run("keep", "one\ntwo"),
    run("delete", "\ngone"),
    run("insert", " more"),
    run("keep", "\n"),
    run("delete", "whole line\n"),
    run("keep", "three\n"),
  ]);
  expect(text.split("\n")).toEqual([
    "one",
    "two",
    "gone more",
    "whole line",
    "three",
    "",
  ]);
  expect(lineNumbers(runs)).toEqual([1, 2, null, null, 3, 4]);
  // A deletion and what was put there are one place, known by its first run.
  expect(places.map(({ index }) => index)).toEqual([1, 4]);
  expect(text.slice(places[0]!.from, places[0]!.to)).toBe("\ngone more");
});

it("folds long stretches without a change, three lines left around one", () => {
  const lines = (count: number) => "x\n".repeat(count);
  const folds = (...changes: WritingChange[]) => {
    const { text, places } = shownText(changes);
    return unchangedLines(text, places);
  };
  expect(
    folds(
      run("keep", lines(20)),
      run("insert", "new"),
      run("keep", `\n${lines(30)}`),
      run("delete", "old\n"),
      run("keep", lines(5)),
    ),
  ).toEqual([
    { first: 0, last: 16 },
    { first: 24, last: 47 },
  ]);
  expect(folds(run("insert", lines(50)))).toEqual([]);
  // Only moved: all of it is as it was.
  expect(folds(run("keep", lines(20)))).toEqual([{ first: 0, last: 20 }]);
});

it("gives each person of a manuscript a colour of his own while there are enough", () => {
  const members = ["a", "b", "c"].map((account_id) => ({ account_id })),
    colour = personColours(members);
  expect(members.map((one) => colour(one.account_id))).toEqual([1, 2, 3]);
  // Somebody who has left has none of theirs.
  expect(colour("gone")).toBeGreaterThan(3);
  expect(colour("gone")).toBeLessThanOrEqual(PERSON_COLOURS);
  expect([initial("周琳"), initial(" ann Lee")]).toEqual(["周", "A"]);
});

it("writes a name readably on each person's colour, which stands out from the paper, in all seven themes", async () => {
  const css = await readFile("apps/web/src/app/styles/tokens.css", "utf8");
  const values = (selector: string) => {
    const at = css.indexOf(selector);
    expect(at, selector).toBeGreaterThan(0);
    return new Map(
      [
        ...css
          .slice(at, css.indexOf("\n  }", at))
          .matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6});/gu),
      ].map(([, name, value]) => [name!, value!]),
    );
  };
  const light = (colour: string) =>
    [1, 3, 5]
      .map((i) => parseInt(colour.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
  const root = values(":root {"),
    low: string[] = [];
  // `--person-fg` is the theme's paper, so one contrast answers for both.
  expect(css).toMatch(/--person-fg:\s*var\(--bg\);/u);
  for (const theme of "light oldbook xuan bean eink dark candle".split(" ")) {
    const own = values(`[data-theme-preview="${theme}"] {`);
    for (let i = 1; i <= PERSON_COLOURS; i++) {
      const colour = own.get(`--person-${i}`) ?? root.get(`--person-${i}`)!,
        [dark, bright] = [light(colour), light(own.get("--bg")!)].sort(
          (a, b) => a - b,
        );
      const ratio = (bright! + 0.05) / (dark! + 0.05);
      if (ratio < 4.5) low.push(`${theme} ${i} ${ratio.toFixed(2)}`);
    }
  }
  expect(low).toEqual([]);
});
