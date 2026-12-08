import { createHash, randomUUID, type Hash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statfsSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ATTACHMENT_LIMITS,
  ContractValidationError,
  inferAttachmentMediaType,
  parseArtifactRef,
  parseAttachmentFileItem,
  parseAttachmentId,
  parseAttachmentLabel,
  parseAttachmentLinkItem,
  parseAttachmentListResult,
  parseAttachmentOperation,
  parseAttachmentSetPrimaryResult,
  parseIntakeFileName,
  parseLiteratureId,
  validateAttachmentUrl,
  type AttachmentFileItem,
  type AttachmentLinkItem,
  type AttachmentListResult,
  type AttachmentPrimaryPdf,
  type AttachmentReadChunkResult,
  type AttachmentSetPrimaryResult,
  type AttachmentUploadAppendResult,
  type AttachmentUploadBeginResult,
  type LiteratureId,
} from "@sciretriever/contracts";
import {
  PdfAcceptanceError,
  type PdfAcceptance,
} from "../acquisition/pdf-acceptance.js";
import { artifactReference } from "../storage/artifact-layout.js";
import type {
  FileRangeChunks,
  ScopedFileReader,
} from "../storage/files/reader.js";
import type { FileStore } from "../storage/files/store.js";
import type {
  AttachmentAddFileStorageResult,
  AttachmentImportLinkStorageResult,
  StoredAttachmentAsset,
  StoredPdfAttachmentAsset,
} from "../storage/sqlite/attachments-engine.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";

const UPLOAD_TTL_MS = 10 * 60 * 1000;
const UPLOAD_MAX_CONCURRENT = 4;
const DISK_RESERVE_BYTES = 256 * 1024 * 1024;
const PDF_MAGIC = Buffer.from("%PDF-", "ascii");

export class AttachmentError extends Error {
  constructor(
    readonly code: string,
    options?: ErrorOptions,
  ) {
    super(code, options);
  }
}

export function resolveAttachmentMediaType(
  declared: string | null | undefined,
  fileName: string,
  headerBytes: Uint8Array,
): string {
  let resolved = inferAttachmentMediaType(declared, fileName);
  if (resolved === "application/pdf") {
    const isPdf =
      headerBytes.byteLength >= PDF_MAGIC.byteLength &&
      Buffer.compare(
        Buffer.from(
          headerBytes.buffer,
          headerBytes.byteOffset,
          PDF_MAGIC.byteLength,
        ),
        PDF_MAGIC,
      ) === 0;
    if (!isPdf) resolved = "application/octet-stream";
  }
  return resolved;
}

interface PendingUpload {
  readonly literature_id: LiteratureId;
  readonly file_name: string;
  readonly media_type: string | null;
  readonly sha256: string;
  readonly size: number;
  received: number;
  expires: number;
  readonly directory: string;
  readonly path: string;
  fd: number | null;
  readonly hash: Hash;
}

export type AddAttachmentFileResult =
  | { readonly attachment: AttachmentFileItem }
  | {
      readonly attachment: null;
      readonly already_primary: true;
      readonly primary_pdf: AttachmentPrimaryPdf;
    };

export type AddAttachmentFileForIntakeResult =
  | {
      readonly kind: "created" | "existing";
      readonly attachment: AttachmentFileItem;
    }
  | {
      readonly kind: "already-primary";
      readonly primary_pdf: AttachmentPrimaryPdf;
    }
  | { readonly kind: "removed-not-restored"; readonly sha256: string };

export interface AddAttachmentStreamInput {
  readonly literature_id: string;
  readonly file_name: string;
  readonly label?: string | null;
  readonly media_type?: string | null;
  readonly source_ref?: string | null;
  readonly restore_removed?: boolean;
  readonly expected_sha256?: string | null;
  readonly size_bytes?: number | null;
  readonly chunks: AsyncIterable<Uint8Array>;
  readonly signal?: AbortSignal;
}

function defaultLabelFromFileName(fileName: string): string {
  try {
    return parseAttachmentLabel(fileName);
  } catch {
    return "attachment";
  }
}

