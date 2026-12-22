import {
  parseIdentifier,
  parseLiteratureId,
  type LiteratureDetail,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { LiteratureNotFoundError } from "../../literature/query.js";
import { ReadProblem } from "./arguments.js";

const DOI =
  /^(?:(?:https?:\/\/)?(?:dx\.)?doi\.org\/|doi:\s*)?(10\.\d{4,9}\/\S+)$/iu;

/** The paper an id or a DOI names, in the trash too. */
export async function findPaper(
  q: QueryApplication,
  value: string,
): Promise<LiteratureDetail> {
  const doi = DOI.exec(value)?.[1];
  if (doi) {
    // As written first: a DOI may well end in a bracket.
    for (const name of new Set([doi, doi.replace(/[\p{P}>]+$/u, "")]))
      for (const deleted of [false, true]) {
        const { items } = await q.query!.search({
            query: {
              identifiers: [parseIdentifier({ namespace: "doi", value: name })],
              collection_scope: "all",
              ...(deleted ? { deleted } : {}),
            },
            limit: 10,
          }),
          found = await Promise.all(
            items.map((i) => q.query!.detail(i.literature.literature_id)),
          ),
          best = found.find((d) => d.primary_pdf) ?? found[0];
        if (best) return best;
      }
    throw new ReadProblem(
      `库里没有 DOI 为 ${doi} 的文献。可以用 add_literatures 加进来（会联网），或用 search_library 按标题再查一次。`,
    );
  }
  let id;
  try {
    id = parseLiteratureId(value.toLowerCase());
  } catch {
    throw new ReadProblem(
      `paper 写文献 id（要写全）或 DOI（形如 10.1103/PhysRevB.48.18189）；收到的是 "${value}"。只知道标题时先用 search_library 查。`,
    );
  }
  try {
    return await q.query!.detail(id);
  } catch (error) {
    if (!(error instanceof LiteratureNotFoundError)) throw error;
    throw new ReadProblem(
      `库里没有编号为 ${value} 的文献。用 search_library 按标题查到编号再读。`,
    );
  }
}
