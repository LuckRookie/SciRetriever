import { queryWords } from "../../literature/query-words.js";
import { args } from "../read/voice.js";
import type { FindList } from "./arguments.js";

/** How many papers a search finds, without listing them. */
export interface Tally {
  /** Those with every word, or simply all where none may be missed. */
  readonly full: number;
  /** There are papers that lack some of the words. */
  readonly lacking: boolean;
  /** `full` counts records: a paper may have several. */
  readonly records: boolean;
  /** Not everything was read: there may be more. */
  readonly incomplete: boolean;
}

/**
 * How long an answer about the library waits for the pool, counted from when
 * both are asked. On the real library the pool took 0.6 s at most for one
 * phrasing and 1.3 s for four, and an answer is to come within 2 s.
 */
export const POOL_MS = 1_500;

const GO_ON = `接着查：其余照旧，加 ${args({ which: "pool" })}；两边一起查加 ${args({ which: "both" })}。`;

/** Lists by date or title leave out papers that lack a word. */
export const needsAllWords = ({ words, partly }: FindList) =>
  !!words && !partly && queryWords(words).length > 1;

/** What the pool holds of a list of the library; null when that is not known. */
export function inPoolToo(
  pool: Tally | null,
  list: FindList,
  found: boolean,
): string {
  if (!pool) return `文献池还没有查，里面也许有。${GO_ON}`;
  const { full, lacking, incomplete, records } = pool,
    whole = needsAllWords(list);
  if (full)
    return `文献池里${list.partly || whole ? "词都全的" : ""}${found ? "还" : ""}有${incomplete ? "至少" : ""} ${full} ${records ? "条记录" : "篇"}。${GO_ON}`;
  if (lacking)
    return `文献池里${incomplete ? "读到的部分" : ""}没有词都全的，有缺一部分词的。${GO_ON}`;
  if (incomplete) return `文献池先查了一部分，没有；其余的还没有查。${GO_ON}`;
  return `文献池里${found ? "" : "也"}没有${whole ? "词都全" : "这样"}的。`;
}

/** Where to go when neither side has it; the pool is no list of all papers. */
export const OUTSIDE =
  "文献池只有以前找来过的文献，没有不等于没有这篇文献：换个说法也找不到，再用 discover 到外面的来源找（会联网，先问使用者）。";