function defaultLabelFromUrl(url: string): string {
  const truncated =
    url.length <= ATTACHMENT_LIMITS.label_max_length
      ? url
      : url.slice(0, ATTACHMENT_LIMITS.label_max_length);
  return parseAttachmentLabel(truncated);
}

function assertDiskSpace(directory: string, incomingBytes: number) {
  let disk: ReturnType<typeof statfsSync>;
  try {
    disk = statfsSync(directory, { bigint: true });
  } catch {
    return;
  }
  if (
    disk.bavail * disk.bsize <
    BigInt(DISK_RESERVE_BYTES + Math.max(0, incomingBytes))
  )
    throw new AttachmentError("storage-space-low");
}

/**
 * Paper file attachments and links (ADR 0080, literature spec 5.6).
 * Files reference shared content-addressed Asset rows without copying bytes.
 */
export class AttachmentService {
  private readonly pending = new Map<string, PendingUpload>();
  private readonly stop = new AbortController();
  private readonly timer = setInterval(() => this.expire(), 30_000).unref();

  constructor(
    private readonly database: SqliteWorker,
    private readonly files: FileStore | null,
    private readonly pdfAccept:
      | ((
          file: ScopedFileReader,
          signal?: AbortSignal,
        ) => Promise<PdfAcceptance>)
      | null = null,
  ) {}

  close() {
    clearInterval(this.timer);
    this.stop.abort();
    for (const [id, upload] of this.pending) {
      this.pending.delete(id);
      this.disposeUpload(upload);
    }
  }

  private disposeUpload(upload: PendingUpload) {
    if (upload.fd !== null) {
      try {
        closeSync(upload.fd);
      } catch {
        // Ignore close errors during disposal.
      }
      upload.fd = null;
    }
    rmSync(upload.directory, { recursive: true, force: true });
  }

  private expire() {
    const now = Date.now();
    for (const [id, upload] of this.pending) {
      if (upload.expires <= now) {
        this.pending.delete(id);
        this.disposeUpload(upload);
      }
    }
  }

  async query(
    value: unknown,
    signal?: AbortSignal,
  ): Promise<AttachmentListResult | AttachmentReadChunkResult> {
    const command = parseAttachmentOperation(value);
    if (command.operation === "list") {
      return parseAttachmentListResult(
        await this.database.attachments(
          {
            kind: "list",
            literature_id: command.request.literature_id,
            include_removed: command.request.include_removed === true,
          },
          signal,
        ),
      );
    }
    if (command.operation === "read-chunk") {
      return this.readChunk(command.request, signal);
    }
    throw new AttachmentError("attachment-read-operation-invalid");
  }

  async readChunk(
    request: {
      readonly attachment_id: string;
      readonly expected_sha256: string;
      readonly offset: number;
      readonly max_bytes: number;
    },
    signal?: AbortSignal,
  ): Promise<AttachmentReadChunkResult> {
    if (!this.files) throw new AttachmentError("attachment-unavailable");
    const stored = (await this.database.attachments(
      {
        kind: "get-file-bytes",
        attachment_id: request.attachment_id,
        expected_sha256: request.expected_sha256,
      },
      signal,
    )) as StoredAttachmentAsset;
    if (request.offset > stored.byte_size) throw new ContractValidationError();
    const length = Math.min(
      request.max_bytes,
      stored.byte_size - request.offset,
    );
    if (length === 0) {
      return {
        attachment_id: stored.attachment_id,
        sha256: stored.sha256,
        byte_size: stored.byte_size,
        offset: request.offset,
        bytes_base64: "",
        eof: true,
      };
    }
    const bytes = await this.files.withFileRanges(
      stored.relative_path,
      parseArtifactRef({
        sha256: stored.sha256,
        byte_size: stored.byte_size,
        media_type: stored.asset_media_type,
      }),
      async (chunks) => {
        const parts: Uint8Array[] = [];
        for await (const chunk of chunks(request.offset, length)) {
          if (signal?.aborted) throw new AttachmentError("operation-cancelled");
          parts.push(chunk);
        }
        return Buffer.concat(parts);
      },
      { ...(signal ? { signal } : {}) },
    );
    return {
      attachment_id: stored.attachment_id,
      sha256: stored.sha256,
      byte_size: stored.byte_size,
      offset: request.offset,
      bytes_base64: bytes.toString("base64"),
      eof: request.offset + bytes.byteLength >= stored.byte_size,
    };
  }

