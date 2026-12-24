import type { MetadataObservation } from "@sciretriever/contracts";
import {
  acceptMetadataObservation,
  sameProviderObservation,
} from "./metadata-rules.js";

/**
 * The same record of a provider with the same content, however it was asked
 * for: a citation search meets it again for each paper that cites it. One that
 * names other versions may link papers that came since, and is never only a
 * repetition.
 */
function repeatedObservation(
  known: readonly MetadataObservation[],
  incoming: MetadataObservation,
): MetadataObservation | undefined {
  const { provenance, version_links, cited_by_count } = incoming,
    { input_sha256, parameters_sha256 } = provenance;
  if (provenance.source_record_id === null || version_links.length)
    return undefined;
  return known.find(
    (item) =>
      item.provenance.source_record_id === provenance.source_record_id &&
      item.cited_by_count === cited_by_count &&
      sameProviderObservation(
        {
          ...item,
          provenance: { ...item.provenance, input_sha256, parameters_sha256 },
        },
        incoming,
      ),
  );
}

/** Matches such a record without keeping it again, when it would change nothing. */
export const acceptOnce: typeof acceptMetadataObservation = (
  incoming,
  options = {},
) => {
  const known = repeatedObservation(
      options.existing_observations ?? [],
      incoming,
    ),
    matched = known && acceptMetadataObservation(known, options);
  return matched?.projection?.changed === false
    ? matched
    : acceptMetadataObservation(incoming, options);
};
