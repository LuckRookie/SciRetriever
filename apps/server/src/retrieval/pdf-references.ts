/** A stretch of a page's text, in characters. */
interface PageStretch {
  readonly start: number;
  readonly end: number;
  readonly references: boolean;
}

const LINE = 60;
const HEADING =
  /^[\P{L}]*(?:references?(?: and notes| and footnotes| cited| list)?|list of references|bibliography|(?:literature|works) cited|notes and references|参考文献|literaturverzeichnis)[\P{L}]*$/iu;
/** What may follow a reference list; some journals print the methods after it. */
const AFTER =
  /^(?:\P{L}*(?:[ivx]+|[a-z])?\P{L}+)?(?:(?:online |star\P{L}*)?methods?(?: summary)?|materials? and methods?|experimental(?: section| procedures?| methods?| details)?|acknowledge?ments?|associated content|supporting information(?: available)?|supplementary (?:information|materials?|data)|appendix(?: [a-z0-9]{1,3})?|appendices|author contributions?|author information|additional information|competing (?:financial )?interests?|conflicts? of interests?|declaration of .{0,40}|(?:data|code) availability|extended data.*|figure (?:legends|captions)|introduction|abstract|chapter \d+|附录.{0,10}|致谢|摘要|引言)\P{L}*$/iu;
const YEAR = /(?<!\d)(?:1[89]|20)\d\d(?!\d)/gu;
/** Every reference has a year; at least one in so many characters is a list. */
const PER_YEAR = 600;
const dense = (text: string, per: number) =>
  (text.match(YEAR)?.length ?? 0) * per >= text.length;

/**
 * Divides a page's own text into its body and its reference list. `inside`
 * says that the page before ended in the list; a page with hardly a year on it
 * does not go on with it. A paper that prints no heading has no list here.
 */
export function divideReferences(
  text: string,
  inside: boolean,
): { readonly inside: boolean; readonly stretches: readonly PageStretch[] } {
  const began = inside && dense(text, PER_YEAR);
  const stretches: { start: number; end: number; references: boolean }[] = [];
  let references = began;
  for (let start = 0; start < text.length; ) {
    const stop = text.indexOf("\n", start);
    const end = stop < 0 ? text.length : stop + 1;
    const line = text.slice(start, end).trim();
    if (line && line.length < LINE)
      references = references
        ? !AFTER.test(line)
        : HEADING.test(line) &&
          dense(text.slice(end, end + 1_500), PER_YEAR / 1.5);
    const last = stretches.at(-1);
    if (last?.references === references) last.end = end;
    else stretches.push({ start, end, references });
    start = end;
  }
  return { inside: began, stretches };
}
