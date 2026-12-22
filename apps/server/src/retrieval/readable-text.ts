import { scanMathSpans } from "../translation/service.js";

const HEADING = /^ {0,3}#{1,6}[ \t]+/gmu;
/**
 * A comment, an image, a tag or an entity. A comment stops at the next `<!--`
 * and an image at the next unmatched `[`, so unclosed markup costs one pass.
 * Every attribute needs a value, so "a <b and c> d" stays a comparison.
 */
const MARKUP = new RegExp(
  [
    /<!--(?:(?!<!--|-->)[\s\S])*-->/u,
    /!\[(?:[^[\]]|\[[^[\]]*\])*\](?:\(\s*(?:<[^<>\n]*>|[^()\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)|\[[^[\]]*\])/u,
    /<(?<closing>\/?)(?<tag>[a-z][a-z0-9]*)(?:\s+[a-z_:][\w:.-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))*\s*\/?>/u,
    /&(?:(?<entity>amp|lt|gt|quot|apos|nbsp)|#(?<decimal>\d{1,7})|#x(?<hex>[\da-f]{1,6}));/u,
  ]
    .map((part) => part.source)
    .join("|"),
  "giu",
);
const names = (list: string) => new Set(list.split(/\s+/u));
/** Elements inside a word or phrase; the others separate two pieces of text. */
const INLINE = names(
  "a abbr b bdi bdo big cite code data del dfn em font i ins kbd mark q s samp small span strike strong sub sup time tt u var wbr",
);
const SEPARATING = names(
  `address area article aside audio base blockquote body br button canvas caption center col colgroup datalist dd
  details dialog div dl dt embed fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html
  iframe img input label legend li link main map menu meta meter nav noscript object ol optgroup option output p param
  picture pre progress rp rt ruby script search section select slot source style summary table tbody td template
  textarea tfoot th thead title tr track ul video`,
);
const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};
type Markup = RegExpExecArray;
const elementOf = (markup: Markup) => markup.groups!.tag?.toLowerCase();

function entityText({ 0: written, groups }: Markup): string {
  const { entity, decimal, hex } = groups!;
  if (entity) return ENTITIES[entity.toLowerCase()]!;
  const code = decimal ? Number(decimal) : Number.parseInt(hex!, 16);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : written;
}

/** Where the other half of each paired tag is, by the place of either half. */
function tagPairs(found: readonly Markup[]): ReadonlyMap<number, number> {
  const pairs = new Map<number, number>();
  const open = new Map<string, number[]>();
  for (const markup of found) {
    const element = elementOf(markup);
    if (!element) continue;
    const waiting = open.get(element) ?? [];
    open.set(element, waiting);
    if (!markup.groups!.closing) {
      waiting.push(markup.index);
      continue;
    }
    const start = waiting.pop();
    if (start === undefined) continue;
    pairs.set(start, markup.index).set(markup.index, start);
  }
  return pairs;
}

/**
 * The words a reader sees in a stretch of document Markdown: no image syntax,
 * HTML tags or heading marks; table cells, captions and formulas stay as
 * written. Angle brackets are tags only around the name of an HTML element,
 * and around one letter only as a pair: <S2> and x<y>z are notation.
 * Full-text search indexes this text and quotes it.
 */
export function readableText(source: string): string {
  const markdown = source.replace(HEADING, "");
  // Two prices in neighbouring table cells are not a formula.
  const formulas = scanMathSpans(markdown).filter(
    ([start, end]) => !markdown.slice(start, end).includes("</"),
  );
  let formula = 0;
  const found = [...markdown.matchAll(MARKUP)].filter(({ index }) => {
    while (formulas[formula] && formulas[formula]![1] <= index) formula++;
    return !formulas[formula] || index < formulas[formula]![0];
  });
  const pairs = tagPairs(found);
  const replacement = (markup: Markup): string => {
    const element = elementOf(markup);
    if (!element) return markup[0].startsWith("&") ? entityText(markup) : " ";
    const other = pairs.get(markup.index);
    if (element.length === 1 && other === undefined) return markup[0];
    if (!INLINE.has(element)) return SEPARATING.has(element) ? " " : markup[0];
    if ((element !== "sup" && element !== "sub") || other === undefined)
      return "";
    // The notation corrected texts use, so 10<sup>-3</sup> is not read as
    // 10-3; content that is a formula already needs none.
    const content = markdown.slice(
      Math.min(markup.index, other) + 4,
      Math.max(markup.index, other),
    );
    if (/\$|<su[bp]\b/iu.test(content)) return "";
    return markup.groups!.closing ? "}$" : element === "sup" ? "$^{" : "$_{";
  };
  let text = "";
  let at = 0;
  for (const markup of found) {
    text += markdown.slice(at, markup.index) + replacement(markup);
    at = markup.index + markup[0].length;
  }
  return text + markdown.slice(at);
}

/** A link to an address. Compounds put brackets after brackets, too. */
const LINK =
  /(\[)[^[\]\n]{0,300}(\]\((?:https?:\/\/|mailto:)(?:[^()\s]|\([^()\s]{0,300}\)){1,1000}\))/gu;
/**
 * Words between two or three stars, apart from what stands before and after.
 * Science has stars of its own (p values, adsorbed states, σ*, products), so
 * nothing in a line changes unless every star in it belongs to such a pair.
 */
const BOLD =
  /(?<=^|[\s([{"“‘\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}：，。；、（《])(\*{2,3})(?![\s,.;:!?)\]}])[^*\n]{1,500}(?<!\s)(\1)(?![*\p{Script=Latin}\p{Script=Greek}\p{N}])/gmu;
const BULLET = /^[ \t]*\*[ \t]/u;

/**
 * One line of what a reader sees, for quoting: `readableText` without the marks
 * of links and bold words, and `place`, where a character of `source` went.
 * What may be content stays, marks and all. The index keeps every mark.
 */
export function plainText(markdown: string) {
  const source = readableText(markdown);
  let rest = "";
  for (const [from, to] of scanMathSpans(source))
    rest += source.slice(rest.length, from) + "x".repeat(to - from);
  rest += source.slice(rest.length);
  const dropped = new Uint8Array(source.length);
  let start = 0;
  for (const line of rest.split("\n")) {
    const bold = [...line.matchAll(BOLD)];
    const stars = line.replace(BULLET, "").split("*").length - 1;
    const paired = bold.reduce((sum, { 1: mark }) => sum + 2 * mark!.length, 0);
    for (const { 0: all, 1: open, 2: close, index } of [
      ...line.matchAll(LINK),
      ...(stars === paired ? bold : []),
    ]) {
      const [from, to] = [start + index, start + index + all.length];
      dropped.fill(1, from, from + open!.length);
      dropped.fill(1, to - close!.length, to);
    }
    start += line.length + 1;
  }
  const place = new Uint32Array(source.length + 1);
  let text = "";
  let spaced = true;
  for (let at = 0; at < source.length; at++) {
    place[at] = text.length;
    if (dropped[at]) continue;
    const space = /\s/u.test(source[at]!);
    if (!space) text += source[at];
    else if (!spaced) text += " ";
    spaced = space;
  }
  text = text.trimEnd();
  place[source.length] = text.length;
  return { source, text, place };
}

/**
 * Index entries that hold a word. A source without any keeps its first entry,
 * because an entry is what records that the source has been indexed.
 */
export async function* withWords<T extends { readonly body: string }>(
  entries: AsyncIterable<T>,
): AsyncGenerator<T> {
  let first: T | null = null;
  let found = false;
  for await (const entry of entries) {
    first ??= entry;
    if (!entry.body) continue;
    found = true;
    yield entry;
  }
  if (first && !found) yield first;
}
