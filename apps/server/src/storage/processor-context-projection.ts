import {
  archiveContentVersion,
  draftArchiveContentVersion,
  type ArchiveInputPart,
  type DocumentMaterialRef,
  type DocumentReadingRef,
  type EvidenceRef,
  type GeneratedKnowledgeContextItem,
  type KnowledgeContextResultCoverage,
  type KnowledgeContextResultField,
  type KnowledgeContextResultTextLevel,
  type ProcessorJson,
  type ProcessorObject,
  type ProcessorOutcomeCounts,
  type ProcessorRecord,
  type ProcessorResult,
} from "@sciretriever/contracts";
import {
  ProcessorError,
  processorError,
  type StoredProcessorResult,
} from "../analysis/processor.js";
import {
  DocumentReadError,
  type DocumentReadService,
} from "../document/read.js";
import { VerifiedReaderError } from "./files/reader.js";

/** Shared projection metadata carried by stored processor results across read, export, and context search. */
export interface StoredProcessorProjection {
  readonly outcomes?: ProcessorOutcomeCounts | null;
  readonly freshness?: {
    readonly state: "current" | "stale";
    readonly reasons: readonly unknown[];
    readonly reasons_truncated: boolean;
  };
  readonly text_level?: KnowledgeContextResultTextLevel;
  readonly input_text_level?: KnowledgeContextResultTextLevel;
  readonly result_coverage?: KnowledgeContextResultCoverage;
}

/** Parse a persisted `input_text_level` column value (`draft` | `proofread` | `mixed`). */
export function persistedProcessorTextLevel(
  value: unknown,
): KnowledgeContextResultTextLevel {
  return value === "draft" || value === "proofread" || value === "mixed"
    ? value
    : null;
}

export function resolveProcessorTextLevel(
  persisted: unknown,
  textLevels: readonly KnowledgeContextResultTextLevel[],
): KnowledgeContextResultTextLevel {
  return (
    persistedProcessorTextLevel(persisted) ??
    deriveProcessorTextLevel(textLevels)
  );
}

/** Verify one archive-document part binding for either proofread (v2) or draft (v3). */
export async function verifyArchiveDocumentPartBinding(
  literatureId: string,
  part: ArchiveInputPart,
  document: DocumentReadingRef,
  textLevel: "draft" | "proofread",
): Promise<boolean> {
  const expected =
    part.structure_annotation_id !== null
      ? await archiveContentVersion(
          part.document_version_id!,
          part.structure_annotation_id,
        )
      : await draftArchiveContentVersion(part.document_version_id!);
  return (
    document.source_material_ref.literature_id === literatureId &&
    document.source_material_ref.asset_id === part.asset_id &&
    document.source_material_ref.asset_sha256 === part.asset_sha256 &&
    (part.structure_annotation_id !== null || textLevel === "draft") &&
    expected === part.content_version
  );
}

/** Combine source document text levels across direct and upstream snapshot inputs. */
export function deriveProcessorTextLevel(
  levels: Iterable<KnowledgeContextResultTextLevel | undefined>,
): KnowledgeContextResultTextLevel {
  let sawDraft = false;
  let sawProofread = false;
  for (const level of levels) {
    if (level === "draft") sawDraft = true;
    else if (level === "proofread") sawProofread = true;
    else if (level === "mixed") {
      sawDraft = true;
      sawProofread = true;
    }
    if (sawDraft && sawProofread) return "mixed";
  }
  if (sawProofread) return "proofread";
  if (sawDraft) return "draft";
  return null;
}

/** Derive compact completeness and scope summary from a verified processor result. */
export function deriveProcessorResultCoverage(
  result: ProcessorResult,
): KnowledgeContextResultCoverage {
  const total = result.coverage.length;
  const covered = result.coverage.filter(
    (entry) => entry.status !== "none",
  ).length;
  const allComplete =
    total > 0 && result.coverage.every((entry) => entry.status === "complete");
  const status: KnowledgeContextResultCoverage["status"] = allComplete
    ? "complete"
    : covered === 0
      ? "none"
      : "partial";
  const scope: KnowledgeContextResultCoverage["scope"] =
    result.invocation.inputs.some((input) => input.kind === "snapshot")
      ? "snapshot"
      : "literature";
  return {
    status,
    scope,
    covered_inputs: covered,
    total_inputs: total,
  };
}

/** Summarize stored processor freshness into bounded contract fields. */
export function deriveFreshnessSummary(
  freshness: StoredProcessorResult["freshness"] | undefined,
): {
  readonly freshness: "current" | "stale";
  readonly freshness_reasons: readonly string[];
} {
  if (!freshness || freshness.state === "current") {
    return { freshness: "current", freshness_reasons: [] };
  }
  const reasons = new Set<string>();
  for (const reason of freshness.reasons) {
    if (
      reason &&
      typeof reason === "object" &&
      "kind" in reason &&
      typeof reason.kind === "string" &&
      reason.kind.trim().length > 0
    ) {
      reasons.add(reason.kind.trim());
      if (reasons.size >= 16) break;
    }
  }
  if (reasons.size === 0) reasons.add("source-changed");
  return {
    freshness: "stale",
    freshness_reasons: [...reasons].sort(),
  };
}

