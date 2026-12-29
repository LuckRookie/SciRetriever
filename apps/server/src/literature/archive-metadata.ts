import {
  annotationRecord,
  parseLiteratureId,
  parseAssetId,
  type LiteratureMetadata,
} from "@sciretriever/contracts";
import { SqliteDocumentStorage } from "../document/storage.js";
import { SqliteAnnotationStorage } from "../storage/structure-annotations.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import {
  LiteratureMetadataService,
  missingArchiveMetadata,
  missingArchiveMetadataFields,
} from "./metadata-service.js";
import { adjudicateMetadataFields } from "./metadata-fields.js";
import {
  isUnrecognizedPlaceholder,
  metadataObservationCandidates,
} from "./metadata-rules.js";
import {
  diagnoseMetadataProposalErrors,
  diagnoseMissingRequiredMetadataFields,
  validateMetadataProposals,
  type MetadataFragment,
} from "./metadata-proposals.js";
import type { dshMetadataProposer } from "./metadata-agent.js";

type Resolved = ReturnType<typeof adjudicateMetadataFields>;
/** What the step came to: what is still missing, how many fields read otherwise now. */
function outcome(
  current: {
    literature: { metadata: LiteratureMetadata };
    metadata_revision: number;
  },
  { metadata: after }: Resolved,
) {
  const missing = missingArchiveMetadata(after),
    before = current.literature.metadata;
  return {
    status: missing.length ? ("failed" as const) : ("completed" as const),
    metadata_revision: current.metadata_revision + 1,
    changed_fields: (Object.keys(after) as (keyof LiteratureMetadata)[]).filter(
      (field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]),
    ).length,
    missing,
  };
}

