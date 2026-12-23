import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  LIBRARY_SORT_SCOPE_LIMIT,
  RELEVANCE_RESULT_LIMIT,
  type LibrarySearchPage,
  type LiteratureSearchItem,
  type SearchEvidenceItem,
  type SearchExcerpt,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { queryWords } from "../../literature/query-words.js";
import { readableExcerpt } from "../../retrieval/unified-search-passages.js";
import { clip, inWords, lines, paperLines } from "../agent-tool.js";
import { placeOf } from "../place.js";
import { ReadProblem } from "../agent-arguments.js";
import { NO_PDF } from "../read/card.js";
import { identifiersIn } from "../read/find.js";
import { LEVELS } from "../read/material.js";
import { args, named, quoted, said, type Answer } from "../read/voice.js";
import {
  moreOf,
  parseFindArguments,
  type FindList,
  type FindPosition,
  type FindQuery,
  type FindRequest,
} from "./arguments.js";
import { folderNamed, tagNamed } from "./names.js";

const QUOTE_BYTES = 230;
/** Of a search in vain, how long other conditions are tried. */
const WAYS_MS = 4_000;
/** `read` says more of each kind of material; its name is what comes first. */
const kind = (level: string) => level.split(/[：。]/u)[0]!;
export const MATERIAL = {
  proofread: kind(LEVELS.proofread),
  text: kind(LEVELS.draft),
  original: kind(LEVELS.pdf),
  none: kind(NO_PDF),
} as const;
const SCOPES = {
  collected: "文献库",
  candidates: "候选",
  all: "文献库和候选",
} as const;
const LOOKED = {
  everywhere: "书目、摘要、正文和加工结果",
  bibliography: "书目和摘要",
  text: "正文",
  results: "加工结果",
} as const;
const without = (
  query: FindQuery,
  keys: readonly (keyof FindQuery)[],
): FindQuery =>
  Object.fromEntries(
    Object.entries(query).filter(([k]) => !(keys as string[]).includes(k)),
  );

class Finder {
  constructor(
    private readonly q: QueryApplication,
    private readonly signal: AbortSignal,
  ) {}

