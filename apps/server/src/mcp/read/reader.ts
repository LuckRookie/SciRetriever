import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { type LiteratureDetail } from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { DocumentReadError } from "../../document/read.js";
import { createLogger } from "../../logging/index.js";
import { PdfTextError } from "../../proofread/pdf-text.js";
import { catalogCorruption } from "../../storage/sqlite/errors.js";
import { ReadProblem } from "../agent-arguments.js";
import { isMcpImageMimeType } from "../image-content.js";
import { holdsPlace, placeOf, type TextPlace } from "../place.js";
import {
  IMAGE_MAX_PAGES,
  moreOf,
  parseReadArguments,
  type PageRange,
  type ReadPosition,
  type ReadRequest,
} from "./arguments.js";
import { findPaper } from "./find.js";
import { imageBlock, pageImages } from "./images.js";
import { NO_PDF, paperCard, pdfProblem } from "./card.js";
import {
  LEVELS,
  Materials,
  pageName,
  type Parsed,
  type Source,
  type Target,
} from "./material.js";
import {
  fileList,
  findFile,
  notesText,
  overviewText,
  paperFiles,
  referencesText,
  resultsText,
} from "./parts.js";
import {
  cutEnd,
  joinUnits,
  pdfPageText,
  textOf,
  type TextUnit,
} from "../../proofread/pdf-page-text.js";
import { portionName, portionOf, type Portion } from "./portion.js";
import { args, NOTICE, quoted, said, type Answer } from "./voice.js";

/** Bytes of text in one answer; Codex cuts what a tool returns at 40 KB. */
const ANSWER_BYTES = 32_000;
const CONTEXT_BYTES = 3_000;
const FILE_MAX_BYTES = 32 * 1024 * 1024;
const FIGURE = "[图]";
/** A tall bracket or sum without a name, on a line of its own in a formula. */
const BRACKET = /^[\uFFFD\uF8EB-\uF8FE]$/mu;

/** A stretch of the text as shown, with the tool's line ahead of it. */
interface Passage extends TextUnit {
  readonly text: string;
}
/** The parsed text links its images by file; a reader sees them on the page. */
const shown = (text: string) =>
  quoted(text.replace(/!\[[^\]\n]*\]\([^)\n]*\)/gu, FIGURE)).trim();

class PaperReader {
  private readonly materials: Materials;
  /** The file being read; every way on names it again. */
  private fileName: string | undefined;
  private deleted = false;
  constructor(
    private readonly q: QueryApplication,
    private readonly request: ReadRequest,
    private readonly signal: AbortSignal,
  ) {
    this.materials = new Materials(q, signal);
  }