/** Internal archive step. It reads only the corrected main document and never starts parsing. */
export class ArchiveMetadataService {
  constructor(
    private readonly database: SqliteWorker,
    private readonly metadata: LiteratureMetadataService,
    private readonly documents: SqliteDocumentStorage,
    private readonly annotations: SqliteAnnotationStorage,
    private readonly proposer: ReturnType<typeof dshMetadataProposer>,
    private readonly archiveText?: import("../storage/archive-text.js").SqliteArchiveTextStorage,
  ) {}
  async build(value: unknown, signal?: AbortSignal) {
    const r = annotationRecord(value, [
      "literature_id",
      "document_version_id",
      "annotation_id",
      "expected_revision",
    ]);
    const literatureId = parseLiteratureId(r.literature_id),
      document = parseAssetId(r.document_version_id);
    if (
      typeof r.annotation_id !== "string" ||
      !r.annotation_id.match(/^[a-f0-9]{64}$/u)
    )
      throw new Error("metadata-annotation-invalid");
    const current = await this.metadata.read(literatureId, signal);
    if (r.expected_revision !== current.metadata_revision)
      throw new Error("metadata-revision-stale");
    const snapshot = await this.database.documentVersion(document);
    if (
      !snapshot ||
      snapshot.version.schema_version !== 2 ||
      snapshot.version.source_material_ref.literature_id !== literatureId ||
      !snapshot.is_default ||
      snapshot.default_revision === null
    )
      throw new Error("metadata-default-proofread-required");
    const primary = (await this.database.currentFacts(literatureId))
      ?.primary_asset;
    if (primary?.asset_id !== snapshot.version.source_material_ref.asset_id)
      throw new Error("metadata-main-part-required");
    const annotation = await this.annotations.byId(r.annotation_id, signal);
    if (
      !annotation ||
      annotation.document_version_id !== document ||
      annotation.part !== "main"
    )
      throw new Error("metadata-annotation-invalid");
    if (!this.proposer) throw new Error("metadata-model-unavailable");
    const proposer = this.proposer;
    const adjudicate = (
      candidates: ReturnType<typeof validateMetadataProposals>["candidates"],
    ) => {
      const hasProofreadTitle = candidates.some(
        (candidate) => candidate.field === "title",
      );
      const observations = hasProofreadTitle
        ? current.observations.filter(
            (observation) => !isUnrecognizedPlaceholder(observation),
          )
        : current.observations;
      const existingCandidates = observations.length
        ? metadataObservationCandidates(observations)
        : [];
      return adjudicateMetadataFields({
        current: current.literature.metadata,
        states: current.field_states,
        candidates: [...existingCandidates, ...candidates],
      });
    };
    const result = await this.documents.withVerifiedDocument(
      document,
      async (version, markdown, structure) => {
        if (version.schema_version !== 2 || structure.schema_version !== 2)
          throw new Error("metadata-proofread-required");
        const roles = new Map(
          annotation.segment_roles.map((s) => [s.segment_id, s.role]),
        );
        const long =
          "long_document" in structure ? structure.long_document : null;
        const includesPage = (page: number) =>
          !long || page < 20 || page >= long.pages - 5;
        // Ordinary papers use the whole paper; long documents use the first 20 and last 5 pages.
        const fragments: MetadataFragment[] = structure.segments
          .filter((s) => includesPage(s.page))
          .filter((s) =>
            annotation.schema_version === 2
              ? true
              : s.page === 0 ||
                ["front-matter", "abstract", "keywords"].includes(
                  roles.get(s.segment_id) ?? "",
                ),
          )
          .map((s) => ({
            ...(annotation.schema_version === 2
              ? {
                  evidence: {
                    kind: "document-segment" as const,
                    document_version_id: document,
                    segment_ids: [s.segment_id],
                  },
                }
              : {}),
            fragment_id: s.segment_id,
            page: s.page + 1,
            role: roles.get(s.segment_id) ?? "body",
            text: new TextDecoder("utf8", { fatal: true }).decode(
              markdown.subarray(s.start_utf8, s.end_utf8),
            ),
          }));
        if (annotation.schema_version === 2) {
          const output = await this.archiveText?.load(
            version.proofread_id,
            signal,
          );
          if (
            !output ||
            output.version.arrangement_id !== annotation.arrangement_id
          )
            throw new Error("metadata-arrangement-required");
          for (const row of output.bundle.leaves) {
            if (
              row.destination.kind !== "dropped" ||
              !includesPage(row.leaf.page_index)
            )
              continue;
            fragments.push({
              fragment_id: row.leaf.leaf_id,
              page: row.leaf.page_index + 1,
              role: `dropped:${row.destination.reason}`,
              text: row.leaf.original_text,
              evidence: {
                kind: "arrangement-leaf",
                proofread_id: output.version.proofread_id,
                arrangement_id: annotation.arrangement_id,
                raw_parse_id: output.version.draft_input.raw_parse_id,
                leaf_id: row.leaf.leaf_id,
                source: row.leaf.source,
                drop_reason: row.destination.reason,
              },
            });
          }
        }
        // Evidence carries the real IDs; the model cites short ones it cannot mistype.
        const cited =
          annotation.schema_version === 2
            ? fragments.map((f, i) => ({ ...f, fragment_id: `f${i + 1}` }))
            : fragments;
        if (!cited.length) throw new Error("metadata-fragments-missing");
        if (
          cited.length > 4096 ||
          Buffer.byteLength(JSON.stringify(cited), "utf8") > 1024 * 1024
        )
          throw new Error("metadata-input-limit");
        let validated: ReturnType<typeof validateMetadataProposals> | undefined;
        let missingOnlyFallback:
          | ReturnType<typeof validateMetadataProposals>
          | undefined;
        const response = await proposer.propose(cited, signal, {
          ...(long ? { long_document: true } : {}),
          validate: (value) => {
            let checked: ReturnType<typeof validateMetadataProposals>;
            try {
              checked = validateMetadataProposals(value, document, cited);
            } catch (error) {
              missingOnlyFallback = undefined;
              const err =
                error instanceof Error
                  ? error
                  : new Error("metadata-proposal-invalid", { cause: error });
              return {
                ok: false as const,
                error: err,
                issues: diagnoseMetadataProposalErrors(value, cited, err),
              };
            }
            const missingFields = missingArchiveMetadataFields(
              adjudicate(checked.candidates).metadata,
            );
            if (missingFields.length > 0) {
              missingOnlyFallback = checked;
              return {
                ok: false as const,
                acceptOnFinal: true,
                error: new Error(`metadata-missing:${missingFields[0]!}`),
                issues: diagnoseMissingRequiredMetadataFields(missingFields),
              };
            }
            validated = checked;
            missingOnlyFallback = undefined;
            return { ok: true as const };
          },
        });
        try {
          return {
            ...(validated ??
              missingOnlyFallback ??
              validateMetadataProposals(response.value, document, cited)),
            usage: response.usage,
            model: response.model,
          };
        } catch (error) {
          // Rejected metadata still spent an actual model call.
          throw Object.assign(
            error instanceof Error
              ? error
              : new Error("metadata-proposal-invalid", { cause: error }),
            {
              output: { usage: response.usage, model: response.model },
            },
          );
        }
      },
      signal,
    );
    let resolved: Resolved;
    try {
      resolved = adjudicate(result.candidates);
      await this.metadata.publish(current, resolved, null, signal, {
        literature_id: literatureId,
        document_version_id: document,
        default_revision: snapshot.default_revision,
        annotation_id: annotation.annotation_id,
      });
    } catch (error) {
      if (error && typeof error === "object") {
        const existing =
          "output" in error && error.output && typeof error.output === "object"
            ? (error.output as Record<string, unknown>)
            : {};
        Object.assign(error, {
          output: {
            ...existing,
            usage: result.usage,
            model: result.model,
          },
        });
      }
      throw error;
    }
    return {
      ...outcome(current, resolved),
      discarded: result.discarded,
      usage: result.usage,
      model: result.model,
    };
  }
}
