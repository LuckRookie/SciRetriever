import { useQuery } from "@tanstack/react-query";
import {
  parseDocumentReadResult,
  type TagEvidence,
} from "@sciretriever/contracts";
import { useApi } from "../../data/query.js";

/** At most this many cited passages are read for one tag. */
const READ = 4;

/**
 * The passages a model tag cites, in their own words, read when they are
 * asked for (ADR 0086 §3: the model's tags keep their evidence; a person's
 * need none). Each is a stored locator into the proofread full text.
 */
export function useTagEvidence(
  evidence: readonly TagEvidence[],
  enabled: boolean,
) {
  const api = useApi();
  const cited = evidence
    .flatMap((e) =>
      e.segment_ids.map((segment) => [e.document_version_id, segment]),
    )
    .slice(0, READ);
  const total = evidence.reduce((n, e) => n + e.segment_ids.length, 0);
  const read = useQuery({
    queryKey: ["document", "tag-evidence", cited],
    enabled: enabled && cited.length > 0,
    queryFn: ({ signal }) =>
      Promise.all(
        cited.map(async ([document, segment]) => {
          const request = {
            document_version_id: document!,
            selector: { kind: "segment" as const, segment_id: segment! },
            max_bytes: 4096,
            continuation: null,
          };
          const slice = parseDocumentReadResult(
            "slice",
            (await api.query("document-slice", request, signal)).result,
            request,
          );
          return `${slice.text}${slice.truncated ? "…" : ""}`;
        }),
      ),
  });
  return {
    passages: read.data ?? null,
    /** Cited passages beyond those read. */
    more: total - cited.length,
    pending: read.isFetching,
    error: read.error,
  };
}
