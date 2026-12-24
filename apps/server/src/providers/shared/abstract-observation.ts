import {
  canonicalJsonBytes,
  sha256,
  type MetadataObservation,
} from "@sciretriever/contracts";
import { randomUUID } from "node:crypto";
import { stripMarkup, text } from "./metadata-record.js";
import { parseProviderObservation } from "./metadata-values.js";

/** Longer than any abstract: a whole text put in its place. */
const LONGEST = 20_000;
/** Only what is a tag for certain: “x <y and z> 3” is part of a sentence. */
const TAG =
  /<\/?(?:[a-z]+:[a-z][\w.-]*|p|b|i|u|em|strong|sub|sup|br|span|div|title|sec|italic|bold)(?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*\/?>/giu;
const PLACEHOLDER =
  /^[^\p{L}\p{N}]*(?:(?:(?:no|without) abstract|abstract (?:is )?(?:not|un))(?: ?(?:is )?(?:available|provided|supplied|found))?|abstract|n\/a|none|null)?[^\p{L}\p{N}]*$/iu;
/** The abstract in plain words, or null for what only stands in its place. */
export function usableAbstract(value: string | null): string | null {
  // Tags are at times written as entities themselves.
  const plain = value && stripMarkup(stripMarkup(value, TAG), TAG);
  return !plain || plain.length > LONGEST || PLACEHOLDER.test(plain)
    ? null
    : plain;
}

/**
 * What a source answered about abstracts: the record it came from and the
 * abstract, and nothing else, so that asking for abstracts never moves another
 * field. Null when the source has none.
 */
export async function abstractObservation(
  source: string,
  recordId: unknown,
  abstract: string | null,
  record: unknown,
): Promise<MetadataObservation | null> {
  const id = text(recordId);
  if (!id || !abstract) return null;
  const observation = parseProviderObservation({
    observation_id: randomUUID(),
    provenance: {
      provenance_id: randomUUID(),
      source_kind: "metadata-provider",
      source_name: source,
      source_record_id: id,
      observed_at: new Date().toISOString(),
      input_sha256: await sha256(canonicalJsonBytes(record)),
      parameters_sha256: await sha256(
        canonicalJsonBytes({ purpose: "abstract" }),
      ),
    },
    source_type: null,
    metadata: {
      title: null,
      authors: [],
      abstract,
      publication_date: null,
      publication_year: null,
      language: null,
      venue: null,
      publisher: null,
      volume: null,
      issue: null,
      pages: null,
      identifiers: [],
      keywords: [],
    },
    version_role: null,
    version_links: [],
    declared_keywords: [],
    reference_texts: [],
    reference_count: null,
    cited_by_count: null,
    asset_hints: [],
  });
  return observation.metadata.abstract ? observation : null;
}
