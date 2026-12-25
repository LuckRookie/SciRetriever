import { expect, test } from "vitest";

// The check behind `pnpm ratchet` (HARNESS §5.5): an ellipsis cuts a line at
// its sides only.
const { clippedText } = (await import(
  new URL("../../../scripts/quality/clipped-text.mjs", import.meta.url).href
)) as { clippedText(files: Map<string, string>): string[] };
const css = (body: string) =>
  clippedText(new Map([["apps/web/src/a.css", `.a {\n${body}\n}\n`]]));

test("the sides alone may be cut", () => {
  expect(css("overflow-x: clip;\ntext-overflow: ellipsis;")).toEqual([]);
  expect(css("overflow: clip visible;\ntext-overflow: ellipsis;")).toEqual([]);
  // Without an ellipsis a box may hide what it likes.
  expect(css("overflow: hidden;")).toEqual([]);
  expect(css("/* text-overflow: ellipsis; */ overflow: hidden;")).toEqual([]);
  // The block around and the block inside are other rules.
  expect(
    css(
      "overflow: hidden;\n& b { overflow-x: clip; text-overflow: ellipsis; }\n& i { overflow: hidden; }",
    ),
  ).toEqual([]);
});

test.each([
  "overflow: hidden",
  "overflow: clip",
  "overflow: clip hidden",
  // The other axis then computes to `auto`, which cuts as well.
  "overflow-x: hidden",
  "overflow-x: clip; overflow-y: hidden",
  "overflow-x: clip; overflow-y: clip",
  // Cut by a rule elsewhere, or not at all: said where the ellipsis is.
  "white-space: nowrap",
])("%s fails", (rule) => {
  expect(css(`text-overflow: ellipsis;\n${rule};`)).toEqual([
    "apps/web/src/a.css:2",
  ]);
});

test("inline styles are read too", () => {
  const tsx = (style: string) =>
    clippedText(
      new Map([
        ["apps/web/src/a.tsx", `const a = <i style={{ ${style} }} />;`],
      ]),
    );
  expect(tsx('overflow: "hidden", textOverflow: "ellipsis"')).toHaveLength(1);
  expect(tsx('overflowX: "clip", textOverflow: "ellipsis"')).toEqual([]);
});
