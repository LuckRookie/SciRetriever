import {
  parseLibrarySearchRequest,
  parseLiteratureId,
  type LiteratureDetail,
  type LiteratureId,
  type LiteratureSearchItem,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../bootstrap/application.js";
import { ReadProblem } from "./agent-arguments.js";
import { findPaper } from "./read/find.js";
import { quoted, said } from "./read/voice.js";

export type NamedPaper = LiteratureSearchItem | LiteratureDetail;
export const idOf = ({ literature }: NamedPaper) => literature.literature_id;

/**
 * The papers with these ids and DOIs, each once, those in the trash too. Read
 * together; when one of them is not there, says of all which.
 */
export async function papersNamed(
  q: QueryApplication,
  values: readonly string[] = [],
): Promise<readonly NamedPaper[]> {
  const wrong: string[] = [],
    known = new Map<string, NamedPaper>(),
    alone = async (value: string) => {
      try {
        const paper = await findPaper(q, value);
        known.set(idOf(paper), paper);
        return idOf(paper);
      } catch (error) {
        if (!(error instanceof ReadProblem)) throw error;
        wrong.push(said(quoted(error.message)));
        return null;
      }
    },
    ids = new Set<LiteratureId>();
  for (const value of values) {
    let id: LiteratureId | null;
    try {
      id = parseLiteratureId(value.toLowerCase());
    } catch {
      id = await alone(value);
    }
    if (id) ids.add(id);
  }
  if (ids.size)
    for (const paper of (
      await q.query!.targetedSnapshot({ literature_ids: [...ids] })
    ).items)
      known.set(idOf(paper), paper);
  for (const id of ids) if (!known.has(id)) await alone(id);
  if (!ids.size && !wrong.length)
    throw new ReadProblem("缺少 papers：写文献 id 或 DOI。");
  if (wrong.length)
    throw new ReadProblem(
      `papers 里有 ${wrong.length} 个找不到，什么都没有做：`,
      wrong.join("\n"),
    );
  return [...ids].map((id) => known.get(id)!);
}

/** Those of these ids that are still there, read together. */
export async function papersHere(
  q: QueryApplication,
  ids: readonly string[],
): Promise<ReadonlyMap<string, LiteratureSearchItem>> {
  const literature_ids = [...new Set(ids)] as LiteratureId[];
  return new Map(
    literature_ids.length
      ? (await q.query!.targetedSnapshot({ literature_ids })).items.map((p) => [
          idOf(p),
          p,
        ])
      : [],
  );
}

/** The papers in a folder and below it, candidates too. */
export async function papersIn(
  q: QueryApplication,
  folder_id: string,
  signal: AbortSignal,
): Promise<readonly NamedPaper[]> {
  const all: NamedPaper[] = [],
    { query } = parseLibrarySearchRequest({
      query: {
        folder: { id: folder_id, include_descendants: true },
        collection_scope: "all",
      },
    });
  await q.query!.forEachSelectionPage(
    query,
    (items) => void all.push(...items),
    { signal },
  );
  return all;
}
