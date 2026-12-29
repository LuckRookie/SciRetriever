import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  parseLibrarySearchRequest,
  type LiteratureId,
  type SharedView,
  type SharedViewLibrary,
  type SharedViewReading,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { LiteratureNotFoundError } from "../../literature/query.js";
import { activityContext } from "../../logging/activity.js";
import { takeArguments } from "../agent-arguments.js";
import { inWords, lines, paperLines, type AgentWork } from "../agent-tool.js";
import { MATERIAL } from "../find/entries.js";
import { placeOf } from "../place.js";
import { compareQuote } from "../quote/compare.js";
import type { Source } from "../read/material.js";
import { paperFiles } from "../read/parts.js";
import { textOf } from "../../proofread/pdf-page-text.js";
import { args, NOTICE, quoted, said, type Answer } from "../read/voice.js";
import { when } from "./ago.js";
import { describeQuery } from "./conditions.js";
import { atDesk, isWriting, NOTICE_OF_BOTH, type AtDesk } from "./desk.js";
import { textBehind } from "./source.js";

export const LOOK_TOOL: Tool = {
  name: "look",
  description:
    "What the person has open in the library's Web page now: the paper and the passage on screen or selected, the list and its ticked papers, or the manuscript and where in it. Call this first when they say this paper, this passage or these.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
};
const LISTED = 10;
const SORTED: Readonly<Record<string, string>> = {
  added: "加入时间",
  collected: "加入时间",
  intake: "入库时间",
  opened: "阅读时间",
  "publication-year": "年份",
};

class Onlooker {
  constructor(
    private readonly q: QueryApplication,
    private readonly signal: AbortSignal,
  ) {}

  /** The page last used; what is written now may come before it. */
  async describe(
    views: readonly SharedView[],
    writing: AtDesk | null,
  ): Promise<Answer> {
    // A page of manuscripts says of itself only that it is one.
    const pages = views.filter((view) => !(writing && isWriting(view))),
      first =
        writing &&
        (isWriting(views[0]) ||
          !pages[0] ||
          writing.last_used > pages[0].interacted_at)
          ? writing
          : null,
      [now, ...later] = pages,
      others = first && now ? pages : later,
      { doing, body } = first ?? (await this.page(now!)),
      at = first
        ? first.last_used || views.find(isWriting)?.interacted_at
        : now!.interacted_at;
    const more = others.slice(0, LISTED).map(async (view) => {
      const id = view.reading?.literature_id,
        what = `- ${id ? "论文" : "列表或别的页面"}。${when(view.interacted_at)}`;
      return lines([said(what), id && (await this.entry(id))]);
    });
    return {
      head: `${doing}${at ? when(at) : ""}`,
      body: lines([
        body,
        !first &&
          writing &&
          lines([said(`另外，${writing.doing}`), writing.body]),
        more.length > 0 && said(`另外开着 ${others.length} 个网页：`),
        ...(await Promise.all(more)),
      ]),
    };
  }
  private async page({ reading, library }: SharedView) {
    const [doing, body] = reading?.literature_id
      ? await this.paper(reading, reading.literature_id)
      : library
        ? await this.list(library)
        : ["使用者开着网页的别的页面（如任务、设置），没有在看文献。", ""];
    return { doing, body };
  }
  private async detail(id: LiteratureId) {
    try {
      return await this.q.query!.detail(id);
    } catch (error) {
      if (error instanceof LiteratureNotFoundError) return null;
      throw error;
    }
  }
  private async entry(id: LiteratureId, before = ""): Promise<string> {
    const paper = await this.detail(id),
      pdf = paper?.primary_pdf,
      level = pdf?.default_text?.text_level;
    if (!paper) return said(`${before}id ${id}，库里已经没有这一篇`);
    return lines([
      said(
        `${before}id ${id} · ${MATERIAL[level === "draft" ? "text" : (level ?? (pdf ? "original" : "none"))]}${paper.deleted_at ? " · 在“最近删除”里" : ""}`,
      ),
      paperLines(paper),
    ]);
  }

  private async list(library: SharedViewLibrary) {
    const { sort, selection, folder_id, batch_id } = library,
      at = library.focused_literature_id,
      // A page may say only which folder or batch it lists.
      query =
        library.query ??
        parseLibrarySearchRequest({
          query: {
            folder: folder_id && { id: folder_id, include_descendants: true },
            intake_batch_ids: batch_id ? [batch_id] : [],
          },
        }).query,
      [scope, conditions] = await describeQuery(this.q, query, this.signal),
      found = await this.q
        .query!.search({ query, limit: 1 }, this.signal, "browse")
        .catch(() => null),
      [, by, way] = /^(.+)-(asc|desc)$/u.exec(sort ?? "") ?? [],
      ids = selection?.literature_ids.slice(0, LISTED) ?? [],
      left = (selection?.count ?? 0) - ids.length;
    return [
      "使用者在看文献库列表，没有打开论文。",
      lines([
        said(
          `列表：${scope}${found ? `，${found.count_truncated || found.scan_incomplete ? "至少 " : ""}${found.total_count} 篇` : ""}${SORTED[by!] ? `，按${SORTED[by!]}从${way === "asc" ? "旧到新" : "新到旧"}` : ""}。`,
        ),
        conditions.length > 0 && said(`筛选：${conditions.join("；")}。`),
        ids.length > 0 && said(`勾选了 ${selection!.count} 篇：`),
        ...(await Promise.all(ids.map((id) => this.entry(id)))),
        left > 0 && said(`另有 ${left} 篇勾选的没有列出。`),
        at && (await this.entry(at, "列表里停在这一篇（不等于正在读）：")),
      ]),
    ] as const;
  }

