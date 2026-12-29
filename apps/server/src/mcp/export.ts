import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { marksMarkdown } from "@sciretriever/contracts";
import type { QueryApplication } from "../bootstrap/application.js";
import {
  createBibliographyStreamEncoder,
  type BibliographyFormat,
} from "../literature/bibliography.js";
import {
  listField,
  ReadProblem,
  takeArguments,
  textField as text,
} from "./agent-arguments.js";
import { codeOf, inWords, lines, type AgentWork } from "./agent-tool.js";
import { folderNamed } from "./find/names.js";
import { quote } from "./folders.js";
import { idOf, papersIn, papersNamed, type NamedPaper } from "./papers.js";
import { listMarks, paperNotes } from "./read/parts.js";
import { args, quoted, said } from "./read/voice.js";

const MOST = 500;
/** As much as `read` gives: Codex cuts what a tool returns at 40 KB. */
const ANSWER_BYTES = 32_000;
const LISTED = 20;
/** A larger folder would be read whole for each of a hundred parts. */
const FOLDER_MOST = 2_000;
const FORMATS = {
  bibtex: "BibTeX",
  biblatex: "BibLaTeX",
  ris: "RIS",
  "csl-json": "CSL JSON",
  notes: "笔记和划线（Markdown）",
} as const;
export const EXPORT_TOOL: Tool = {
  name: "export",
  description:
    "The bibliography of some papers, or of a folder with what is below it, as the text of a file; or the person's notes and highlights on them (format notes). Gives up to 500 papers and about 32 KB at a time; `more` goes on, and the parts in order are the whole file. Says which records lack something a citation needs.",
  inputSchema: {
    type: "object",
    properties: {
      papers: listField(MOST, 300, "Paper ids or DOIs; or give folder."),
      folder: text(1_000, "Folder name, path or id."),
      format: {
        type: "string",
        enum: Object.keys(FORMATS),
        default: "bibtex",
        description: "notes: Markdown, only papers that have some.",
      },
      no_abstracts: {
        type: "boolean",
        description: "Leave them out; a reference list has no use for them.",
      },
      more: text(40, "From the last answer, with everything else unchanged."),
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
};

/** What a citation needs and this record has not. */
function lacks(paper: NamedPaper): string {
  const { metadata: m } = paper.literature,
    form = m.publication_form;
  return [
    paper.needs_metadata && "书目还没认出来",
    !m.title && "标题",
    !m.authors.length && "作者",
    !m.publication_year && "年份",
    !form && "文献类型",
    !m.venue &&
      [null, "journal-article", "conference-paper"].includes(form) &&
      "刊名或会议名",
  ]
    .filter(Boolean)
    .join("、");
}

export const withoutAbstract = (paper: NamedPaper): NamedPaper => ({
  ...paper,
  literature: {
    ...paper.literature,
    metadata: { ...paper.literature.metadata, abstract: null },
  },
});

/** What people wrote and marked on a paper; empty when there is nothing. */
async function notesOf(
  q: QueryApplication,
  paper: NamedPaper,
  signal: AbortSignal,
): Promise<string> {
  const id = idOf(paper),
    { metadata: m } = paper.literature,
    marks = await listMarks(q, id, signal),
    notes = await paperNotes(q, id, signal),
    doi = m.identifiers.find((i) => i.namespace === "doi")?.value;
  if (!marks.length && !notes.length) return "";
  return [
    marksMarkdown(
      {
        title: m.title ?? "（没有标题）",
        byline: [
          m.authors.map((a) => a.display_name).join(", "),
          m.venue,
          m.publication_year,
          doi && `doi:${doi}`,
          `id ${id}`,
        ]
          .filter(Boolean)
          .join(" · "),
      },
      marks,
    ),
    ...notes.map(
      (note) => `## ${note.title ?? "笔记"}\n\n${note.body.trim()}\n`,
    ),
    "",
  ].join("\n");
}

/** The `export` tool. */
export const exportPapers: AgentWork = (q, input, signal) =>
  inWords(q, signal, async () => {
    const {
      papers,
      folder,
      format = "bibtex",
      no_abstracts: bare,
      more,
    } = takeArguments(EXPORT_TOOL, input) as {
      readonly papers?: readonly string[];
      readonly folder?: string;
      readonly format?: BibliographyFormat | "notes";
      readonly no_abstracts?: true;
      readonly more?: string;
    };
    const asNotes = format === "notes";
    if (asNotes && bare)
      throw new ReadProblem("no_abstracts 只对书目有用，去掉它。");
    if (!papers === !folder)
      throw new ReadProblem(
        `papers 和 folder 写一个，${papers ? "不能都写" : more ? "接着取时也要照上次写" : "现在都没有写"}。`,
      );
    const place = folder ? await folderNamed(q, folder, signal) : null;
    let all: readonly NamedPaper[] = [];
    if (place && place.total_count > FOLDER_MOST)
      throw new ReadProblem(
        `文件夹${quote(place.path)}和它下面共 ${place.total_count} 篇，超过 ${FOLDER_MOST} 篇，没有导出。网页一次最多 1,000 篇，也导不了整个。folder 写它的下级文件夹，分开导；没有下级的，请使用者先分成几个。`,
      );
    if (place) {
      all = await papersIn(q, place.folder_id, signal);
      if (!all.length)
        throw new ReadProblem(
          `文件夹${quote(place.path)}和它下面都没有文献，没有可以导出的。`,
        );
    } else all = await papersNamed(q, papers);
    // The order is the same each time, and so is the code while nothing moved.
    const code = codeOf([format, String(bare), ...all.map(idOf)]),
      [, from = "0", known] =
        /^(\d{1,9})\.([\da-f]{8})$/u.exec(more ?? "") ?? [],
      start = Number(from);
    if (more && (known !== code || !start || start >= all.length))
      throw new ReadProblem(
        "接不上了：more 抄错了，别的参数和上次不同，或者上次之后文献变了。去掉 more，从头再导出一次。",
      );
    const encoder = asNotes
        ? undefined
        : createBibliographyStreamEncoder(format, start),
      parts: Uint8Array[] = [];
    let size = 0,
      end = start,
      none = 0;
    while (end < all.length && end - start < MOST) {
      signal.throwIfAborted();
      const part = encoder
        ? encoder.encode([bare ? withoutAbstract(all[end]!) : all[end]!])
        : Buffer.from(await notesOf(q, all[end]!, signal));
      if (size && size + part.length > ANSWER_BYTES) break;
      if (!part.length) none++;
      parts.push(part);
      size += part.length;
      end++;
    }
    if (none === all.length)
      throw new ReadProblem(`这 ${none} 篇都没有笔记和划线，没有可以导出的。`);
    const left = all.length - end,
      gone = all.filter((paper) => paper.deleted_at).length;
    if (!left && encoder) parts.push(encoder.finish());
    const content = Buffer.concat(parts)
        .toString()
        .replace(/\r?\n$/u, ""),
      file = quoted(content),
      wanting = (asNotes ? [] : all.slice(start, end)).flatMap((paper) => {
        const what = lacks(paper);
        return what ? `- id ${idOf(paper)}：${what}` : [];
      });
    return {
      head: `${place ? `文件夹${quote(place.path)}（含下级）` : ""}共 ${all.length} 篇，${FORMATS[format]}，这里是第 ${start + 1}–${end} 篇${left ? `，还剩 ${left} 篇` : ""}。${none ? `这里有 ${none} 篇没有笔记和划线，不在文件里。` : ""}`,
      body: [
        said("文件内容从下一行开始："),
        file,
        said("文件内容到上一行为止。"),
      ].join("\n"),
      next: lines([
        left > 0 &&
          `还没有完。${place ? "" : "papers 照原样再写一遍，"}接着取：${args({ folder: place?.folder_id, format, more: `${end}.${code}` })}${bare ? ", no_abstracts: true" : ""}。各段按次序接起来就是完整的一份，每一段都从新的一行开始。`,
        gone > 0 && `其中 ${gone} 篇在“最近删除”里。`,
        file !== content && "有的字段里有方块字符，已换成“|”。",
        !asNotes &&
          !wanting.length &&
          `${end - start < all.length ? `这一段的 ${end - start} 篇，` : ""}引用要用的信息都齐。`,
        wanting.length > 0 &&
          `有 ${wanting.length} 篇字段不全，可能不能直接引用，缺的是：`,
        ...wanting.slice(0, LISTED),
        wanting.length > LISTED &&
          `另有 ${wanting.length - LISTED} 篇没有列出。`,
      ]),
    };
  });
