/** What the page reads out of a manuscript's text; the text itself is never changed here. */

export interface Heading {
  readonly title: string;
  /** 0 is the highest level this file uses. */
  readonly level: number;
  /** Where its line starts. */
  readonly at: number;
}
const LEVELS = [
  "part",
  "chapter",
  "section",
  "subsection",
  "subsubsection",
] as const;
export const HEADING_COMMANDS: readonly string[] = LEVELS;
/** Commands whose arguments are names, sizes and files, not words to read. */
export const CODE_COMMANDS =
  /^(?:documentclass|usepackage|RequirePackage|label|(?:eq|page|auto|name|c|C|v)?ref|bibliography|bibliographystyle|addbibresource|input|include|includeonly|includegraphics|graphicspath|begin|end|url|(?:re)?newcommand|providecommand|def|let|newenvironment|setlength|addtolength|setcounter|[hv]space|pagestyle|thispagestyle|pgfplotsset|usetikzlibrary|hypersetup|geometry|definecolor|color|hyphenation|input|vskip|hskip|rule|resizebox|scalebox|SI|si|num|qty|ce)\*?$/u;

/** Up to the brace that closes the one before `from`; null when none does within `limit`. */
function untilClosed(text: string, from: number, limit = 2000): string | null {
  let depth = 1;
  for (let at = from; at < text.length && at < from + limit; at++) {
    if (text[at] === "\\") at++;
    else if (text[at] === "{") depth++;
    else if (text[at] === "}" && --depth === 0) return text.slice(from, at);
  }
  return null;
}
/** LaTeX as a line of words: commands and braces gone, what they hold kept. */
function plain(text: string): string {
  return text
    .replace(/\\label\s*\{[^{}]*\}/gu, "")
    .replace(/(?:\\protect\s*)?\\\\/gu, " ")
    .replace(/\\["'`^~=.cHkruv]\s*\{?(\p{L})\}?/gu, "$1")
    .replace(/\\([&%$#_])/gu, "$1")
    .replace(/\\[A-Za-z]+\*?\s*/gu, "")
    .replace(/~/gu, " ")
    .replace(/[{}]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** With what LaTeX sets as it is written blanked out, every place kept. */
const withoutVerbatim = (text: string) =>
  text.replace(
    /\\verb\*?([^\sA-Za-z*]).*?\1|\\begin\{(verbatim\*?|lstlisting|minted)\}[\s\S]*?\\end\{\2\}/gu,
    (shown) => shown.replace(/[^\n]/gu, " "),
  );

/** The sections of one file, in order; those in a comment or shown as code are not. */
export function headings(source: string): Heading[] {
  const text = withoutVerbatim(source);
  const found: { title: string; rank: number; at: number }[] = [];
  const command =
    /^([^%\n]*?)\\(part|chapter|(?:sub){0,2}section)\*?\s*(?:\[[^\]\n]*\]\s*)?\{/gmu;
  for (const match of text.matchAll(command)) {
    const title = untilClosed(text, match.index + match[0].length);
    if (title === null) continue;
    found.push({
      title: plain(title) || "（没有标题）",
      rank: LEVELS.indexOf(match[2] as (typeof LEVELS)[number]),
      at: match.index,
    });
  }
  const top = Math.min(...found.map(({ rank }) => rank));
  return found.map(({ title, rank, at }) => ({ title, level: rank - top, at }));
}

/** Where the paper itself begins: its title, abstract or first section, else its first line, past what sets LaTeX up. */
export function paperStart(text: string): number {
  const found =
    /^[^%\n]*?\\(?:(?:title|part|chapter|section)\*?\s*[[{]|begin\{abstract\}|maketitle)/mu.exec(
      text,
    );
  if (found) return found.index;
  const body = /^[ \t]*\\begin\{document\}[^\n]*\n?/mu.exec(text);
  return body ? body.index + body[0].length : 0;
}

/** The heading a place is under; -1 before the first. */
export const sectionAt = (list: readonly Heading[], at: number) =>
  list.filter((heading) => heading.at <= at).length - 1;

/** The citation being written: the words between `from` and `to` stand for one key. */
export interface Citing {
  readonly from: number;
  readonly to: number;
  readonly words: string;
  /** Whether a `}` or `,` ends it: a key put here closes it otherwise. */
  readonly closed: boolean;
}
/** Inside `\cite{…}` and its kin (`\citep`, `\textcite`, `\nocite`), the entry the cursor is in. */
export function citingAt(
  slice: (from: number, to: number) => string,
  head: number,
  length: number,
): Citing | null {
  const start = Math.max(0, head - 600);
  const open =
    /\\[A-Za-z]*cite[A-Za-z]*\*?(?:\s*\[[^\]]*\]){0,2}\s*\{([^{}\\]*)$/u.exec(
      slice(start, head),
    );
  if (!open) return null;
  const before = open[1]!.slice(open[1]!.lastIndexOf(",") + 1).trimStart();
  // Without its end, what follows the cursor is the text, not this place.
  const after = /^([^,{}\\\n]*)[,}]/u.exec(
    slice(head, Math.min(length, head + 300)),
  );
  const tail = after?.[1]!.trimEnd() ?? "";
  return {
    from: head - before.length,
    to: head + tail.length,
    words: (before + tail).trim(),
    closed: !!after,
  };
}

export interface BibEntry {
  readonly key: string;
  readonly title: string;
  readonly authors: readonly string[];
  readonly year: string;
  readonly journal: string;
  readonly doi: string;
}
export const doiKey = (doi: string) =>
  doi
    .trim()
    .replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/iu, "")
    .toLowerCase();

/** Of “Son, Young-Woo” and “Young-Woo Son”; a name all in braces is one to BibTeX. */
const surname = (name: string) =>
  name.includes(",")
    ? plain(name.split(",")[0]!)
    : /^\{.*\}$/su.test(name)
      ? plain(name)
      : plain(name).split(" ").at(-1)!;

/** The entries of a `.bib` file, enough of each to know it by. */
export function bibEntries(text: string): BibEntry[] {
  const entries: BibEntry[] = [];
  for (const match of text.matchAll(
    /^[ \t]*@([A-Za-z]+)\s*\{\s*([^,\s{}]+)\s*,/gmu,
  )) {
    if (/^(?:comment|string|preamble)$/iu.test(match[1]!)) continue;
    const body = untilClosed(text, match.index + match[0].length, 50_000) ?? "";
    const raw = (name: string) => {
      const start = new RegExp(`(?:^|[\\s,])${name}\\s*=\\s*`, "iu").exec(body);
      if (!start) return "";
      const at = start.index + start[0].length;
      const value =
        body[at] === "{"
          ? untilClosed(body, at + 1, 50_000)
          : body[at] === '"'
            ? body.slice(at + 1, body.indexOf('"', at + 1))
            : /^[^,\s}]*/u.exec(body.slice(at))![0];
      return value ?? "";
    };
    const field = (name: string) => plain(raw(name));
    entries.push({
      key: match[2]!,
      title: field("title"),
      authors: raw("author")
        .split(/\s+and\s+/u)
        .map(surname)
        .filter(Boolean),
      year: field("year") || field("date").slice(0, 4),
      journal: field("journal") || field("journaltitle") || field("booktitle"),
      doi: doiKey(field("doi")),
    });
  }
  return entries;
}
/** Every word is somewhere in the entry. */
export function entryMatches(entry: BibEntry, words: string): boolean {
  const all =
    `${entry.key} ${entry.title} ${entry.authors.join(" ")} ${entry.year} ${entry.journal}`.toLowerCase();
  return words
    .toLowerCase()
    .split(/\s+/u)
    .every((word) => all.includes(word));
}
/** The first `.bib` the text takes its references from; null when it names none. */
export function bibliographyFile(text: string): string | null {
  const name =
    /^[^%\n]*\\(?:bibliography|addbibresource)\s*(?:\[[^\]]*\])?\{\s*([^},]+)/mu
      .exec(text)?.[1]
      ?.trim();
  return name ? (/\.bib$/iu.test(name) ? name : `${name}.bib`) : null;
}