  async read(): Promise<CallToolResult> {
    const { q, signal, request: r } = this;
    if (q.readiness.status !== "ready")
      throw new ReadProblem(
        "文献库还没有建好或打不开，现在什么都读不了。请使用者在网页或服务器上检查。",
      );
    const detail = await findPaper(q, r.paper.trim()),
      id = detail.literature.literature_id,
      view = detail.primary_pdf,
      main: Source | null = view && {
        ...view.asset,
        text: view.default_text ?? null,
      };
    this.deleted = !!detail.deleted_at;
    switch (r.part) {
      case "file":
        return this.file(detail);
      case "overview":
        return this.pieces(
          await overviewText(q, main, r.as === "translation", signal),
        );
      case "references":
        return this.pieces(await referencesText(q, detail, signal));
      case "notes":
        return this.pieces(await notesText(q, id, signal));
      case "results":
        return this.pieces(await resultsText(q, id, signal));
      case "card":
        if (r.as === "text" && !(r.pages || r.section || r.place || r.after))
          return this.answer(
            await paperCard(q, this.materials, detail, main, signal),
          );
    }
    if (!main)
      throw new ReadProblem(
        `这篇没有正文和图像可读：${NO_PDF}书目和摘要：只写 paper。`,
      );
    return r.place ? this.place(main, r.place) : this.source(main, r.pages);
  }
  /** Arguments that go on from here, in the same file. */
  private go({ from, to }: PageRange, as?: string): string {
    const pages = from === to ? `${from}` : `${from}-${to}`;
    return args({ pages, as, file: this.fileName });
  }
  private look(pages: PageRange): string {
    return this.go(pages, "image");
  }
  /** The only place where the tool's words and the paper's come together. */
  private answer(
    { head, body, next }: Answer,
    images: CallToolResult["content"] = [],
  ): CallToolResult {
    const remarks = [
      ...this.request.remarks,
      this.deleted && "这篇在“最近删除”里",
      this.materials.damaged &&
        "解析过的全文损坏，读不出来，这里只有 PDF 本身；请告诉使用者",
    ].filter(Boolean);
    const text = [
      ...[...remarks.map((r) => `说明：${r}。`), head]
        .filter(Boolean)
        .map(said),
      ...(body || images.length ? [said(NOTICE)] : []),
      ...(body ? [body] : []),
      ...(next ? [said(next)] : []),
    ].join("\n");
    return { content: [{ type: "text", text }, ...images] };
  }
  /** The next bytes of a text made for this answer. */
  private pieces({ head, body = "", next }: Answer): CallToolResult {
    const bytes = Buffer.from(body),
      content = placeOf("text", null, bytes, { start: 0, end: bytes.length }),
      start = this.resume(content)?.byte ?? 0,
      end = cutEnd(bytes, start, bytes.length, ANSWER_BYTES);
    return this.answer({
      head,
      body: textOf(bytes, { start, end }),
      next:
        end < bytes.length
          ? this.more({ page: 0, byte: end, content })
          : (next ?? ""),
    });
  }
  private more(after: ReadPosition): string {
    return `还没完，接着读：${args({ more: moreOf(this.request, after) })}`;
  }
  /** On to the next pages; within a page only where it is too long. */
  private onward({ rest, left }: Portion, content: string, as?: string) {
    return left
      ? this.more({ page: left.page ?? 0, byte: left.start, content })
      : rest && `还没完，接着读：${this.go(rest, as)}`;
  }
  private resume(content: string): ReadPosition | undefined {
    const { after } = this.request;
    if (after && after.content !== content)
      throw new ReadProblem(
        "上次读过之后，这篇的内容变了（或换了更好的材料），接着读的位置对不上。去掉 more，按原来的 pages、section 或 part 重新读。",
      );
    return after;
  }
  private within(from: number, count: number | null) {
    if (count !== null && from > count)
      throw new ReadProblem(
        `没有第 ${from} 页：这份 PDF 共 ${count} 页，写 1 到 ${count} 之间的页码（从 1 起，不是期刊上印的页码），例如 ${this.go({ from: count, to: count })}。`,
      );
  }

