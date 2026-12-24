import {
  ContractValidationError,
  type Identifier,
  type LiteratureSearchItem,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { plainText } from "../../retrieval/readable-text.js";
import { bibEntries } from "../../writing/bibtex.js";
import { doiOf, plain, titleKey, yearOf } from "../../writing/citations.js";
import { citationsIn, withoutComments } from "../../writing/latex.js";
import { clip, lines, paperLines } from "../agent-tool.js";
import { MATERIAL } from "../find/entries.js";
import { idOf } from "../papers.js";
import { sentenceAt, sentenceEnds } from "../quote/compare.js";
import { identifiersIn } from "../read/find.js";
import { named, quoted, said, type Answer } from "../read/voice.js";
import type { Draft, Run } from "./draft.js";
import { moreFrom, pageEnd, takeMore } from "./pages.js";

/** Asked of the library together; as many papers as one search gives. */
const AT_ONCE = 50;
const FOUND_MOST = 100;
/** Titles are looked up one by one, this many side by side. */
const TITLES = 8;
const TITLE_WORDS = 10;
/** About what the library's answer adds for each paper. */
const ANSWER_BYTES = 130;

/** What the manuscript's own bibliography says of a key. */
interface Reference {
  readonly author: string;
  readonly title: string;
  readonly year: string;
  readonly doi: string | null;
}
interface Place {
  readonly path: string;
  readonly line: number;
  readonly sentence: string;
  readonly keys: readonly string[];
}

/** Where a sentence cannot go on: a paragraph, a heading, an item, an environment, another file. */
const ENDS =
  /\n[ \t]*\n\s*|\\(?:item(?![A-Za-z])|(?:maketitle|appendix)(?![A-Za-z])|(?:input|include|bibliography|bibliographystyle)\s*\{[^{}]*\}|(?:begin|end)\s*\{[^{}]*\}|(?:part|chapter|(?:sub){0,2}section)\*?\s*(?:\[[^\]]{0,500}\]\s*)?\{[^{}]*\})/gu;

/** Every citation in these lines, with the sentence that makes it. */
export function placesIn(run: Run): readonly Place[] {
  const { code } = run,
    ends = [...code.matchAll(ENDS)].map(
      ({ 0: all, index }) => [index, index + all.length] as const,
    );
  let next = 0,
    within: readonly [number, number] = [0, 0],
    sentences: readonly number[] = [];
  return [...citationsIn(code)].map(({ start, end, keys }) => {
    while (next < ends.length && ends[next]![1] <= start) next++;
    const from = ends[next - 1]?.[1] ?? 0,
      { file, number } = run.lines[run.atCode(start)]!;
    let after = next;
    while (after < ends.length && ends[after]![0] < end) after++;
    const to = ends[after]?.[0] ?? code.length;
    // Once for all the citations of a paragraph, which can be the whole text.
    if (within[0] !== from || within[1] !== to) {
      within = [from, to];
      sentences = sentenceEnds(code, within);
    }
    return {
      ...{ path: file.path, line: number, keys: [...new Set(keys)] },
      sentence: sentenceAt(code, [start, end], within, sentences)
        .replace(/\s+/gu, " ")
        .trim(),
    };
  });
}