  private async paper(reading: SharedViewReading, id: LiteratureId) {
    const { material, language, selection, anchor, pdf_sha256: open } = reading,
      detail = await this.detail(id),
      main = detail?.primary_pdf,
      // Another PDF can be open in the paper's place, or lie beside it: the
      // pages of one are not those of the other.
      other = open !== null && open !== main?.asset.sha256,
      files =
        other && detail && (await paperFiles(this.q, detail, this.signal)),
      file = files
        ? files.files.find((f) => f.sha256 === open)?.name
        : undefined,
      picked = selection?.pdf,
      own = picked?.sha256 === (open ?? main?.asset.sha256) && picked,
      page = own ? own.page : anchor?.kind === "pdf" ? anchor.page : null,
      source = main && { ...main.asset, text: main.default_text ?? null };
    return [
      `使用者打开着一篇论文，${material ? `在看${other ? "另一份 PDF（不是主 PDF）" : material === "pdf" ? " PDF " : "全文"}的${{ original: "原文", translation: "译文", bilingual: "原文和译文对照" }[language ?? "original"]}` : "没有在看正文"}。`,
      lines([
        await this.entry(id),
        page !== null &&
          said(
            `在第 ${page} 页。${other && !file ? "这份 PDF 不在这篇的附件里，读不了" : `读这一页：read ${args({ paper: id, file, pages: `${page}` })}`}`,
          ),
        selection
          ? await this.selected(source, reading)
          : source && anchor && (await this.onScreen(source, anchor, language)),
      ]),
    ] as const;
  }
  /** The passage on screen; a PDF has no coordinates for it. */
  private async onScreen(
    source: Source,
    at: NonNullable<SharedViewReading["anchor"]>,
    language: SharedViewReading["language"],
  ): Promise<string> {
    if (at.kind === "pdf")
      return said("没有选中文字；PDF 的段落没有坐标，给不出是哪一段。");
    const text = await textBehind(this.q, source, null, this.signal),
      unit =
        text?.version === at.document_version_id &&
        text.units.filter((u) => u.start <= at.start_utf8).at(-1);
    return text && unit
      ? lines([
          said(
            `[${placeOf("text", unit.page, text.bytes, unit)}] 屏幕上的这一段${language === "original" ? "" : "，这里给的是原文"}：`,
          ),
          quoted(textOf(text.bytes, unit)).trim(),
        ])
      : said("屏幕上的不是主 PDF 现在的全文，给不出是哪一段。");
  }
  /** The selected words, with a place if the page or the words tell it. */
  private async selected(
    source: Source | null | undefined,
    { selection, language }: SharedViewReading,
  ): Promise<string> {
    const { quote, pdf, document } = selection!,
      page = document ? null : (pdf?.page ?? null),
      beside = !source || (!document && pdf?.sha256 !== source.sha256),
      text = beside
        ? null
        : await textBehind(this.q, source, page, this.signal),
      // Of a full text the page gives the very stretch, of a PDF its page only.
      [from, to] = document
        ? [document.start_utf8, document.end_utf8]
        : [0, Infinity],
      current = !document || text?.version === document.document_version_id,
      units = ((current && text?.units) || [])
        .filter((u) => u.end > from && u.start < to)
        .map((u) => ({ ...u, source: text!.bytes })),
      verbatim = (after: number) => {
        const near = compareQuote(quote, units.slice(after));
        return near && (near.exact || near.cut) ? near.units : [];
      },
      found = document && language === "original" ? units : verbatim(0),
      twice =
        !document &&
        found.length > 0 &&
        verbatim(units.indexOf(found.at(-1)!) + 1).length > 0,
      why = twice
        ? "这一页不止一处有这些字"
        : beside && pdf
          ? "选在另一份 PDF 里"
          : `${language === "original" ? "" : "可能是译文，"}和这篇的原文对不上`;
    return lines([
      said(
        found[0] && !twice
          ? `[${placeOf(document ? "text" : "pdf", found[0].page, text!.bytes, { start: found[0].start, end: found.at(-1)!.end })}] 选中的文字：`
          : `选中的文字（${why}，给不出位置）：`,
      ),
      quoted(quote),
    ]);
  }
}

/** The `look` tool: what is open in the person's Web pages. */
export const lookAtPages: AgentWork = (q, input, signal, host) =>
  inWords(
    q,
    signal,
    async () => {
      takeArguments(LOOK_TOOL, input);
      const { enabled, views } = await host.sharedView!.queryViews(
          {},
          activityContext().actor,
        ),
        writing = enabled && host.writing ? await atDesk(host, signal) : null;
      return views.length || writing
        ? new Onlooker(q, signal).describe(views, writing)
        : {
            head: enabled
              ? "现在没有打开着的网页，不知道使用者在看什么。请他打开文献库的网页再问一次，或直接问他是哪一篇。"
              : "共同视野关着，看不到使用者在看什么。请他在网页的“设置 → Agent 与扩展”里打开“让 Agent 看到当前页面”，或直接问他是哪一篇、哪一段。",
          };
    },
    undefined,
    host.writing ? NOTICE_OF_BOTH : NOTICE,
  );
