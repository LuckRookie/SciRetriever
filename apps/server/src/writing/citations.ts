import { bibEntries, type BibEntry } from "./bibtex.js";
import { surnameInLatin } from "./surnames.js";

const LETTERS: Readonly<Record<string, string>> = {
  ß: "ss",
  æ: "ae",
  Æ: "Ae",
  œ: "oe",
  Œ: "Oe",
  ø: "o",
  Ø: "O",
  ł: "l",
  Ł: "L",
  đ: "d",
  Đ: "D",
  ð: "d",
  þ: "th",
  ı: "i",
};
const COMMANDS: Readonly<Record<string, string>> = {
  ss: "ß",
  ae: "æ",
  AE: "Æ",
  oe: "œ",
  OE: "Œ",
  o: "ø",
  O: "Ø",
  l: "ł",
  L: "Ł",
  aa: "å",
  AA: "Å",
  i: "ı",
  j: "j",
};

/** LaTeX text as plain letters without their accents. */
export function plain(value: string): string {
  return value
    .replace(
      /\\(ss|ae|AE|oe|OE|aa|AA|[oOlLij])(?![A-Za-z])\s*/gu,
      (_, name: string) => COMMANDS[name]!,
    )
    .replace(/\\(?:["'`^~=.]|[uvHtcdbrk](?![A-Za-z]))\s*/gu, "")
    .replace(/\\([&%$#_{}])/gu, "$1")
    .replace(/[{}]/gu, "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[ßæÆœŒøØłŁđĐðþı]/gu, (letter) => LETTERS[letter]!)
    .replace(/\s+/gu, " ")
    .trim();
}

/** Without its prefix, in lower case. */
export const doiOf = (entry: BibEntry): string | null =>
  plain(entry.fields.get("doi") ?? "")
    .toLowerCase()
    .replace(/^(?:https?:\/\/)?(?:dx\.)?doi\.org\//u, "")
    .replace(/^doi:\s*/u, "") || null;

export const yearOf = (entry: BibEntry): string =>
  /\d{4}/u.exec(
    entry.fields.get("year") ?? entry.fields.get("date") ?? "",
  )?.[0] ?? "";

/** Letters and numbers alone, to know a title again however it is written. */
export const titleKey = (title: string): string =>
  plain(title)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");

const titleOf = (entry: BibEntry): string =>
  titleKey(entry.fields.get("title") ?? "");

/** By DOI; when neither has one, by title and year (technical 11 §5). */
function samePaper(a: BibEntry, b: BibEntry): boolean {
  const [left, right] = [doiOf(a), doiOf(b)];
  if (left || right) return left === right;
  return (
    titleOf(a) !== "" && titleOf(a) === titleOf(b) && yearOf(a) === yearOf(b)
  );
}

/** Only ASCII: pdfLaTeX stops at a `\cite` it cannot print. */
const ascii = (value: string): string =>
  value.replace(/[^A-Za-z0-9]+/gu, "").slice(0, 40);

/** The family name of the first author; an institution has only the whole. */
function firstAuthor(authors: string): {
  readonly name: string;
  readonly person: boolean;
} {
  let depth = 0;
  let end = 0;
  for (; end < authors.length; end++) {
    if (authors[end] === "{") depth++;
    else if (authors[end] === "}") depth--;
    else if (depth === 0 && /^\s+and\s/iu.test(authors.slice(end, end + 10)))
      break;
  }
  const first = authors.slice(0, end).trim();
  // A name wholly in braces is an institution's.
  if (/^\{[^{}]*\}$/u.test(first)) return { name: plain(first), person: false };
  const name = plain(first);
  const comma = name.indexOf(",");
  return {
    name: comma < 0 ? name.split(" ").at(-1)! : name.slice(0, comma).trim(),
    person: true,
  };
}

const SMALL_WORDS = new Set(
  "a an the on in of for to and or with from by at as is are how what why via toward towards".split(
    " ",
  ),
);

function keyStem(entry: BibEntry): string {
  const word = plain(entry.fields.get("title") ?? "")
    .split(/[^A-Za-z0-9]+/u)
    .find((w) => /[A-Za-z]/u.test(w) && !SMALL_WORDS.has(w.toLowerCase()));
  const { name, person } = firstAuthor(entry.fields.get("author") ?? "");
  const latin = (person && surnameInLatin(name)) || name;
  return (ascii(latin) || ascii(word ?? "") || "ref") + yearOf(entry);
}

/** What people call it: “Son 2006”, or by its title when nobody is named. */
const labelOf = (entry: BibEntry): string =>
  [
    (
      firstAuthor(entry.fields.get("author") ?? "").name ||
      plain(entry.fields.get("title") ?? "") ||
      entry.key
    ).slice(0, 80),
    yearOf(entry),
  ]
    .join(" ")
    .trim();

function freeKey(stem: string, taken: ReadonlySet<string>): string {
  // BibTeX takes keys that differ only in case for one.
  const free = (key: string) => !taken.has(key.toLowerCase());
  if (free(stem)) return stem;
  for (let n = 0; ; n++) {
    const letters =
      (n >= 26 ? String.fromCharCode(96 + Math.floor(n / 26)) : "") +
      String.fromCharCode(97 + (n % 26));
    if (free(stem + letters)) return stem + letters;
  }
}

/**
 * What citing one paper takes: the key it has in one of the manuscript's
 * bibliographies, or a new key and the text to add. Null when `bibtex` is not
 * one entry that BibTeX could read.
 */
export function planCitation(
  bibtex: string,
  bibliographies: readonly { readonly path: string; readonly text: string }[],
):
  | ({ readonly key: string; readonly label: string } & (
      | { readonly path: string }
      | { readonly text: string }
    ))
  | null {
  const source = bibtex.replace(/\r\n?/gu, "\n");
  const entries = [...bibEntries(source)];
  const entry = entries[0];
  if (
    !entry ||
    entries.length > 1 ||
    (source.slice(0, entry.start) + source.slice(entry.end)).trim()
  )
    return null;
  const label = labelOf(entry);
  const taken = new Set<string>();
  for (const { path, text } of bibliographies)
    for (const present of bibEntries(text)) {
      if (samePaper(present, entry)) return { key: present.key, label, path };
      taken.add(present.key.toLowerCase());
    }
  const key = freeKey(keyStem(entry), taken);
  return {
    key,
    label,
    text: `${source.slice(entry.start, entry.keyAt)}${key}${source.slice(
      entry.keyAt + entry.key.length,
      entry.end,
    )}\n`,
  };
}