/** By key in lower case, as BibTeX compares them. */
export function referencesOf(draft: Draft): ReadonlyMap<string, Reference> {
  const all = new Map<string, Reference>();
  const add = (key: string, reference: Reference) => {
    const name = key.trim().toLowerCase();
    if (!all.has(name)) all.set(name, reference);
  };
  for (const file of draft.texts)
    if (/\.bib$/iu.test(file.path))
      for (const entry of bibEntries(file.text))
        add(entry.key, {
          author: plain(
            entry.fields.get("author") ?? entry.fields.get("editor") ?? "",
          ).replace(/ and /gu, "; "),
          title: plain(entry.fields.get("title") ?? ""),
          year: yearOf(entry),
          doi: doiOf(entry),
        });
  for (const file of draft.tex)
    for (const [, key, text] of withoutComments(file.text).matchAll(
      /\\bibitem\s*(?:\[(?:[^[\]{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\]\s*)?\{([^{}]+)\}([^]*?)(?=\\bibitem(?![A-Za-z])|\\end\s*\{thebibliography\}|$)/gu,
    )) {
      const words = plain(text!.replace(/\\newblock\b/gu, " "));
      add(key!, {
        // The whole line: which part of it is the title, it does not say.
        ...{ author: words, title: "", year: "" },
        doi: /\b10\.\d{4,9}\/[^\s,;}]+/u.exec(words)?.[0] ?? null,
      });
    }
  return all;
}

/** The citations in these lines, how many different papers they are, and how many of those have no bibliography. */
export function citedIn(run: Run, references: ReadonlyMap<string, Reference>) {
  const places = placesIn(run),
    keys = new Set(places.flatMap((place) => place.keys));
  return {
    places,
    keys: keys.size,
    wanting: [...keys].filter((key) => !references.has(key.toLowerCase()))
      .length,
  };
}

interface Found {
  readonly paper: LiteratureSearchItem;
  /** Why it may be another one after all. */
  readonly doubt: string;
}
function identifiersOf(doi: string): readonly Identifier[] {
  try {
    return identifiersIn(doi).flat();
  } catch (error) {
    if (error instanceof ContractValidationError) return [];
    throw error;
  }
}
const nameOf = ({ namespace, value }: Identifier) => `${namespace}:${value}`;

/** Which papers of the library these are: by DOI all at once, without one by title and year. */
async function inLibrary(
  q: QueryApplication,
  references: readonly Reference[],
  signal: AbortSignal,
): Promise<ReadonlyMap<Reference, Found>> {
  const found = new Map<Reference, Found>(),
    byName = new Map<string, LiteratureSearchItem>(),
    wanted = new Map(
      references.map((one) => [one, one.doi ? identifiersOf(one.doi) : []]),
    ),
    all = [
      ...new Map(
        [...wanted.values()].flat().map((i) => [nameOf(i), i]),
      ).values(),
    ];
  for (let at = 0; at < all.length; at += AT_ONCE)
    for (let cursor: string | null = null, first = true; cursor || first; ) {
      first = false;
      const page = await q.query!.search(
        {
          query: {
            identifiers: all.slice(at, at + AT_ONCE),
            collection_scope: "all",
          },
          limit: FOUND_MOST,
          ...(cursor ? { cursor } : {}),
        },
        signal,
      );
      // The same paper twice: the one that can be read.
      for (const paper of page.items)
        for (const name of paper.literature.metadata.identifiers.map(nameOf))
          if (!byName.has(name) || rank(paper) > rank(byName.get(name)!))
            byName.set(name, paper);
      cursor = page.next_cursor;
    }
  for (const [one, identifiers] of wanted) {
    const paper = identifiers.map((i) => byName.get(nameOf(i))).find(Boolean);
    if (paper) found.set(one, { paper, doubt: "" });
  }
  const titled = references.filter((one) => !one.doi && titleKey(one.title));
  for (let at = 0; at < titled.length; at += TITLES)
    await Promise.all(
      titled.slice(at, at + TITLES).map(async (one) => {
        const paper = await byTitle(q, one, signal);
        if (paper) found.set(one, paper);
      }),
    );
  return found;
}
const rank = (paper: LiteratureSearchItem) =>
  (paper.collected === false ? 0 : 1) +
  ({ none: 0, original: 2, text: 4, proofread: 6 }[
    paper.material_level ?? "none"
  ] ?? 0);

async function byTitle(
  q: QueryApplication,
  { title, year }: Reference,
  signal: AbortSignal,
): Promise<Found | null> {
  // Formulas are written in too many ways to be searched for.
  const words = title
    .split(/\s+/u)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter((word) => /^\p{L}+(?:-\p{L}+)*$/u.test(word))
    .slice(0, TITLE_WORDS);
  if (!words.length) return null;
  const { items } = await q.query!.search(
      {
        query: { text: words.join(" "), collection_scope: "all" },
        limit: 20,
      },
      signal,
    ),
    wanted = titleKey(title),
    same = items
      .filter(
        ({ literature: { metadata } }) =>
          titleKey(plainText(metadata.title ?? "").text) === wanted,
      )
      .sort((a, b) => rank(b) - rank(a)),
    ofYear = (paper: LiteratureSearchItem) =>
      String(paper.literature.metadata.publication_year ?? ""),
    sure = same.find((paper) => year && ofYear(paper) === year),
    paper = sure ?? same[0];
  return paper
    ? {
        paper,
        doubt: sure
          ? ""
          : year && ofYear(paper)
            ? "题名相同、年份不同，可能不是同一篇"
            : "只有题名对得上，没有年份可以核对",
      }
    : null;
}

function libraryLines(one: Reference, found: Found | undefined): string {
  if (!found)
    return said(
      one.doi
        ? "↑ 库里没有这个 DOI。"
        : one.title
          ? "↑ 库里没有找到同名的（书目没有 DOI，按题名找的）。"
          : "↑ 书目没有 DOI，也分不出题名，没法在库里找。",
    );
  const { paper, doubt } = found;
  return lines([
    said(
      `↑ ${doubt ? "库里可能是" : "库里有"}：id ${idOf(paper)} · ${MATERIAL[paper.material_level ?? "none"]}${paper.collected === false ? " · 候选，还没收进文献库" : ""}${doubt && `（${doubt}）`}`,
    ),
    doubt && paperLines(paper),
  ]);
}

/** `part: "citations"` of these lines. */
export async function listCitations(
  q: QueryApplication,
  draft: Draft,
  run: Run,
  more: string | undefined,
  scope: readonly string[],
  signal: AbortSignal,
): Promise<Answer> {
  const references = referencesOf(draft),
    { places, keys, wanting } = citedIn(run, references),
    known = (key: string) => references.get(key.toLowerCase());
  if (!places.length)
    return { head: "这里没有引用（没有认出 \\cite 一类的命令）。" };
  const about = (key: string) => {
      const one = known(key);
      return one
        ? quoted(
            [
              named(key),
              clip(named(one.author), 90),
              clip(named(one.title), 200),
              one.year,
              one.doi && `doi:${named(one.doi)}`,
            ]
              .filter(Boolean)
              .join(" · "),
          )
        : named(key);
    },
    given = (position: number) => [
      ...scope,
      ...places
        .slice(0, position)
        .flatMap(({ sentence, keys }) => [sentence, ...keys.map(about)]),
    ],
    start = takeMore(more, given),
    end = pageEnd(
      places.map(({ sentence, keys }) =>
        keys.reduce(
          (sum, key) => sum + Buffer.byteLength(about(key)) + ANSWER_BYTES,
          Buffer.byteLength(sentence),
        ),
      ),
      start,
    ),
    shown = places.slice(start, end),
    found = await inLibrary(
      q,
      [
        ...new Set(
          shown.flatMap(({ keys }) => keys.flatMap((key) => known(key) ?? [])),
        ),
      ],
      signal,
    ),
    told = new Set<string>();
  const entry = (key: string) => {
    if (told.has(key)) return lines([named(key), said("↑ 见上面。")]);
    told.add(key);
    const one = known(key);
    return lines([
      about(key),
      one
        ? libraryLines(one, found.get(one))
        : said("↑ 稿件的书目里没有这个键。"),
    ]);
  };
  return {
    head: `引用 ${places.length} 处，不同的 ${keys} 篇${wanting ? `，其中 ${wanting} 篇没有书目` : ""}。这里是第 ${start + 1}–${end} 处；每处先是所在的句子，再是引用键、稿件自己的书目，和它是库里的哪一篇。`,
    body: shown
      .map(({ path, line, sentence, keys }, i) =>
        lines([
          said(`${start + i + 1}. 第 ${line} 行，在：`),
          named(path),
          quoted(sentence),
          ...keys.map(entry),
        ]),
      )
      .join("\n"),
    next: lines([
      end < places.length && moreFrom(end, given),
      "要核对稿件说的和原文是否一致：read 那一篇（paper 写上面的 id），带 pages 或 section 读有关的那一段；或把原话交给 check_quote。不要凭题名判断。",
    ]),
  };
}