  async find(asked: FindRequest | FindPosition) {
    if ("at" in asked) {
      const { list, at, cursor } = asked;
      return this.answer(asked, await this.page(list, { [at]: cursor }), []);
    }
    const { which, folder, tags, remarks } = asked,
      query: FindQuery = { ...asked.list.query },
      list: FindList = { ...asked.list, query };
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
    const start = { list, listed: 0, later: false },
      known = list.words ? identifiersIn(list.words) : [];
    for (const [i, identifiers] of known.entries()) {
      const exact: FindList = {
          ...{ words: null, look_in: list.look_in, limit: list.limit },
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
    return this.answer(start, await this.page(list), remarks);
  }

  private async page(
    { query, sort, limit }: FindList,
    from: Readonly<Record<string, string>> = {},
  ): Promise<LibrarySearchPage> {
    try {
      return await this.q.query!.search(
        { query, limit, ...(sort ? { sort } : {}), ...from },
        this.signal,
        "browse",
      );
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
  /** Papers whose words are in a PDF that is not parsed, so not in the index. */
  private async unread(
    query: FindQuery,
    look_in: FindList["look_in"],
  ): Promise<string | undefined> {
    const { material_levels: has, count_truncated } =
        await this.q.query!.counts(
          without(query, ["text", "match_in"]),
          this.signal,
        ),
      n = has ? has.original - has.text : 0;
    return n
      ? `这个范围里${count_truncated ? "至少" : ""}有 ${n} 篇只有 PDF、没有解析过，正文搜不到，${look_in === "text" ? "这次没有查它们" : "这里只查了它们的书目"}；读可以用 read。`
      : undefined;
  }

  private async answer(
    { list, listed, later }: Omit<FindPosition, "at" | "cursor">,
    page: LibrarySearchPage,
    remarks: readonly string[],
  ): Promise<Answer> {
    const { items, total_count: total, next_cursor, next_window_cursor } = page,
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
            listed: next_cursor ? listed + items.length : 0,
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
      [unread, evidence] = await Promise.all([
        bodies && !later && !listed && this.unread(query, look_in),
        words && items.length
          ? this.q.unifiedSearch!.evidence.search(
              {
                query: words,
                literature_ids: items.map((i) => i.literature.literature_id),
              },
              this.signal,
            )
          : null,
      ]);
    if (!items.length)
      return {
        head: lines([
          notes,
          !(partial || later || listed)
            ? await this.nothing(list)
            : goOn
              ? `这一部分里没有，更早的还没有查。接着查：${goOn}`
              : "更早的部分里没有了，都查完了。",
          unread,
        ]),
      };
    const entries = await Promise.all(
      items.map((item, i) =>
        this.entry(
          list,
          item,
          evidence?.items.find(
            (e) => e.literature_id === item.literature.literature_id,
          ),
          listed + i + 1,
        ),
      ),
    );
    return {
      head: lines([
        `${later ? "更早的一部分里" : partial ? "先查了一部分，里面" : ""}${page.count_truncated ? "至少有" : later || partial ? "有" : "共"} ${total} 篇，列出第 ${listed + 1}–${listed + items.length} 篇。`,
        later && "前面列过的可能再出现。",
        partial &&
          "库里更早的还没有查，全部有多少篇还不知道；接着查用最后一行的 more。",
        unread,
        notes,
      ]),
      body: entries.join("\n"),
      next: lines([
        goOn && `${next_cursor ? "接着看" : "接着查更早的"}：${goOn}`,
        page.relevance_limit &&
          !next_cursor &&
          total > RELEVANCE_RESULT_LIMIT &&
          `按相关度只列前 ${RELEVANCE_RESULT_LIMIT} 篇。要看其余的，加条件缩小范围。`,
      ]),
    };
  }

  private async entry(
    list: FindList,
    item: LiteratureSearchItem,
    found: SearchEvidenceItem | undefined,
    n: number,
  ): Promise<string> {
    const { literature_id } = item.literature,
      state = item.deleted_at
        ? " · 在“最近删除”里"
        : item.collected === false
          ? " · 候选，还没收进文献库"
          : "";
    return lines([
      said(
        `${n}. id ${literature_id} · ${MATERIAL[item.material_level ?? "none"]}${state}`,
      ),
      paperLines(item),
      list.words && (await this.why(list, item, found)),
    ]);
  }

  /** Where the words are, and the most telling of these places, quoted. */
  private async why(
    { words, look_in }: FindList,
    item: LiteratureSearchItem,
    found: SearchEvidenceItem | undefined,
  ): Promise<string> {
    const { title } = item.literature.metadata,
      inTitle =
        title &&
        readableExcerpt(title, queryWords(words!), Infinity).matches.length,
      looks = (place: string) => ["everywhere", place].includes(look_in),
      { abstract, passages, results } = found ?? {},
      body = looks("text") && passages?.total ? passages : null,
      made = looks("results") && results?.total ? results : null,
      count = (n: number, cut: boolean) => `${cut ? "至少 " : ""}${n} 处`,
      where = [
        looks("bibliography") && inTitle && "标题",
        looks("bibliography") && abstract && "摘要",
        body && `正文 ${count(body.total, body.truncated)}`,
        made && `加工结果 ${count(made.total, made.truncated)}`,
      ].filter(Boolean),
      best = body?.best,
      quote = (
        from: string,
        { snippet, matches }: SearchExcerpt,
        place?: string | null,
      ) =>
        lines([
          said(`命中：${where.join("、")}；引自${from}：`),
          place && said(`[${place}]`),
          quoted(clip(snippet, QUOTE_BYTES, matches[0]?.[0])),
        ]);
    if (!where.length)
      return said(
        `命中：${looks("bibliography") ? "作者、刊名、关键词等书目项" : "原文现在读不了"}。`,
      );
    if (best && !(best.in_references && abstract && looks("bibliography"))) {
      const place = await this.place(item, best).catch(() => null);
      return quote(
        `${best.in_references ? "参考文献" : "正文"}${best.page ? `第 ${best.page} 页` : ""}${best.document_version_id === item.document_version_id ? "" : "（在补充材料里，没有位置）"}${best.matched === "translation" ? "，这是机器译文，引用要读原文" : ""}`,
        best,
        place,
      );
    }
    if (abstract && looks("bibliography")) return quote("摘要", abstract);
    if (made?.best) return quote("加工结果（模型写的，不是原文）", made.best);
    return said(`命中：${where.join("、")}。`);
  }
  /** Places are of the main PDF's text. */
  private async place(
    { document_version_id: main }: LiteratureSearchItem,
    {
      document_version_id: version,
      page,
      unit_start_utf8: start,
      unit_end_utf8: end,
    }: NonNullable<NonNullable<SearchEvidenceItem["passages"]>["best"]>,
  ): Promise<string | null> {
    if (version !== main) return null;
    return this.q.documentRead!.withVerifiedTextVersion(
      version,
      async (_document, bytes) => placeOf("text", page, bytes, { start, end }),
      this.signal,
    );
  }

  /** What was looked at, and what to change, with what each change finds. */
  private async nothing({ words, look_in, query }: FindList): Promise<string> {
    const scope = query.deleted
        ? "最近删除"
        : SCOPES[query.collection_scope ?? "all"],
      conditions = {
        folder: ["folder"],
        tags: ["tags"],
        author: ["author"],
        venue: ["venue"],
        years: ["publication_year_from", "publication_year_to"],
        material: ["min_material_level"],
      } as const,
      given = Object.entries(conditions).filter(([, keys]) =>
        keys.some((key) => query[key] !== undefined),
      ),
      began = performance.now(),
      count = async (changed: FindQuery, what: string) => {
        if (performance.now() - began > WAYS_MS) return null;
        const found = await this.page({
          words,
          look_in,
          query: changed,
          limit: 1,
        });
        return found.total_count
          ? `- ${what}：${found.scan_incomplete || found.count_truncated ? "至少 " : ""}有 ${found.total_count} 篇`
          : null;
      },
      ways: (string | null)[] = [];
    for (const [name, keys] of given)
      ways.push(await count(without(query, keys), `去掉 ${name}`));
    if (words && look_in !== "everywhere" && !query.deleted)
      ways.push(
        await count({ ...query, match_in: "all" }, "去掉 look_in，到处都查"),
      );
    if (query.collection_scope === "collected")
      ways.push(
        await count(
          { ...query, collection_scope: "candidates" },
          '加 which: "candidates"，查找来还没收进文献库的候选',
        ),
      );
    const known = lines(ways);
    return lines([
      `没有找到。查的是${scope}${words ? `的${LOOKED[look_in]}，“${clip(named(words), 200)}”里的词要全部出现，单数和复数算同一个词` : ""}${given.length ? `，同时满足 ${given.map(([name]) => name).join("、")}` : ""}。`,
      known && `可以这样改：\n${known}`,
      words
        ? "- 少写几个词，或换个说法"
        : query.identifiers &&
          "库里没有这个标识的文献。可以按标题再找一次，或用 add 加进来（会联网查书目，先问使用者）。",
    ]);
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
