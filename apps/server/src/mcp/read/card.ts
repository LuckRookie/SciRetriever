import type { LiteratureDetail } from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import {
  PDF_TEXT_MAX_PAGES,
  PdfTextError,
  type PdfText,
} from "../../proofread/pdf-text.js";
import {
  contentsList,
  LEVELS,
  captionList,
  type Materials,
  type Source,
} from "./material.js";
import { listMarks, listResults, paperFiles } from "./parts.js";
import { pdfPageText } from "../../proofread/pdf-page-text.js";
import { named, quoted, said, type Answer } from "./voice.js";

export const NO_PDF =
  '只有书目，没有 PDF。可以用 get 的 what: "pdf" 去取（会联网），或请使用者在网页上传。';
export function pdfProblem(error: PdfTextError): string {
  return {
    "reader-missing":
      "服务器上缺少读 PDF 的组件，读不出内容。请使用者在服务器上重新构建安装。",
    "file-missing":
      "PDF 文件在服务器上找不到或已损坏。请使用者检查文献库的文件，或重新上传。",
    "not-run":
      "服务器现在没能运行读 PDF 的程序（太忙，或临时目录满了），不是这份 PDF 的问题。过一会儿再试；一直这样就请使用者检查服务器。",
    timeout: "读这份 PDF 超过了时限，没有读成。少写几页再试，或过一会儿再试。",
    failed:
      "这份 PDF 读不出来，可能损坏或太复杂。换别的页试试；都不行就请使用者打开原文件看。",
    locked:
      "这份 PDF 设了打开密码，文字和图像都读不出来。请使用者去掉密码后重新上传。",
  }[error.reason];
}

/** One page about a paper: what it is, what there is to read, and how. */
export async function paperCard(
  q: QueryApplication,
  materials: Materials,
  detail: LiteratureDetail,
  main: Source | null,
  signal: AbortSignal,
): Promise<Answer> {
  const { literature_id, metadata: m } = detail.literature,
    doi = m.identifiers.find((i) => i.namespace === "doi")?.value,
    names = m.authors.map((a) => a.display_name),
    { files, links, notes } = await paperFiles(q, detail, signal),
    marks = await listMarks(q, literature_id, signal),
    results = await listResults(q, literature_id, signal);
  const has = [
    notes + marks.length &&
      `笔记 ${notes} 条、划线 ${marks.length} 处（part: "notes"）`,
    results.length && `加工结果 ${results.length} 项（part: "results"）`,
    files.length + links.length &&
      `附件 ${files.length} 个、链接 ${links.length} 个（part: "file"）`,
  ].filter(Boolean);
  return {
    head: "",
    body: [
      named(m.title ?? "（没有标题）"),
      quoted(
        [
          names.length > 6
            ? `${names.slice(0, 6).join(", ")} 等 ${names.length} 人`
            : names.join(", "),
          m.venue,
          m.publication_year,
          m.volume && `卷 ${m.volume}`,
          m.pages && `页 ${m.pages}`,
        ]
          .filter(Boolean)
          .join(" · "),
      ),
      `${doi ? `doi:${doi} · ` : ""}id ${literature_id}`,
      "",
      m.abstract
        ? `摘要：${quoted(m.abstract.trim())}`
        : said(`书目里没有摘要${main ? "，先读正文第 1 页" : ""}。`),
      "",
      said(has.length ? `还有：${has.join("；")}。` : "没有笔记、划线和附件。"),
      ...(main
        ? await material(q, materials, main, signal)
        : [said(`可读：${NO_PDF}`)]),
    ].join("\n"),
  };
}

/** What the main PDF offers to a reader. */
async function material(
  q: QueryApplication,
  materials: Materials,
  main: Source,
  signal: AbortSignal,
): Promise<string[]> {
  const parsed = await materials.parsed(main);
  let scanned: PdfText | undefined,
    partial = false,
    level: string = LEVELS[parsed?.level ?? "pdf"],
    text = true;
  if (!parsed)
    try {
      const whole = { from: 1, to: PDF_TEXT_MAX_PAGES, outline: true };
      scanned = await materials.pdf(main, whole).catch((error: unknown) => {
        // One page can be too much; the others may well be readable.
        if (!(error instanceof PdfTextError)) throw error;
        partial = true;
        return materials.pdf(main, { ...whole, to: 0 });
      });
      const blank = scanned.pages.filter((p) => !pdfPageText(p).readable);
      text = partial || blank.length < scanned.pages.length;
      if (!text)
        level = "只有图像（扫描件，或文字用了认不出的编码），要按页看图";
      else if (blank.length)
        level += `；第 ${blank.map((p) => p.page).join("、")} 页没有可读的文字`;
    } catch (error) {
      if (!(error instanceof PdfTextError)) throw error;
      return [said(`可读：有 PDF，现在读不了。${pdfProblem(error)}`)];
    }
  const entries = scanned?.bookmarks ?? parsed!.sections,
    count = scanned?.page_count ?? parsed!.count,
    // An old parsed text has no pages; its card does not wait for the PDF.
    { captions, checked } =
      partial || (parsed && !parsed.count)
        ? { captions: [], checked: "" }
        : await materials.captions(main, parsed, scanned),
    about =
      main.text && !materials.damaged
        ? await q.documentRead!.describe(
            { document_version_id: main.text.document_version_id },
            signal,
          )
        : null;
  return [
    said(
      partial
        ? `有 PDF，共 ${count} 页，但正文没有试读成功，可能有的页读不了；一次少读几页试试。`
        : `可读：${level}。${count ? `共 ${count} 页。` : ""}`,
    ),
    ...(entries.length ? [said("目录："), contentsList(entries)] : []),
    said(
      [
        captions.length && `图表：${captionList(captions)}${checked}。`,
        partial && "图表：这次没有取全，按页读或看图找。",
        "怎么读：",
        text && `- 按页读正文：pages: "${count && count < 3 ? count : "1-3"}"`,
        entries.length && "- 按小节读：section 写目录里的标题",
        `- 看图、公式和表格：pages: "${captions[0]?.page ?? 1}", as: "image"`,
        '- 参考文献：part: "references"',
        about?.layers?.state === "complete" &&
          '- 模型写的概览：part: "overview"',
        ["complete", "partial"].includes(about?.translation?.state ?? "") &&
          '- 机器译文：写了 pages 或 section，再加 as: "translation"',
      ]
        .filter(Boolean)
        .join("\n"),
    ),
  ];
}
