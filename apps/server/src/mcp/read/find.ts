import {
  arxivIdFromDataCiteDoi,
  parseIdentifier,
  parseLiteratureId,
  type Identifier,
  type LiteratureDetail,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { LiteratureNotFoundError } from "../../literature/query.js";
import { ReadProblem } from "../agent-arguments.js";

const IDENTIFIERS = {
  doi: /^(?:(?:https?:\/\/)?(?:dx\.)?doi\.org\/|doi:?\s*)?(10\.\d{4,9}\/\S+)$/iu,
  arxiv:
    /^(?:arxiv:\s*|https?:\/\/arxiv\.org\/(?:abs|pdf)\/)?(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[a-z]{2})?\/\d{7}(?:v\d+)?)(?:\.pdf)?$/iu,
  // A bare number is one only when it is as long as most are.
  pmid: /^(?:pmid:?\s*(\d{1,8})|(\d{7,8}))$/iu,
  pmcid: /^(PMC\d+)$/iu,
} as const;
/**
 * The identifier a text is, if it is nothing else, in the order to try: as
 * written, because a DOI may well end in a bracket, then without the full stop
 * or bracket of a sentence around it. Each with the other names of the same.
 */
export function identifiersIn(
  value: string,
): readonly (readonly Identifier[])[] {
  const text = value.trim();
  for (const [namespace, form] of Object.entries(IDENTIFIERS)) {
    const found = form.exec(text) ?? form.exec(text.replace(/[\p{P}>]+$/u, "")),
      id = found?.[1] ?? found?.[2];
    if (id)
      return [...new Set([id, id.replace(/[\p{P}>]+$/u, "")])].map(
        (spelling) => {
          const known = parseIdentifier({ namespace, value: spelling }),
            same = arxivIdFromDataCiteDoi(known.value);
          return same ? [known, same] : [known];
        },
      );
  }
  return [];
}

/** The paper an id, a DOI or the like names, in the trash too. */
export async function findPaper(
  q: QueryApplication,
  value: string,
): Promise<LiteratureDetail> {
  const known = identifiersIn(value);
  for (const identifiers of known)
    for (const deleted of [false, true]) {
      const { items } = await q.query!.search({
          query: {
            identifiers,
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
  if (known.length)
    throw new ReadProblem(
      `库里没有 ${known[0]![0]!.namespace.toUpperCase()} 为 ${known.at(-1)![0]!.value} 的文献。可以用 find 按标题再找一次，或用 add_literatures 加进来（会联网，先问使用者）。`,
    );
  let id;
  try {
    id = parseLiteratureId(value.toLowerCase());
  } catch {
    throw new ReadProblem(
      `paper 写文献 id（要写全）或 DOI（形如 10.1103/PhysRevB.48.18189）；收到的是 "${value}"。只知道标题时先用 find 找。`,
    );
  }
  try {
    return await q.query!.detail(id);
  } catch (error) {
    if (!(error instanceof LiteratureNotFoundError)) throw error;
    throw new ReadProblem(
      `库里没有编号为 ${value} 的文献。用 find 按标题找到编号再读。`,
    );
  }
}
