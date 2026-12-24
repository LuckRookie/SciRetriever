import type {
  MetadataObservation,
  ProviderLiteratureKey,
} from "@sciretriever/contracts";
import type { AbstractPort } from "../../metadata/ports.js";
import {
  abstractObservation,
  usableAbstract,
} from "../shared/abstract-observation.js";
import { text } from "../shared/metadata-record.js";
import type { MetadataTransport } from "../shared/metadata-transport.js";

const PREFIXES = [
  ["doi", "DOI", "DOI"],
  ["arxiv", "ARXIV", "ArXiv"],
  ["pmid", "PMID", "PubMed"],
] as const;

/** Up to 500 papers in one request: https://api.semanticscholar.org/graph/v1/swagger.json */
export function semanticScholarAbstracts(
  transport: MetadataTransport,
  origin: string,
): AbstractPort {
  return {
    provider_name: "semantic-scholar",
    batch: 500,
    refuses_unknown: true,
    key({ identifiers }: ProviderLiteratureKey) {
      for (const [name, prefix] of PREFIXES) {
        const value = identifiers.find((i) => i.namespace === name)?.value;
        if (value)
          return { kind: "paper", value: `${prefix}:${value.toLowerCase()}` };
      }
      return null;
    },
    async fetch(_kind, values) {
      const url = new URL(`${origin.replace(/\/$/u, "")}/paper/batch`);
      url.searchParams.set("fields", "externalIds,abstract");
      const papers = await transport.request(url.toString(), {
        body: { ids: values },
      });
      if (!Array.isArray(papers))
        throw new Error("Semantic Scholar batch is invalid");
      const found = new Map<string, MetadataObservation>();
      for (const paper of papers) {
        // A paper it does not know is null.
        if (!paper || typeof paper !== "object") continue;
        const record = paper as Record<string, unknown>,
          external = (record.externalIds ?? {}) as Record<string, unknown>,
          observation = await abstractObservation(
            "semantic-scholar",
            record.paperId,
            usableAbstract(text(record.abstract)),
            record,
          );
        if (!observation) continue;
        // By its numbers, not by its place: the order is not promised.
        for (const [, prefix, field] of PREFIXES) {
          const value = text(external[field]);
          if (value) found.set(`${prefix}:${value.toLowerCase()}`, observation);
        }
      }
      return found;
    },
  };
}
