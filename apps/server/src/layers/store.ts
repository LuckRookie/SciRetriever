import { createHash } from "node:crypto";
import {
  LAYERS_FILE_SCHEMA_VERSION,
  archiveContentVersion,
  canonicalJsonBytes,
  documentLayersFileVersion,
  parseArtifactRef,
  parseDocumentLayersFile,
  type DocumentLayersFile,
  type DocumentLayersState,
  type DocumentLayersSummary,
  type DocumentRef,
  type DocumentTranslationFile,
  type LayersNotApplicableReason,
  type TranslationLanguage,
} from "@sciretriever/contracts";
import { artifactReference } from "../storage/artifact-layout.js";
import type { FileStore } from "../storage/files/store.js";
import type { DocumentLayersRow } from "../storage/sqlite/document-layers-engine.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";

const decoder = new TextDecoder("utf-8", { fatal: true });
const sha = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

/** Catalog registration and immutable files of reading layers. */
export class DocumentLayersStore {
  constructor(
    private readonly database: SqliteWorker,
    private readonly files: FileStore,
  ) {}
  row(
    key: {
      readonly literature_id: string;
      readonly asset_id: string;
      readonly document_version_id: string;
      readonly content_version: string;
    },
    signal?: AbortSignal,
  ) {
    return this.database.archive<DocumentLayersRow | null>(
      "layers",
      key,
      signal,
    );
  }
  async latest(literature_id: string, signal?: AbortSignal) {
    try {
      return await this.database.archive<DocumentLayersRow | null>(
        "layers-latest",
        { literature_id },
        signal,
      );
    } catch {
      // A withdrawn literature has no layers to offer.
      return null;
    }
  }
  /** File versions by sha256: a stored file never changes. */
  private readonly versions = new Map<string, number | null>();
  /**
   * Whether a complete row's file has the current layout. A file written by
   * an earlier version reads as stale (spec 10.2.1, 10.6); it is not migrated.
   */
  async current(row: DocumentLayersRow, signal?: AbortSignal) {
    if (row.status !== "complete" || !row.sha256) return true;
    let version = this.versions.get(row.sha256);
    if (version === undefined) {
      try {
        version = documentLayersFileVersion(
          JSON.parse(decoder.decode(await this.bytes(row, signal))),
        );
      } catch (error) {
        signal?.throwIfAborted();
        throw error;
      }
      if (this.versions.size >= 4096) this.versions.clear();
      this.versions.set(row.sha256, version);
    }
    return version === LAYERS_FILE_SCHEMA_VERSION;
  }
  private async bytes(row: DocumentLayersRow, signal?: AbortSignal) {
    if (row.status !== "complete" || !row.artifact_reference || !row.sha256)
      throw new Error("layers-integrity");
    const ref = parseArtifactRef({
      sha256: row.sha256,
      byte_size: row.byte_size,
      media_type: row.media_type,
    });
    const bytes = await this.files.withVerified(
      row.artifact_reference,
      ref,
      async (chunks) => {
        const all: Uint8Array[] = [];
        for await (const b of chunks) {
          signal?.throwIfAborted();
          all.push(b);
        }
        return Buffer.concat(all);
      },
      { maxBytes: row.byte_size!, ...(signal ? { signal } : {}) },
    );
    return bytes;
  }
  async load(
    row: DocumentLayersRow,
    signal?: AbortSignal,
  ): Promise<DocumentLayersFile> {
    const bytes = await this.bytes(row, signal);
    const file = parseDocumentLayersFile(JSON.parse(decoder.decode(bytes)));
    if (
      file.literature_id !== row.literature_id ||
      file.asset_id !== row.asset_id ||
      file.content_version !== row.content_version ||
      file.document_version_id !== row.document_version_id ||
      file.points.length !== row.point_count ||
      (file.translation?.target_language ?? null) !== row.target_language ||
      (file.translation?.translation_sha256 ?? null) !== row.translation_sha256
    )
      throw new Error("layers-integrity");
    return file;
  }
  /**
   * The identity of a content version's current original-language layers:
   * the sha256 of the file without its translation part, so writing that
   * part leaves it unchanged. null without complete layers of the current
   * file version (none, not applicable, failed, stale or unreadable).
   */
  async originalSha256(
    key: {
      readonly literature_id: string;
      readonly asset_id: string;
      readonly document_version_id: string;
      readonly content_version: string;
    },
    signal?: AbortSignal,
  ): Promise<string | null> {
    const row = await this.row(key, signal);
    if (row?.status !== "complete") return null;
    try {
      const file = await this.load(row, signal);
      return sha(canonicalJsonBytes({ ...file, translation: null }));
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }
  /** Write the file, then register it; one row per combination, replaced. */
  async publish(
    file: DocumentLayersFile,
    signal?: AbortSignal,
  ): Promise<DocumentLayersRow> {
    const bytes = canonicalJsonBytes(parseDocumentLayersFile(file));
    const ref = parseArtifactRef({
      sha256: sha(bytes),
      byte_size: bytes.length,
      media_type: "application/json",
    });
    return this.files.withWrite(async () => {
      signal?.throwIfAborted();
      const reference =
        (await this.database.locateArtifact(ref))?.reference ??
        artifactReference("document-layers", ref);
      const stage = await this.files.stage({ maxBytes: bytes.length });
      try {
        await stage.write(bytes);
        const saved = await this.files.publish(stage, reference);
        if (saved.sha256 !== ref.sha256) throw new Error("layers-integrity");
      } finally {
        await stage.discard();
      }
      return this.database.archive<DocumentLayersRow>(
        "layers-publish",
        {
          row: {
            literature_id: file.literature_id,
            asset_id: file.asset_id,
            content_version: file.content_version,
            document_version_id: file.document_version_id,
            annotation_id: file.annotation_id,
            status: "complete",
            reason: null,
            artifact_reference: reference,
            sha256: ref.sha256,
            byte_size: ref.byte_size,
            media_type: "application/json",
            point_count: file.points.length,
            target_language: file.translation?.target_language ?? null,
            translation_sha256: file.translation?.translation_sha256 ?? null,
          },
        },
        signal,
      );
    }, signal);
  }
  /** A not-applicable result has a row and no file. */
  publishNotApplicable(
    key: {
      readonly literature_id: string;
      readonly asset_id: string;
      readonly document_version_id: string;
      readonly annotation_id: string;
      readonly content_version: string;
    },
    reason: LayersNotApplicableReason,
    signal?: AbortSignal,
  ) {
    return this.database.archive<DocumentLayersRow>(
      "layers-publish",
      {
        row: {
          ...key,
          status: "not-applicable",
          reason,
          artifact_reference: null,
          sha256: null,
          byte_size: null,
          media_type: null,
          point_count: 0,
          target_language: null,
          translation_sha256: null,
        },
      },
      signal,
    );
  }
  /**
   * The layers of a fixed version (spec 10.7): a draft or a version without
   * annotation has none; a version whose content version has no layers,
   * while another content version of the literature has, is `stale`.
   */
  async lookup(
    document: DocumentRef,
    annotation_id: string | null,
    signal?: AbortSignal,
  ): Promise<{
    readonly state: DocumentLayersState;
    readonly row: DocumentLayersRow | null;
    readonly content_version: string | null;
  }> {
    if (document.schema_version !== 2 || !annotation_id)
      return { state: "none", row: null, content_version: null };
    const content_version = await archiveContentVersion(
      document.document_version_id,
      annotation_id,
    );
    const row = await this.row(
      {
        literature_id: document.source_material_ref.literature_id,
        asset_id: document.source_material_ref.asset_id,
        document_version_id: document.document_version_id,
        content_version,
      },
      signal,
    );
    if (row && (await this.current(row, signal)))
      return { state: row.status, row, content_version };
    // Layers of an earlier file version are stale, like another content version's.
    if (row) return { state: "stale", row: null, content_version };
    const other = await this.latest(
      document.source_material_ref.literature_id,
      signal,
    );
    return { state: other ? "stale" : "none", row: null, content_version };
  }
  /** `describe.layers`: the language of the translation part, if any. */
  async summary(
    document: DocumentRef,
    annotation_id: string | null,
    signal?: AbortSignal,
  ): Promise<DocumentLayersSummary> {
    const found = await this.lookup(document, annotation_id, signal);
    const row = found.row;
    // Given whenever the layers have a translation part; a superseded
    // translation file only makes the evidence positions fall back on read.
    const target =
      row?.status === "complete"
        ? (row.target_language as TranslationLanguage | null)
        : null;
    return {
      state: found.state,
      points: row?.status === "complete" ? row.point_count : 0,
      target_language: target,
      reason: row?.status === "not-applicable" ? row.reason : null,
    };
  }
}

/**
 * Whether the `translate` step has nothing to write into a content
 * version's layers (spec 10.5): they are not complete, there is no
 * translation in the library language, the paper is already in it, or the
 * translation part was made from the current translation file.
 */
export function layersTranslationCurrent(
  layers: DocumentLayersRow | null,
  translation: { readonly status: string; readonly sha256: string } | null,
  language: TranslationLanguage,
): boolean {
  if (layers?.status !== "complete") return true;
  if (!translation || translation.status === "same-language") return true;
  return (
    layers.translation_sha256 === translation.sha256 &&
    layers.target_language === language
  );
}

/**
 * Whether a layers file's stored translation part is complete against the
 * current full-text translation (spec 10.5): matches its sha256 and language,
 * and has zero missing items in the expected set (points whose unit has a
 * stored translation, section lines, summary, limits and data quantities).
 */
export function layersTranslationComplete(
  file: DocumentLayersFile,
  stored: DocumentTranslationFile,
  storedSha256: string,
  language: TranslationLanguage,
): boolean {
  const part = file.translation;
  if (
    !part ||
    part.target_language !== language ||
    part.translation_sha256 !== storedSha256
  )
    return false;
  const translatedUnits = new Set(
    stored.units.filter((u) => u.translation !== null).map((u) => u.unit_id),
  );
  if (
    file.points.some(
      (p, i) => translatedUnits.has(p.unit_id) && part.points[i] === null,
    )
  )
    return false;
  if (file.sections.some((_, i) => part.sections[i] === null)) return false;
  if (part.digest.summary.text === null) return false;
  if (file.digest.limits.some((_, i) => part.digest.limits[i] === null))
    return false;
  if (file.data.some((_, i) => part.data[i]!.quantity === null)) return false;
  return true;
}
