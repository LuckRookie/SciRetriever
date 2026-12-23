import {
  MARK_COLOR_LABELS,
  type AttachmentLinkItem,
  type AttachmentListResult,
  type DocumentReferenceTextsPageResult,
  type LiteratureDefaultText,
  type LiteratureDetail,
  type LiteratureNote,
  type MarkColor,
  type ReadingMark,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { AnnotationError } from "../../document/annotations.js";
import { DocumentReadError } from "../../document/read.js";
import { extractStructuredFields } from "../../storage/processor-context-projection.js";
import { ReadProblem } from "../agent-arguments.js";
import type { Source } from "./material.js";
import { args, named, quoted, said, type Answer } from "./voice.js";

const RESULTS_MAX = 10;
const oneLine = (text: string) => quoted(text).replace(/\s+/gu, " ").trim();
const day = (time: string) => time.slice(0, 10);

/** A paper's further PDF or an attachment, under the name `file` takes. */
interface PaperFile {
  readonly name: string;
  readonly media_type: string;
  readonly size: number;
  readonly added_at?: string;
  readonly asset_id: string;
  readonly sha256: string;
  readonly attachment_id: string | null;
  readonly text: LiteratureDefaultText | null;
}
export async function paperFiles(
  q: QueryApplication,
  detail: LiteratureDetail,
  signal: AbortSignal,
) {
  const { literature_id } = detail.literature,
    attached = (await q.attachments!.query(
      { operation: "list", request: { literature_id } },
      signal,
    )) as AttachmentListResult,
    // Oldest first, so that a new file does not renumber the others.
    files: PaperFile[] = [...attached.files].reverse().map((f) => ({
      ...f,
      name: named(f.label),
      size: f.byte_size,
      text: null,
    }));
  for (const { asset, default_text } of detail.additional_assets)
    if (
      asset.media_type === "application/pdf" &&
      !files.some((f) => f.asset_id === asset.asset_id)
    )
      files.push({
        ...asset,
        name: `补充 PDF ${files.length + 1}`,
        size: asset.size_bytes,
        attachment_id: null,
        text: default_text ?? null,
      });
  return {
    files: apart(files),
    links: attached.links,
    notes: attached.notes.length,
  };
}
/** Files of one name get numbers, none of which is another file's name. */
function apart(files: readonly PaperFile[]): readonly PaperFile[] {
  const key = (name: string) => name.toLowerCase(),
    taken = new Set(files.map((f) => key(f.name)));
  return files.map((file) => {
    if (files.filter((f) => key(f.name) === key(file.name)).length < 2)
      return file;
    let n = 1;
    while (taken.has(key(`${file.name} #${n}`))) n++;
    const name = `${file.name} #${n}`;
    taken.add(key(name));
    return { ...file, name };
  });
}
const fileLine = (f: PaperFile) =>
  `- ${f.name}（${f.media_type}，${Math.ceil(f.size / 1024)} KB${f.added_at ? `，${day(f.added_at)} 加入` : ""}）`;
export function findFile(files: readonly PaperFile[], name: string): PaperFile {
  const plain = (text: string) =>
      text.replace(/\s+/gu, " ").trim().toLowerCase(),
    wanted = plain(name),
    same = files.filter((f) => plain(f.name) === wanted),
    exact =
      same.find((f) => f.name === name) ??
      (same.length === 1 ? same[0] : undefined),
    close = files.filter((f) => plain(f.name).includes(wanted));
  if (exact) return exact;
  if (close.length === 1) return close[0]!;
  throw new ReadProblem(
    files.length
      ? `${close.length ? "不止一个附件像" : "没有附件叫"}“${named(name)}”。file 写下面的一个：`
      : "这篇没有附件。",
    (close.length ? close : files).map(fileLine).join("\n"),
  );
}
export function fileList(
  files: readonly PaperFile[],
  links: readonly AttachmentLinkItem[],
): Answer {
  if (!files.length && !links.length)
    return { head: "这篇没有附件，也没有链接。" };
  return {
    head: `附件 ${files.length} 个，链接 ${links.length} 个。`,
    body: [
      ...files.map(fileLine),
      ...links.map((l) => `- 链接 ${named(l.label)}：${quoted(l.url)}`),
    ].join("\n"),
    ...(files[0]
      ? {
          next: `读其中一个：${args({ file: files[0].name })}；PDF 可以再写 pages，看图加 as: "image"。`,
        }
      : {}),
  };
}

/** The model's overview of the parsed text, when there is one. */
export async function overviewText(
  q: QueryApplication,
  main: Source | null,
  translated: boolean,
  signal: AbortSignal,
): Promise<Answer> {
  const none = (why: string) =>
    new ReadProblem(
      `没有概览：${why}。先读摘要（只写 paper），再用 pages 读正文的开头和结论。`,
    );
  if (!main?.text) throw none("这篇没有解析过全文");
  const layers = await q
    .documentRead!.layers(
      {
        document_version_id: main.text.document_version_id,
        part: "overview",
        format: "markdown",
        detail: "brief",
        text: translated ? "translation" : "original",
      },
      signal,
    )
    .catch((error: unknown) => {
      const code = error instanceof DocumentReadError && error.code;
      if (code === "layers-unavailable") throw none("还没有生成");
      if (code === "translation-unavailable")
        throw new ReadProblem("概览没有译文。去掉 as 读原来的概览。");
      throw error;
    });
  return {
    head: "模型写的概览，不是原文，不要拿来引用。",
    body: "markdown" in layers ? quoted(layers.markdown.trim()) : "",
  };
}

export async function referencesText(
  q: QueryApplication,
  { literature: { literature_id }, primary_pdf }: LiteratureDetail,
  signal: AbortSignal,
): Promise<Answer> {
  const text = primary_pdf?.default_text,
    lines: string[] = [];
  let cursor: string | null = null;
  if (text?.text_level === "proofread")
    try {
      do {
        const page: DocumentReferenceTextsPageResult =
          await q.annotationRead!.readReferencesPage(
            {
              document_version_id: text.document_version_id,
              limit: 200,
              cursor,
            },
            signal,
          );
        for (const { text, doi } of page.items)
          lines.push(
            `${lines.length + 1}. ${oneLine(text)}${doi && !text.includes(doi) ? ` doi:${doi}` : ""}`,
          );
        cursor = page.next_cursor;
      } while (cursor);
    } catch (error) {
      // A corrected text that was never arranged has no reference list.
      if (!(error instanceof AnnotationError)) throw error;
    }
  if (lines.length)
    return { head: `参考文献 ${lines.length} 条。`, body: lines.join("\n") };
  const known = await q.query!.references({
      literature_id,
      direction: "references",
      limit: 200,
    }),
    how =
      '原文的参考文献表一般在最后几页，用 pages 读；没有文字时加 as: "image"。';
  if (!known.total_count)
    return { head: `库里没有整理过这篇的参考文献。${how}` };
  return {
    head: `没有整理过的参考文献表。库里记下的引用关系有 ${known.total_count} 条，可能不全。${how}`,
    body: known.items
      .map(({ related_literature: { literature } }, i) => {
        const { title, publication_year, identifiers } = literature.metadata,
          doi = identifiers.find((x) => x.namespace === "doi")?.value;
        return `${i + 1}. ${[named(title ?? "未命名文献"), publication_year, doi && `doi:${doi}`, `id ${literature.literature_id}`].filter(Boolean).join("，")}`;
      })
      .join("\n"),
  };
}

export async function listMarks(
  q: QueryApplication,
  literature_id: string,
  signal: AbortSignal,
): Promise<readonly ReadingMark[]> {
  const listed = await q.marks!.query(
    { operation: "list", request: { literature_id } },
    signal,
  );
  return "items" in listed ? listed.items : [];
}
const HUES = { yellow: "黄", blue: "蓝", green: "绿", red: "红", purple: "紫" };
export const colorName = (color: MarkColor) =>
  `${HUES[color]}色（${MARK_COLOR_LABELS[color]}）`;
/** A mark with its id, which is what changes or removes it. */
export const markLines = ({ mark_id, color, pdf, quote, note }: ReadingMark) =>
  [
    said(
      `划线 id ${mark_id}${pdf ? `，第 ${pdf.page} 页` : ""}，${colorName(color)}${quote ? "" : "，框选的一块区域"}${note ? "，有笔记" : ""}：`,
    ),
    quote && `“${oneLine(quote)}”`,
    note && `—— ${quoted(note.trim())}`,
  ]
    .filter(Boolean)
    .join("\n");
export const noteLines = (note: LiteratureNote) =>
  `${said(`笔记 id ${note.note_id}（${day(note.updated_at)}）：`)}\n${note.title ? `## ${named(note.title)}\n\n` : ""}${quoted(note.body.trim())}`;
/** The notes on the paper as a whole; or the one of that id, removed or not. */
export async function paperNotes(
  q: QueryApplication,
  literature_id: string,
  signal: AbortSignal,
  only?: string,
): Promise<readonly LiteratureNote[]> {
  const listed = await q.notes!.query(
      {
        operation: "list",
        request: { literature_id, include_removed: only !== undefined },
      },
      signal,
    ),
    notes: LiteratureNote[] = [];
  for (const { note_id } of "items" in listed ? listed.items : []) {
    if (only !== undefined && note_id !== only) continue;
    const note = await q.notes!.query(
      { operation: "read", request: { note_id } },
      signal,
    );
    if ("body" in note) notes.push(note);
  }
  return notes;
}
export async function notesText(
  q: QueryApplication,
  literature_id: string,
  signal: AbortSignal,
): Promise<Answer> {
  const notes = await paperNotes(q, literature_id, signal),
    marks = await listMarks(q, literature_id, signal);
  if (!notes.length && !marks.length)
    return { head: "这篇还没有笔记，也没有划线。" };
  return {
    head: `笔记 ${notes.length} 条，划线 ${marks.length} 处。`,
    body: [...notes.map(noteLines), ...marks.map(markLines)].join("\n\n"),
    next: "改或去掉其中一条：annotate 的 change 或 remove 写它的 id。",
  };
}

export async function listResults(
  q: QueryApplication,
  literature_id: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { items } = (await q.reviewRead!("literature-results", {
    literature_id,
    limit: 200,
  })) as {
    readonly items: readonly {
      readonly result_id: string;
      readonly processor_id: string;
      readonly created_at: string;
      readonly freshness: string | null;
      readonly literature_count: number;
    }[];
  };
  return items;
}
export async function resultsText(
  q: QueryApplication,
  literature_id: string,
  signal: AbortSignal,
): Promise<Answer> {
  const items = await listResults(q, literature_id, signal);
  if (!items.length)
    return {
      head: '这篇还没有加工结果：那是模型替文献库从原文整理出来的数据，不是论文的 Results 一节。要读论文的结果部分，用 section: "Results"，没有目录时用 pages 按页读。',
    };
  const out: string[] = [];
  for (const item of items.slice(0, RESULTS_MAX)) {
    const stored = await q.processorRead!.byId(item.result_id, signal);
    if (!stored) continue;
    const { content } = stored.result,
      records = await q.processorRead!.records(
        { kind: "result", input_id: "read", ...stored.ref, record_ids: null },
        signal,
      );
    out.push(
      `## ${item.processor_id}（${day(item.created_at)}${item.freshness === "stale" ? "，原文后来变过，已过时" : ""}${item.literature_count > 1 ? `，综合 ${item.literature_count} 篇` : ""}）`,
      records
        .map(
          (r) =>
            `- ${quoted(extractStructuredFields(r.payload, content.kind === "records" ? content.schema : null).text)}`,
        )
        .join("\n"),
    );
  }
  return {
    head: `加工结果 ${items.length} 项，是模型从原文整理出来的，不是论文的 Results 一节，引用时回到原文核对。${items.length > RESULTS_MAX ? `只给最新的 ${RESULTS_MAX} 项。` : ""}`,
    body: out.join("\n\n"),
  };
}
