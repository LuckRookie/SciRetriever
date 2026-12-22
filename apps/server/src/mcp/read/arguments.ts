import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { ReadProblem, takeArguments } from "../agent-arguments.js";
import { parsePlace, type TextPlace } from "../place.js";
import { args } from "./voice.js";

const PARTS = [
  "card",
  "overview",
  "references",
  "notes",
  "results",
  "file",
] as const;
const FORMS = ["text", "image", "translation"] as const;
export const IMAGE_MAX_PAGES = 4;
const text = (maxLength: number, description: string) => ({
  type: "string",
  maxLength,
  description,
});

export const READ_TOOL: Tool = {
  name: "read",
  description:
    "Read one paper from the best material there is; one with only a PDF is read from the PDF itself. With just paper: its card (bibliography, abstract, contents, figures with pages, notes, files). Give pages, section or place for text; each passage follows its [place]. as image shows figures, formulas, tables and scans. Quote the original, never a translation.",
  inputSchema: {
    type: "object",
    properties: {
      paper: text(300, "Paper id or DOI."),
      pages: text(40, "PDF pages from 1, like 3 or 3-5."),
      section: text(
        300,
        "Section title, or its own number, as on the card; or a figure or table like Figure 3.",
      ),
      place: text(60, "A place from another answer; gives the text around it."),
      part: {
        type: "string",
        enum: [...PARTS],
        default: "card",
        description:
          "card: what there is to read. overview: a model's summary. references: the reference list. notes: people's notes and marks. results: data a model extracted for the library, not the paper's Results section (use section for that). file: attachments; without a name, their list.",
      },
      file: text(1_100, "Attachment name from the list of part file."),
      as: {
        type: "string",
        enum: [...FORMS],
        default: "text",
        description: `image: the PDF page, at most ${IMAGE_MAX_PAGES} pages.`,
      },
      more: text(8_000, "Continues a cut answer."),
    },
    required: ["paper"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
};

export interface PageRange {
  readonly from: number;
  readonly to: number;
}
/** What a request reads; `more` carries it, so a continuation stands alone. */
interface ReadTarget {
  readonly part: (typeof PARTS)[number];
  readonly as: (typeof FORMS)[number];
  readonly pages?: PageRange;
  readonly section?: string;
  readonly file?: string;
}
export interface ReadPosition {
  /** The page and byte to go on from; page 0 counts bytes in the whole text. */
  readonly page: number;
  readonly byte: number;
  /** Identifies the content the position counts in. */
  readonly content: string;
}
export interface ReadRequest extends ReadTarget {
  readonly paper: string;
  readonly place?: TextPlace;
  readonly after?: ReadPosition;
  /** What was decided about arguments that do not fit together. */
  readonly remarks: readonly string[];
}

export function moreOf(request: ReadRequest, after: ReadPosition): string {
  const { part, as, pages, section, file } = request;
  return Buffer.from(
    JSON.stringify({ part, as, pages, section, file, after }),
  ).toString("base64url");
}
function parseMore(value: string): ReadTarget & { after: ReadPosition } {
  try {
    const token = JSON.parse(
      Buffer.from(value.trim(), "base64url").toString("utf8"),
    ) as ReadTarget & { after: ReadPosition };
    if (
      PARTS.includes(token.part) &&
      FORMS.includes(token.as) &&
      typeof token.after.content === "string" &&
      [token.section ?? "", token.file ?? ""].every(
        (given) => typeof given === "string",
      ) &&
      [
        token.after.page,
        token.after.byte,
        ...(token.pages ? [token.pages.from, token.pages.to] : []),
      ].every((n) => Number.isSafeInteger(n) && n >= 0)
    )
      return token;
  } catch {
    // Not a token of this tool; said below.
  }
  throw new ReadProblem(
    "more 要原样照抄上一次返回里给的那一串，这一串认不出。不接着读时就不写 more。",
  );
}

function parsePages(value: string): PageRange {
  const m =
    /^(?:pages?|pp?\.?|第)? ?(\d{1,6}) ?(?:(-|–|—|~|to|至|到) ?(\d{1,6})?)?页?$/iu.exec(
      value.trim().replace(/\s+/gu, " ").replace(" 页", "页"),
    );
  if (!m)
    throw new ReadProblem(
      `pages 写成一页或连续几页，例如 "3" 或 "3-5"；收到的是 "${value}"。不连续的页分几次读。`,
    );
  const from = Number(m[1]),
    to = m[3] ? Number(m[3]) : m[2] ? Number.MAX_SAFE_INTEGER : from;
  if (!from || !to) throw new ReadProblem("pages 的页码从 1 起，没有第 0 页。");
  return { from: Math.min(from, to), to: Math.max(from, to) };
}
/** The tool's arguments, as forgiving as is unambiguous. */
export function parseReadArguments(
  input: Record<string, unknown>,
): ReadRequest {
  const given = takeArguments(READ_TOOL, input) as { [K in string]?: string };
  const { paper, more, file, section, place: placeText } = given;
  if (!paper)
    throw new ReadProblem(
      "缺少 paper：写文献 id 或 DOI。不知道时先用 find 按标题找。",
    );
  if (more)
    return {
      paper,
      ...parseMore(more),
      remarks:
        Object.keys(given).length > 2
          ? ["有 more 时从上次停下的地方接着读，其余参数不看"]
          : [],
    };
  const ranges = ["place", "section", "pages"].filter((name) => given[name]),
    range = ranges[0],
    asked = (given.part ?? "card") as ReadTarget["part"],
    part = file ? "file" : asked,
    remarks: string[] = [];
  if (ranges.length > 1)
    remarks.push(`同时写了 ${ranges.join("、")}，用的是 ${range}，其余不看`);
  if (part !== asked && asked !== "card")
    remarks.push(`写了 file，读的是附件，不看 part: ${asked}`);
  if (part !== "card" && part !== "file" && range)
    remarks.push(`${part} 不分页，${range} 没有用上`);
  if (part === "file" && range && range !== "pages")
    throw new ReadProblem(
      `附件只能按页读：把 ${range} 换成 pages，例如 ${args({ pages: "3", file })}。`,
    );
  const place = placeText ? parsePlace(placeText) : null;
  if (placeText && !place)
    throw new ReadProblem(
      `place 要原样照抄返回里方括号内的那一串，例如 "p4.0.9x.1a2b3c4d"；收到的是 "${placeText}"。想按页读就用 pages。`,
    );
  return {
    paper,
    part,
    as: (given.as ?? "text") as ReadTarget["as"],
    ...(place ? { place } : {}),
    ...(range === "section" ? { section: section! } : {}),
    ...(range === "pages" ? { pages: parsePages(given.pages!) } : {}),
    ...(file ? { file } : {}),
    remarks,
  };
}
