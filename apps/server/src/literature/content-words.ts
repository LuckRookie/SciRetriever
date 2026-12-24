import { queryWords, type QueryWord } from "./query-words.js";

/** Words of a question that tell nothing about what a paper is on. */
const FUNCTION_WORDS = new Set(
  (
    "a an the this that these those it its they them their there here we our us you your i my he she his her " +
    "of in on at by to for from with without within into onto over under between among through during via per upon toward towards across about against as than like " +
    "and or but nor not no if then so such both either neither each any some all also only other others more most very much many while when where whether because since " +
    "is are was were be been being am do does did done has have had having can could may might will would shall should must " +
    "how what which who whom whose why"
  ).split(" "),
);
/** The same in Chinese, where they stand between the words without a space. */
const CHINESE_FUNCTION_WORDS =
  /(?<!目)的(?!确)|如何|怎样|怎么|为什么|为何|什么|哪些|哪种|是否|能否|有没有|以及|[吗呢](?=[\s\p{P}]|$)/gu;
/**
 * What is a word like any other though it looks like one of these: NO or IT in
 * capitals, and an element with its capital where no sentence begins.
 */
const CAPITALS = /(?<![\p{L}\p{N}])[A-Z]{2,}(?![\p{L}\p{N}])/gu;
const ELEMENTS =
  /(?<!(?:^|[.?!:;。？！：；])\s*)(?<![\p{L}\p{N}])(?:He|As|In|Be)(?![\p{L}\p{N}])/gu;

const HYPHEN = "[-\u2010\u2011\u2013\u2014\u2212]";
/** Words joined by hyphens, unless a formula or more numbers go on behind. */
const HYPHENATED = new RegExp(
  `(?<![\\p{L}\\p{N}])[\\p{L}\\p{N}]+(?:${HYPHEN}[\\p{L}\\p{N}]+)+(?![\\p{L}\\p{N}$_^<{\\\\]|,\\p{N})`,
  "gu",
);
/** Ways one compound is looked for in, the likeliest first. */
const COMPOUND_WAYS = 40;

/**
 * The compounds of a hyphenated word: a part of one or two characters is found
 * in any text, so it belongs to its neighbour, as in C–H, CL-20 and N–N. A
 * number before a longer word says where in a molecule, and stands apart.
 */
function compoundsOf(hyphenated: string): readonly (readonly string[])[] {
  const parts = hyphenated.split(new RegExp(HYPHEN, "u")),
    short = (i: number) => parts[i]!.length < 3,
    leads = (i: number) =>
      short(i) && (short(i + 1) || !/^\p{N}+$/u.test(parts[i]!)),
    groups: string[][] = [];
  for (const [i, part] of parts.entries()) {
    if (FUNCTION_WORDS.has(part)) groups.push([]);
    else if (i && (leads(i - 1) || (short(i) && i === parts.length - 1)))
      groups.at(-1)!.push(part);
    else groups.push([part]);
  }
  return groups.filter(
    (group) => group.length > 1 && /\p{L}/u.test(group.join("")),
  );
}
/** One word for a compound: its parts side by side, or written as one. */
function compound(parts: readonly string[]): QueryWord {
  const words = parts.flatMap((part) => queryWords(part)),
    together = parts.join(""),
    ways = [
      ...words.reduce<readonly (readonly string[])[]>(
        (before, word) =>
          before
            .flatMap((first) => word.map((way) => [...first, ...way]))
            .slice(0, COMPOUND_WAYS),
        [[]],
      ),
      // An exponent comes with its base: cm-1.
      ...queryWords(parts.join("-"))
        .flat()
        .filter((way) => way.length > 1 && way[0] === words[0]![0]![0]),
      ...(together.length > 3 ? queryWords(together).flat() : []),
    ];
  return [...new Map(ways.map((way) => [way.join(" "), way])).values()].slice(
    0,
    COMPOUND_WAYS,
  );
}

/**
 * The words of a query a paper may lack some of (retrieval 4.13): those of
 * `queryWords` but function words, and compounds as one word.
 */
export function contentWords(query: string): readonly QueryWord[] {
  const compounds: QueryWord[] = [],
    text = query
      .normalize("NFC")
      .replace(CHINESE_FUNCTION_WORDS, " ")
      .replace(HYPHENATED, (hyphenated) => {
        const found = compoundsOf(hyphenated);
        compounds.push(...found.map(compound));
        return found.reduce(
          (rest, parts) =>
            rest.replace(new RegExp(parts.join(HYPHEN), "u"), " "),
          hyphenated,
        );
      }),
    words = [...queryWords(text), ...compounds],
    names = new Set(
      /\p{Ll}/u.test(query)
        ? [CAPITALS, ELEMENTS].flatMap((names) =>
            [...query.matchAll(names)].map(([name]) => name.toLowerCase()),
          )
        : [],
    ),
    telling = words.filter(([typed]) => {
      const word = typed!.join(" ");
      return !FUNCTION_WORDS.has(word) || names.has(word);
    }),
    different = new Map(
      (telling.length ? telling : words).map((word) => [
        word[0]!.join(" "),
        word,
      ]),
    );
  return [...different.values()];
}

/** A word as it stands in the query, for whoever typed it. */
export function wordAsTyped(query: string, [typed]: QueryWord): string {
  const letters = typed!.map((part) =>
    part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"),
  );
  const han = (part: string) => /\p{sc=Han}/u.test(part);
  // Chinese words stand side by side: no space ends them.
  const [before, after] = [
    han(typed![0]!) ? "" : "(?<![\\p{L}\\p{N}])",
    han(typed!.at(-1)!) ? "" : "(?![\\p{L}\\p{N}])",
  ];
  return (
    new RegExp(before + letters.join("[^\\p{L}\\p{N}]*") + after, "iu").exec(
      query,
    )?.[0] ?? typed!.join(han(typed![0]!) ? "" : " ")
  );
}
