import { randomUUID } from "node:crypto";
import {
  EMPTY_METADATA,
  parseMetadataObservation,
} from "@sciretriever/contracts";

/** What a made-up bibliographic source answers about one paper. */
export function syntheticWork(
  title: string,
  doi: string,
  source = "crossref",
  family = "Tester",
) {
  return parseMetadataObservation({
    observation_id: randomUUID(),
    metadata: {
      ...EMPTY_METADATA,
      title,
      publication_year: 2026,
      authors: [
        {
          kind: "person",
          display_name: `Ada ${family}`,
          given_name: "Ada",
          family_name: family,
          orcid: null,
          affiliations: [],
        },
      ],
      identifiers: [{ namespace: "doi", value: doi }],
    },
    provenance: {
      provenance_id: randomUUID(),
      source_kind: "metadata-provider",
      source_name: source,
      source_record_id: doi,
      observed_at: "2026-11-25T00:00:00Z",
      input_sha256: "a".repeat(64),
      parameters_sha256: null,
    },
    source_type: null,
    source_type_mapping_version: null,
    version_role: null,
    version_links: [],
    declared_keywords: [],
    reference_texts: [],
    reference_count: null,
    cited_by_count: null,
    asset_hints: [],
  });
}
