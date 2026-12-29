import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  LIBRARY_SORT_SCOPE_LIMIT,
  RELEVANCE_RESULT_LIMIT,
  type LibrarySearchPage,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { contentWords, wordAsTyped } from "../../literature/content-words.js";
import type { PartlyFound } from "../../literature/partial-search.js";
import { asksForPeerReviews } from "../../literature/peer-review.js";
import { queryWords } from "../../literature/query-words.js";
import { createLogger } from "../../logging/index.js";
import { clip, inWords, lines } from "../agent-tool.js";
import { ReadProblem } from "../agent-arguments.js";
import { findPaper, identifiersIn } from "../read/find.js";
import { args, named, type Answer } from "../read/voice.js";
import {
  moreOf,
  parseFindArguments,
  type FindList,
  type FindPosition,
  type FindQuery,
  type FindRequest,
  type GivenPapers,
} from "./arguments.js";
import { abstractEntry, Entries } from "./entries.js";
import { folderNamed, tagNamed } from "./names.js";
import {
  inPoolToo,
  needsAllWords,
  OUTSIDE,
  POOL_MS,
  type Tally,
} from "./pool.js";
import { onePerPaperIn, type PageRow } from "./same-paper.js";

const logger = createLogger("mcp-find");
/** Of a search in vain, how long other conditions are tried. */
const WAYS_MS = 4_000;
const SCOPES = {
  collected: "文献库",
  candidates: "文献池",
  all: "文献库和文献池",
} as const;
const LOOKED = {
  everywhere: "书目、摘要、正文和加工结果",
  bibliography: "书目和摘要",
  text: "正文",
  results: "加工结果",
} as const;
/** Where a word is not, of the places looked in. */
const NOWHERE = {
  everywhere: "库里哪儿都",
  bibliography: "书目里",
  text: "正文里",
  results: "加工结果里",
} as const;
const without = (
  query: FindQuery,
  keys: readonly (keyof FindQuery)[],
): FindQuery =>
  Object.fromEntries(
    Object.entries(query).filter(([k]) => !(keys as string[]).includes(k)),
  );

/** A page of papers; with `partly` also of those that lack some words. */
interface FindPage extends LibrarySearchPage {
  readonly rows: readonly PageRow[];
  /** Records on the page: more than its items when some are of the same paper. */
  readonly read: number;
  /** Papers of the pool left out: reviews, decision letters and replies. */
  readonly peer_reviews?: number;
  readonly partly?: {
    readonly papers: readonly PartlyFound[];
    /** Papers with every word of a phrasing. */
    readonly full: number;
    /** `full` counts records: a paper may have several. */
    readonly records: boolean;
    readonly absent: readonly string[];
    /** The words are too common to read all papers that have them. */
    readonly incomplete: boolean;
  };
}
/** Words that may be missed: one alone is there or not, as in other lists. */
function wordsOf(list: FindList): FindList {
  const { words, also, sort } = list;
  if (!words || sort !== "relevance") return list;
  const [only, more] = contentWords(words);
  if (also || more) return { ...list, partly: true };
  if (queryWords(words).length < 2) return list;
  const word = wordAsTyped(words, only ?? [[words]]);
  return queryWords(word).length > 1
    ? { ...list, partly: true }
    : { ...list, words: word, query: { ...list.query, text: word } };
}

type Search = Omit<FindList, "as" | "look_in">;

class Finder {
  constructor(
    private readonly q: QueryApplication,
    private readonly signal: AbortSignal,
  ) {}

  async find(asked: FindRequest | FindPosition | GivenPapers): Promise<Answer> {
    if ("papers" in asked) return this.given(asked);
    if ("at" in asked) {
      const { list, at, cursor } = asked;
      return this.answer(asked, await this.page(list, { [at]: cursor }), []);
    }
    const { which, folder, tags, remarks } = asked,
      query: FindQuery = { ...asked.list.query };
    let list: FindList = { ...asked.list, query };
    if (folder)
      query.folder = {
        id: (await folderNamed(this.q, folder, this.signal)).folder_id,
        include_descendants: true,
      };
    if (tags) {
      const ids: string[] = [];
      for (const tag of tags)
        ids.push(await tagNamed(this.q, tag, this.signal));
      query.tags = { ids, mode: "any" };
    }
    const start = { listed: 0, later: false },
      known = list.words ? identifiersIn(list.words) : [];
    for (const [i, identifiers] of known.entries()) {
      const exact: FindList = {
          ...{ words: null, look_in: list.look_in },
          ...{ limit: list.limit, as: list.as },
          query: {
            ...without(query, ["text", "match_in"]),
            identifiers,
            ...(which ? {} : { collection_scope: "all" as const }),
          },
        },
        page = await this.page(exact);
      // A bare number may also be a word.
      if (
        page.items.length ||
        (i === known.length - 1 && !/^\d+$/u.test(list.words!.trim()))
      )
        return this.answer({ ...start, list: exact }, page, remarks);
    }
    list = wordsOf(list);
    const page = this.page(list),
      pool = list.words && !which && !folder && !tags && this.inPool(list);
    return this.answer({ ...start, list }, await page, remarks, pool || null);
  }

