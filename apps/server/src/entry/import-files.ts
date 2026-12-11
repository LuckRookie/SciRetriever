import { createHash, randomUUID } from "node:crypto";
import {
  ATTACHMENT_LIMITS,
  importHash,
  type ImportFileStatus,
  type CandidatePublicationReceipt,
} from "@sciretriever/contracts";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import type { FileStore } from "../storage/files/store.js";
import type { CatalogWriteAdmission } from "../storage/write-admission.js";
import type { ArtifactRecovery } from "../storage/files/recovery.js";
import {
  CandidatePublicationError,
  CandidatePublisher,
} from "../acquisition/candidate-publication.js";
import { PdfAcceptanceError } from "../acquisition/pdf-acceptance.js";
import { LiteraturePublicationError } from "../literature/primary-pdf.js";
import {
  AttachmentError,
  type AttachmentService,
} from "../literature/attachments.js";
import { BrowserTransferCollector } from "../browser/transfer.js";
import {
  BrowserDownloadResourceError,
  type BrowserDownloadResources,
} from "../browser/resources.js";
import { CandidateAcceptanceService } from "../acquisition/candidate-acceptance.js";
import { CandidateAbandonmentService } from "../acquisition/candidate-abandonment.js";
export class ImportSessionError extends Error {
  constructor(
    readonly code: string,
    options?: ErrorOptions,
  ) {
    super("Intake request rejected", options);
  }
}
export function intakeResourceFailure(error: unknown): unknown {
  let current: unknown = error;
  for (let i = 0; i < 8 && current && typeof current === "object"; i++) {
    if ("code" in current && current.code === "ENOSPC")
      return new ImportSessionError("intake-disk-space", { cause: error });
    if (current instanceof BrowserDownloadResourceError)
      return new ImportSessionError(
        current.code === "browser-download-disk-reserve"
          ? "intake-disk-space"
          : "intake-disk-unavailable",
        { cause: error },
      );
    current = "cause" in current ? current.cause : null;
  }
  return error;
}
/** Abort a waiting source without retaining a whole upload or waiting on an uncooperative iterator. */
export async function* uploadChunks(
  source: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
) {
  const iterator = source[Symbol.asyncIterator]();
  try {
    for (;;) {
      if (signal.aborted)
        throw new ImportSessionError("intake-upload-cancelled");
      const next = await new Promise<IteratorResult<Uint8Array>>(
        (resolve, reject) => {
          const abort = () =>
            reject(new ImportSessionError("intake-upload-cancelled"));
          signal.addEventListener("abort", abort, { once: true });
          Promise.resolve(iterator.next()).then(
            (value) => {
              signal.removeEventListener("abort", abort);
              resolve(value);
            },
            (error) => {
              signal.removeEventListener("abort", abort);
              reject(error);
            },
          );
          if (signal.aborted) abort();
        },
      );
      if (next.done) return;
      yield next.value;
    }
  } finally {
    void Promise.resolve()
      .then(() => iterator.return?.())
      .catch(() => undefined);
  }
}
type Asset = { asset_id: string; sha256: string } | null;
export type SettledFileOutcome = {
  readonly status?: "uploaded" | "existing" | "attached" | "conflict";
  readonly reason?: string | null;
};
export function settleFileState(
  file: ImportFileStatus,
  sha256: string,
  asset: Asset,
  uploaded: boolean,
  outcome?: SettledFileOutcome,
): ImportFileStatus {
  if (file.status !== "pending") {
    if (file.sha256 !== sha256)
      throw new ImportSessionError("intake-file-conflict");
    return file;
  }
  if (outcome?.status) {
    return {
      ...file,
      status: outcome.status,
      sha256,
      reason: outcome.reason ?? null,
    };
  }
  const mismatch =
    (file.expected_sha256 !== null && file.expected_sha256 !== sha256) ||
    asset?.sha256 !== sha256;
  return {
    ...file,
    status: mismatch ? "conflict" : uploaded ? "uploaded" : "existing",
    sha256,
    reason: mismatch ? "intake-file-conflict" : null,
  };
}
export type FileSettlement = (
  file: ImportFileStatus,
  sha256: string,
  asset: Asset,
  uploaded: boolean,
  outcome?: SettledFileOutcome,
) => Promise<ImportFileStatus>;
export interface UploadAttachmentHooks {
  readonly media_type?: string | null;
  readonly source_ref?: string | null;
  readonly recordPendingReason?: (reason: string) => Promise<void>;
}
/** Import and capture share byte streaming, replay, disk guards, PDF acceptance and CAS. */
export class ImportFileChannel {
  constructor(
    private readonly database: SqliteWorker,
    private readonly files: FileStore,
    private readonly writes: CatalogWriteAdmission,
    private readonly recovery: ArtifactRecovery,
    private readonly resources: BrowserDownloadResources,
    private readonly now: () => number,
    private readonly attachments: AttachmentService,
  ) {}
  async reportHash(
    file: ImportFileStatus,
    sha256: string,
    settle: FileSettlement,
    requireUpload?: (file: ImportFileStatus) => Promise<ImportFileStatus>,
  ) {
    importHash(sha256);
    if (file.use === "attachment")
      throw new ImportSessionError("intake-file-upload-required");
    if (file.status !== "pending") {
      if (file.sha256 !== sha256)
        throw new ImportSessionError("intake-file-conflict");
      return file;
    }
    const facts = await this.database.currentFacts(file.literature_id);
    if (!facts?.primary_asset)
      throw new ImportSessionError("intake-file-upload-required");
    if (facts.primary_asset.sha256 === sha256) {
      if (file.expected_sha256 !== null && file.expected_sha256 !== sha256)
        throw new ImportSessionError("intake-file-hash-mismatch");
      return settle(file, sha256, facts.primary_asset, false, {
        status: "existing",
        reason: null,
      });
    }
    const existingAttachmentPdf = await this.attachments.findPdfBySha256(
      file.literature_id,
      sha256,
    );
    if (existingAttachmentPdf) {
      if (file.expected_sha256 !== null && file.expected_sha256 !== sha256)
        throw new ImportSessionError("intake-file-hash-mismatch");
      return settle(
        file,
        sha256,
        {
          asset_id: existingAttachmentPdf.asset_id,
          sha256: existingAttachmentPdf.sha256,
        },
        false,
        { status: "existing", reason: null },
      );
    }
    if (requireUpload) return requireUpload(file);
    return settle(file, sha256, facts.primary_asset, false);
  }
  private async attachChunksAndSettle(
    file: ImportFileStatus,
    chunks: AsyncIterable<Uint8Array>,
    active: AbortSignal,
    settle: FileSettlement,
    options: {
      readonly asDiffersFromPrimary: boolean;
      readonly restoreRemoved: boolean;
      readonly mediaType: string | null;
      readonly sourceRef: string | null;
      readonly recordPendingReason?: (reason: string) => Promise<void>;
    },
  ): Promise<ImportFileStatus> {
    try {
      const outcome = await this.attachments.addFileStreamDetailed({
        literature_id: file.literature_id,
        file_name: file.file_name,
        media_type: options.mediaType,
        source_ref: options.sourceRef,
        restore_removed: options.restoreRemoved,
        expected_sha256: file.expected_sha256,
        size_bytes: file.size_bytes,
        chunks: uploadChunks(chunks, active),
        signal: active,
      });
      if (outcome.kind === "already-primary") {
        return await settle(
          file,
          outcome.primary_pdf.sha256,
          {
            asset_id: outcome.primary_pdf.asset_id,
            sha256: outcome.primary_pdf.sha256,
          },
          false,
          { status: "existing", reason: null },
        );
      }
      if (outcome.kind === "removed-not-restored") {
        return await settle(file, outcome.sha256, null, false, {
          status: "existing",
          reason: "removed-not-restored",
        });
      }
      const settledStatus =
        outcome.kind === "created"
          ? options.asDiffersFromPrimary
            ? "attached"
            : "uploaded"
          : "existing";
      return await settle(
        file,
        outcome.attachment.sha256,
        {
          asset_id: outcome.attachment.asset_id,
          sha256: outcome.attachment.sha256,
        },
        outcome.kind === "created",
        { status: settledStatus, reason: null },
      );
    } catch (error) {
      if (active.aborted)
        throw new ImportSessionError("intake-upload-cancelled", {
          cause: error,
        });
      if (error instanceof AttachmentError) {
        if (
          error.code === "attachment-too-large" ||
          error.code === "attachment-limit"
        ) {
          await options
            .recordPendingReason?.(error.code)
            .catch(() => undefined);
        }
        throw new ImportSessionError(error.code, { cause: error });
      }
      throw intakeResourceFailure(error);
    }
  }
  async upload(
    id: string,
    file: ImportFileStatus,
    chunks: AsyncIterable<Uint8Array>,
    active: AbortSignal,
    assertActive: () => Promise<void>,
    settle: FileSettlement,
    source: "import" | "web-capture" | "manual-pdf" = "import",
    onAccepted?: (receipt: CandidatePublicationReceipt) => void,
    hooks?: UploadAttachmentHooks,
  ): Promise<ImportFileStatus> {
    const transfers = new BrowserTransferCollector(
      this.files,
      this.database,
      this.resources,
    );
    const acceptance = new CandidateAcceptanceService(
      this.database,
      transfers,
      new CandidatePublisher(transfers, this.database, (fn) =>
        this.writes.run(fn),
      ),
      id,
    );
    const abandonment = new CandidateAbandonmentService(
      this.database,
      transfers,
      this.recovery,
      this.writes,
    );

    if (file.status !== "pending") {
      const digest = createHash("sha256");
      for await (const chunk of uploadChunks(chunks, active)) {
        if (active.aborted)
          throw new ImportSessionError("intake-upload-cancelled");
        digest.update(chunk);
      }
      const sha = digest.digest("hex");
      if (sha !== file.sha256)
        throw new ImportSessionError("intake-file-conflict");
      return file;
    }
    await assertActive();
    if (file.use === "attachment") {
      const baseline = await this.database.currentFacts(file.literature_id);
      if (!baseline) throw new ImportSessionError("intake-literature-missing");
      return this.attachChunksAndSettle(file, chunks, active, settle, {
        asDiffersFromPrimary: false,
        restoreRemoved: false,
        mediaType: hooks?.media_type ?? file.media_type ?? null,
        sourceRef: hooks?.source_ref ?? null,
        ...(hooks?.recordPendingReason
          ? { recordPendingReason: hooks.recordPendingReason }
          : {}),
      });
    }
    if (file.action === "hash" && source !== "manual-pdf")
      throw new ImportSessionError("intake-file-hash-required");
    const transferId = `${source}-${randomUUID()}`;
    const baseline = await this.database.currentFacts(file.literature_id);
    if (!baseline) throw new ImportSessionError("intake-literature-missing");
    if (baseline.primary_asset) {
      // Primary PDF already exists: stream directly through the attachment path
      // when incoming bytes cannot match an oversized primary PDF, or check
      // against primary_asset.sha256 after streaming.
      if (source !== "manual-pdf" && file.action === "hash")
        throw new ImportSessionError("intake-file-hash-required");
      if (
        baseline.primary_asset.size_bytes <= ATTACHMENT_LIMITS.max_file_bytes
      ) {
        return this.attachChunksAndSettle(file, chunks, active, settle, {
          asDiffersFromPrimary: true,
          restoreRemoved: source === "manual-pdf",
          mediaType: "application/pdf",
          sourceRef: hooks?.source_ref ?? null,
          ...(hooks?.recordPendingReason
            ? { recordPendingReason: hooks.recordPendingReason }
            : {}),
        });
      }
    }
    const streamHash = createHash("sha256");
    let completed: string | null = null,
      published = false;
    let failure: unknown;
    let failed = false;
    const cleanup = async () => {
      try {
        if (completed === null) await transfers.discard(transferId);
        else if (!published)
          await abandonment.abandon({
            article_id: file.literature_id,
            transfer_id: transferId,
            sha256: completed,
          });
      } catch (error) {
        if (failed)
          throw new AggregateError(
            [failure, error],
            "Intake and candidate cleanup failed",
            { cause: failure },
          );
        throw error;
      }
    };
    const attachFromCompletedCandidate = async (candidate: {
      readonly sha256: string;
      readonly size_bytes: number;
    }): Promise<ImportFileStatus> => {
      if (candidate.size_bytes > ATTACHMENT_LIMITS.max_file_bytes) {
        await hooks
          ?.recordPendingReason?.("attachment-too-large")
          .catch(() => undefined);
        throw new ImportSessionError("attachment-too-large");
      }
      const recovered = await transfers.recover(transferId);
      if (!recovered) throw new ImportSessionError("intake-unavailable");
      return transfers.withCandidate(recovered, (input) =>
        this.attachChunksAndSettle(file, input.chunks(), active, settle, {
          asDiffersFromPrimary: true,
          restoreRemoved: source === "manual-pdf",
          mediaType: "application/pdf",
          sourceRef: hooks?.source_ref ?? null,
          ...(hooks?.recordPendingReason
            ? { recordPendingReason: hooks.recordPendingReason }
            : {}),
        }),
      );
    };
    try {
      await transfers.begin(
        transferId,
        Number.MAX_SAFE_INTEGER,
        {
          session_id: id,
          article_id: file.literature_id,
          page_id: source,
          document_generation: 0,
          source_url: `https://sciretriever.local/${source}`,
          captured_at: new Date(this.now()).toISOString(),
        },
        source,
        source === "import" ? file.external_id : null,
        active,
      );
      let streamedBytes = 0;
      const existingPrimaryMax = baseline.primary_asset
        ? Math.max(
            ATTACHMENT_LIMITS.max_file_bytes,
            baseline.primary_asset.size_bytes,
          )
        : null;
      for await (const chunk of uploadChunks(chunks, active)) {
        if (active.aborted)
          throw new ImportSessionError("intake-upload-cancelled");
        if (chunk.byteLength) {
          streamedBytes += chunk.byteLength;
          if (
            existingPrimaryMax !== null &&
            streamedBytes > existingPrimaryMax
          ) {
            await hooks
              ?.recordPendingReason?.("attachment-too-large")
              .catch(() => undefined);
            throw new ImportSessionError("attachment-too-large");
          }
          streamHash.update(chunk);
          await transfers.append(transferId, chunk);
        }
      }
      const candidate = await transfers.complete(transferId);
      completed = candidate.sha256;
      if (streamHash.digest("hex") !== candidate.sha256)
        throw new ImportSessionError("intake-file-hash-mismatch");
      if (
        file.expected_sha256 !== null &&
        file.expected_sha256 !== candidate.sha256
      )
        throw new ImportSessionError("intake-file-hash-mismatch");
      if (file.size_bytes !== null && file.size_bytes !== candidate.size_bytes)
        throw new ImportSessionError("intake-file-size-mismatch");
      await assertActive();
      if (active.aborted)
        throw new ImportSessionError("intake-upload-cancelled");
      const facts = await this.database.currentFacts(file.literature_id);
      if (!facts) throw new ImportSessionError("intake-literature-missing");
      if (facts.primary_asset) {
        if (facts.primary_asset.sha256 === candidate.sha256)
          return await settle(
            file,
            candidate.sha256,
            facts.primary_asset,
            false,
            { status: "existing", reason: null },
          );
        return await attachFromCompletedCandidate(candidate);
      }
      try {
        const receipt = await acceptance.accept(
          {
            receipt_id: `${source}-${randomUUID()}`,
            literature_id: file.literature_id,
            transfer_id: transferId,
            metadata_snapshot: baseline.metadata_snapshot,
            ...(source === "web-capture"
              ? {
                  source_url: (
                    await this.database.run<{
                      ok: boolean;
                      value: string | null;
                    }>({
                      kind: "import_read",
                      action: {
                        op: "items-read",
                        query: { kind: "source-url", file_id: file.file_id },
                      },
                    })
                  ).value,
                }
              : {}),
          },
          active,
        );
        published = true;
        onAccepted?.(receipt);
        const accepted = await this.database.currentFacts(file.literature_id);
        return await settle(
          file,
          candidate.sha256,
          accepted!.primary_asset,
          true,
          { status: "uploaded", reason: null },
        );
      } catch (acceptError) {
        if (
          acceptError instanceof LiteraturePublicationError &&
          acceptError.code === "primary-asset-conflict"
        ) {
          const latest = await this.database.currentFacts(file.literature_id);
          if (latest?.primary_asset) {
            if (latest.primary_asset.sha256 === candidate.sha256)
              return await settle(
                file,
                candidate.sha256,
                latest.primary_asset,
                false,
                { status: "existing", reason: null },
              );
            return await attachFromCompletedCandidate(candidate);
          }
        }
        if (
          acceptError instanceof CandidatePublicationError &&
          !acceptError.bytes_published &&
          !active.aborted
        ) {
          const latest = await this.database.currentFacts(file.literature_id);
          if (!latest)
            throw new ImportSessionError("intake-literature-missing");
          if (latest.primary_asset) {
            if (latest.primary_asset.sha256 === candidate.sha256)
              return await settle(
                file,
                candidate.sha256,
                latest.primary_asset,
                false,
                { status: "existing", reason: null },
              );
            return await attachFromCompletedCandidate(candidate);
          }
          if (
            latest.metadata_snapshot.revision !==
              baseline.metadata_snapshot.revision ||
            latest.metadata_snapshot.sha256 !==
              baseline.metadata_snapshot.sha256
          )
            throw new ImportSessionError("intake-source-stale", {
              cause: acceptError,
            });
        }
        throw acceptError;
      }
    } catch (error) {
      failure = error;
      failed = true;
      if (error instanceof CandidatePublicationError && error.bytes_published)
        published = true;
      if (active.aborted && !published)
        throw new ImportSessionError("intake-upload-cancelled", {
          cause: error,
        });
      if (error instanceof PdfAcceptanceError)
        throw new ImportSessionError("intake-pdf-invalid", { cause: error });
      if (error instanceof LiteraturePublicationError)
        throw new ImportSessionError(
          error.code === "primary-asset-conflict"
            ? "intake-file-conflict"
            : "intake-source-stale",
          { cause: error },
        );

      throw intakeResourceFailure(error);
    } finally {
      await cleanup();
    }
  }
}
