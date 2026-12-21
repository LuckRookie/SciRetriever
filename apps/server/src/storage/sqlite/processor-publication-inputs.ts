import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { ProcessorInput } from "@sciretriever/contracts";

type Row = Record<string, unknown>;

function one(
  db: DatabaseSync,
  sql: string,
  ...args: SQLInputValue[]
): Row | null {
  return (db.prepare(sql).get(...args) as Row | undefined) ?? null;
}

function mergeTextLevel(
  state: { draft: boolean; proofread: boolean },
  level: unknown,
) {
  if (level === "draft") state.draft = true;
  else if (level === "proofread") state.proofread = true;
  else if (level === "mixed") {
    state.draft = true;
    state.proofread = true;
  }
}

/**
 * Verify and pin processor publication inputs inside the publishing transaction,
 * returning the derived `input_text_level` (`draft` | `proofread` | `mixed` | `null`).
 */
export function recordProcessorPublicationInputs(
  db: DatabaseSync,
  resultId: string,
  inputs: readonly ProcessorInput[],
  fallbackTextLevel: "draft" | "proofread" | "mixed" | null,
  fail: (code: string) => never,
): "draft" | "proofread" | "mixed" | null {
  const levels = { draft: false, proofread: false };
  for (const input of inputs) {
    if (input.kind === "snapshot")
      db.prepare(
        "INSERT OR IGNORE INTO processor_result_literatures(result_id,literature_id) SELECT ?,literature_id FROM snapshot_members WHERE snapshot_id=?",
      ).run(resultId, input.snapshot_id);
    else
      db.prepare(
        "INSERT OR IGNORE INTO processor_result_literatures(result_id,literature_id) VALUES(?,?)",
      ).run(resultId, input.literature_id);
    if (input.kind === "archive-document") {
      for (const part of input.parts) {
        if (!part.available) continue;
        const d =
          part.structure_annotation_id !== null
            ? one(
                db,
                "SELECT d.representation_sha256,d.schema_version FROM document_versions d JOIN structure_annotations a ON a.document_version_id=d.document_version_id WHERE d.document_version_id=? AND d.literature_id=? AND d.source_asset_id=? AND d.source_sha256=? AND d.schema_version=2 AND a.annotation_id=?",
                part.document_version_id!,
                input.literature_id,
                part.asset_id,
                part.asset_sha256,
                part.structure_annotation_id,
              )
            : one(
                db,
                "SELECT d.representation_sha256,d.schema_version FROM document_versions d WHERE d.document_version_id=? AND d.literature_id=? AND d.source_asset_id=? AND d.source_sha256=? AND d.schema_version=3",
                part.document_version_id!,
                input.literature_id,
                part.asset_id,
                part.asset_sha256,
              );
        if (!d) fail("processor-input-changed");
        mergeTextLevel(
          levels,
          Number(d.schema_version) === 3 ? "draft" : "proofread",
        );
        db.prepare(
          "INSERT OR IGNORE INTO processor_result_documents(result_id,literature_id,asset_id,asset_sha256,document_version_id,representation_sha256) VALUES(?,?,?,?,?,?)",
        ).run(
          resultId,
          input.literature_id,
          part.asset_id,
          part.asset_sha256,
          part.document_version_id!,
          String(d.representation_sha256),
        );
      }
    } else if (input.kind === "snapshot") {
      const snapshot = one(
        db,
        "SELECT content_sha256 FROM snapshots WHERE snapshot_id=?",
        input.snapshot_id,
      );
      if (snapshot?.content_sha256 !== input.content_sha256)
        fail("processor-input-changed");
      for (const source of input.mapped_results) {
        db.prepare(
          "INSERT OR IGNORE INTO processor_result_inputs(result_id,source_result_id,source_sha256) VALUES(?,?,?)",
        ).run(resultId, source.result_id, source.content_sha256);
        const sourceRow = one(
          db,
          "SELECT input_text_level FROM processor_results WHERE result_id=?",
          source.result_id,
        );
        if (sourceRow?.input_text_level)
          mergeTextLevel(levels, sourceRow.input_text_level);
        else
          for (const doc of db
            .prepare(
              "SELECT d.schema_version FROM processor_result_documents pr JOIN document_versions d USING(document_version_id) WHERE pr.result_id=?",
            )
            .all(source.result_id))
            mergeTextLevel(
              levels,
              Number(doc.schema_version) === 3 ? "draft" : "proofread",
            );
      }
    } else if (input.kind === "external") {
      const d = input.document,
        m = input.material;
      if (d) {
        const found = one(
          db,
          "SELECT schema_version FROM document_versions WHERE document_version_id=? AND literature_id=? AND source_asset_id=? AND representation_sha256=?",
          d.document_version_id,
          input.literature_id,
          d.source_material_ref.asset_id,
          d.representation_sha256,
        );
        if (!found) fail("processor-input-changed");
        mergeTextLevel(
          levels,
          Number(found.schema_version) === 3 ? "draft" : "proofread",
        );
        db.prepare(
          "INSERT OR IGNORE INTO processor_result_documents(result_id,literature_id,asset_id,asset_sha256,document_version_id,representation_sha256) VALUES(?,?,?,?,?,?)",
        ).run(
          resultId,
          input.literature_id,
          d.source_material_ref.asset_id,
          d.source_material_ref.asset_sha256,
          d.document_version_id,
          d.representation_sha256,
        );
      } else if (m)
        db.prepare(
          "INSERT OR IGNORE INTO processor_result_materials(result_id,literature_id,asset_id,asset_sha256) VALUES(?,?,?,?)",
        ).run(resultId, input.literature_id, m.asset_id, m.asset_sha256);
    }
  }
  return levels.draft && levels.proofread
    ? "mixed"
    : levels.proofread
      ? "proofread"
      : levels.draft
        ? "draft"
        : fallbackTextLevel;
}
