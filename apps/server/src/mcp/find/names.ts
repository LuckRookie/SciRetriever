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
const plain = (name: string) =>
  normalizedTagName(name.replace(/\s*\/\s*/gu, " / "));
/** The one thing of that id or name; else says which there are, or are like it. */
function only(
  what: string,
  argument: string,
  value: string,
  all: readonly Named[],
): string {
  const wanted = plain(value),
    // An id is never taken for a name, whatever others are called.
    found = all.some(({ id }) => id === value.toLowerCase())
      ? all.filter(({ id }) => id === value.toLowerCase())
      : all.filter(({ names }) => names.some((n) => plain(n) === wanted)),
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
      `没有叫“${value}”的${what}，库里一个${what}都还没有，${argument} 用不上。`,
    );
  const near = all.filter(({ names }) =>
    names.some((n) => plain(n).includes(wanted) || wanted.includes(plain(n))),
  );
  throw new ReadProblem(
    `没有叫“${value}”的${what}。${near.length ? "相近的有" : "现有的有"}：`,
    list(near.length ? near : all),
  );
}

export interface FolderPlace extends FolderNode {
  /** Its name after those above it: `上级 / 下级`. */
  readonly path: string;
  /** The path, then what is left of it without the topmost names. */
  readonly ends: readonly string[];
}
/** All folders, each with its path. */
export async function foldersOf(
  q: QueryApplication,
  signal: AbortSignal,
): Promise<readonly FolderPlace[]> {
  const { items } = (await q.folders!.query(
      { operation: "list", request: {} },
      signal,
    )) as { readonly items: readonly FolderNode[] },
    byId = new Map(items.map((f) => [f.folder_id, f])),
    ends = ({ parent_id, name }: FolderNode): readonly string[] => {
      const above = parent_id && byId.get(parent_id);
      return [
        ...(above ? ends(above).map((path) => `${path} / ${name}`) : []),
        name,
      ];
    };
  return items.map((f) => ({ ...f, path: ends(f)[0]!, ends: ends(f) }));
}
/** The one of these folders with that id or path, or the end of its path. */
export function pickFolder(
  all: readonly FolderPlace[],
  value: string,
  argument = "folder",
): FolderPlace {
  // A path written in full is that one, even if others end the same way, but
  // not when it is just what another folder is called.
  const is = (name: string) => plain(name) === plain(value),
    [full, other] = all.filter((f) => is(f.path) || is(f.name));
  if (value.includes("/") && full && !other && is(full.path)) return full;
  const known = all.map(({ folder_id: id, ends: names, total_count }) => ({
      ...{ id, names, papers: total_count },
    })),
    id = only("文件夹", argument, value, known);
  return all.find((f) => f.folder_id === id)!;
}
export const folderNamed = async (
  q: QueryApplication,
  value: string,
  signal: AbortSignal,
) => pickFolder(await foldersOf(q, signal), value);
/** The vocabulary knows its names, synonyms and what was merged into what. */
export async function knownTag(
  q: QueryApplication,
  value: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    return (await q.tags!.resolve([value], false, signal))[0];
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "tag-unavailable")
      return;
    throw error;
  }
}
/** A tag by id, or by name or synonym in either language. */
export async function tagNamed(
  q: QueryApplication,
  value: string,
  signal: AbortSignal,
  argument = "tags",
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
  const known = await knownTag(q, value, signal);
  if (known) return known;
  const like = await list(value);
  return only("标签", argument, value, like.length ? like : await list());
}
