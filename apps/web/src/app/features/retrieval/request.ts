import {
  parseKnowledgeContextRequest,
  type KnowledgeContextRequest,
} from "@sciretriever/contracts";

/** The search form as typed, before 检索 commits it (page specs “全文检索”). */
export interface RetrievalDraft {
  query: string;
  scope: string;
  kinds: string;
  count: string;
  bytes: string;
}
/**
 * What a search sends. “继续查找” asks the committed search for its next
 * page and reads nothing from the form, so a scope changed but not searched
 * is neither read nor sent. A new search is the form's, and only then are
 * the papers of a chosen or filtered scope read (`ids`).
 */
export async function retrievalRequest(
  append: boolean,
  committed: {
    current: KnowledgeContextRequest | null;
    next: string | null;
  },
  draft: RetrievalDraft,
  ids: () => Promise<readonly string[]>,
): Promise<KnowledgeContextRequest> {
  if (append && committed.current && committed.next)
    return parseKnowledgeContextRequest({
      ...committed.current,
      continuation: committed.next,
    });
  return parseKnowledgeContextRequest({
    schema_version: 3,
    query: draft.query,
    scope:
      draft.scope === "library"
        ? { kind: "library" }
        : { kind: "literatures", literature_ids: await ids() },
    kinds:
      draft.kinds === "source"
        ? ["metadata", "document"]
        : draft.kinds === "knowledge"
          ? ["knowledge"]
          : ["metadata", "document", "knowledge"],
    versions: { kind: "default" },
    budget: {
      max_items: Number(draft.count),
      max_bytes: Number(draft.bytes),
      token_limit: null,
    },
    continuation: null,
  });
}
