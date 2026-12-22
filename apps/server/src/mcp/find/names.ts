import {
  normalizedTagName,
  type FolderNode,
  type TagListItem,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { ReadProblem } from "../agent-arguments.js";
import { named as name } from "../read/voice.js";

const LISTED = 10;
const TAGS_READ = 200;

interface Named {
  readonly id: string;
  /** Every name it goes by, the one to show first. */
  readonly names: readonly string[];
  readonly papers: number;
}
/** The one thing of that id or name; else says which there are, or are like it. */
function only(
  what: string,
  argument: string,
  value: string,
  all: readonly Named[],
): string {
  const plain = (name: string) =>
      normalizedTagName(name.replace(/\s*\/\s*/gu, " / ")),
    wanted = plain(value),
    found = all.filter(
      ({ id, names }) =>
        id === value.toLowerCase() || names.some((n) => plain(n) === wanted),
    ),
    list = (some: readonly Named[]) =>
      some
        .slice(0, LISTED)
        .map(
          ({ id, names, papers }) =>
            `${name(names[0]!)}（${papers} 篇）：${id}`,
        )
        .join("\n");
  if (found.length === 1) return found[0]!.id;
  if (found.length)
    throw new ReadProblem(
      `有 ${found.length} 个${what}叫“${value}”。${argument} 改写成下面其中一个的 id：`,
      list(found),
    );
  if (!all.length)
    throw new ReadProblem(
      `没有叫“${value}”的${what}，库里还没有${what}。去掉 ${argument} 再找。`,
    );
  const near = all.filter(({ names }) =>
    names.some((n) => plain(n).includes(wanted) || wanted.includes(plain(n))),
  );
  throw new ReadProblem(
    `没有叫“${value}”的${what}。${near.length ? "相近的有" : "现有的有"}：`,
    list(near.length ? near : all),
  );
}

/** A folder by id, name or path (`上级 / 下级`). */
export async function folderNamed(
  q: QueryApplication,
  value: string,
  signal: AbortSignal,
): Promise<string> {
  const { items } = (await q.folders!.query(
      { operation: "list", request: {} },
      signal,
    )) as { readonly items: readonly FolderNode[] },
    byId = new Map(items.map((f) => [f.folder_id, f])),
    path = (f: FolderNode): string => {
      const above = f.parent_id && byId.get(f.parent_id);
      return above ? `${path(above)} / ${f.name}` : f.name;
    };
  return only(
    "文件夹",
    "folder",
    value,
    items.map((f) => ({
      id: f.folder_id,
      names: [path(f), f.name],
      papers: f.total_count,
    })),
  );
}
/** A tag by id, or by name or synonym in either language. */
export async function tagNamed(
  q: QueryApplication,
  value: string,
  signal: AbortSignal,
): Promise<string> {
  const named = (t: TagListItem): Named => ({
      id: t.tag_id,
      names: [t.name_zh, t.name_en, ...t.aliases].filter(Boolean),
      papers: t.uses,
    }),
    list = async (query?: string) =>
      (
        await q.tags!.list(
          { limit: TAGS_READ, ...(query ? { query } : {}) },
          signal,
        )
      ).items.map(named);
  // The vocabulary knows its names, synonyms and what was merged into what.
  try {
    const [id] = await q.tags!.resolve([value], false, signal);
    if (id) return id;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== "tag-unavailable")
      throw error;
  }
  const like = await list(value);
  return only("标签", "tags", value, like.length ? like : await list());
}
