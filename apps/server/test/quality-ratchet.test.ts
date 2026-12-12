import { expect, test } from "vitest";

// The ratchet gates (HARNESS §5.5) over synthetic files: each check catches
// what it is for and lets through what is not worse.
interface Measured {
  fileLines: Record<string, number>;
  functions: Record<string, number>;
  repeatedLines: number;
  testFileLines: Record<string, number>;
  testRepeatedLines: number;
  unusedExports: Record<string, string[]>;
}
interface Core {
  measure(
    files: Map<string, string>,
    options: {
      entries: string[];
      packages: Record<string, string>;
    },
  ): Measured;
  compare(
    baseline: Measured,
    current: Measured,
  ): { worse: string[]; better: string[]; moved: string[] };
}
const core = (await import(
  new URL("../../../scripts/quality/ratchet-core.mjs", import.meta.url).href
)) as Core;

const options = { entries: ["packages/p/src/index.ts"], packages: {} };
const measure = (files: Record<string, string>) =>
  core.measure(new Map(Object.entries(files)), options);
const body = (lines: number, prefix = "v") =>
  Array.from({ length: lines }, (_, i) => `  const ${prefix}${i} = ${i};`).join(
    "\n",
  );
/** A function spanning exactly `span` lines. */
const fn = (name: string, span: number, prefix = name) =>
  `function ${name}() {\n${body(span - 2, prefix)}\n}\n`;
const pad = (lines: number) =>
  Array.from({ length: lines }, (_, i) => `// ${i}`).join("\n") + "\n";
const worse = (before: Record<string, string>, after: Record<string, string>) =>
  core.compare(measure(before), measure(after));

test("a file may reach the limit, not pass it; one over it only shrinks", () => {
  const at = { "apps/a/src/x.ts": pad(600) };
  expect(measure(at).fileLines).toEqual({});
  const over = { "apps/a/src/x.ts": pad(700) };
  expect(worse(at, over).worse).toEqual([
    "apps/a/src/x.ts: 700 lines (new over 600)",
  ]);
  expect(worse(over, { "apps/a/src/x.ts": pad(701) }).worse).toHaveLength(1);
  expect(worse(over, { "apps/a/src/x.ts": pad(650) })).toMatchObject({
    worse: [],
    better: ["apps/a/src/x.ts"],
  });
  // Moved whole to another directory: not a new file over the limit.
  expect(worse(over, { "apps/a/src/b/x.ts": pad(700) })).toMatchObject({
    worse: [],
    moved: ["apps/a/src/x.ts → apps/a/src/b/x.ts (700)"],
  });
  // Another file growing does not count as the moved one.
  expect(worse(over, { "apps/a/src/y.ts": pad(700) }).worse).toHaveLength(1);
});

test("each function is held to itself: shortening one does not pay for another", () => {
  const before = { "apps/a/src/f.ts": fn("a", 200) + fn("b", 100) };
  const after = { "apps/a/src/f.ts": fn("a", 150) + fn("b", 200) };
  expect(measure(before).functions).toEqual({ "apps/a/src/f.ts#a": 200 });
  expect(worse(before, after).worse).toEqual([
    "apps/a/src/f.ts#b: 200 lines (new over 150)",
  ]);
  expect(
    worse(before, { "apps/a/src/f.ts": fn("a", 201) + fn("b", 100) }).worse,
  ).toEqual(["apps/a/src/f.ts#a: lines 200 → 201"]);
  // The same function moved to another file is not new.
  expect(
    worse(before, {
      "apps/a/src/f.ts": fn("b", 100),
      "apps/a/src/g.ts": fn("a", 200),
    }),
  ).toMatchObject({
    worse: [],
    moved: ["apps/a/src/f.ts#a → apps/a/src/g.ts#a (200)"],
  });
});

test("a nested callback counts in its function and by its call", () => {
  const source = [
    "export function Page() {",
    "  const rows = useMemo(() => {",
    body(160, "r"),
    "  }, []);",
    "  return rows;",
    "}",
    "",
  ].join("\n");
  expect(measure({ "apps/a/src/p.ts": source }).functions).toEqual({
    "apps/a/src/p.ts#Page": 165,
    "apps/a/src/p.ts#Page.useMemo()": 162,
  });
});

test("repeated lines: copied blocks count, a block repeating itself does not", () => {
  const block = body(12, "c");
  const one = { "apps/a/src/a.ts": block + "\n" };
  const copied = { ...one, "apps/a/src/b.ts": block + "\n" };
  expect(measure(one).repeatedLines).toBe(0);
  expect(measure(copied).repeatedLines).toBe(12);
  expect(core.compare(measure(one), measure(copied)).worse).toEqual([
    "repeated source lines 0 → 12",
  ]);
  const same = Array.from({ length: 13 }, () => "  total += step(1);").join(
    "\n",
  );
  expect(measure({ "apps/a/src/s.ts": same }).repeatedLines).toBe(0);
});

test("an export no other module imports is new only once", () => {
  const files = {
    "packages/p/src/index.ts": 'export * from "./api.js";\n',
    "packages/p/src/api.ts": "export const open = 1;\n",
    "apps/a/src/lib.ts":
      "export const used = 1;\nexport const viaTest = 2;\nexport const lonely = 3;\n",
    "apps/a/src/main.ts": 'import { used } from "./lib.js";\nvoid used;\n',
    "apps/a/test/lib.test.ts": 'import { viaTest } from "../src/lib.js";\n',
    "apps/a/src/whole.ts": "export const a = 1;\nexport const b = 2;\n",
    "apps/a/src/all.ts": 'import * as whole from "./whole.js";\nvoid whole;\n',
  };
  const measured = measure(files);
  expect(measured.unusedExports).toEqual({ "apps/a/src/lib.ts": ["lonely"] });
  const added = {
    ...files,
    "apps/a/src/lib.ts":
      files["apps/a/src/lib.ts"] + "export const more = 4;\n",
  };
  expect(core.compare(measured, measure(added)).worse).toEqual([
    "apps/a/src/lib.ts: export no other module imports: more",
  ]);
});

test("tests: files over 1,500 lines only shrink, repeats do not grow, helpers are used", () => {
  const at = { "apps/a/test/x.test.ts": pad(1500) };
  expect(measure(at).testFileLines).toEqual({});
  expect(worse(at, { "apps/a/test/x.test.ts": pad(1501) }).worse).toEqual([
    "apps/a/test/x.test.ts: 1501 lines (new over 1500)",
  ]);
  // No function limit in tests: a long describe body is not an item.
  expect(
    measure({ "apps/a/test/f.test.ts": fn("cases", 400) }).functions,
  ).toEqual({});
  const twice = body(14, "t");
  expect(
    worse(
      { "apps/a/test/a.test.ts": twice },
      { "apps/a/test/a.test.ts": twice, "apps/a/test/b.test.ts": twice },
    ).worse,
  ).toEqual(["repeated test lines 0 → 14"]);
  expect(
    worse({}, { "apps/a/test/h.ts": "export const unused = 1;\n" }).worse,
  ).toEqual(["apps/a/test/h.ts: export no other module imports: unused"]);
});