  async withAttachmentFile<T>(
    attachmentId: string,
    assetSha256: string,
    consume: (
      attachment: StoredAttachmentAsset,
      chunks: FileRangeChunks,
    ) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!this.files) throw new AttachmentError("attachment-unavailable");
    const id = parseAttachmentId(attachmentId);
    if (typeof assetSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(assetSha256))
      throw new ContractValidationError();
    const stored = (await this.database.attachments(
      {
        kind: "get-file-bytes",
        attachment_id: id,
        expected_sha256: assetSha256,
      },
      signal,
    )) as StoredAttachmentAsset;
    return this.files.withFileRanges(
      stored.relative_path,
      parseArtifactRef({
        sha256: stored.sha256,
        byte_size: stored.byte_size,
        media_type: stored.asset_media_type,
      }),
      (chunks) => consume(stored, chunks),
      { ...(signal ? { signal } : {}) },
    );
  }

  async manage(
    value: unknown,
    signal?: AbortSignal,
  ): Promise<
    | AttachmentUploadBeginResult
    | AttachmentUploadAppendResult
    | AddAttachmentFileResult
    | AttachmentFileItem
    | AttachmentLinkItem
    | AttachmentSetPrimaryResult
  > {
    const command = parseAttachmentOperation(value);
    if (command.operation === "list" || command.operation === "read-chunk")
      throw new AttachmentError("attachment-write-operation-invalid");

    switch (command.operation) {
      case "upload-begin": {
        const { literature_id, file_name, sha256, byte_size, media_type } =
          command.request;
        if (byte_size === 0) throw new AttachmentError("attachment-empty");
        if (byte_size > ATTACHMENT_LIMITS.max_file_bytes)
          throw new AttachmentError("attachment-too-large");
        // Fail fast if paper is missing, candidate, or at limit (unless dedup).
        await this.database.attachments(
          { kind: "prepare-file", literature_id, sha256, byte_size },
          signal,
        );
        this.expire();
        if (this.stop.signal.aborted)
          throw new AttachmentError("upload-unavailable");
        if (this.pending.size >= UPLOAD_MAX_CONCURRENT)
          throw new AttachmentError("upload-budget");
        const directory = mkdtempSync(
          join(tmpdir(), "sciretriever-attachment-upload-"),
        );
        const path = join(directory, "upload.bin");
        const upload_id = randomUUID();
        const expires = Date.now() + UPLOAD_TTL_MS;
        try {
          assertDiskSpace(directory, byte_size);
          const fd = openSync(path, "wx+", 0o600);
          this.pending.set(upload_id, {
            literature_id,
            file_name,
            media_type: media_type ?? null,
            sha256,
            size: byte_size,
            received: 0,
            expires,
            directory,
            path,
            fd,
            hash: createHash("sha256"),
          });
        } catch (error) {
          rmSync(directory, { recursive: true, force: true });
          if (error instanceof AttachmentError) throw error;
          throw new AttachmentError("upload-unavailable", { cause: error });
        }
        return {
          upload_id,
          max_chunk_bytes: ATTACHMENT_LIMITS.chunk_max_bytes,
          expires_at: new Date(expires).toISOString(),
        };
      }
      case "upload-append": {
        this.expire();
        const upload = this.pending.get(command.request.upload_id);
        if (this.stop.signal.aborted || !upload || upload.fd === null)
          throw new AttachmentError("upload-unavailable");
        const { offset, bytes_base64 } = command.request;
        if (
          bytes_base64.length >
          Math.ceil(ATTACHMENT_LIMITS.chunk_max_bytes / 3) * 4
        )
          throw new ContractValidationError();
        const chunk = Buffer.from(bytes_base64, "base64");
        if (
          !chunk.length ||
          chunk.length > ATTACHMENT_LIMITS.chunk_max_bytes ||
          chunk.toString("base64") !== bytes_base64
        )
          throw new ContractValidationError();
        if (
          offset < upload.received &&
          offset + chunk.length <= upload.received
        ) {
          const previous = Buffer.alloc(chunk.length);
          if (
            readSync(upload.fd, previous, 0, previous.length, offset) ===
              previous.length &&
            previous.equals(chunk)
          )
            return { received_bytes: upload.received };
        }
        if (offset !== upload.received || offset + chunk.length > upload.size)
          throw new AttachmentError("upload-offset");
        assertDiskSpace(upload.directory, chunk.length);
        let written = 0;
        while (written < chunk.length) {
          const n = writeSync(
            upload.fd,
            chunk,
            written,
            chunk.length - written,
            offset + written,
          );
          if (!n) throw new AttachmentError("upload-unavailable");
          written += n;
        }
        upload.hash.update(chunk);
        upload.received += chunk.length;
        return { received_bytes: upload.received };
      }
      case "add-file": {
        this.expire();
        const upload = this.pending.get(command.request.upload_id);
        if (this.stop.signal.aborted || !upload || upload.fd === null)
          throw new AttachmentError("upload-unavailable");
        if (
          upload.received !== upload.size ||
          upload.hash.copy().digest("hex") !== upload.sha256
        )
          throw new AttachmentError("upload-integrity");
        this.pending.delete(command.request.upload_id);
        closeSync(upload.fd);
        upload.fd = null;
        try {
          const stream = (async function* () {
            const reader = createReadStream(upload.path, {
              highWaterMark: 64 * 1024,
            });
            for await (const chunk of reader)
              yield chunk instanceof Uint8Array
                ? chunk
                : Buffer.from(chunk as string);
          })();
          return await this.addFileStream({
            literature_id: upload.literature_id,
            file_name: upload.file_name,
            label: command.request.label ?? null,
            media_type: upload.media_type,
            chunks: stream,
            ...(signal ? { signal } : {}),
          });
        } finally {
          this.disposeUpload(upload);
        }
      }
      case "add-link": {
        const url = validateAttachmentUrl(command.request.url);
        if (!url) throw new AttachmentError("link-invalid");
        const label = command.request.label ?? defaultLabelFromUrl(url);
        return parseAttachmentLinkItem(
          await this.database.attachments(
            {
              kind: "add-link",
              literature_id: command.request.literature_id,
              url,
              label,
              source_ref: null,
              now: new Date().toISOString(),
            },
            signal,
          ),
        );
      }
      case "rename": {
        const updated = await this.database.attachments(
          {
            kind: "rename",
            attachment: command.request.attachment,
            label: command.request.label,
          },
          signal,
        );
        return command.request.attachment.kind === "file"
          ? parseAttachmentFileItem(updated)
          : parseAttachmentLinkItem(updated);
      }
      case "update-link": {
        const url = validateAttachmentUrl(command.request.url);
        if (!url) throw new AttachmentError("link-invalid");
        return parseAttachmentLinkItem(
          await this.database.attachments(
            {
              kind: "update-link",
              link_id: command.request.link_id,
              url,
            },
            signal,
          ),
        );
      }
      case "remove": {
        const updated = await this.database.attachments(
          {
            kind: "remove",
            attachment: command.request.attachment,
            now: new Date().toISOString(),
          },
          signal,
        );
        return command.request.attachment.kind === "file"
          ? parseAttachmentFileItem(updated)
          : parseAttachmentLinkItem(updated);
      }
      case "restore": {
        const updated = await this.database.attachments(
          {
            kind: "restore",
            attachment: command.request.attachment,
          },
          signal,
        );
        return command.request.attachment.kind === "file"
          ? parseAttachmentFileItem(updated)
          : parseAttachmentLinkItem(updated);
      }
      case "set-primary": {
        return this.setPrimary(command.request.attachment_id, signal);
      }
    }
  }

  async addFileStream(
    input: AddAttachmentStreamInput,
  ): Promise<AddAttachmentFileResult> {
    const outcome = await this.addFileStreamDetailed(input);
    if (outcome.kind === "already-primary") {
      return {
        attachment: null,
        already_primary: true,
        primary_pdf: outcome.primary_pdf,
      };
    }
    if (outcome.kind === "removed-not-restored")
      throw new AttachmentError("attachment-removed");
    return { attachment: outcome.attachment };
  }

  async addFileStreamDetailed(
    input: AddAttachmentStreamInput,
  ): Promise<AddAttachmentFileForIntakeResult> {
    if (!this.files) throw new AttachmentError("attachment-unavailable");
    const literature_id = parseLiteratureId(input.literature_id);
    const file_name = parseIntakeFileName(input.file_name);
    const label =
      input.label != null
        ? parseAttachmentLabel(input.label)
        : defaultLabelFromFileName(file_name);
    const restoreRemoved = input.restore_removed !== false;
    assertDiskSpace(this.files.root, 0);

    const stage = await this.files.stage({
      maxBytes: ATTACHMENT_LIMITS.max_file_bytes,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const headerChunks: Buffer[] = [];
    let headerLen = 0;
    let totalBytes = 0;
    let staged = false;
    try {
      for await (const chunk of input.chunks) {
        if (input.signal?.aborted)
          throw new AttachmentError("operation-cancelled");
        if (!chunk.byteLength) continue;
        totalBytes += chunk.byteLength;
        if (totalBytes > ATTACHMENT_LIMITS.max_file_bytes)
          throw new AttachmentError("attachment-too-large");
        if (headerLen < PDF_MAGIC.byteLength) {
          const take = Math.min(
            PDF_MAGIC.byteLength - headerLen,
            chunk.byteLength,
          );
          headerChunks.push(Buffer.from(chunk.subarray(0, take)));
          headerLen += take;
        }
        await stage.write(chunk);
      }
      if (totalBytes === 0) throw new AttachmentError("attachment-empty");
      assertDiskSpace(this.files.root, 0);
      const finalized = await stage.seal();
      if (
        input.expected_sha256 !== undefined &&
        input.expected_sha256 !== null &&
        input.expected_sha256 !== finalized.sha256
      )
        throw new AttachmentError("intake-file-hash-mismatch");
      if (
        input.size_bytes !== undefined &&
        input.size_bytes !== null &&
        input.size_bytes !== finalized.size
      )
        throw new AttachmentError("intake-file-size-mismatch");
      const header = Buffer.concat(headerChunks);
      const media_type = resolveAttachmentMediaType(
        input.media_type,
        file_name,
        header,
      );
      const prepared = (await this.database.attachments(
        {
          kind: "prepare-file",
          literature_id,
          sha256: finalized.sha256,
          byte_size: finalized.size,
          source_ref: input.source_ref ?? null,
          restore_removed: restoreRemoved,
        },
        input.signal,
      )) as
        | {
            readonly status: "already-primary";
            readonly primary_pdf: AttachmentPrimaryPdf;
          }
        | { readonly status: "removed-not-restored" }
        | {
            readonly status: "existing";
            readonly attachment: AttachmentFileItem;
          }
        | {
            readonly status: "reuse-asset";
            readonly asset_id: string;
            readonly media_type: string;
            readonly relative_path: string;
          }
        | {
            readonly status: "reuse-artifact";
            readonly media_type: string;
            readonly relative_path: string;
          }
        | { readonly status: "publish" };

      if (prepared.status === "already-primary") {
        await stage.close();
        staged = true;
        return {
          kind: "already-primary",
          primary_pdf: prepared.primary_pdf,
        };
      }
      if (prepared.status === "removed-not-restored") {
        await stage.close();
        staged = true;
        return { kind: "removed-not-restored", sha256: finalized.sha256 };
      }
      if (prepared.status === "existing") {
        await stage.close();
        staged = true;
        return {
          kind: "existing",
          attachment: parseAttachmentFileItem(prepared.attachment),
        };
      }

      let relative_path: string;
      if (
        prepared.status === "reuse-asset" ||
        prepared.status === "reuse-artifact"
      ) {
        relative_path = prepared.relative_path;
        await stage.close();
        staged = true;
      } else {
        relative_path = artifactReference(
          media_type === "application/pdf"
            ? "original-pdf"
            : "original-attachment",
          { sha256: finalized.sha256, media_type },
        );
        await this.files.publish(stage, relative_path);
        staged = true;
      }

      const committed = (await this.database.attachments(
        {
          kind: "add-file",
          literature_id,
          sha256: finalized.sha256,
          byte_size: finalized.size,
          media_type,
          relative_path,
          label,
          source_ref: input.source_ref ?? null,
          restore_removed: restoreRemoved,
          now: new Date().toISOString(),
        },
        input.signal,
      )) as AttachmentAddFileStorageResult;
      if (committed.kind === "already-primary") {
        return {
          kind: "already-primary",
          primary_pdf: committed.primary_pdf,
        };
      }
      if (committed.kind === "removed-not-restored") {
        return { kind: "removed-not-restored", sha256: finalized.sha256 };
      }
      return {
        kind: committed.created ? "created" : "existing",
        attachment: parseAttachmentFileItem(committed.attachment),
      };
    } finally {
      if (!staged) await stage.close().catch(() => undefined);
    }
  }

  async importLink(input: {
    readonly literature_id: string;
    readonly url: string;
    readonly label: string | null;
    readonly source_ref: string | null;
    readonly now?: string;
    readonly signal?: AbortSignal;
  }): Promise<AttachmentImportLinkStorageResult> {
    const literature_id = parseLiteratureId(input.literature_id);
    const url = validateAttachmentUrl(input.url);
    if (!url) throw new AttachmentError("link-invalid");
    let label: string;
    if (input.label !== null && input.label.trim().length > 0) {
      const cleaned = input.label
        .replace(/[\p{Cc}\p{Cf}]/gu, " ")
        .trim()
        .normalize("NFC");
      label =
        cleaned.length > 0
          ? parseAttachmentLabel(
              cleaned.slice(0, ATTACHMENT_LIMITS.label_max_length),
            )
          : defaultLabelFromUrl(url);
    } else {
      label = defaultLabelFromUrl(url);
    }
    return (await this.database.attachments(
      {
        kind: "import-link",
        literature_id,
        url,
        label,
        source_ref: input.source_ref,
        now: input.now ?? new Date().toISOString(),
      },
      input.signal,
    )) as AttachmentImportLinkStorageResult;
  }

  async findPdfBySha256(
    literature_id: string,
    sha256: string,
    signal?: AbortSignal,
  ): Promise<StoredPdfAttachmentAsset | null> {
    return (await this.database.attachments(
      {
        kind: "find-pdf-by-sha256",
        literature_id: parseLiteratureId(literature_id),
        sha256,
      },
      signal,
    )) as StoredPdfAttachmentAsset | null;
  }

  async checkIntakeSourceRef(
    literature_id: string,
    source_ref: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly removed: boolean;
    readonly active_sha256s: readonly string[];
  }> {
    return (await this.database.attachments(
      {
        kind: "check-intake-source-ref",
        literature_id: parseLiteratureId(literature_id),
        source_ref,
      },
      signal,
    )) as {
      readonly removed: boolean;
      readonly active_sha256s: readonly string[];
    };
  }

  private async setPrimary(
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<AttachmentSetPrimaryResult> {
    if (!this.files || !this.pdfAccept)
      throw new AttachmentError("attachment-unavailable");
    const prepared = (await this.database.attachments(
      { kind: "set-primary-prepare", attachment_id: attachmentId },
      signal,
    )) as StoredAttachmentAsset;
    let acceptance: PdfAcceptance;
    try {
      acceptance = await this.files.withVerifiedFile(
        prepared.relative_path,
        parseArtifactRef({
          sha256: prepared.sha256,
          byte_size: prepared.byte_size,
          media_type: prepared.asset_media_type,
        }),
        (file) => this.pdfAccept!(file, signal),
        { ...(signal ? { signal } : {}) },
      );
    } catch (error) {
      if (signal?.aborted)
        throw new AttachmentError("operation-cancelled", { cause: error });
      if (error instanceof PdfAcceptanceError)
        throw new AttachmentError("attachment-pdf-invalid", { cause: error });
      throw new AttachmentError("attachment-pdf-invalid", { cause: error });
    }
    if (!acceptance.accepted)
      throw new AttachmentError("attachment-pdf-invalid");
    return parseAttachmentSetPrimaryResult(
      await this.database.attachments(
        {
          kind: "set-primary-commit",
          attachment_id: attachmentId,
          expected_asset_id: prepared.asset_id,
          expected_sha256: prepared.sha256,
          now: new Date().toISOString(),
        },
        signal,
      ),
    );
  }
}
