import {
  canonicalJsonBytes,
  parseMetadataObservation,
  sha256,
  type MetadataFieldState,
  type MetadataObservation,
} from "@sciretriever/contracts";
import { randomUUID } from "node:crypto";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import {
  fallbackIdentityKey,
  fallbackIdentitySha256,
} from "./identity-rules.js";

/**
 * Gives a paper without an abstract the one a source has, with where it came
 * from. No other field is looked at again: sources differ, and hundreds of
 * thousands of titles and author lists would change for nothing. False when
 * the paper has one by now, a person left it empty, or the source's record
 * belongs to another paper here. Papers sharing the number asked by all get
 * the abstract, each from the record under its other name.
 */
export async function addAbstract(
  database: SqliteWorker,
  literatureId: string,
  value: MetadataObservation,
  shared?: { readonly by: readonly string[]; readonly name: string },
): Promise<boolean> {
  const observation = shared
      ? parseMetadataObservation({
          ...value,
          observation_id: randomUUID(),
          provenance: {
            ...value.provenance,
            provenance_id: randomUUID(),
            source_record_id: shared.name,
          },
        })
      : value,
    { abstract } = observation.metadata,
    { provenance } = observation,
    record = value.provenance,
    context = await database.readIdentity({
      observation_id: observation.observation_id,
      provider_record_key: {
        source_name: record.source_name,
        source_record_id: record.source_record_id!,
      },
      stable_identifier_keys: [],
      fallback_identity_sha256: null,
      user_observation_semantic_sha256: null,
      version_link_keys: [],
      target_literature_id: literatureId,
    }),
    fact = context.facts.find(
      ({ literature }) => literature.literature_id === literatureId,
    ),
    others = context.observations.some(
      ({ literature_id, observation: { provenance: known } }) =>
        literature_id !== literatureId &&
        !shared?.by.includes(literature_id) &&
        known.source_name === record.source_name &&
        known.source_record_id === record.source_record_id,
    );
  if (!fact || !abstract || fact.withdrawn || others) return false;
  const { literature, field_states: states } = fact,
    state = states.find(({ field }) => field === "abstract");
  if (literature.metadata.abstract !== null || state?.locked) return false;
  const metadata = { ...literature.metadata, abstract },
    key = fallbackIdentityKey(metadata),
    filled: MetadataFieldState = {
      field: "abstract",
      value: abstract,
      evidence: {
        source: "authority",
        observation_id: observation.observation_id,
        provenance,
      },
      locked: false,
      conflict: false,
      conflicts: [],
    };
  return database.publishIdentityObservation({
    literatures: [
      {
        literature: { ...literature, metadata },
        metadata_revision: fact.metadata_revision + 1,
        metadata_sha256: await sha256(canonicalJsonBytes(metadata)),
        fallback_identity_sha256: key && (await fallbackIdentitySha256(key)),
        field_states: [
          ...states.filter(({ field }) => field !== "abstract"),
          filled,
        ],
      },
    ],
    meta_literatures: [],
    observation: {
      literature_id: literature.literature_id,
      observation,
      user_semantic_sha256: null,
    },
    expected_literatures: [
      {
        literature_id: literature.literature_id,
        meta_literature_id: literature.meta_literature_id,
        metadata_revision: fact.metadata_revision,
        metadata_sha256: fact.metadata_sha256,
      },
    ],
    expected_meta_literatures: [],
    retired_meta_literature_ids: [],
    clear_automatic_pdf_exhaustion_for: [],
  });
}
