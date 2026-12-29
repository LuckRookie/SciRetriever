import type { LiteratureDefaultText } from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import {
  PDF_TEXT_MAX_PAGES,
  PdfTextError,
  type PdfText,
  type PdfTextRequest,
} from "../../proofread/pdf-text.js";
import {
  DocumentReadError,
  type DocumentReadService,
} from "../../document/read.js";
import { catalogCorruption } from "../../storage/sqlite/errors.js";
import { SqliteWorkerError } from "../../storage/sqlite/worker.js";
import { ReadProblem } from "../agent-arguments.js";
import type { PageRange } from "./arguments.js";
import {
  pdfPageText,
  textOf,
  type TextUnit,
} from "../../proofread/pdf-page-text.js";
import {
  captionQuery,
  captionsOf,
  findEntries,
  type Entry,
} from "./passages.js";
import { named } from "./voice.js";

const CONTENTS_MAX = 60;
/** The kinds of text there are, best first, each with what to beware of. */
export const LEVELS = {
  proofread: "全文，已校对",
  draft: "全文，未校对：没有逐页核对，要紧的数字和公式要看图",
  pdf: "PDF 自带文字，未校对：公式、表格、分栏可能有错",
} as const;
type Level = keyof typeof LEVELS;

/** A PDF of the paper: its main one, or one of its files. */
export interface Source {
  readonly asset_id: string;
  readonly sha256: string;
  readonly text: LiteratureDefaultText | null;
}
/** The parsed full text of a source. */
export interface Parsed {
  readonly version: string;
  readonly level: Level;
  readonly content: string;
  readonly bytes: Uint8Array;
  readonly segments: readonly (TextUnit & {
    /** Every page the segment stands on, from 1; none in an old text. */
    readonly pages: readonly number[];
  })[];
  readonly sections: readonly Entry[];
  readonly count: number | null;
}

/** Figures and tables by page: a review may have a hundred schemes. */
export function captionList(entries: readonly Entry[]): string {
  const pages = new Map<number | null, string[]>();
  for (const { page, title } of entries)
    pages.set(page, [...(pages.get(page) ?? []), title]);
  return [...pages]
    .map(([page, titles]) => `第 ${page} 页有${titles.join("、")}`)
    .join("；");
}
const UNTITLED = "（没有标题）";
/** Headings as the paper has them; a long book shows its upper levels first. */
export function contentsList(entries: readonly Entry[]): string {
  // Headings without a title are one line for as long as nothing else comes.
  const runs = (list: readonly Entry[]) => {
    const found: Entry[][] = [];
    for (const e of list)
      if (e.title === UNTITLED && found.at(-1)?.[0]!.title === UNTITLED)
        found.at(-1)!.push(e);
      else found.push([e]);
    return found;
  };
  let list = runs(entries);
  for (let level = 6; level > 0 && list.length > CONTENTS_MAX; level--)
    list = runs(entries.filter((e) => e.level <= level));
  if (!list.length) list = runs(entries);
  list = list.slice(0, CONTENTS_MAX);
  const top = Math.min(...list.flat().map((e) => e.level)),
    lines = list.map(([e, ...more]) => {
      const title = more.length
        ? `（没有标题，连续 ${more.length + 1} 处）`
        : named(e!.title);
      return `${"  ".repeat(Math.min(3, e!.level - top))}${title}${e!.page ? `（第 ${e!.page} 页${more.length ? "起" : ""}）` : ""}`;
    }),
    left = entries.length - list.flat().length;
  return [...lines, ...(left ? [`（另有 ${left} 个小节没有列出）`] : [])].join(
    "\n",
  );
}

/** What `section` leads to, and the words that say so. */
export interface Target {
  readonly name: string;
  readonly pages?: PageRange;
  /** A section of the parsed text, which is read without its neighbours. */
  readonly section?: Entry;
  /** What the caption says when a figure or table was asked for. */
  readonly caption?: string;
}
export const pageName = ({ from, to }: PageRange) =>
  from === to
    ? `第 ${from} 页`
    : to === Number.MAX_SAFE_INTEGER
      ? `第 ${from} 页起`
      : `第 ${from}–${to} 页`;

