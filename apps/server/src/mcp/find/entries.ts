import type {
  LiteratureSearchItem,
  SearchEvidenceItem,
  SearchExcerpt,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import type { PartlyFound } from "../../literature/partial-search.js";
import { queryWords, type QueryWord } from "../../literature/query-words.js";
import { plainText } from "../../retrieval/readable-text.js";
import { readableExcerpt } from "../../retrieval/unified-search-passages.js";
import { clip, lines, paperLines } from "../agent-tool.js";
import { placeOfText } from "../place.js";
import { NO_PDF } from "../read/card.js";
import { LEVELS } from "../read/material.js";
import { named, quoted, said } from "../read/voice.js";
import type { FindList } from "./arguments.js";
import { otherRecords, type PageRow } from "./same-paper.js";

const QUOTE_BYTES = 230;
/** Most abstracts are shorter. */
const ABSTRACT_BYTES = 1_500;
/** `read` says more of each kind of material; its name is what comes first. */
const kind = (level: string) => level.split(/[：。]/u)[0]!;
export const MATERIAL = {
  proofread: kind(LEVELS.proofread),
  text: kind(LEVELS.draft),
  original: kind(LEVELS.pdf),
  none: kind(NO_PDF),
} as const;

/** A paper of a list; with `lacks` it was found by some of the words. */
type Listed = Pick<LiteratureSearchItem, "literature"> &
  Partial<LiteratureSearchItem>;
type Partly = Pick<PartlyFound, "lacks" | "phrasings" | "words" | "held">;

/** What there is to say of how a paper was found: `1、3`, and what it lacks. */
const phrasingsOf = ({ phrasings }: Partly) =>
  phrasings.map((n) => n + 1).join("、");
const lacksOf = ({ lacks }: Partly) => lacks.map(named).join("、");

/** One line: the id and what there is come first, the paper's own words last. */
function titleLine(
  item: Listed,
  { at: n, same_paper }: PageRow,
  partly: Partly | undefined,
  { several, mixed }: { several: boolean; mixed: boolean },
): string {
  const { literature_id, metadata: m } = item.literature,
    level = item.material_level ?? "none";
  return [
    [
      `${n}. ${literature_id}`,
      m.publication_year ?? "无年份",
      [
        m.abstract && "摘要",
        level === "original" ? "PDF" : level !== "none" && "全文",
      ]
        .filter(Boolean)
        .join("、") || "只有题目",
      mixed && item.collected === false && "文献池",
      several && partly && `说法 ${phrasingsOf(partly)}`,
      partly?.lacks.length && `没有 ${lacksOf(partly)}`,
      same_paper && otherRecords(same_paper),
    ]
      .filter(Boolean)
      .join(" · "),
    [
      clip(named(plainText(m.title ?? "").text) || "（没有标题）", 180),
      clip(named(m.venue ?? ""), 50),
    ]
      .filter(Boolean)
      .join(" · "),
  ].join(" | ");
}

const heading = (item: Listed, n: number) =>
  said(
    `${n}. id ${item.literature.literature_id} · ${MATERIAL[item.material_level ?? "none"]}${
      item.deleted_at
        ? " · 在“最近删除”里"
        : item.collected === false
          ? " · 在文献池里"
          : ""
    }`,
  );
/** Below the paper's names: what it lacks of the words, and who found it. */
const partlyLine = (partly: Partly | undefined, several: boolean) => {
  const parts =
    partly &&
    [
      partly.lacks.length && `没有：${lacksOf(partly)}`,
      several && `找到它的说法：${phrasingsOf(partly)}`,
    ].filter(Boolean);
  return parts?.length ? said(parts.join("；")) : null;
};

export function abstractEntry(item: Listed, n: number): string {
  const { abstract } = item.literature.metadata;
  return lines([
    heading(item, n),
    paperLines(item),
    abstract
      ? clip(
          quoted(plainText(abstract).text).replace(/\s+/gu, " ").trim(),
          ABSTRACT_BYTES,
        )
      : said("书目里没有摘要。"),
  ]);
}

/** Writes the papers of one page of a list. */
export class Entries {
  constructor(
    private readonly q: QueryApplication,
    private readonly list: FindList,
    private readonly signal: AbortSignal,
  ) {}

  async write(
    items: readonly LiteratureSearchItem[],
    partly: readonly (Partly | undefined)[],
    rows: readonly PageRow[],
  ): Promise<string> {
    const { as, also, query } = this.list,
      several = !!also?.length;
    if (as === "titles") {
      const mixed = query.collection_scope === "all";
      return items
        .map((item, i) =>
          titleLine(item, rows[i]!, partly[i], { several, mixed }),
        )
        .join("\n");
    }
    const words = this.list.words ? queryWords(this.list.words) : [],
      evidence = words.length
        ? await this.evidence(items, partly, words)
        : null;
    return items
      .map((item, i) => {
        const { at, same_paper } = rows[i]!;
        return lines([
          heading(item, at),
          paperLines(item),
          same_paper && said(`${otherRecords(same_paper)}。`),
          partlyLine(partly[i], several),
          words.length > 0 &&
            this.why(
              partly[i]?.words ?? words,
              item,
              evidence?.items.get(item.literature.literature_id),
              evidence?.texts.get(item.literature.literature_id),
            ),
        ]);
      })
      .join("\n");
  }

  /** Papers whose text holds the same of the words are asked about together. */
  private async evidence(
    items: readonly LiteratureSearchItem[],
    partly: readonly (Partly | undefined)[],
    words: readonly QueryWord[],
  ): Promise<{
    readonly items: ReadonlyMap<string, SearchEvidenceItem>;
    /** The SHA-256 of the best passage of each. */
    readonly texts: ReadonlyMap<string, string>;
  }> {
    const groups = new Map<
      string,
      { words: readonly QueryWord[]; held: readonly QueryWord[]; ids: string[] }
    >();
    for (const [i, item] of items.entries()) {
      const all = partly[i]?.words ?? words,
        held = partly[i]?.held ?? all,
        key = JSON.stringify([all, held]),
        group = groups.get(key) ?? { words: all, held, ids: [] };
      group.ids.push(item.literature.literature_id);
      groups.set(key, group);
    }
    const found = await Promise.all(
      [...groups.values()].map((group) =>
        this.q.unifiedSearch!.evidence.searchPartly(
          group.words,
          group.held,
          group.ids,
          this.signal,
        ),
      ),
    );
    return {
      items: new Map(
        found.flatMap((one) => one.items).map((e) => [e.literature_id, e]),
      ),
      texts: new Map(found.flatMap((one) => [...one.texts])),
    };
  }

  /** Where the words are, and the most telling of these places, quoted. */
  private why(
    words: readonly QueryWord[],
    item: LiteratureSearchItem,
    found: SearchEvidenceItem | undefined,
    sha256: string | undefined,
  ): string {
    const { look_in } = this.list,
      { title } = item.literature.metadata,
      inTitle = title && readableExcerpt(title, words, Infinity).matches.length,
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
      // Places are of the main PDF's text.
      const own = best.document_version_id === null,
        main = own
          ? !best.supplementary
          : best.document_version_id === item.document_version_id,
        place =
          main && sha256
            ? placeOfText(
                own ? "pdf" : "text",
                best.page,
                { start: best.unit_start_utf8, end: best.unit_end_utf8 },
                sha256,
              )
            : null;
      return quote(
        `${best.in_references ? "参考文献" : "正文"}${best.page ? `第 ${best.page} 页` : ""}${own ? `（${MATERIAL.original}）` : ""}${main ? "" : "（在补充材料里，没有位置）"}${best.matched === "translation" ? "，这是机器译文，引用要读原文" : ""}`,
        best,
        place,
      );
    }
    if (abstract && looks("bibliography")) return quote("摘要", abstract);
    if (made?.best) return quote("加工结果（模型写的，不是原文）", made.best);
    return said(`命中：${where.join("、")}。`);
  }
}