  private async source(
    source: Source,
    asked: PageRange | undefined,
  ): Promise<CallToolResult> {
    const { as, section } = this.request,
      parsed = await this.materials.parsed(source),
      target: Target =
        section === undefined
          ? { name: "", ...(asked ? { pages: asked } : {}) }
          : await this.materials.section(source, parsed, section),
      { pages } = target;
    if (as === "image") {
      if (pages || !target.section) return this.images(source, target);
      throw new ReadProblem(
        `不知道${target.name}在哪一页。用 pages 写页码再看图像。`,
      );
    }
    if (as === "translation") {
      if (parsed) return this.translation(parsed, target);
      throw new ReadProblem(
        this.materials.damaged
          ? "解析过的全文损坏，译文也读不了，请告诉使用者。去掉 as 读 PDF 自带的文字。"
          : "这篇没有译文：没有解析过全文，只有 PDF 自带的文字。去掉 as 读原文；要译文得由使用者先在网页上解析并翻译。",
      );
    }
    // A parsed text without page numbers cannot answer for a page.
    if (!parsed || (!parsed.count && !target.section && pages))
      return this.pdfText(source, target);
    const { bytes, level, content, count } = parsed,
      units = this.segments(parsed, target);
    return this.passages(
      target,
      count,
      LEVELS[level],
      content,
      this.cut("text", bytes, units, this.resume(content)?.byte),
    );
  }
  private segments(
    { segments, count }: Parsed,
    { name, pages, section }: Target,
  ) {
    if (pages && !section) this.within(pages.from, count);
    const chosen = segments.filter((s) =>
      section
        ? s.start >= section.start! && s.end <= section.end!
        : !pages || s.pages.some((p) => p >= pages.from && p <= pages.to),
    );
    if (chosen.length) return chosen;
    throw new ReadProblem(
      pages
        ? `${pageName(pages)}没有正文文字，可能整页是图。看图：${this.look({ from: pages.from, to: pages.from })}。`
        : `${name || "整篇"}没有正文文字。换一个小节，或用 pages 按页读。`,
    );
  }
  /** Passages from byte `from` on, each with its place in the main PDF. */
  private cut(
    kind: TextPlace["kind"],
    bytes: Uint8Array,
    units: readonly TextUnit[],
    from = 0,
  ): Passage[] {
    return joinUnits(bytes, units)
      .filter((u) => u.start >= from)
      .map((unit) => {
        const text = shown(textOf(bytes, unit)),
          mark = [
            this.fileName === undefined &&
              `[${placeOf(kind, unit.page, bytes, unit)}]`,
            kind === "pdf" &&
              BRACKET.test(text) &&
              `这一段的公式没有认全，看图：${this.look({ from: unit.page!, to: unit.page! })}`,
          ].filter(Boolean);
        return {
          ...unit,
          text: mark.length ? `${said(mark.join(" "))}\n${text}` : text,
        };
      });
  }
  private async pdfText(source: Source, target: Target) {
    const pages = target.pages ?? { from: 1, to: Number.MAX_SAFE_INTEGER },
      content = source.sha256.slice(0, 16),
      after = this.resume(content),
      pdf = await this.materials.pdf(source, {
        from: after?.page ?? pages.from,
        to: pages.to,
        max_chars: ANSWER_BYTES,
      });
    this.within(pages.from, pdf.page_count);
    const last = pdf.pages.at(-1)!.page,
      passages = pdf.pages.flatMap((page): Passage[] => {
        const { source: bytes, units, readable } = pdfPageText(page),
          say = (what: string, at: number): Passage => ({
            page: page.page,
            start: at,
            end: at,
            text: said(what),
          });
        if (!readable)
          return [
            say("这一页只有图像，或文字用了认不出的编码，没有可读的文字。", 0),
          ];
        return [
          ...this.cut(
            "pdf",
            bytes,
            units,
            page.page === after?.page ? after.byte : 0,
          ),
          ...(page.cut
            ? [say("这一页文字太多，只取了前面一部分。", bytes.length)]
            : []),
        ];
      });
    return this.passages(
      { ...target, pages },
      pdf.page_count,
      LEVELS.pdf,
      content,
      passages,
      last,
    );
  }
  /** What is read, where it stands and what kind of text it is. */
  private heading(
    target: Target,
    count: number | null,
    portion: Portion,
    ...rest: readonly string[]
  ): string {
    return [
      target.name,
      [portionName(portion, target), count && `共 ${count} 页`]
        .filter(Boolean)
        .join("，"),
      this.fileName === undefined ? "" : `附件 ${this.fileName}`,
      ...rest,
    ]
      .filter(Boolean)
      .map((part) => `${part}。`)
      .join("");
  }
  /** Passages up to the answer's size, and how to go on from there. */
  private passages(
    target: Target,
    count: number | null,
    level: string,
    content: string,
    passages: readonly Passage[],
    read = Infinity,
  ): CallToolResult {
    const portion = portionOf(
        target.pages,
        count,
        passages,
        ({ text }) => Buffer.byteLength(text) + 1,
        ANSWER_BYTES,
        { continued: !!this.request.after, read },
      ),
      { chosen, given } = portion,
      body = chosen
        .flatMap(({ page, text }, n) =>
          page && page !== chosen[n - 1]?.page
            ? [said(`第 ${page} 页`), text]
            : text,
        )
        .join("\n");
    return this.answer({
      head: this.heading(target, count, portion, level),
      body,
      next: [
        // Even a corrected text leaves its figures on the page.
        given &&
          (level !== LEVELS.proofread || body.includes(FIGURE)) &&
          `看图、公式和表格：${this.look(given)}`,
        this.onward(portion, content),
      ]
        .filter(Boolean)
        .join("\n"),
    });
  }
  /** Stored machine translation. It has no places: only the original is quoted. */
  private async translation(
    parsed: Parsed,
    target: Target,
  ): Promise<CallToolResult> {
    const { content, count } = parsed,
      from = this.resume(content)?.byte,
      // A translation is about as long as its original.
      portion = portionOf(
        target.pages,
        count,
        this.segments(parsed, target).filter((s) => s.end > (from ?? 0)),
        (s) => s.end - s.start,
        ANSWER_BYTES,
        { continued: from !== undefined },
      ),
      end = Math.max(...portion.chosen.map((s) => s.end)),
      start = from ?? portion.chosen[0]!.start;
    const read = await this.q
      .documentRead!.slice(
        {
          document_version_id: parsed.version,
          selector: { kind: "range", start_utf8: start, end_utf8: end },
          max_bytes: ANSWER_BYTES,
          continuation: null,
          text: "translation",
        },
        this.signal,
      )
      .catch((error: unknown) => {
        if (
          error instanceof DocumentReadError &&
          error.code === "translation-unavailable"
        )
          throw new ReadProblem(
            '这篇还没有译文，或译文和现在的正文对不上。去掉 as 读原文；要译文用 get 的 what: "translation"（会用模型、要花钱，先问使用者）。',
          );
        throw error;
      });
    const at = read.actual_range?.end_utf8 ?? end,
      given =
        at < end ? { ...portion, left: { page: null, start: at } } : portion;
    return this.answer({
      head: this.heading(
        target,
        count,
        given,
        `机器译文，可能有错，没译出的段落是原文${"in_progress" in read && read.in_progress ? "（正在翻译，过一会儿再读会更多）" : ""}；引用要用原文，去掉 as 再读一次`,
      ),
      body: shown(read.text),
      next: this.onward(given, content, "translation") ?? "",
    });
  }

