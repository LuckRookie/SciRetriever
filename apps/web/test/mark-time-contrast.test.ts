import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

/**
 * A mark's time in the 批注 list is text, so it reads at 4.5:1 or more on
 * the page in all seven themes (design core: --fg-quiet is for icons and
 * decoration only) (F14).
 */
const styles = new URL("../src/app/", import.meta.url);
const read = (path: string) => readFile(new URL(path, styles), "utf8");

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const s = parseInt(hex.slice(i, i + 2), 16) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1! + 0.05) / (l2! + 0.05);
};

it("writes a mark's time in a text grey that reads at 4.5:1 on the page in every theme", async () => {
  const marks = await read("features/reader/marks/marks.css");
  const rule = /\.mark-card-time\s*\{([^}]*)\}/u.exec(marks)![1]!;
  const token = /(?:^|;|\s)color:\s*var\((--[\w-]+)\)/u.exec(rule)![1]!;
  expect(token).not.toBe("--fg-quiet");
  const tokens = await read("styles/tokens.css");
  const values = (name: string) =>
    [...tokens.matchAll(new RegExp(`${name}:\\s*(#[0-9a-f]{6});`, "giu"))].map(
      (m) => m[1]!,
    );
  const page = values("--bg"),
    time = values(token);
  // One value per theme, the seven of design core “主题”.
  expect(page).toHaveLength(7);
  expect(time).toHaveLength(7);
  for (const [i, bg] of page.entries())
    expect(contrast(time[i]!, bg)).toBeGreaterThanOrEqual(4.5);
});
