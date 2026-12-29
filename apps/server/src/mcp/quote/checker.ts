import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  parseLiteratureId,
  type LiteratureSearchItem,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { PdfTextError } from "../../proofread/pdf-text.js";
import { ReadProblem, takeArguments } from "../agent-arguments.js";
import { inWords, lines, paperLines } from "../agent-tool.js";
import { placeOf } from "../place.js";
import { NO_PDF, pdfProblem } from "../read/card.js";
import { findPaper } from "../read/find.js";
import { LEVELS, Materials, type Source } from "../read/material.js";
import { args, named, quoted, said, type Answer } from "../read/voice.js";
import { compareQuote, type Comparison, type QuoteUnit } from "./compare.js";

export const CHECK_QUOTE_TOOL: Tool = {
  name: "check_quote",
  description:
    "Is this sentence in the library word for word, and where? Answers exact, not exact or not found, with paper, page, place and the whole original sentence, so compare and correct the quote yourself. Not exact may be only another way of writing, such as 10³ or a space. Says what was not checked. Name the paper when you know it: it is then read whole.",
  inputSchema: {
    type: "object",
    properties: {
      quote: { type: "string", maxLength: 2000 },
      paper: {
        type: "string",
        maxLength: 300,
        description: "Paper id or DOI. Leave out to look in every paper.",
      },
    },
    required: ["quote"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
};

/** Limits of a check without `paper`: searches, papers compared, time. */
const FRAGMENTS = 5;
const HITS = 20;
const PAPERS = 8;
const LIKELY = 3;
const LIBRARY_MS = 10_000;
/** Limits of a check in one paper. */
export const PAGES = 600;
const PAPER_MS = 45_000;
/** Paragraphs compared at once, and how many of them once more. */
const BATCH = 200;
const AGAIN = 40;
const WORDS = 8;

type Paper = Pick<LiteratureSearchItem, "literature">;
interface Found extends Comparison {
  readonly paper: Paper;
  /** What was read; the abstract of the record is on no page. */
  readonly level: string;
  readonly place: string | null;
}
interface OwnText {
  readonly source: Source;
  readonly pages: Map<number, number>;
}
/** What was looked at for one quote, and what could not be. */
class Checker {
  readonly notes = new Set<string>();
  /** The nearest passage so far, or every paper that has the very words. */
  found: readonly Found[] = [];
  private readonly looked = new Set<string>();
  /** Main PDFs that are not parsed: how many of the fragments each page has. */
  private readonly own = new Map<string, OwnText>();
  /** How many of those are done with, and how far the PDF was read. */
  private compared = 0;
  private read = "";
  constructor(
    private readonly q: QueryApplication,
    private readonly quote: string,
    private readonly signal: AbortSignal,
  ) {}

  get exact(): boolean {
    return this.found[0]?.exact === true;
  }
  /** How far it came when the time was over, as far as that is known. */
  get reached(): string {
    const { size } = this.looked,
      left = size - this.compared;
    return (
      this.read ||
      (size
        ? `：先比对最像的 ${size} 篇，比对完 ${this.compared} 篇，${left ? `至少还剩 ${left} 篇` : "别的还没有找"}`
        : "")
    );
  }
  /** Compares some paragraphs; whether they have the quote itself. */
  private compare(
    paper: Paper,
    level: (start: number) => string,
    units: readonly QuoteUnit[],
    kind?: "text" | "pdf",
    inner?: readonly [number, number],
  ): boolean {
    const near = compareQuote(this.quote, units, inner),
      best = this.found[0];
    if (!near || (!near.exact && best && best.score >= near.score))
      return false;
    const { page, start, source } = near.units[0]!,
      { end } = near.units.filter((unit) => unit.source === source).at(-1)!,
      place = kind ? placeOf(kind, page, source, { start, end }) : null,
      found = { ...near, paper, level: level(start), place };
    this.found = best?.exact ? [...this.found, found] : [found];
    return near.exact;
  }

  /** The main PDF, by its parsed text or its own, then the abstract. */
  async inPaper(
    paper: Paper,
    main: Source | null,
    pages?: OwnText["pages"],
  ): Promise<void> {
    const { signal, notes } = this,
      materials = new Materials(this.q, signal),
      parsed = main && (await materials.parsed(main));
    if (materials.damaged)
      notes.add("解析过的全文损坏，读不出来，没有核对它；请告诉使用者。");
    const kind = parsed ? "text" : "pdf",
      // The innermost section with a title of its own comes last.
      level = (start: number) => {
        const inside = parsed?.sections.filter(
            (s) =>
              s.start! <= start && start < s.end! && s.title !== "（没有标题）",
          ),
          title = inside?.at(-1)?.title;
        return `${title ? `小节“${named(title)}” · ` : ""}${LEVELS[parsed?.level ?? "pdf"]}`;
      };
    try {
      // A quote may run over from one batch into the next, and what is around
      // it counts: the unit at either end is there only to be seen beside it.
      let kept: readonly QuoteUnit[] = [],
        skip = 0;
      for await (const units of parsed
        ? inBatches(
            parsed.segments.map((s) => ({ ...s, source: parsed.bytes })),
          )
        : // What the index suggested may have an abstract alone.
          main?.asset_id
          ? pages
            ? this.pageUnits(materials, main, pages)
            : this.pdfUnits(materials, main)
          : []) {
        signal.throwIfAborted();
        const all = [...kept, ...units];
        if (this.compare(paper, level, all, kind, [skip, all.length - 1]))
          return;
        kept = all.slice(-AGAIN);
        skip = skip || kept.length < all.length ? 1 : 0;
        // Others are served by the same thread.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (this.compare(paper, level, kept, kind, [skip, kept.length])) return;
      if (parsed && main?.asset_id)
        notes.add(
          `主 PDF 查了${parsed.count ? `，共 ${parsed.count} 页` : ""}（${LEVELS[parsed.level]}）。`,
        );
    } catch (error) {
      if (!(error instanceof PdfTextError)) throw error;
      notes.add(`PDF 没有核对完：${pdfProblem(error)}`);
    }
    const source = Buffer.from(paper.literature.metadata.abstract ?? "");
    this.compare(paper, () => "书目里的摘要", [
      { source, page: null, start: 0, end: source.length },
    ]);
  }
  /** The likeliest pages, each with those beside it: a sentence may run over. */
  private async *pageUnits(
    materials: Materials,
    source: Source,
    pages: OwnText["pages"],
  ): AsyncGenerator<QuoteUnit[]> {
    const likeliest = [...pages].sort(([, a], [, b]) => b - a).slice(0, LIKELY);
    for (const [page] of likeliest)
      for await (const { sheets } of materials.sheets(
        source,
        Math.max(1, page - 1),
        page + 1,
      ))
        yield sheets.flatMap(({ source: bytes, units }) =>
          units.map((unit) => ({ ...unit, source: bytes })),
        );
  }
  private async *pdfUnits(
    materials: Materials,
    source: Source,
  ): AsyncGenerator<QuoteUnit[]> {
    const blank: number[] = [];
    let count = 0;
    for await (const read of materials.sheets(source, 1, PAGES)) {
      count = read.count;
      yield read.sheets.flatMap(({ page, cut, source: bytes, ...sheet }) => {
        if (!sheet.readable || cut) blank.push(page);
        return sheet.units.map((unit) => ({ ...unit, source: bytes }));
      });
      this.read = `：PDF 查到第 ${read.sheets.at(-1)?.page ?? 0} 页，共 ${count} 页`;
    }
    this.notes.add(
      `主 PDF 查了，共 ${count} 页${count > PAGES ? `，只查了前 ${PAGES} 页` : ""}（${LEVELS.pdf}）。`,
    );
    if (blank.length)
      this.notes.add(
        `第 ${blank.slice(0, 20).join("、")}${blank.length > 20 ? " 等" : ""} 页没有可读的文字或没有读全，没有核对。用 read 看图像：${args({ pages: `${blank[0]}`, as: "image" })}。`,
      );
  }

  /** The papers the full-text index suggests, compared one after another. */
  async inLibrary(): Promise<void> {
    const [whole = this.quote, ...parts] = fragments(this.quote);
    for (const round of [[whole], parts]) {
      for (const id of await this.candidates(round)) {
        this.signal.throwIfAborted();
        const { items } = await this.q.query!.targetedSnapshot({
            literature_ids: [parseLiteratureId(id)],
          }),
          [paper] = items,
          version = paper?.document_version_id;
        if (!paper) {
          this.compared++;
          continue;
        }
        const text = version && {
          document_version_id: version,
          text_level: paper.text_level ?? ("draft" as const),
          draft_facts: null,
        };
        const own = this.own.get(id);
        await this.inPaper(
          paper,
          text ? { asset_id: "", sha256: "", text } : (own?.source ?? null),
          own?.pages,
        );
        this.compared++;
      }
      if (this.exact) return;
    }
    await this.unchecked();
  }
  /** Papers not looked at yet, those with the most of the fragments first. */
  private async candidates(round: readonly string[]): Promise<string[]> {
    const held = new Map<string, number>();
    for (const query of round) {
      const [{ items, gaps }, pages] = await Promise.all([
        this.q.unifiedSearch!.search(
          { query, kinds: ["bibliography", "passage"], limit: HITS },
          this.signal,
          // Other papers with the plural would crowd out the one quoted.
          true,
        ),
        this.q.unifiedSearch!.pdfPages(query, HITS, this.signal),
      ]);
      for (const { literature_id: id, page, supplementary, ...pdf } of pages) {
        if (supplementary) continue;
        const { asset_id, asset_sha256: sha256 } = pdf,
          source = { asset_id, sha256, text: null },
          own = this.own.get(id) ?? { source, pages: new Map() };
        own.pages.set(page, (own.pages.get(page) ?? 0) + 1);
        this.own.set(id, own);
      }
      if (gaps.some((g) => g.code.startsWith("passage-index")))
        this.notes.add("正文索引还没建好或没跟上最近的改动，可能有漏。");
      const parsed = items.flatMap((hit) =>
          hit.kind === "result" ? [] : hit.literature_id,
        ),
        unparsed = pages.flatMap(({ literature_id: id, supplementary }) =>
          supplementary ? [] : id,
        );
      // Neither index is to take all the places.
      for (const id of new Set(
        Array.from(
          { length: Math.max(parsed.length, unparsed.length) },
          (_, i) => [unparsed[i], parsed[i]].filter((id) => id !== undefined),
        ).flat(),
      ))
        if (!this.looked.has(id)) held.set(id, (held.get(id) ?? 0) + 1);
    }
    const best = [...held]
      .sort(([, a], [, b]) => b - a)
      .slice(0, PAPERS)
      .map(([id]) => id);
    for (const id of best) this.looked.add(id);
    return best;
  }
  /** What a check of the whole library leaves out. */
  private async unchecked(): Promise<void> {
    const library = { collection_scope: "collected" },
      [{ total, material_levels: has }, { waiting, unreadable }] =
        await Promise.all([
          this.q.query!.counts(library, this.signal),
          this.q.query!.unreadPdfs(library, this.signal),
        ]),
      left = waiting + unreadable,
      own = has ? has.original - has.text - left : 0;
    this.notes.add(
      `先用索引在文献库 ${total} 篇的书目摘要、其中 ${has?.text ?? 0} 篇解析过的全文和 ${own} 篇 PDF 的自带文字里找，再逐篇比对了最像的 ${this.looked.size} 篇。文献池没有查。`,
    );
    if (left > 0)
      this.notes.add(
        `另有 ${left} 篇的 PDF 没有核对：${[waiting && `${waiting} 篇还没有读到`, unreadable && `${unreadable} 篇没有可读的文字`].filter(Boolean).join("，")}。`,
      );
  }
}

/** A long text in parts that do not hold up the thread. */
function* inBatches(units: readonly QuoteUnit[]): Generator<QuoteUnit[]> {
  for (let at = 0; at < units.length; at += BATCH)
    yield units.slice(at, at + BATCH);
}
/** The quote as a search, then parts of it: a changed word spoils only one. */
function fragments(quote: string): string[] {
  const words =
      quote.match(/\p{sc=Han}{1,4}|(?:(?!\p{sc=Han})\S){1,100}/gu) ?? [],
    // A search takes 512 bytes; a word that is cut there is left out.
    whole = Buffer.from(`${words.join(" ")} `)
      .subarray(0, 500)
      .toString(),
    size = Math.max(2, Math.min(6, Math.ceil(words.length / FRAGMENTS))),
    step = Math.max(size, words.length / FRAGMENTS),
    parts = Array.from({ length: FRAGMENTS }, (_, i) =>
      words.slice(i * step, Math.floor(i * step) + size).join(" "),
    );
  return [whole.replace(/\S+$/u, ""), ...parts].filter(
    (part) => /[\p{L}\p{N}]/u.test(part) && Buffer.byteLength(part) <= 512,
  );
}

function verdict({ found, exact }: Checker): Answer {
  const [best] = found;
  if (!best)
    return {
      head: "没找到相同或相近的句子。这不等于它不是原话，只表示在查过的地方没有。",
    };
  const { cut, added, missing, paper, units } = best,
    pages = units[0]!.page,
    listed = (what: string, words: readonly string[]) =>
      words.length > 0 &&
      `${said(what)}\n${quoted(words.slice(0, WORDS).join("、"))}${words.length > WORDS ? " 等" : ""}`,
    differs = cut
      ? said(
          "引文逐字都在原文里，但开头或结尾紧挨着别的字：看清它是不是同一个数或词的其余部分、正负号，或者一个否定。",
        )
      : lines([
          listed("引文比原文这一句多出来的词：", added),
          listed("原文这一段比引文多出来的词：", missing),
        ]) ||
        said(
          best.same
            ? "用词相同，差别在次序、空格、标点或符号，请逐字对照。"
            : "有的词对不上，请逐字对照。",
        );
  return {
    head: exact
      ? `一字不差。${found.length > 1 ? `比对过的几篇里至少有 ${found.length} 篇有这句${found.length > 3 ? "，列出 3 篇" : ""}。` : ""}`
      : "不是一字不差。最接近的原文在下面，请逐字对照；引用时照抄原文。",
    body: lines([
      !exact && differs,
      ...found
        .slice(0, 3)
        .flatMap((f) => [
          said(
            `id ${f.paper.literature.literature_id} · ${f.units[0]!.page ? `第 ${f.units[0]!.page} 页 · ` : ""}${f.level}`,
          ),
          paperLines(f.paper),
          said(`${f.place ? `[${f.place}] ` : ""}所在的整句：`),
          quoted(f.sentence),
        ]),
    ]),
    next:
      !exact && pages
        ? `数字、公式或上下标拿不准时用 read 看页面图像：${args({ paper: paper.literature.literature_id, pages: `${pages}`, as: "image" })}`
        : "",
  };
}

/** The `check_quote` tool: is it the paper's own sentence, and where. */
export const checkQuote = (
  q: QueryApplication,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<CallToolResult> =>
  inWords(q, signal, async () => {
    const { quote, paper: asked } = takeArguments(
      CHECK_QUOTE_TOOL,
      input,
      true,
    ) as { [K in string]?: string };
    if (!quote || !/[\p{L}\p{N}]/u.test(quote))
      throw new ReadProblem("缺少 quote：写要核对的那句话。");
    const late = AbortSignal.timeout(asked ? PAPER_MS : LIBRARY_MS),
      checker = new Checker(q, quote, AbortSignal.any([signal, late])),
      paper = asked ? await findPaper(q, asked) : undefined,
      main = paper?.primary_pdf;
    let narrower = "";
    try {
      if (paper) {
        if (!main) checker.notes.add(`这篇${NO_PDF}`);
        if (!paper.literature.metadata.abstract)
          checker.notes.add("书目里没有摘要。");
        await checker.inPaper(
          paper,
          main ? { ...main.asset, text: main.default_text ?? null } : null,
        );
      } else await checker.inLibrary();
    } catch (error) {
      if (!late.aborted || signal.aborted) throw error;
      checker.notes.add(`时间到了，没有查完${checker.reached}。`);
      narrower = paper
        ? "下一步：知道大约在哪几页，就用 read 的 pages 读那几页来比对；不知道就过一会儿再试。"
        : "下一步：知道是哪篇就写上 paper 再查；不知道就把引文写得更完整，写一整句，要比对的就少了。";
    }
    const answer = verdict(checker);
    if (checker.exact) return answer;
    return {
      ...answer,
      next: lines([
        answer.next,
        ...checker.notes,
        "附件和补充材料没有查。",
        narrower,
        !narrower &&
          !answer.body &&
          `下一步：换这句里更短、更有特点的一段再查；${paper ? "或去掉 paper，在全库里核对" : "知道是哪篇就写上 paper"}。引文里有省略号时，前后分开查。`,
      ]),
    };
  });
