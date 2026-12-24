import {
  dataCiteDoiFromArxivId,
  type MetadataObservation,
  type ProviderLiteratureKey,
} from "@sciretriever/contracts";
import {
  ANSWER_CUT,
  MetadataProviderFailure,
  type AbstractPort,
} from "../../metadata/ports.js";
import {
  abstractObservation,
  usableAbstract,
} from "../shared/abstract-observation.js";
import { object, text } from "../shared/metadata-record.js";
import type { MetadataTransport } from "../shared/metadata-transport.js";

/**
 * OpenAlex gives an abstract as each word with its places. Null when there is
 * none, and when two words claim one place: such an index is broken.
 */
export function openAlexAbstract(
  record: Record<string, unknown>,
): string | null {
  const index = record.abstract_inverted_index;
  if (!index || typeof index !== "object" || Array.isArray(index)) return null;
  const words = new Map<number, string>();
  for (const [word, places] of Object.entries(index)) {
    if (!Array.isArray(places)) return null;
    for (const place of places as unknown[]) {
      if (!Number.isSafeInteger(place) || words.has(place as number))
        return null;
      words.set(place as number, word);
    }
  }
  return usableAbstract(
    [...words]
      .sort(([a], [b]) => a - b)
      .map(([, word]) => word)
      .join(" "),
  );
}

const idIn = (value: unknown, form: RegExp) =>
  form.exec(text(value) ?? "")?.[1]?.toLowerCase();
const DOI = /^(?:https?:\/\/(?:dx\.)?doi\.org\/)?(10\..+)$/iu;
const WORK = /^(?:https?:\/\/openalex\.org\/)?(W\d+)$/iu;

/** Up to 100 works by one OR filter: https://help.openalex.org/guides/filtering */
export function openAlexAbstracts(
  transport: MetadataTransport,
  origin: string,
): AbstractPort {
  return {
    provider_name: "openalex",
    batch: 100,
    other_name: (id) => id.replace(/\/(W\d+)$/iu, "/works/$1"),
    key({ record_id, identifiers }: ProviderLiteratureKey) {
      const of = (name: string) =>
          identifiers.find(({ namespace }) => namespace === name)?.value,
        arxiv = of("arxiv"),
        doi = of("doi") ?? (arxiv && dataCiteDoiFromArxivId(arxiv)),
        work = idIn(record_id, WORK),
        pmid = of("pmid");
      // A comma ends a filter and a bar a value: such a DOI cannot be asked by.
      if (doi && !/[,|"\s]/u.test(doi))
        return { kind: "doi", value: doi.toLowerCase() };
      if (work) return { kind: "openalex", value: work };
      return pmid ? { kind: "pmid", value: pmid } : null;
    },
    async fetch(kind, values) {
      const url = new URL(`${origin.replace(/\/$/u, "")}/works`);
      url.searchParams.set("filter", `${kind}:${values.join("|")}`);
      url.searchParams.set("per_page", "100");
      url.searchParams.set("select", "id,doi,ids,abstract_inverted_index");
      const { results, meta } = object(
        await transport.request(url.toString()),
        "OpenAlex response is invalid",
      );
      if (!Array.isArray(results))
        throw new Error("OpenAlex results are invalid");
      // Several works may carry one DOI, and push others off the only page.
      const { count } = (meta ?? {}) as { readonly count?: unknown };
      if (Number(count) > results.length && values.length > 1)
        throw new MetadataProviderFailure({
          code: ANSWER_CUT,
          reason: "More works were found than one answer holds.",
          action: "Ask for fewer at once.",
          retryable: true,
        });
      const found = new Map<string, MetadataObservation>();
      for (const item of results) {
        const record = object(item, "OpenAlex record is invalid"),
          ids = (record.ids ?? {}) as Record<string, unknown>,
          value =
            kind === "doi"
              ? idIn(record.doi, DOI)
              : kind === "pmid"
                ? idIn(ids.pmid, /(\d+)$/u)
                : idIn(record.id, WORK),
          observation = await abstractObservation(
            "openalex",
            record.id,
            openAlexAbstract(record),
            record,
          );
        // Two works may carry one DOI; the first with an abstract will do.
        if (value && observation && !found.has(value))
          found.set(value, observation);
      }
      return found;
    },
  };
}