function schemaLabel(
  schema: ProcessorObject | null,
  key: string,
): string | null {
  if (!schema) return null;
  const props = schema.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return null;
  const entry = (props as Record<string, unknown>)[key];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const title = (entry as Record<string, unknown>).title;
  return typeof title === "string" && title.trim().length > 0
    ? title.trim()
    : null;
}

function formatNumericObject(
  value: Record<string, ProcessorJson>,
): string | null {
  const keys = Object.keys(value);
  if (
    keys.length !== 3 ||
    !("value" in value) ||
    !("raw" in value) ||
    !("unit" in value)
  )
    return null;
  const { value: num, raw, unit } = value;
  if (
    typeof num !== "number" ||
    !Number.isFinite(num) ||
    typeof raw !== "string" ||
    (unit !== null && typeof unit !== "string")
  )
    return null;
  const base = raw.trim() || String(num);
  const unitText = unit?.trim() ?? "";
  if (!unitText) return base;
  return base.toLowerCase().endsWith(unitText.toLowerCase())
    ? base
    : `${base} ${unitText}`;
}

function formatReadableValue(
  value: ProcessorJson,
  missingReason: string | null,
  depth = 0,
): string {
  if (value === null) {
    return missingReason ? `缺（${missingReason}）` : "缺";
  }
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "无";
    return value
      .map((item) => formatReadableValue(item, null, depth + 1))
      .join("；");
  }
  const numeric = formatNumericObject(value);
  if (numeric !== null) return numeric;
  if (depth >= 4) return "…";
  const entries = Object.entries(value);
  if (entries.length === 0) return "无";
  return entries
    .map(([k, v]) => `${k}: ${formatReadableValue(v, null, depth + 1)}`)
    .join("；");
}

/**
 * Extract structured fields and human-readable display text from a processor record payload.
 * Never falls back to raw `JSON.stringify` of objects or exposes internal record IDs (`r0`).
 */
export function extractStructuredFields(
  value: unknown,
  schema: ProcessorObject | null = null,
  missing?: Readonly<Record<string, string>>,
): {
  readonly fields: readonly KnowledgeContextResultField[];
  readonly text: string;
} {
  if (value === null || value === undefined) {
    return { fields: [], text: "" };
  }
  if (typeof value === "string") {
    return { fields: [], text: value };
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return { fields: [], text: String(value) };
  }
  if (Array.isArray(value)) {
    return {
      fields: [],
      text: formatReadableValue(value as ProcessorJson, null),
    };
  }
  if (typeof value !== "object") {
    return { fields: [], text: "" };
  }
  const obj = value as Record<string, ProcessorJson>;
  const keys = Object.keys(obj);
  if (
    keys.length === 1 &&
    keys[0] === "text" &&
    typeof obj.text === "string" &&
    (!missing || Object.keys(missing).length === 0)
  ) {
    return { fields: [], text: obj.text };
  }
  const fields: KnowledgeContextResultField[] = keys.map((key) => {
    const pointer = `/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`;
    const rawMissing = missing?.[key] ?? missing?.[pointer];
    return {
      key,
      label: schemaLabel(schema, key),
      value: obj[key] ?? null,
      missing_reason:
        typeof rawMissing === "string" && rawMissing.trim().length > 0
          ? rawMissing.trim()
          : null,
    };
  });
  const lines = fields.map((field) => {
    const heading = field.label ?? field.key;
    return `${heading}: ${formatReadableValue(field.value, field.missing_reason)}`;
  });
  return { fields, text: lines.join("\n") };
}

/** Format a whole-result hit (when `record_id` is empty) without raw JSON serialization. */
function formatEmptyRecordHitText(result: ProcessorResult): string {
  if (result.content.kind === "report") return result.content.text;
  const spec = result.invocation.spec;
  const prompt =
    typeof spec.question === "string" && spec.question.trim()
      ? spec.question.trim()
      : typeof spec.purpose === "string" && spec.purpose.trim()
        ? spec.purpose.trim()
        : null;
  return prompt
    ? `${result.invocation.processor.id}：${prompt}`
    : result.invocation.processor.id;
}

