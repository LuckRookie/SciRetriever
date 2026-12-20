import {
  EMPTY_METADATA,
  type IntakeBatchItem,
  type LiteratureId,
  type LiteratureMetadata,
  type MetadataObservation,
} from "@sciretriever/contracts";
import {
  isExplicitNonDuplicateTitles,
  normalizeAuthorFamily,
} from "./duplicate-scan-rules.js";
import type { LiteratureIdentityService } from "./identity.js";
import { fallbackIdentityKey } from "./identity-rules.js";
import { normalizeRecognitionTitle } from "./import-clues.js";
import { recognitionSimilarity } from "./intake-recognition.js";

export { isExplicitNonDuplicateTitles };

export {
  buildPossibleDuplicateExactTitleQueries,
  buildPossibleDuplicateTitleQuery,
  POSSIBLE_DUPLICATE_EXACT_FTS_SCAN_LIMIT,
  POSSIBLE_DUPLICATE_FTS_CANDIDATE_LIMIT,
  POSSIBLE_DUPLICATE_LAG_LIMIT,
  POSSIBLE_DUPLICATE_MAX_QUERY_TERMS,
  POSSIBLE_DUPLICATE_UNINDEXED_LIMIT,
  type PossibleDuplicateExactTitleQuery,
} from "./possible-duplicate-query.js";

/** A read-only bibliography projection; no document, observation or asset bytes. */
export interface PossibleDuplicatePaper {
  readonly literature_id: LiteratureId;
  readonly title: LiteratureMetadata["title"];
  readonly authors: LiteratureMetadata["authors"];
  readonly publication_year: LiteratureMetadata["publication_year"];
  readonly publication_form: LiteratureMetadata["publication_form"];
}
export type PossibleDuplicate = IntakeBatchItem["possible_duplicates"][number];
export interface PossibleDuplicateCandidateQueryResult {
  readonly revision: number;
  readonly candidates: readonly PossibleDuplicatePaper[];
}
export interface PrefetchedDuplicateCandidates {
  readonly title: string;
  readonly revision: number;
  readonly candidates: readonly PossibleDuplicatePaper[];
}

function firstFamily(metadata: Pick<LiteratureMetadata, "authors">) {
  const author = metadata.authors[0];
  if (!author) return null;
  const name =
    author.family_name ??
    (author.kind === "organization"
      ? author.display_name
      : author.display_name.includes(",")
        ? author.display_name.split(",")[0]!
        : author.display_name.trim().split(/\s+/u).at(-1)!);
  return normalizeAuthorFamily(name);
}

/** Fuzzy candidates never make an identity decision or publish a fact. */
export function findPossibleDuplicates(
  metadata: LiteratureMetadata,
  papers: readonly PossibleDuplicatePaper[],
): readonly PossibleDuplicate[] {
  if (metadata.identifiers.length || !metadata.title) return [];
  const strict = fallbackIdentityKey(metadata);
  if (
    strict &&
    papers.some((paper) => {
      const key = fallbackIdentityKey({
        ...EMPTY_METADATA,
        title: paper.title,
        authors: paper.authors,
        publication_year: paper.publication_year,
        publication_form: paper.publication_form,
      });
      return key && JSON.stringify(key) === JSON.stringify(strict);
    })
  )
    return [];
  const family = firstFamily(metadata);
  const incomingNorm = normalizeRecognitionTitle(metadata.title);
  return papers
    .flatMap((paper): PossibleDuplicate[] => {
      if (!paper.title) return [];
      const otherFamily = firstFamily(paper);
      if (family && otherFamily && family !== otherFamily) return [];
      if (
        metadata.publication_year !== null &&
        paper.publication_year !== null &&
        Math.abs(metadata.publication_year - paper.publication_year) > 1
      )
        return [];
      const candidateNorm = normalizeRecognitionTitle(paper.title);
      if (isExplicitNonDuplicateTitles(incomingNorm, candidateNorm)) return [];
      const similarity = recognitionSimilarity(metadata.title!, paper.title);
      return similarity < 0.9
        ? []
        : [
            {
              literature_id: paper.literature_id,
              title: paper.title,
              first_author: paper.authors[0]?.display_name ?? null,
              publication_year: paper.publication_year,
              similarity,
            },
          ];
    })
    .sort(
      (a, b) =>
        b.similarity - a.similarity ||
        (a.literature_id < b.literature_id
          ? -1
          : a.literature_id > b.literature_id
            ? 1
            : 0),
    )
    .slice(0, 3);
}

type IdentityPreview = Awaited<
  ReturnType<LiteratureIdentityService["preview"]>
>;
export class PossibleDuplicateService {
  constructor(
    private readonly readCandidates: (
      title: string,
    ) => Promise<
      readonly PossibleDuplicatePaper[] | PossibleDuplicateCandidateQueryResult
    >,
    private readonly identity: Pick<LiteratureIdentityService, "preview">,
    private readonly readRevision?: () => Promise<number>,
  ) {}
  /** Prefetch bounded candidates for one title outside the catalog write lock. */
  async prefetch(
    metadata: Pick<LiteratureMetadata, "identifiers" | "title">,
    hasSourceLibrary: boolean,
  ): Promise<PrefetchedDuplicateCandidates | null> {
    const title = metadata.title;
    if (hasSourceLibrary || metadata.identifiers.length || !title) return null;
    const loaded = await this.readCandidates(title);
    if (!("candidates" in loaded)) return null;
    return {
      title,
      revision: loaded.revision,
      candidates: loaded.candidates,
    };
  }
  async find(
    observation: MetadataObservation,
    hasSourceLibrary: boolean,
    options: {
      readonly assessment?: Pick<IdentityPreview, "disposition">;
      readonly prefetched?: PrefetchedDuplicateCandidates | null;
    } = {},
  ): Promise<readonly PossibleDuplicate[]> {
    const title = observation.metadata.title;
    if (hasSourceLibrary || observation.metadata.identifiers.length || !title)
      return [];
    const assessment =
      options.assessment ?? (await this.identity.preview(observation));
    if (assessment.disposition !== "created") return [];
    let candidates: readonly PossibleDuplicatePaper[];
    if (
      options.prefetched &&
      options.prefetched.title === title &&
      this.readRevision &&
      (await this.readRevision()) === options.prefetched.revision
    ) {
      candidates = options.prefetched.candidates;
    } else {
      const loaded = await this.readCandidates(title);
      candidates = "candidates" in loaded ? loaded.candidates : loaded;
    }
    return findPossibleDuplicates(observation.metadata, candidates);
  }
}
