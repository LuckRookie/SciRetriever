import { useQuery } from "@tanstack/react-query";
import { parseDocumentReadResult } from "@sciretriever/contracts";
import { archiveQuery, rows } from "../../data/archive.js";
import { useApi } from "../../data/query.js";
import { record } from "../../data/wire.js";

/**
 * What a manual tag can cite: the segments of the
 * paper's proofread full text and the chosen one's words. An unproofread
 * text is not read for it (2-B11); `noEvidence` says why nothing can be
 * chosen, for beside the controls it disables (design core rule 12).
 */
export function useTagEvidence(id: string, segment: string) {
  const api = useApi();
  const level = useQuery({
    queryKey: ["document", "tag-source", id],
    queryFn: async ({ signal }) => {
      const state = record(
          await archiveQuery(
            api,
            "archive",
            { operation: "status", request: { literature_id: id } },
            signal,
          ),
          "archive",
        ),
        part = rows(state, "parts").find((p) => p.part === "main");
      return part?.document_version_id
        ? {
            document: String(part.document_version_id),
            proofread: part.text_level === "proofread",
          }
        : null;
    },
  });
  const source = level.data?.proofread ? level.data.document : null;
  const docs = useQuery({
    queryKey: ["document", "tag-segments", source],
    enabled: !!source,
    queryFn: async ({ signal }) => {
      const request = {
        document_version_id: source!,
        section_id: null,
        cursor: null,
        limit: 100,
      };
      return parseDocumentReadResult(
        "segments",
        (await api.query("document-segments", request, signal)).result,
        request,
      );
    },
  });
  const excerpt = useQuery({
    queryKey: [
      "document",
      "tag-excerpt",
      docs.data?.document.document_version_id,
      segment,
    ],
    enabled: !!segment && !!docs.data,
    queryFn: async ({ signal }) => {
      const request = {
        document_version_id: docs.data!.document.document_version_id,
        selector: { kind: "segment" as const, segment_id: segment },
        max_bytes: 4096,
        continuation: null,
      };
      return parseDocumentReadResult(
        "slice",
        (await api.query("document-slice", request, signal)).result,
        request,
      );
    },
  });
  const noEvidence = level.isPending
    ? null
    : !level.data
      ? "本文献有全文后，方可选择标签的支持证据。"
      : !level.data.proofread
        ? "全文尚未校对，暂不能作为标签的支持证据；校对完成后可添加标签。"
        : null;
  return {
    error: level.error ?? docs.error,
    /** The proofread text the chosen segment is cited from. */
    document: docs.data?.document.document_version_id ?? null,
    segments: (docs.data?.segments ?? []).map((s, index) => ({
      value: s.segment_id,
      label: `片段 ${index + 1}${s.page ? ` · 第 ${s.page} 页` : ""}`,
    })),
    excerpt: excerpt.data
      ? { text: excerpt.data.text, truncated: excerpt.data.truncated }
      : null,
    excerptError: excerpt.error,
    noEvidence,
  };
}