  private async place(source: Source, place: TextPlace) {
    const inPdf = place.kind === "pdf",
      parsed = inPdf ? null : await this.materials.parsed(source),
      pdf = inPdf
        ? await this.materials.pdf(source, {
            from: place.page!,
            to: place.page!,
          })
        : null,
      sheet = pdf?.pages[0] && pdfPageText(pdf.pages[0]),
      bytes = parsed?.bytes ?? sheet?.source,
      units = parsed?.segments ?? sheet?.units ?? [],
      count = parsed?.count ?? pdf?.page_count ?? null;
    if (!bytes || !holdsPlace(bytes, place))
      throw new ReadProblem(
        `这个位置已经失效：那里或它前面的文字后来变了，或者它不是这一篇的位置。用 ${place.page && (!count || place.page <= count) ? `pages: "${place.page}"` : "pages 或 section"} 重新读，拿新的位置。`,
      );
    // The string only claims a page; the text knows it.
    const page =
        [...units].reverse().find((u) => u.start <= place.start)?.page ??
        units[0]?.page ??
        null,
      pages = page ? { from: page, to: page } : undefined;
    if (this.request.as !== "text") {
      if (pages) return this.source(source, pages);
      throw new ReadProblem("不知道这个位置在哪一页。用 pages 写页码。");
    }
    const near = units.filter(
        (u) =>
          u.end > place.start - CONTEXT_BYTES &&
          u.start < place.end + CONTEXT_BYTES,
      ),
      part = (name: string, start: number, end: number) => {
        const text = shown(textOf(bytes, { start, end }));
        return text ? [said(name), text] : [];
      };
    return this.answer({
      head: `${page ? `第 ${page} 页` : "页码未知"}${count ? `，共 ${count} 页` : ""}。${LEVELS[parsed?.level ?? "pdf"]}。`,
      body: [
        ...part("上文", near[0]?.start ?? place.start, place.start),
        ...part(
          `[${placeOf(place.kind, page, bytes, place)}] 所给的位置`,
          place.start,
          place.end,
        ),
        ...part("下文", place.end, near.at(-1)?.end ?? place.end),
      ].join("\n"),
      next: pages ? `读整页：${this.go(pages)}` : "读前后更多：用 section。",
    });
  }

