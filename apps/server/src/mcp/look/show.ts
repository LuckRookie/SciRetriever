import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  MARK_LIMITS,
  parseLibrarySearchRequest,
  type LiteratureDetail,
  type SharedShowLiteratureLocation,
  type SharedShowTarget,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { activityContext } from "../../logging/activity.js";
import {
  ReadProblem,
  takeArguments,
  textField as text,
} from "../agent-arguments.js";
import { inWords, type AgentWork } from "../agent-tool.js";
import { Finder } from "../annotate/stretch.js";
import { folderNamed } from "../find/names.js";
import { holdsPlace, parsePlace } from "../place.js";
import { findPaper } from "../read/find.js";
import type { Source } from "../read/material.js";
import { named } from "../read/voice.js";
import { textBehind } from "./source.js";

export const SHOW_TOOL: Tool = {
  name: "show",
  description:
    "Offer the person one thing on their Web page: a paper, a passage of it (paper and place), a folder or a search. It waits there until they open it; nothing jumps.",
  inputSchema: {
    type: "object",
    properties: {
      paper: text(300, "Paper id or DOI."),
      place: text(60, "A place in that paper, from another answer."),
      folder: text(1_000, "Folder name, path or id."),
      query: text(500, "Words to search the library for."),
      note: text(200, "Why, in the person's language."),
    },
    required: ["note"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

const whole = MARK_LIMITS.coordinate;
/** Where a place is on the page; for some text of a PDF only the page is known. */
async function locate(
  q: QueryApplication,
  paper: LiteratureDetail,
  source: Source | null,
  value: string,
  signal: AbortSignal,
): Promise<SharedShowLiteratureLocation> {
  const place = parsePlace(value);
  if (!source)
    throw new ReadProblem(
      "这篇没有正文，指不到某一段。去掉 place 只指这一篇。",
    );
  const page = place?.kind === "pdf" ? place.page : null,
    text = place && (await textBehind(q, source, page, signal));
  if (!text || !holdsPlace(text.bytes, place))
    throw new ReadProblem(
      "这个位置认不出、已经失效、不是这一篇的，或者 PDF 现在读不了。place 要原样照抄；用 read 重新读可以拿到新的，只指到这一篇就去掉 place。",
    );
  if (page) {
    // The very lines `annotate` would mark; it refuses text it cannot place.
    const found = await new Finder(q, paper, signal)
      .passage(value, "")
      .catch((error: unknown) => {
        if (error instanceof ReadProblem) return null;
        throw error;
      });
    return {
      pdf: found?.pdf ?? {
        ...{ sha256: source.sha256, page },
        rects: [[0, 0, whole, whole]],
      },
    };
  }
  return {
    document: {
      document_version_id: text.version!,
      start_utf8: place.start,
      end_utf8: place.end,
    },
  };
}

async function chosen(
  q: QueryApplication,
  { paper, place, folder, query }: { readonly [K in string]?: string },
  signal: AbortSignal,
): Promise<readonly [target: SharedShowTarget, name: string]> {
  if ([paper, folder, query].filter(Boolean).length !== 1 || (place && !paper))
    throw new ReadProblem(
      "一次只指一处：paper（可加 place）、folder、query 里写一个。place 要和它所在的 paper 一起写。",
    );
  if (folder) {
    const { folder_id, path } = await folderNamed(q, folder, signal);
    return [{ kind: "scope", folder_id }, `文件夹“${named(path)}”`];
  }
  if (query) {
    const words = {
      text: query,
      match_in: "all",
      collection_scope: "collected",
    };
    return [
      {
        kind: "scope",
        query: parseLibrarySearchRequest({ query: words }).query,
      },
      `在文献库里检索“${named(query)}”的结果`,
    ];
  }
  const detail = await findPaper(q, paper!),
    { literature, primary_pdf, deleted_at } = detail,
    { literature_id, metadata } = literature,
    name = `“${named(metadata.title ?? "（没有标题）")}”`;
  if (deleted_at)
    throw new ReadProblem("这篇在“最近删除”里，网页上打不开，指不了。");
  if (!place) return [{ kind: "literature", literature_id }, name];
  const source = primary_pdf && {
      ...primary_pdf.asset,
      text: primary_pdf.default_text ?? null,
    },
    location = await locate(q, detail, source, place, signal);
  return [
    { kind: "literature", literature_id, location },
    "pdf" in location
      ? `${name}，第 ${location.pdf.page} 页${location.pdf.rects[0]?.[2] === whole ? "这一整页。这几行在页面上的位置对不准；是哪一句，在对话里告诉使用者" : "上的那几行"}`
      : `${name}里的那一段`,
  ];
}

/** The `show` tool: one thing to look at, which waits until it is opened. */
export const showToPerson: AgentWork = (q, input, signal, { sharedView }) =>
  inWords(q, signal, async () => {
    const { note, ...given } = takeArguments(SHOW_TOOL, input) as {
      [K in string]?: string;
    };
    if (!note)
      throw new ReadProblem("缺少 note：用一句话告诉使用者为什么看它。");
    const [target, name] = await chosen(q, given, signal),
      { open_pages } = await sharedView!.createShow(
        { target, note },
        activityContext().actor,
        signal,
      );
    return {
      head: `放上去了：${name}。\n${
        open_pages
          ? `现在有 ${open_pages} 个网页会看到，在“进行中”里；使用者点“打开”才会跳过去。`
          : `${sharedView!.getSettings().enabled ? "现在没有打开着的网页" : "共同视野关着，不知道有没有网页开着"}。使用者 24 小时内打开网页就会在“进行中”里看到，请告诉他。`
      }`,
    };
  });