/** Shared projection builder for `GeneratedKnowledgeContextItem` used by retrieval, export, and MCP. */
export function buildGeneratedContextItem(input: {
  readonly stored: StoredProcessorResult;
  readonly recordId: string;
  readonly record: ProcessorRecord | null;
  readonly resolvedValue: unknown;
  readonly evidence: readonly EvidenceRef[];
}): GeneratedKnowledgeContextItem {
  const { stored, recordId, record, resolvedValue, evidence } = input;
  const schema =
    stored.result.content.kind === "records"
      ? stored.result.content.schema
      : null;
  const formatted = recordId
    ? extractStructuredFields(resolvedValue, schema, record?.missing)
    : { fields: [], text: formatEmptyRecordHitText(stored.result) };
  const freshness = deriveFreshnessSummary(stored.freshness);
  return {
    kind: "generated-result",
    reference: {
      kind: "result",
      ...stored.ref,
      record_id: recordId || null,
    },
    processor_id: stored.result.invocation.processor.id,
    source_literature_ids: stored.result.literature_ids,
    freshness: freshness.freshness,
    freshness_reasons: freshness.freshness_reasons,
    text_level: stored.text_level ?? null,
    result_coverage:
      stored.result_coverage ?? deriveProcessorResultCoverage(stored.result),
    fields: formatted.fields,
    text: formatted.text,
    evidence: evidence.slice(0, 32),
    rank: 0,
    score: 0,
    gap: evidence.length > 32 ? "evidence-limit" : null,
  };
}

/**
 * Distinguish missing source/result artifacts from corrupted/tampered artifacts.
 * Returns `null` when the error must propagate (e.g. cancellation or budget errors).
 */
export function classifyContextResultError(
  error: unknown,
): "result-source-missing" | "result-source-corrupt" | null {
  if (error instanceof VerifiedReaderError) {
    return error.reason === "missing"
      ? "result-source-missing"
      : "result-source-corrupt";
  }
  if (error instanceof DocumentReadError) {
    if (error.code === "document-missing" || error.code === "material-missing")
      return "result-source-missing";
    if (error.code === "document-integrity") return "result-source-corrupt";
    return null;
  }
  if (error instanceof ProcessorError) {
    if (
      error.code === "processor-record-missing" ||
      error.code === "processor-result-missing"
    )
      return "result-source-missing";
    if (
      /integrity|input-changed|invalid-evidence|index-corrupt/u.test(error.code)
    )
      return "result-source-corrupt";
  }
  return null;
}

/** Verify stored dependency pins against verified inputs during `SqliteProcessorStorage.read`. */
export async function verifyProcessorResultPins(
  pins: {
    readonly materials: readonly Record<string, unknown>[];
    readonly documents: readonly Record<string, unknown>[];
    readonly results: readonly Record<string, unknown>[];
  },
  expectedDocuments: ReadonlyMap<string, DocumentReadingRef>,
  expectedMaterials: ReadonlyMap<string, DocumentMaterialRef>,
  expectedResults: ReadonlyMap<string, string>,
  documents: DocumentReadService,
  signal?: AbortSignal,
): Promise<void> {
  if (
    pins.documents.length !== expectedDocuments.size ||
    pins.results.length !== expectedResults.size ||
    pins.materials.length !== expectedMaterials.size
  )
    processorError("processor-dependency-integrity");
  for (const pin of pins.materials) {
    const material = expectedMaterials.get(String(pin.asset_id));
    if (
      !material ||
      material.asset_sha256 !== pin.asset_sha256 ||
      material.literature_id !== pin.literature_id
    )
      processorError("processor-dependency-integrity");
    await documents.resolveEvidence(
      {
        schema_version: 1,
        target_kind: "material",
        locator_scheme: "material-file-v1",
        material,
        locator: { kind: "file" },
        content_sha256: material.asset_sha256,
      },
      signal,
    );
  }
  for (const pin of pins.documents) {
    const d = expectedDocuments.get(String(pin.document_version_id));
    const m = d?.source_material_ref;
    if (
      !d ||
      !m ||
      pin.representation_sha256 !== d.representation_sha256 ||
      pin.literature_id !== m.literature_id ||
      pin.asset_id !== m.asset_id ||
      pin.asset_sha256 !== m.asset_sha256
    )
      processorError("processor-dependency-integrity");
  }
  for (const pin of pins.results)
    if (expectedResults.get(String(pin.source_result_id)) !== pin.source_sha256)
      processorError("processor-dependency-integrity");
}

/** Build the structured verification receipt and settle upgrade reconciliation (`__reconcile__` / `__verify__`). */
export async function verifyAndReconcileProcessorProjections(
  verify: () => Promise<{ stale: number; collections: number }>,
  settleReconcile: (counts: {
    stale: number;
    collections: number;
  }) => Promise<boolean>,
) {
  const check = await verify();
  const verified = check.stale === 0 && check.collections === 0;
  const reconcile_cleared = await settleReconcile(check);
  return {
    schema_version: 1 as const,
    status: verified ? ("verified" as const) : ("stale" as const),
    stale_results: check.stale,
    stale_collections: check.collections,
    reconcile_cleared,
  };
}