  private async images(source: Source, target: Target) {
    if (!this.q.pdfPages) throw new PdfTextError("reader-missing");
    const { from, to: end } = target.pages ?? { from: 1, to: 1 },
      { page_count: count } = await this.materials.pdf(source, {
        from: 1,
        to: 0,
      });
    this.within(from, count);
    const last = Math.min(end, count),
      to = Math.min(last, from + IMAGE_MAX_PAGES - 1),
      images = await pageImages(
        this.q.pdfPages,
        source,
        { from, to },
        this.signal,
      );
    return this.answer(
      {
        head: `${target.name && `${target.name}。`}${pageName({ from, to })}的图像，共 ${count} 页${this.fileName === undefined ? "" : `，附件 ${this.fileName}`}。${target.pages ? "" : "没有写页码，给的是第 1 页。"}`,
        body: shown(target.caption ?? ""),
        next: target.caption
          ? `这一页的文字：${this.go({ from, to })}`
          : to < last
            ? `一次最多 ${IMAGE_MAX_PAGES} 页，接着看：${this.look({ from: to + 1, to: last })}`
            : !target.pages && count > 1
              ? `看别的页：${this.look({ from: 2, to: 2 })}`
              : "",
      },
      images,
    );
  }

  private async file(detail: LiteratureDetail): Promise<CallToolResult> {
    const { files, links } = await paperFiles(this.q, detail, this.signal),
      { file: name } = this.request;
    if (name === undefined) return this.pieces(fileList(files, links));
    const file = findFile(files, name),
      { media_type: type, attachment_id: id, sha256 } = file;
    this.fileName = file.name;
    if (type === "application/pdf")
      return this.source(file, this.request.pages);
    if (
      !id ||
      file.size > FILE_MAX_BYTES ||
      !(isMcpImageMimeType(type) || /^text\/|[/+](?:json|xml)$/u.test(type))
    )
      throw new ReadProblem(
        `附件 ${file.name}（${type}）的格式或大小这里读不了。请使用者在网页上打开。`,
      );
    const bytes = await this.q.attachments!.withAttachmentFile(
      id,
      sha256,
      async (stored, chunks) => {
        const parts: Uint8Array[] = [];
        for await (const part of chunks(0, stored.byte_size)) parts.push(part);
        return Buffer.concat(parts);
      },
      this.signal,
    );
    const head = `附件 ${file.name}，${type}，共 ${bytes.length} 字节。`;
    if (!isMcpImageMimeType(type))
      return this.pieces({ head, body: quoted(bytes.toString("utf8")) });
    const image = await imageBlock({
      bytes,
      mimeType: type,
      page: null,
      source: {
        kind: "document-resource",
        document_version_id: "",
        resource_id: id,
        resource_sha256: sha256,
      },
    });
    return this.answer({ head }, [image]);
  }
}

const logger = createLogger("mcp-read");
/** The `read` tool: one paper, from the best material the library holds. */
export async function readPaper(
  q: QueryApplication,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<CallToolResult> {
  try {
    return await new PaperReader(q, parseReadArguments(input), signal).read();
  } catch (error) {
    // The server reports a damaged catalog with its own maintenance advice.
    if (catalogCorruption(error)) throw error;
    let text = "服务器出错，没有读成。原样再试一次；还不行就告诉使用者。",
      list = "";
    if (error instanceof ReadProblem) ({ message: text, list = "" } = error);
    else if (error instanceof PdfTextError) text = pdfProblem(error);
    else if (signal.aborted) text = "这次读取被取消了。";
    else
      logger.warn("read failed", {
        code: error instanceof Error ? error.message.slice(0, 120) : "unknown",
      });
    text = said(quoted(text)) + (list && `\n${list}`);
    return { isError: true, content: [{ type: "text", text }] };
  }
}
