/** The name a run from this page gets: its operator, then its own question. */
const KINDS = {
  records: "记录提取",
  labels: "问答标注",
  "knowledge-synthesis": "文献综合",
} as const;
const LIMIT = 80;
/** A letter of words with spaces between them; Chinese may break anywhere. */
const LETTER =
  "[^\\s\\p{P}\\p{S}\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}]";
const FIRST_LETTER = new RegExp(`^${LETTER}`, "u"),
  LAST_WORD = new RegExp(`${LETTER}+$`, "u");

/**
 * “问答标注 · Is it a review?”: the whole text up to 79 characters, a longer
 * one cut at a word with “…”. So a name of exactly 80 without one is from
 * before, when it was cut there without a sign (`shownOperatorName`).
 */
export function operatorName(kind: keyof typeof KINDS, text: string): string {
  const words = text.trim().replace(/\s+/gu, " ");
  if (words.length < LIMIT) return `${KINDS[kind]} · ${words}`;
  // Whole characters only: a symbol of two units is not halved.
  let end = "";
  for (const character of words) {
    if (end.length + character.length > LIMIT - 1) break;
    end += character;
  }
  if (FIRST_LETTER.test(words.slice(end.length))) {
    const before = end.replace(LAST_WORD, "");
    if (before.length > LIMIT / 2) end = before;
  }
  return `${KINDS[kind]} · ${end.replace(/[\s,;:，；：、]+$/u, "")}…`;
}

const STORED_CUT = new RegExp(
  `^(?:${Object.values(KINDS).join("|")}) · ([^]{${LIMIT}})$`,
);
/**
 * A stored name as it is shown. One cut at 80 characters by an earlier
 * version ends in mid-sentence as if it were whole: it gets its “…”.
 */
export function shownOperatorName(name: string): string {
  const text = STORED_CUT.exec(name)?.[1];
  return text && !/[…\p{P}]$/u.test(text) ? `${name}…` : name;
}
