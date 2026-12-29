/** A heading, bookmark or caption (with its `text`) the reader can go to. */
export interface Entry {
  readonly title: string;
  readonly level: number;
  readonly page: number | null;
  /** Sections of a parsed text only. */
  readonly start?: number;
  readonly end?: number;
  readonly text?: string;
}
const LABEL =
  /^[\s>*_#]*(fig(?:ure|\.)?|table|scheme|chart|图|表)\s*\.?\s*(s?\d{1,3}|[ivx]{1,5}(?![a-z]))/iu;
/** "图 3", "表 II" or "Scheme 1", and what follows it in the text. */
function label(text: string) {
  const m = LABEL.exec(text);
  if (!m) return null;
  const kind = m[1]!.toLowerCase(),
    name = /^(?:fig|图)/u.test(kind)
      ? "图"
      : /^(?:table|表)/u.test(kind)
        ? "表"
        : kind[0]!.toUpperCase() + kind.slice(1);
  return {
    title: `${name} ${m[2]!.toUpperCase()}`,
    rest: text.slice(m[0].length),
  };
}
// "Figure 3 shows ..." and "Figures 3-5" are sentences, "Figure 3. Rates" a
// caption, and "(Fig. 6). Firstly, ..." the end and start of two sentences.
const CAPTION =
    /^[*_]*\s*(?:$|\n|[.:|｜。：]|[—–-](?!\d)|\p{sc=Han})|^\s+[\p{Lu}(]/u,
  SENTENCE =
    /^[.:\s]*(?:(?:First|Second|Final|Similar|Additional|Consequent|Notab|Clear|Interesting)ly,|(?:However|Moreover|Furthermore|Therefore|Thus|Hence|Then|Next|Also|Besides|Meanwhile),|(?:This|These|It|We|Here|In (?:this|addition|contrast|order)|As (?:shown|seen|can|expected))\s)/u;
/**
 * Figures and tables by the captions that open a block. A label found on
 * several pages, as in a list of figures, is given for each of them.
 */
export function captionsOf(
  blocks: readonly { readonly text: string; readonly page: number | null }[],
): readonly Entry[] {
  const found = new Map<string, Entry>();
  for (const { text, page } of blocks) {
    const at = page === null ? null : label(text.slice(0, 200));
    if (at && CAPTION.test(at.rest) && !SENTENCE.test(at.rest))
      found.set(`${at.title} ${page}`, {
        title: at.title,
        level: 1,
        page,
        text,
      });
  }
  return [...found.values()].sort((a, b) => a.page! - b.page!);
}
/** The figure or table a section argument names, such as "Fig. 3a" or "图3". */
export function captionQuery(value: string): string | null {
  const at = label(value);
  return at && /^\s*[a-z]?\s*$/iu.test(at.rest) ? at.title : null;
}

const plain = (title: string) =>
  title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
/** A heading's own number, such as 2.1 or IV, and the rest of it. */
function numbered(title: string) {
  const m =
    /^\s*(?:(?:section|sec\.?|chapter|§|第)\s*)?(\d{1,3}(?:\.\d{1,3})*|[ivx]{1,5})(?!\d)(?:\s*[.:、)章节]|(?=\s|$))/iu.exec(
      title,
    );
  return {
    number: m?.[1]!.toLowerCase(),
    rest: plain(title.slice(m?.[0].length ?? 0)),
  };
}
/** The entries a section argument may mean; one when it is clear. */
export function findEntries(
  entries: readonly Entry[],
  value: string,
): readonly Entry[] {
  const wanted = plain(value),
    { number, rest } = numbered(value);
  if (!wanted) return [];
  for (const matches of [
    (e: Entry) => [plain(e.title), numbered(e.title).rest].includes(wanted),
    (e: Entry) => {
      const own = numbered(e.title);
      return !!number && own.number === number && own.rest.includes(rest);
    },
    // A number alone is only ever the paper's own.
    (e: Entry) => !!rest && plain(e.title).includes(wanted),
  ]) {
    const found = entries.filter(matches);
    if (found.length) return found;
  }
  return [];
}
