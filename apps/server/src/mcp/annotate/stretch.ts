import {
  MARK_LIMITS,
  type LiteratureDetail,
  type MarkContent,
  type MarkRect,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import {
  PdfTextError,
  signsOf,
  type PdfBox,
} from "../../proofread/pdf-text.js";
import { plainText } from "../../retrieval/readable-text.js";
import { ReadProblem } from "../agent-arguments.js";
import { lines } from "../agent-tool.js";
import { holdsPlace, parsePlace, placeOf, type TextPlace } from "../place.js";
import { checkQuote, PAGES } from "../quote/checker.js";
import { placesOf } from "../quote/compare.js";
import { NO_PDF, pdfProblem } from "../read/card.js";
import { Materials, type Parsed, type Source } from "../read/material.js";
import { textOf } from "../read/passages.js";
import { NOTICE, quoted, said } from "../read/voice.js";

const LISTED = 10;
const AROUND = 80;
/** Points between two prints of the same words, at most. */
const SPOT = 2;
const NOTE_INSTEAD = "可以只写 note，记一条整篇的笔记。";

/** The text a place counts in: the parsed full text, or one page of the PDF. */
interface Sheet {
  readonly kind: TextPlace["kind"];
  readonly page: number | null;
  readonly text: string;
  readonly bytes: Uint8Array;
}
/** Words in one of them; a sentence that runs over two pages has two. */
interface Stretch extends Sheet {
  readonly start: number;
  readonly end: number;
}
const whole = (bytes: Uint8Array) =>
  textOf(bytes, { start: 0, end: bytes.length });
/** What a mark is made of, and the pages it is on. */
type Passage = Omit<MarkContent, "color" | "note"> & { pages: number[] };
/** On one line, as a reader sees it. */
const seen = (bytes: Uint8Array, start: number, end = bytes.length) =>
  plainText(textOf(bytes, { start: Math.max(0, start), end })).text;
const before = ({ bytes, start }: Stretch) =>
  seen(bytes, start - 4 * AROUND, start).slice(-AROUND);
const after = ({ bytes, end }: Stretch) =>
  seen(bytes, end, end + 4 * AROUND).slice(0, AROUND);
const refuse = (why: string, list?: string) =>
  new ReadProblem(`没有划。${why}`, list);

/**
 * One box for each line of a column, as the Web page makes them of a
 * selection (`lineRects` of its reader), so that both look the same.
 */
export function lineBoxes(boxes: readonly PdfBox[]): readonly MarkRect[] {
  const found: [number, number, number, number][] = [];
  for (const [x0, y0, x1, y1] of [...boxes].sort(
    (a, b) => a[1] - b[1] || a[0] - b[0],
  )) {
    if (x1 - x0 <= 0.5 || y1 - y0 <= 3) continue;
    const line = found.find(
      (l) =>
        Math.min(l[3], y1) - Math.max(l[1], y0) >
          Math.min(l[3] - l[1], y1 - y0) * 0.5 &&
        x0 <= l[2] + 10 &&
        x1 >= l[0] - 10,
    );
    if (line) {
      line[0] = Math.min(line[0], x0);
      line[1] = Math.min(line[1], y0);
      line[2] = Math.max(line[2], x1);
      line[3] = Math.max(line[3], y1);
    } else found.push([x0, y0, x1, y1]);
  }
  return found.map(([x0, y0, x1, y1]) => [x0 - 0.5, y0, x1 - x0 + 1, y1 - y0]);
}

/** The page right after one of these. */
const follows = (sheets: readonly Sheet[], i: number) =>
  sheets[i + 1]?.page === sheets[i]!.page! + 1 ? sheets[i + 1] : undefined;

/** Finds what a call names in the parsed text or the main PDF of a paper. */
export class Finder {
  private parsed: Parsed | null = null;
  constructor(
    private readonly q: QueryApplication,
    private readonly paper: LiteratureDetail,
    private readonly signal: AbortSignal,
    private readonly materials = new Materials(q, signal),
  ) {}

  async passage(place: string | undefined, words: string): Promise<Passage> {
    const view = this.paper.primary_pdf;
    if (!view) throw refuse(`这篇${NO_PDF}${NOTE_INSTEAD}`);
    const main = { ...view.asset, text: view.default_text ?? null };
    try {
      return await this.anchored(
        main,
        place ? await this.at(main, place) : await this.saying(main, words),
      );
    } catch (error) {
      if (!(error instanceof PdfTextError)) throw error;
      throw refuse(`${pdfProblem(error)}${NOTE_INSTEAD}`);
    }
  }

  private async full(main: Source): Promise<readonly Sheet[]> {
    this.parsed = await this.materials.parsed(main);
    if (!this.parsed) return [];
    const { bytes } = this.parsed;
    return [{ kind: "text", page: null, bytes, text: whole(bytes) }];
  }
  /** Those of the pages that can be read. */
  private async pages(main: Source, first: number, last: number) {
    const found: Sheet[] = [];
    for await (const { sheets } of this.materials.sheets(main, first, last))
      for (const { page, source: bytes, readable } of sheets)
        if (readable)
          found.push({ kind: "pdf", page, bytes, text: whole(bytes) });
    return found;
  }

  private async at(main: Source, value: string): Promise<readonly Stretch[]> {
    const place = parsePlace(value),
      [sheet] =
        place?.kind === "pdf"
          ? await this.pages(main, place.page!, place.page!)
          : await this.full(main);
    if (!place || !sheet || !holdsPlace(sheet.bytes, place))
      throw refuse(
        `place "${value}" 用不了：抄错了，那里的文字后来变了，或者它不是这一篇的位置。它要原样照抄返回里方括号内的那一串；用 read 重新读可以拿到新的，想按原文划就用 words。`,
      );
    return [{ ...sheet, start: place.start, end: place.end }];
  }

  /** The one passage with these words, or a choice of those there are. */
  private async saying(main: Source, words: string) {
    const full = await this.full(main),
      sheets = full.length ? full : await this.pages(main, 1, PAGES);
    if (!sheets.length)
      throw refuse(
        `这份 PDF 是扫描件，或文字用了认不出的编码，没有可以对上的文字。${NOTE_INSTEAD}`,
      );
    const found: (readonly [index: number, start: number, end: number])[] = [];
    for (const [i, { text }] of sheets.entries()) {
      // A sentence may go on where the next page begins.
      const next = follows(sheets, i)?.text ?? "";
      for (const [a, b] of placesOf(words, `${text}\n${next}`))
        if (a < text.length) found.push([i, a, b]);
      // Others are served by the same thread.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const cut = ({ text }: Sheet, at: number) =>
        Buffer.byteLength(text.slice(0, at)),
      listed = found.slice(0, LISTED).map(([i, a, b]): readonly Stretch[] => {
        const sheet = sheets[i]!,
          next = follows(sheets, i),
          over = b - sheet.text.length - 1;
        return [
          { ...sheet, start: cut(sheet, a), end: cut(sheet, b) },
          ...(next && over > 0
            ? [{ ...next, start: 0, end: cut(next, over) }]
            : []),
        ];
      }),
      places = await this.apart(main, listed),
      count = found.length - listed.length + places.length;
    if (count > 1)
      throw refuse(
        `这几个字在这篇里有 ${count} 处${count > LISTED ? `，列出前 ${places.length} 处` : ""}。看前后文选一处，把方括号里的写成 place 再调用一次；分不清是哪一处就问使用者。`,
        lines([said(NOTICE), ...places.map((s) => this.shown(s))]),
      );
    return places[0] ?? this.nearest(words);
  }
  /** Words printed twice on one spot, to look bold, are there only once. */
  private async apart(main: Source, hits: readonly (readonly Stretch[])[]) {
    const kept: (readonly Stretch[])[] = [],
      seenAt: { page: number | null; rects: readonly MarkRect[] }[] = [];
    for (const hit of hits) {
      const { kind, page } = hit[0]!,
        beside = hits.filter(([other]) => other!.page === page).length > 1,
        rects =
          kind === "pdf" && beside
            ? await this.boxes(main, hit[0]!).catch(() => [])
            : [];
      const same = seenAt.some(
        (one) =>
          one.page === page &&
          one.rects.length === rects.length &&
          rects.length > 0 &&
          rects
            .flat()
            .every((n, i) => Math.abs(n - one.rects.flat()[i]!) < SPOT),
      );
      seenAt.push({ page, rects });
      if (!same) kept.push(hit);
    }
    return kept;
  }
  private pageOf({ page, start }: Stretch): number | null {
    const before = this.parsed?.segments.filter((s) => s.start <= start);
    return page ?? before?.at(-1)?.page ?? null;
  }
  private shown([stretch, more]: readonly Stretch[]): string {
    const { kind, page, bytes, start } = stretch!,
      on = this.pageOf(stretch!);
    return lines([
      said(
        `[${placeOf(kind, page, bytes, stretch!)}] ${on ? `第 ${on} 页` : "页码未知"}${more ? "，后半句在下一页，这个位置只有前半句；要连着划就把 words 写长些" : ""}：`,
      ),
      quoted(
        `${before(stretch!)} ${seen(bytes, start, start + 3 * AROUND)}`.trim(),
      ),
    ]);
  }
  /** Not there word for word, or not to be placed: shows what is there. */
  private async nearest(words: string): Promise<never> {
    const { literature_id: paper } = this.paper.literature,
      checked = await checkQuote(this.q, { quote: words, paper }, this.signal),
      [found] = checked.content,
      text = found && "text" in found ? found.text : "";
    throw refuse(
      `这几个字定不了位。和原文核对的结果在下面。要划就照抄原文写进 words；把方括号里的写成 place 会划上那一整段。句子跨页时，分两次划：前一页的部分和后一页的部分各写一次 words。${NOTE_INSTEAD}`,
      // What it advises next is for its own arguments.
      text.replace(/\n▌下一步：.*$/u, ""),
    );
  }

  private async anchored(
    main: Source,
    stretches: readonly Stretch[],
  ): Promise<Passage> {
    const first = stretches[0]!,
      quote = stretches.map((s) => seen(s.bytes, s.start, s.end)).join(" ");
    if (!signsOf(quote) || quote.length > MARK_LIMITS.quote)
      throw refuse(
        `这一段没有文字，或者超过了 ${MARK_LIMITS.quote} 个字符。换一段，或分几次划。`,
      );
    const [own, continued] = await Promise.all(
      stretches
        .filter(({ kind }) => kind === "pdf")
        .map(async (s) => ({
          page: s.page!,
          rects: await this.boxes(main, s),
        })),
    );
    return {
      quote,
      quote_prefix: before(first),
      quote_suffix: after(stretches.at(-1)!),
      pages: stretches.flatMap((s) => this.pageOf(s) ?? []),
      pdf: own
        ? { sha256: main.sha256, ...own, ...(continued ? { continued } : {}) }
        : null,
      document: own
        ? null
        : {
            document_version_id: this.parsed!.version,
            start_utf8: first.start,
            end_utf8: first.end,
          },
    };
  }
  /** Where words stand on their page, once it is sure that it is them. */
  private async boxes(
    main: Source,
    { page, bytes, start, end }: Stretch,
  ): Promise<readonly MarkRect[]> {
    const text = signsOf(textOf(bytes, { start: 0, end })),
      from = signsOf(textOf(bytes, { start: 0, end: start })).length,
      { signs } = await this.materials.pdf(main, {
        ...{ from: page!, to: page! },
        signs: { from, to: text.length },
      });
    // A sign without a name on the page may have been given one since.
    if (
      signs?.text.length !== text.length ||
      signs.text
        .split("")
        .some((sign, i) => sign !== text[i] && sign !== "\uFFFD")
    )
      throw refuse(
        `第 ${page} 页上文字的坐标和读到的原文对不上，划了会落在别的字上。${NOTE_INSTEAD}`,
      );
    const rects = lineBoxes(signs.boxes);
    if (!rects.length || rects.length > MARK_LIMITS.rects)
      throw refuse(`这段文字太细碎，划不出来。换一段。${NOTE_INSTEAD}`);
    return rects;
  }
}