  /** The abstracts of papers whose titles were promising. */
  private async given({ papers, unused }: GivenPapers): Promise<Answer> {
    const missing: string[] = [],
      found = await Promise.all(
        papers.map((paper) =>
          findPaper(this.q, paper).catch((error: unknown) => {
            if (!(error instanceof ReadProblem)) throw error;
            missing.push(paper);
            return null;
          }),
        ),
      ),
      items = found.filter((paper) => !!paper);
    return {
      head: lines([
        unused.length > 0 &&
          `说明：写了 papers，就只给这几篇的摘要，没有用 ${unused.join("、")}。`,
        `${items.length} 篇的摘要。`,
        missing.length > 0 &&
          `没有找到这几个，id 要写全：${missing.map(named).join("、")}`,
      ]),
      ...(items.length
        ? {
            body: items.map((item, i) => abstractEntry(item, i + 1)).join("\n"),
          }
        : {}),
    };
  }

  private async page(
    { query, sort, limit, partly, words, also = [] }: Search,
    from: Readonly<Record<string, string>> = {},
    signal = this.signal,
  ): Promise<FindPage> {
    const leaveOutPeerReviews =
      !!words && !query.deleted && !asksForPeerReviews([words, ...also]);
    try {
      if (partly) {
        const {
          papers,
          full_count,
          full_records,
          absent,
          incomplete,
          ...page
        } = await this.q.query!.searchPartly(
          {
            ...{ query, limit, cursor: from.cursor, leaveOutPeerReviews },
            texts: [words!, ...also],
          },
          signal,
        );
        return {
          ...page,
          read: papers.length,
          items: papers.map(({ item }) => item),
          rows: papers.map(({ same_paper }, at) => ({ at, same_paper })),
          partly: {
            ...{ papers, absent, full: full_count, records: !!full_records },
            incomplete: !!incomplete,
          },
        };
      }
      const page = await this.q.query!.search(
        { query, limit, ...(sort ? { sort } : {}), ...from },
        signal,
        "browse",
        leaveOutPeerReviews,
      );
      // Who names a record is shown that one.
      return query.identifiers
        ? {
            ...{ ...page, read: page.items.length },
            rows: page.items.map((_, at) => ({ at })),
          }
        : onePerPaperIn(page);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === LIBRARY_SORT_SCOPE_LIMIT)
        throw new ReadProblem(
          "找到的太多，不能按这个次序排。去掉 sort，或加条件缩小范围。",
        );
      if (code === "literature-query" && Object.keys(from).length)
        throw new ReadProblem(
          "上次之后库里的内容变了，接不上了。去掉 more，按原来的条件重新找。",
        );
      throw error;
    }
  }

  /** How many papers a list would have with other conditions. */
  private async tally(
    list: FindList,
    query: FindQuery,
    signal?: AbortSignal,
  ): Promise<Tally> {
    // No order: it does not matter, and a long list cannot be had in every one.
    const { words, also = [], partly } = list,
      asked: Search = {
        words,
        also,
        query,
        limit: 1,
        ...(partly && { partly }),
      },
      found = await this.page(asked, {}, signal),
      full = found.partly?.full ?? found.total_count;
    return {
      ...{ full, lacking: found.total_count > full },
      records: !!found.partly?.records,
      incomplete: !!(
        found.partly?.incomplete ||
        found.scan_incomplete ||
        found.count_truncated
      ),
    };
  }

  /** The same list in the pool; the answer goes without when it is slow or fails. */
  private async inPool(list: FindList): Promise<Tally | null> {
    const late = AbortSignal.timeout(POOL_MS);
    try {
      return await this.tally(
        list,
        { ...list.query, collection_scope: "candidates" },
        AbortSignal.any([this.signal, late]),
      );
    } catch (error) {
      if (!late.aborted && !this.signal.aborted)
        logger.warn("pool not counted beside the library", {
          code:
            error instanceof Error ? error.message.slice(0, 120) : "unknown",
        });
      return null;
    }
  }

  /** Papers with a PDF that is not parsed and whose own text no search has. */
  private async unread(
    query: FindQuery,
    look_in: FindList["look_in"],
  ): Promise<string | undefined> {
    const { waiting, unreadable } = await this.q.query!.unreadPdfs(
        without(query, ["text", "match_in"]),
        this.signal,
      ),
      why = [
        waiting && `${waiting} 篇的 PDF 还没有读到，过几分钟再搜就能查到`,
        unreadable &&
          `${unreadable} 篇的 PDF 没有可读的文字（扫描件、加了密码或已损坏），要用 read 看图`,
      ].filter(Boolean);
    return why.length
      ? `这个范围里正文搜不到的：${why.join("；")}。${look_in === "text" ? "这次没有查它们" : "这里只查了它们的书目"}。`
      : undefined;
  }

  private async answer(
    { list, listed, later }: Omit<FindPosition, "at" | "cursor">,
    page: FindPage,
    remarks: readonly string[],
    pool: Promise<Tally | null> | null = null,
  ): Promise<Answer> {
    const { items, total_count: total, next_cursor, next_window_cursor } = page,
      merged = page.read > items.length,
      { words, look_in, query } = list,
      partial = page.scan_incomplete === true,
      cursor = next_cursor ?? next_window_cursor,
      goOn =
        cursor &&
        args({
          more: moreOf({
            list,
            at: next_cursor ? "cursor" : "window_cursor",
            cursor,
            listed: next_cursor ? listed + page.read : 0,
            later: later || !next_cursor,
          }),
        }),
      bodies = !!words && (look_in === "everywhere" || look_in === "text"),
      notes = lines([
        ...remarks.map((r) => `说明：${r}。`),
        page.match_index_unavailable &&
          "正文或加工结果的索引现在读不了，可能漏掉在那里命中的文献。",
        page.match_index_stale && "索引还没跟上最近的改动，可能有漏。",
        /\p{sc=Han}/u.test(words ?? "") &&
          total <= 3 &&
          !(cursor || listed || later) &&
          "检索词是中文，查到的很少；文献多半是英文的，换成英文词再查一次。",
      ]),
      [unread, body, besides] = await Promise.all([
        bodies && !later && !listed && this.unread(query, look_in),
        new Entries(this.q, list, this.signal).write(
          items,
          page.partly?.papers ?? [],
          page.rows.map((row) => ({ ...row, at: listed + row.at + 1 })),
        ),
        pool &&
          (items.length > 0 || partial) &&
          pool.then((found) => inPoolToo(found, list, items.length > 0)),
      ]),
      absent =
        !!page.partly?.absent.length &&
        `${NOWHERE[look_in]}没有这些词，不算在内：${page.partly.absent.map(named).join("、")}。`,
      leftOut =
        !!page.peer_reviews &&
        !(listed || later) &&
        `${partial || page.partly?.incomplete ? "至少 " : ""}${page.peer_reviews} 条审稿意见、决定信或作者回复没有列出（都在文献池里），也不算在篇数里；要看就在检索词里写明，如 peer review、decision letter、author response。`;
    if (!items.length)
      return {
        head: lines([
          notes,
          !(partial || later || listed)
            ? lines([await this.nothing(list, pool), absent])
            : goOn
              ? `这一部分里没有，更早的还没有查。接着查：${goOn}`
              : "更早的部分里没有了，都查完了。",
          besides,
          leftOut,
          unread,
        ]),
      };
    return {
      head: lines([
        `${
          page.partly
            ? this.held(page.partly, total, list)
            : `${later ? "更早的一部分里" : partial ? "先查了一部分，里面" : ""}${page.count_truncated ? "至少有" : later || partial ? "有" : "共"} ${total} ${merged ? "条记录" : "篇"}`
        }，列出第 ${listed + 1}–${listed + page.read} ${merged ? `条，同一篇的合成一条后是 ${items.length} 篇` : "篇"}。`,
        besides,
        leftOut,
        !listed && absent,
        page.partly?.incomplete &&
          "有的词太常见，只读了一部分文献：词全的也许还有，缺词的会漏掉一些。",
        page.partly?.papers.some((p) => p.lacks.length && p.held) &&
          "“没有”对照的是书目和最合的一段正文或加工结果，别的段落里也许有。",
        later && "前面列过的可能再出现。",
        partial &&
          "库里更早的还没有查，全部有多少篇还不知道；接着查用最后一行的 more。",
        unread,
        notes,
      ]),
      body,
      next: lines([
        goOn && `${next_cursor ? "接着看" : "接着查更早的"}：${goOn}`,
        !next_cursor &&
          (page.partly
            ? total === RELEVANCE_RESULT_LIMIT
            : page.relevance_limit && total > RELEVANCE_RESULT_LIMIT) &&
          `按相关度只列前 ${RELEVANCE_RESULT_LIMIT} 篇。要看其余的，加条件缩小范围。`,
      ]),
    };
  }

  /** How many have all the words; how many have some would tell nothing. */
  private held(
    { full, incomplete, records }: NonNullable<FindPage["partly"]>,
    total: number,
    { words, also = [], noQuery }: FindList,
  ): string {
    const several = also.length > 0,
      how = several
        ? `${also.length + 1} 种说法各找一遍再合并（${noQuery ? "按 also 里的次序编号" : "说法 1 是 query，往后依次是 also"}）。`
        : "",
      many = `${full} ${records ? "条记录（没有逐条合并，同一篇可能算了几次）" : "篇"}`,
      whole =
        full === total ||
        [words!, ...also].every((text) => contentWords(text).length < 2);
    return `${how}${
      whole
        ? `${incomplete ? "至少有" : "共"} ${many}`
        : full
          ? `${several ? "至少一种说法的词都有的" : "全部词都有的"}${incomplete ? "至少" : ""} ${many}，其余缺一部分`
          : `${incomplete ? "读到的里面" : ""}没有一篇${several ? "占全任何一种说法的词" : "词是全的"}，都缺一部分`
    }`;
  }

  /** What was looked at, and where to look next: the pool, then outside. */
  private async nothing(
    list: FindList,
    pool: Promise<Tally | null> | null,
  ): Promise<string> {
    const { words, look_in, query, partly } = list,
      scope = query.collection_scope ?? "all",
      conditions = {
        folder: ["folder"],
        tags: ["tags"],
        author: ["author"],
        venue: ["venue"],
        years: ["publication_year_from", "publication_year_to"],
        material: ["min_material_level", "has_primary_pdf"],
      } as const,
      given = Object.entries(conditions).filter(([, keys]) =>
        keys.some((key) => query[key] !== undefined),
      ),
      onlyLibrary = !query.deleted && scope === "collected",
      // No paper of the pool is in a folder.
      asked = onlyLibrary && !query.folder ? (pool ?? this.inPool(list)) : null,
      ways = await this.ways(list, given),
      inPool = await asked,
      nowhere =
        !query.deleted &&
        (scope === "all" ||
          (!!inPool && !(inPool.full || inPool.lacking || inPool.incomplete)));
    return lines([
      `没有找到。查的是${query.deleted ? "最近删除" : SCOPES[scope]}${words ? `的${LOOKED[look_in]}，${partly ? `没有一篇有“${clip(named(words), 200)}”里要紧的词` : `“${clip(named(words), 200)}”里的词要全部出现，单数和复数算同一个词`}` : ""}${given.length ? `，同时满足 ${given.map(([name]) => name).join("、")}` : ""}。`,
      onlyLibrary &&
        (asked
          ? inPoolToo(inPool, list, false)
          : `文件夹里只有文献库的文献；要查文献池，去掉 folder，加 ${args({ which: "pool" })}。`),
      ways.length > 0 && `可以这样改：\n${lines(ways)}`,
      query.identifiers &&
        (nowhere || scope === "candidates") &&
        `${nowhere ? "文献库和文献池里都" : "文献池里"}没有这个标识的文献。可以按标题再找一次，或用 add 加进来（会联网查书目，先问使用者）。`,
      words &&
        !needsAllWords(list) &&
        (nowhere
          ? OUTSIDE
          : scope === "candidates" && `文献库里也没有的话：${OUTSIDE}`),
    ]);
  }

  /** What to change of a search in vain, with what each change finds. */
  private async ways(
    list: FindList,
    given: readonly (readonly [string, readonly (keyof FindQuery)[]])[],
  ): Promise<string[]> {
    const { words, look_in, query, partly } = list,
      began = performance.now(),
      ways: string[] = [],
      count = async (changed: FindQuery, what: string) => {
        if (performance.now() - began > WAYS_MS) return;
        const { full, lacking, incomplete, records } = await this.tally(
          list,
          changed,
        );
        if (full)
          ways.push(
            `- ${what}：${partly ? "词都全的" : ""}有${incomplete ? "至少" : ""} ${full} ${records ? "条记录" : "篇"}`,
          );
        else if (lacking) ways.push(`- ${what}：有的，但都缺几个词`);
      };
    for (const [name, keys] of given)
      await count(without(query, keys), `去掉 ${name}`);
    if (words && look_in !== "everywhere" && !query.deleted)
      await count({ ...query, match_in: "all" }, "去掉 look_in，到处都查");
    if (words) ways.push("- 少写几个词，或换个说法");
    return ways;
  }
}

/** The `find` tool: papers, and why each of them was found. */
export const findPapers = (
  q: QueryApplication,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<CallToolResult> =>
  inWords(q, signal, () =>
    new Finder(q, signal).find(parseFindArguments(input)),
  );