/** Opens a paper's texts through the readers the library already has. */
export class Materials {
  /** The parsed text exists but cannot be read, so the PDF stands in. */
  damaged = false;
  constructor(
    private readonly q: QueryApplication,
    private readonly signal: AbortSignal,
  ) {}
  async pdf(source: Source, request: PdfTextRequest): Promise<PdfText> {
    if (!this.q.pdfText) throw new PdfTextError("reader-missing");
    return this.q.pdfText.read(source, request, this.signal);
  }
  /** Pages as texts of their own, some at a time, with how many there are. */
  async *sheets(source: Source, first: number, last: number) {
    for (let from = first, count = last; from <= Math.min(count, last); ) {
      const to = Math.min(last, from + PDF_TEXT_MAX_PAGES - 1),
        pdf = await this.pdf(source, { from, to });
      count = pdf.page_count;
      yield {
        count,
        sheets: pdf.pages.map((page) => ({ ...page, ...pdfPageText(page) })),
      };
      from = (pdf.pages.at(-1)?.page ?? count) + 1;
    }
  }
  async parsed({ text }: Source): Promise<Parsed | null> {
    if (!text || !this.q.documentRead || this.damaged) return null;
    try {
      return await this.open(this.q.documentRead, text);
    } catch (error) {
      // Only what stays broken; a failure of the moment is worth another try.
      if (
        !(error instanceof DocumentReadError) ||
        error.code !== "document-integrity" ||
        error.cause instanceof SqliteWorkerError ||
        catalogCorruption(error)
      )
        throw error;
      this.damaged = true;
      return null;
    }
  }
  private open(
    documents: DocumentReadService,
    text: LiteratureDefaultText,
  ): Promise<Parsed> {
    return documents.withVerifiedTextVersion(
      text.document_version_id,
      async (document, bytes, structure) => {
        const segments = structure.segments.map((s) => {
          const pages =
            "page" in s
              ? [s, ...s.continuation_regions].map((at) => at.page + 1)
              : [];
          return {
            pages,
            page: pages[0] ?? null,
            start: s.start_utf8,
            end: s.end_utf8,
          };
        });
        return {
          version: text.document_version_id,
          level: text.text_level,
          content: document.representation_sha256.slice(0, 16),
          bytes,
          segments,
          sections: structure.sections.map((s) => ({
            title: s.title ?? UNTITLED,
            level: s.level,
            page: segments.find((x) => x.start >= s.start_utf8)?.page ?? null,
            start: s.start_utf8,
            end: s.end_utf8,
          })),
          count: "page_count" in structure ? structure.page_count : null,
        };
      },
      this.signal,
    );
  }
  /** Figures and tables by their captions, and how far the search went. */
  async captions(source: Source, parsed: Parsed | null, scanned?: PdfText) {
    const pdf = parsed?.count
        ? null
        : (scanned ??
          (await this.pdf(source, { from: 1, to: PDF_TEXT_MAX_PAGES }))),
      texts = pdf
        ? pdf.pages.map(pdfPageText)
        : [{ source: parsed!.bytes, units: parsed!.segments }];
    return {
      captions: captionsOf(
        texts.flatMap(({ source: bytes, units }) =>
          units.map((u) => ({ page: u.page, text: textOf(bytes, u) })),
        ),
      ),
      checked:
        pdf && pdf.pages.length < pdf.page_count
          ? `（只查了前 ${pdf.pages.length} 页）`
          : "",
    };
  }
  async section(
    source: Source,
    parsed: Parsed | null,
    name: string,
  ): Promise<Target> {
    const caption = captionQuery(name);
    if (caption) {
      const { captions, checked } = await this.captions(source, parsed),
        found = captions.filter((c) => c.title === caption),
        page = found[0]?.page;
      if (found.length > 1)
        throw new ReadProblem(
          `第 ${found.map((c) => c.page).join("、")} 页都有像“${caption}”图题的文字，分不清是哪一处。用 pages 写其中一页，例如 pages: "${page}"。`,
        );
      if (page)
        return {
          name: `“${caption}”的图题在第 ${page} 页；给的是整页，图本身也可能在前后一页`,
          pages: { from: page, to: page },
          caption: found[0]!.text!,
        };
      throw new ReadProblem(
        `没找到“${caption}”的图题或表题${checked}。${captions.length ? `找到的：${captionList(captions)}。` : ""}可以用 as: "image" 按页看图。`,
      );
    }
    const pdf = parsed?.sections.length
        ? null
        : await this.pdf(source, { from: 1, to: 0, outline: true }),
      entries: readonly Entry[] = pdf?.bookmarks ?? parsed!.sections,
      found = findEntries(entries, name),
      entry = found[0];
    if (!entries.length)
      throw new ReadProblem(
        `这篇没有目录，不能按小节读。用 pages 按页读，共 ${pdf!.page_count} 页。`,
      );
    if (!entry || found.length > 1)
      throw new ReadProblem(
        `${entry ? `有 ${found.length} 个小节对得上` : "没有小节对得上"}“${named(name)}”。照抄下面的标题${entry ? "（带编号）" : ""}，或用 pages 读它在的那几页：`,
        contentsList(entry ? found : entries),
      );
    const title = `小节“${named(entry.title)}”`;
    if (!pdf) {
      const on = parsed!.segments.flatMap((s) =>
        s.start >= entry.start! && s.end <= entry.end! ? s.pages : [],
      );
      if (!on.length) return { name: title, section: entry };
      const pages = { from: Math.min(...on), to: Math.max(...on) };
      return { name: `${title}，在${pageName(pages)}`, pages, section: entry };
    }
    const next = entries
        .slice(entries.indexOf(entry) + 1)
        .find((b) => b.level <= entry.level),
      pages = {
        from: entry.page!,
        to: Math.max(entry.page!, next?.page ?? pdf.page_count),
      };
    return {
      name: `${title}从第 ${entry.page} 页开始${next ? `，下一节从第 ${next.page} 页开始` : ""}；给的是整页，含前后小节的内容`,
      pages,
    };
  }
}
