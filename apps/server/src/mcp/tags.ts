import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { TagListItem } from "@sciretriever/contracts";
import type { QueryApplication } from "../bootstrap/application.js";
import {
  ReadProblem,
  takeArguments,
  textField as text,
} from "./agent-arguments.js";
import { inWords, lines, type AgentWork } from "./agent-tool.js";
import { idOf } from "./papers.js";
import { findPaper } from "./read/find.js";
import { args, named, type Answer } from "./read/voice.js";

const LISTED = 200;
export const TAGS_TOOL: Tool = {
  name: "tags",
  description:
    "The tags in use, each with how many papers have it; or the tags of one paper. To find papers by tag use find; to add or take off tags use organize.",
  inputSchema: {
    type: "object",
    properties: {
      query: text(256, "Part of a tag's name, in either language."),
      kind: {
        type: "string",
        enum: ["all", "controlled", "free"],
        default: "all",
        description:
          "controlled: the vocabulary models tag with. free: what people named themselves.",
      },
      paper: text(300, "Paper id or DOI, by itself: the tags of that one."),
      more: text(10, "From the last answer, to go on."),
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
};

type Named = Pick<TagListItem, "name_zh" | "name_en" | "controlled">;
const kindOf = ({ controlled }: Named) => (controlled ? "词表" : "自由");
const nameOf = ({ name_zh: zh, name_en: en }: Named) =>
  named(zh && en && zh !== en ? `${zh}（${en}）` : zh || en);

/** Its name could say anything, so it comes after what the tool says of it. */
async function ofPaper(
  q: QueryApplication,
  value: string,
  signal: AbortSignal,
): Promise<Answer> {
  const paper = await findPaper(q, value),
    items = (await q.tags!.assignment(idOf(paper), signal))?.items ?? [],
    rows: string[] = [];
  for (const { tag_id, origin } of items) {
    const tag = (await q.tags!.get(tag_id, signal))?.tag;
    if (tag)
      rows.push(
        `${tag_id} · ${origin === "manual" ? "人加的" : "模型加的"} · ${kindOf(tag)} · ${nameOf(tag)}`,
      );
  }
  return rows.length
    ? {
        head: `id ${idOf(paper)} 有 ${rows.length} 个标签，最主要的在前。每行是标签 id、谁加的、种类、名字。`,
        body: rows.join("\n"),
      }
    : { head: `id ${idOf(paper)} 没有标签。` };
}

/** The `tags` tool. */
export const listTags: AgentWork = (q, input, signal) =>
  inWords(q, signal, async () => {
    const {
      query,
      kind = "all",
      paper,
      more = "0",
    } = takeArguments(TAGS_TOOL, input) as { readonly [K in string]?: string };
    if (paper) {
      if (query || input.kind)
        throw new ReadProblem(
          "paper 单独用：它给出这一篇的全部标签。去掉 query 和 kind。",
        );
      return ofPaper(q, paper, signal);
    }
    const offset = Number(/^\d{1,6}$/u.exec(more)?.[0] ?? NaN);
    if (Number.isNaN(offset))
      throw new ReadProblem("more 要照上次给的写。去掉它，从头再看。");
    const { items, total } = await q.tags!.list(
        {
          ...{ status: "active", limit: LISTED, offset },
          ...(query ? { query } : {}),
          ...(kind === "all" ? {} : { controlled: kind === "controlled" }),
        },
        signal,
      ),
      end = offset + items.length,
      which = `${query ? `名字里有“${named(query)}”的` : ""}${{ controlled: "词表", free: "自由" }[kind] ?? ""}标签`;
    if (!items.length)
      return {
        head: `没有${which}。${query ? "换个说法，或去掉 query 看全部。" : ""}`,
      };
    return {
      head: `${which}共 ${total} 个，每行是 id、篇数、种类、名字。篇数不含下级标签。`,
      body: items
        .map((tag) =>
          [
            tag.tag_id,
            `${tag.uses} 篇`,
            kindOf(tag),
            nameOf(tag) +
              (tag.aliases.length
                ? `，又名 ${named(tag.aliases.join("、"))}`
                : ""),
          ].join(" · "),
        )
        .join("\n"),
      next: lines([
        end < total &&
          `还有 ${total - end} 个：tags，${args({ query, kind: input.kind ? kind : undefined, more: String(end) })}`,
        "看带某个标签的文献：find 的 tags 写它的名字。",
      ]),
    };
  });
