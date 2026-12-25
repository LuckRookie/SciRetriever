// One line that ends in “…” is cut at its sides only (HARNESS §5.5). Any other
// overflow also cuts above and below, and where the line height is small the
// feet of g, y and p are gone. Works on the text of style sheets and of inline
// styles alike; what the cascade adds up to is measured in the browser
// (apps/web/test/design-rules.test.ts).

export const clippedTextRemedy =
  "write `overflow-x: clip; text-overflow: ellipsis; white-space: nowrap`, " +
  "with `min-width: 0` in a flex or grid parent; `overflow: clip visible` " +
  "where another rule hides both axes; no `text-overflow` with a line clamp";

export const isStyled = (path) =>
  /^apps\/.*\.(css|html|tsx?|mjs)$/.test(path) &&
  !/\/(test|dist|node_modules)\//.test(path);

const blank = (text) => text.replace(/[^\n]/g, " ");

/** The declarations around `at`: its own block, without the blocks inside it. */
function blockAround(text, at) {
  let start = at,
    end = at;
  for (let depth = 0; start > 0; start--) {
    if (text[start - 1] === "}") depth++;
    else if (text[start - 1] === "{" && depth-- === 0) break;
  }
  for (let depth = 0; end < text.length; end++) {
    if (text[end] === "{") depth++;
    else if (text[end] === "}" && depth-- === 0) break;
  }
  let own = text.slice(start, end);
  for (let before = ""; before !== own; ) {
    before = own;
    own = own.replace(/\{[^{}]*\}/g, "");
  }
  return own;
}

/** Whether only the sides are cut, by the last word of the block on each axis. */
function cutsSidesOnly(block) {
  let x = "",
    y = "visible";
  for (const [, axis, value] of block.matchAll(
    /(?<![\w-])overflow(-?[xy])?["']?\s*:\s*["'`]?([a-z]+(?: +[a-z]+)?)/gi,
  )) {
    const [first, second = first] = value.split(/ +/);
    if (!axis || /x/i.test(axis)) x = first;
    if (!axis || /y/i.test(axis)) y = second;
  }
  return x === "clip" && y === "visible";
}

/** `path:line` of every ellipsis whose rule cuts more than the sides. */
export function clippedText(files) {
  const found = [];
  for (const [path, source] of files) {
    if (!isStyled(path)) continue;
    const text = source.replace(/\/\*[\s\S]*?\*\//g, blank);
    for (const { index } of text.matchAll(
      /text-?overflow["']?\s*:\s*["'`]?ellipsis/gi,
    ))
      if (!cutsSidesOnly(blockAround(text, index)))
        found.push(`${path}:${text.slice(0, index).split("\n").length}`);
  }
  return found;
}
