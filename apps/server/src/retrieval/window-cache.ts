import type {
  MaterialContextBundle,
  MaterialContextRequest,
} from "@sciretriever/contracts";
import type { RetrievalStorageClient } from "../storage/sqlite/retrieval-client.js";
import type { RetrievalHit } from "../storage/sqlite/retrieval-engine.js";
import { RetrievalStorageError } from "./model.js";

interface RetrievalSearchWindowCache {
  key: string;
  result?: {
    readonly hits: readonly RetrievalHit[];
    readonly candidateLimit: boolean;
    readonly relevanceLimited: boolean;
  };
  coverageKey: string;
  coverage?: MaterialContextBundle["gaps"];
}

export async function loadWindowedCoverage(
  storage: RetrievalStorageClient,
  request: MaterialContextRequest,
  initial: {
    readonly state_token: string | null;
    readonly source_revision: number;
    readonly generation: {
      readonly generation_id: string;
      readonly source_revision: number;
    };
  },
  onIntegrityError: () => never,
  window?: RetrievalSearchWindowCache,
): Promise<MaterialContextBundle["gaps"]> {
  const scope =
    request.scope.kind === "library" ? [] : request.scope.literature_ids;
  const collectedOnly =
    request.scope.kind === "library" &&
    request.scope.collection_scope === "collected";
  const explicitDocuments =
    request.versions.kind === "default" ? null : request.versions.documents;
  const includeDocumentGaps = request.kinds.includes("document");
  const compute = async (): Promise<MaterialContextBundle["gaps"]> => {
    try {
      return await storage.documentCoverage(
        scope,
        explicitDocuments,
        includeDocumentGaps,
        collectedOnly,
      );
    } catch (error) {
      if (
        !(error instanceof RetrievalStorageError) ||
        error.code !== "index-stale"
      )
        throw error;
      if (initial.source_revision === initial.generation.source_revision)
        onIntegrityError();
      return [{ code: "index-stale", literature_id: null }];
    }
  };
  if (!window) return compute();
  const key = JSON.stringify([
    initial.state_token,
    initial.source_revision,
    initial.generation.generation_id,
    scope,
    collectedOnly,
    explicitDocuments,
    includeDocumentGaps,
  ]);
  if (window.coverageKey !== key || window.coverage === undefined) {
    window.coverage = await compute();
    window.coverageKey = key;
  }
  return window.coverage;
}

export async function loadWindowedHits(
  storage: RetrievalStorageClient,
  request: MaterialContextRequest,
  ftsQuery: string,
  terms: readonly string[],
  initial: {
    readonly state_token: string | null;
    readonly source_revision: number;
    readonly generation: { readonly generation_id: string };
  },
  window?: RetrievalSearchWindowCache,
) {
  if (!terms.length)
    return {
      hits: [] as readonly RetrievalHit[],
      candidateLimit: false,
      relevanceLimited: false,
    };
  const scope =
    request.scope.kind === "library" ? [] : request.scope.literature_ids;
  const collectedOnly =
    request.scope.kind === "library" &&
    request.scope.collection_scope === "collected";
  const versions =
    request.versions.kind === "default"
      ? null
      : request.versions.documents.map((d) => d.document_version_id);
  const rank = () =>
    storage.search(
      ftsQuery,
      terms,
      initial.generation.generation_id,
      scope,
      request.kinds,
      versions,
      4097,
      null,
      collectedOnly,
    );
  if (!window) return rank();
  const key = JSON.stringify([
    initial.state_token,
    initial.source_revision,
    scope,
    collectedOnly,
    request.kinds,
    versions,
    terms,
  ]);
  if (window.key !== key || !window.result) {
    window.result = await rank();
    window.key = key;
  }
  return window.result;
}
