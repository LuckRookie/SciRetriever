import { createHash, randomUUID } from "node:crypto";
import {
  ATTACHMENT_LIMITS,
  canonicalJsonBytes,
  emptyIntakeAttachmentsSummary,
  emptyIntakeCluesUnread,
  normalizeNoteBody,
  parseMetadataObservation,
  parseIntakeBatch,
  parseIntakeBatchId,
  parseIntakeCreate,
  parseFolderOperation,
  parseIntakeFileName,
  parseIntakeRelativePath,
  parseLiteratureId,
  parseLiteratureDetail,
  parseIdentifier,
  parseReferenceId,
  parseAddFromReferenceRequest,
  parseAddFromReferenceResult,
  type AddFromReferenceRequest,
  type AddFromReferenceResult,
  type CandidatePublicationReceipt,
  type IntakeAttachmentsSummary,
  type IntakeNoteKeptLocalItem,
  type IntakeNoteTooLongItem,
  type IntakeReferenceSource,
  importInteger,
  IMPORT_LIMITS,
  type ImportAdapter,
  type ImportAdapterResult,
  type ImportRecord,
  type ImportGroup,
  type ImportSummary,
  type ImportFileStatus,
  type ImportRecordResult,
  type ExternalObjectMapping,
  type IntakeBatch,
  type IntakeBatchListFilters,
  type IntakeLookupResult,
  type IntakeLookupSummary,
  type IntakePathFoldersSummary,
  type MetadataObservation,
  type Identifier,
  type LiteratureMetadata,
  EMPTY_METADATA,
  parseLiteratureMetadata,
  ContractValidationError,
  decodeBibliographyBytes,
  detectBibliographyFormat,
  bibliographyEncodingAccepted,
  INTAKE_BIBLIOGRAPHY_FORMATS,
  emptyIntakeAnnotationReasons,
  INTAKE_ANNOTATION_REASONS,
  type Asset,
  type IntakeAnnotation,
  type IntakeAnnotationReason,
} from "@sciretriever/contracts";
import { MarkService } from "../literature/marks.js";
import {
  AttachmentError,
  AttachmentService,
} from "../literature/attachments.js";
import { NoteError, NoteService } from "../literature/notes.js";
import {
  annotationMarkRequest,
  annotationReason,
} from "../literature/zotero-annotations.js";
import {
  readPdfPageFrames,
  type PdfPageFrames,
} from "../literature/pdf-page-frames.js";
import {
  SqliteWorkerError,
  type SqliteWorker,
} from "../storage/sqlite/worker.js";
import { WriteAdmissionError } from "../storage/write-admission.js";
import type {
  ImportAggregateCounts,
  ImportFileInsert,
  ImportFileMetaDetail,
  ImportRead,
  ImportWrite,
  ImportPart,
  StoredImportSession,
  ImportReportSnapshot,
} from "../storage/sqlite/import-engine.js";
import type { FileStore } from "../storage/files/store.js";
import type { CatalogWriteAdmission } from "../storage/write-admission.js";
import type { ArtifactRecovery } from "../storage/files/recovery.js";
import type {
  LiteratureIdentityService,
  LiteratureIdentityDecision,
} from "../literature/identity.js";
import { FolderError, type FolderService } from "../literature/folders.js";
import { activityContext } from "../logging/activity.js";
import { IntakeWithdrawalService } from "../literature/intake-withdrawal.js";
import { importAdapters } from "../literature/import-adapters.js";
import { SOURCE_TYPE_MAPPING_VERSION } from "../literature/metadata-types.js";
import {
  type BibliographyInputFormat,
  type BibliographyImportResult,
} from "../literature/bibliography-import.js";
import { artifactReference } from "../storage/artifact-layout.js";
import { createLogger } from "../logging/index.js";
import {
  BrowserDownloadResources,
  type BrowserDownloadResourceOptions,
} from "../browser/resources.js";
import {
  ImportSessionError,
  ImportFileChannel,
  settleFileState,
  type SettledFileOutcome,
} from "./import-files.js";
export { ImportSessionError } from "./import-files.js";
import { intakeDigest as hash } from "./intake-digest.js";
import { IntakeFileItems, publicIntakeItem } from "./intake-file-items.js";
import {
  IntakeLookupItems,
  LOOKUP_NOT_ADMITTED,
  lookupGiven,
  lookupItemId,
  hasPendingDurableImport,
  importSessionExpired,
  lookupLibraryMatch,
  lookupSummary,
} from "./intake-lookup-items.js";
import { IntakeRecognitionService } from "../literature/intake-recognition.js";
import type { FileClueReader } from "../literature/file-clues.js";
import type { StoredIntakeItem } from "../storage/sqlite/intake-items.js";
import {
  PossibleDuplicateService,
  type PossibleDuplicateCandidateQueryResult,
} from "../literature/possible-duplicates.js";
import { parseReferenceCitationMetadata } from "../literature/reference-citation.js";
import { SqliteAnnotationStorage } from "../storage/structure-annotations.js";
const intakeId = (value: unknown) => hash(value, "uuid");
type Mutable<T extends readonly unknown[]> = T[number][];
/** Reasons a record is reported as excluded rather than rejected. */
const NOT_ADMITTED = new Set([
  ...LOOKUP_NOT_ADMITTED,
  "standalone-file-missing",
]);

export type ImportActor =
  | { readonly kind: "web-key" }
  | { readonly kind: "local"; readonly origin: "web" | "cli" | "mcp" };
export interface ImportSessionOptions {
  readonly recognition?: IntakeRecognitionService;
  readonly clueReader?: FileClueReader;
  readonly adapters?: readonly ImportAdapter[];
  readonly now?: () => number;
  readonly availableBytes?: BrowserDownloadResourceOptions["available_bytes"];
  /** Only long-lived service entry points enable recovery and expiry. */
  readonly maintain?: boolean;
  /** The marks owner's write port for imported annotations (default: a MarkService on this database). */
  readonly marks?: Pick<MarkService, "manageForIntake">;
  /** Attachments service shared with the application (default: an AttachmentService on this database/files). */
  readonly attachments?: AttachmentService;
  /** Notes service shared with the application (default: a NoteService on this database). */
  readonly notes?: NoteService;
  /** Structure annotation reader for add-from-reference (default: SqliteAnnotationStorage on this database/files). */
  readonly annotations?: SqliteAnnotationStorage;
  /** Page frames of a stored PDF (default: MuPDF on the stored bytes). */
  readonly pageFrames?: (
    asset: Asset,
    pages: readonly number[],
    signal: AbortSignal,
  ) => Promise<PdfPageFrames>;
  /**
   * Optional override for the original-text bibliography extractor (testing
   * fake model); omitted in production so the `analysis` model role is used.
   */
  readonly originalTextExtractor?:
    | import("../literature/original-text-bibliography.js").OriginalTextBibliographyExtractor
    | null;
  /**
   * Called after an intake batch finishes when this batch newly marked
   * literatures with `needs_metadata` that have a primary PDF (spec 8.4).
   */
  readonly onBatchNeedsMetadata?: (
    batchId: string,
    literatureIds: readonly string[],
  ) => Promise<void> | void;
  /**
   * Called when active bulk metadata admission drops back to zero so deferred
   * background index refresh can resume immediately.
   */
  readonly onMetadataImportIdle?: () => void;
}
/** `annotation-<reason>` adapter counts are annotation reasons (6.4.13). */
function annotationReasonKind(kind: string): IntakeAnnotationReason | null {
  const reasons = INTAKE_ANNOTATION_REASONS as readonly string[];
  if (reasons.includes(kind)) return kind as IntakeAnnotationReason;
  const rest = kind.startsWith("annotation-") ? kind.slice(11) : "";
  return reasons.includes(rest) ? (rest as IntakeAnnotationReason) : null;
}
function storageFailure(error: unknown): boolean {
  let current = error;
  for (let i = 0; i < 8 && current && typeof current === "object"; i++) {
    if (
      current instanceof SqliteWorkerError ||
      current instanceof WriteAdmissionError
    )
      return true;
    const r = current as { code?: string; cause?: unknown };
    if (
      /^(?:SQLITE_|E(?:IO|NOENT|NOSPC|ACCES|PERM|ROFS|MFILE|NFILE|DQUOT|STALE)$)/u.test(
        r.code ?? "",
      ) ||
      [
        "intake-unavailable",
        "intake-disk-space",
        "intake-disk-unavailable",
        "file-store",
        "file-staging",
        "file-publication",
        "file-read",
      ].includes(r.code ?? "")
    )
      return true;
    current = r.cause;
  }
  return false;
}
interface PathFoldersCheckpoint {
  readonly folders: Record<
    string,
    { readonly folder_id: string; readonly kind: "created" | "reused" }
  >;
  readonly placed: string[];
  parent_missing?: boolean;
}
type SummaryWithCheckpoint = ImportSummary & {
  readonly _path_folders_state?: PathFoldersCheckpoint;
};
function emptyPathFoldersSummary(): IntakePathFoldersSummary {
  return { created: 0, reused: 0, placed: 0 };
}
function summarizePathFolders(
  state: PathFoldersCheckpoint,
): IntakePathFoldersSummary {
  let created = 0;
  let reused = 0;
  for (const entry of Object.values(state.folders)) {
    if (entry.kind === "created") created++;
    else reused++;
  }
  return { created, reused, placed: state.placed.length };
}
function restorePathFoldersCheckpoint(
  summary: Omit<ImportSummary, "full_text"> | null,
): PathFoldersCheckpoint {
  const saved = (
    summary as
      | (Omit<ImportSummary, "full_text"> & {
          readonly _path_folders_state?: PathFoldersCheckpoint;
        })
      | null
  )?._path_folders_state;
  if (!saved) return { folders: {}, placed: [] };
  const folders: PathFoldersCheckpoint["folders"] = {};
  for (const [k, v] of Object.entries(saved.folders ?? {}))
    folders[k] = { folder_id: v.folder_id, kind: v.kind };
  return {
    folders,
    placed: Array.isArray(saved.placed) ? [...saved.placed] : [],
    ...(saved.parent_missing ? { parent_missing: true } : {}),
  };
}
function truncatePathFolderName(raw: string): string {
  const normalized = raw.trim().normalize("NFC");
  let result = "";
  for (const character of normalized) {
    if (result.length + character.length > 128) break;
    result += character;
  }
  return result.trim();
}
function pathFolderSegments(relativePath: string | null | undefined): string[] {
  if (!relativePath) return [];
  return relativePath
    .split("/")
    .slice(0, -1)
    .map(truncatePathFolderName)
    .filter((segment) => segment.length > 0);
}
function blank(pathFolders = false): ImportSummary {
  return {
    full_text: { total: 0, obtained: 0, missing: 0, exhausted: 0 },
    records: {
      created: 0,
      enriched: 0,
      matched: 0,
      conflicts: 0,
      rejected: 0,
      restored: 0,
      possible_duplicates: 0,
      pending_decision: 0,
      needs_metadata: 0,
      clues_unread: emptyIntakeCluesUnread(),
    },
    files: {
      upload: 0,
      hash: 0,
      uploaded: 0,
      existing: 0,
      attached: 0,
      conflicts: 0,
      missing: 0,
      unpaired: 0,
    },
    attachments: emptyIntakeAttachmentsSummary(),
    annotations: { supported: 0, unsupported: 0, imported: 0, deferred: 0 },
    excluded: [],
    path_folders: pathFolders ? emptyPathFoldersSummary() : null,
  };
}
function sourceRefOf(
  s: StoredImportSession,
  externalId: string,
): string | null {
  if (s.source.identity === "adhoc") return null;
  return `${s.source.system}:${s.source.library_id}:${externalId}`;
}
function mergeSummaryWithAggregate(
  base: ImportSummary,
  counts: ImportAggregateCounts,
  pathFolders?: boolean,
): ImportSummary {
  const baseAtt = base.attachments ?? emptyIntakeAttachmentsSummary();
  const excluded: { kind: string; count: number }[] = base.excluded.map(
    (e) => ({
      ...e,
    }),
  );
  for (const extra of counts.file_excluded) {
    const existing = excluded.find((e) => e.kind === extra.kind);
    if (existing) existing.count += extra.count;
    else excluded.push({ kind: extra.kind, count: extra.count });
  }
  const attachments: IntakeAttachmentsSummary = {
    files: counts.file_attachments.files,
    notes: baseAtt.notes,
    links: baseAtt.links,
    differs_from_primary: counts.file_attachments.differs_from_primary,
    notes_updated: baseAtt.notes_updated,
    notes_kept_local: baseAtt.notes_kept_local,
    removed_not_restored:
      baseAtt.removed_not_restored +
      counts.file_attachments.removed_not_restored,
    ...(counts.file_attachments.differs_from_primary_items.length
      ? {
          differs_from_primary_items:
            counts.file_attachments.differs_from_primary_items,
        }
      : {}),
    ...(baseAtt.notes_kept_local_items?.length
      ? { notes_kept_local_items: baseAtt.notes_kept_local_items }
      : {}),
    ...(baseAtt.notes_too_long_items?.length
      ? { notes_too_long_items: baseAtt.notes_too_long_items }
      : {}),
  };
  return withCluesUnread(
    {
      ...base,
      records: counts.records,
      files: counts.files,
      ...(counts.annotations ? { annotations: counts.annotations } : {}),
      attachments,
      excluded,
    },
    pathFolders,
  );
}
function selected(record: ImportRecord) {
  return (
    record.files.find(
      (f) => f.preferred && f.media_type === "application/pdf",
    ) ?? null
  );
}
/** Summaries saved before `clues_unread` existed report it as zero; strips internal checkpoint state. */
function withCluesUnread<T extends Pick<ImportSummary, "records">>(
  summary: T,
  pathFolders?: boolean,
): T {
  const { _path_folders_state: _ignored, ...rest } = summary as T & {
    readonly _path_folders_state?: unknown;
  };
  void _ignored;
  const cleaned = rest as T & {
    path_folders?: IntakePathFoldersSummary | null;
  };
  const nextPathFolders =
    pathFolders === undefined
      ? (cleaned.path_folders ?? null)
      : pathFolders
        ? (cleaned.path_folders ?? emptyPathFoldersSummary())
        : null;
  const base = { ...cleaned, path_folders: nextPathFolders } as T;
  return base.records.clues_unread
    ? base
    : {
        ...base,
        records: { ...base.records, clues_unread: emptyIntakeCluesUnread() },
      };
}
function addExcluded(summary: ImportSummary, kind: string, count = 1) {
  const values = summary.excluded as { kind: string; count: number }[];
  const old = values.find((v) => v.kind === kind);
  if (old) old.count += count;
  else values.push({ kind, count });
}

/** Import projections shared by read-only and durable workflow object graphs. */
export class ImportSessionReadService {
  protected readonly stop = new AbortController();
  protected readonly pending = new Set<Promise<unknown>>();
  constructor(protected readonly database: SqliteWorker) {}
  protected tracked<T>(work: () => Promise<T>): Promise<T> {
    if (this.stop.signal.aborted)
      return Promise.reject(new ImportSessionError("intake-closed"));
    const pending = work();
    this.pending.add(pending);
    void pending.then(
      () => this.pending.delete(pending),
      () => this.pending.delete(pending),
    );
    return pending;
  }
  protected async read<T>(action: ImportRead): Promise<T> {
    const r = await this.database.run<{ ok: boolean; value: T; code?: string }>(
      { kind: "import_read", action },
    );
    if (!r.ok) throw new ImportSessionError(r.code ?? "intake-unavailable");
    return r.value;
  }
  protected project(value: StoredImportSession) {
    return this.read<IntakeBatch>({ op: "batch", batch_id: value.batch_id });
  }
  protected stored(id: string) {
    return this.read<StoredImportSession>({ op: "workflow", batch_id: id });
  }
  status(id: string) {
    return this.tracked(() =>
      this.read<IntakeBatch>({ op: "batch", batch_id: id }),
    );
  }
  /** Confirms the batch exists; Web login and Web-key callers share access to all batches (including legacy device:<id> batches). */
  requireOwner(id: string) {
    return this.tracked(async () => {
      await this.read<{ initiated_by: string }>({
        op: "owner",
        batch_id: id,
      });
    });
  }
  list(
    cursor: string | null = null,
    limit = 50,
    filters?: IntakeBatchListFilters,
  ) {
    return this.tracked(async () => {
      const r = await this.read<{
        items: IntakeBatch[];
        next_cursor: string | null;
      }>({
        op: "sessions",
        cursor,
        limit,
        initiated_by: null,
        ...(filters?.states === undefined ? {} : { states: filters.states }),
      });
      return r;
    });
  }
  protected async summary(s: StoredImportSession) {
    const counts = await this.read<ImportAggregateCounts>({
      op: "aggregate",
      batch_id: s.batch_id,
    });
    return mergeSummaryWithAggregate(
      { ...blank(s.path_folders), ...s.summary },
      counts,
      s.path_folders,
    );
  }
  report(
    id: string,
    cursor: string | null = null,
    limit: number = IMPORT_LIMITS.page_items,
  ) {
    return this.tracked(async () => {
      const {
        batch,
        summary: storedSummary,
        counts,
        items,
        next_cursor,
      } = await this.read<ImportReportSnapshot>({
        op: "report-snapshot",
        batch_id: id,
        cursor,
        limit,
      });
      const pathFolders = batch.request.path_folders === true;
      const baseSummary: ImportSummary = {
        ...blank(pathFolders),
        ...storedSummary,
        full_text: batch.full_text,
      };
      const summary = counts
        ? mergeSummaryWithAggregate(baseSummary, counts, pathFolders)
        : withCluesUnread(baseSummary, pathFolders);
      if (!counts) {
        Object.assign(summary.records, {
          created: batch.counts.created,
          enriched: batch.counts.enriched,
          matched: batch.counts.matched,
          restored: batch.counts.restored,
          rejected: batch.counts.rejected,
        });
      }
      return {
        batch,
        estimated: false as const,
        summary,
        // A lookup item is one submitted line: record_index + 1 and its text.
        items:
          batch.request.format === "lookup"
            ? items.map((item) => ({
                ...item,
                line: { number: item.record_index + 1, text: item.external_id },
                ...(batch.request.source
                  ? { source: batch.request.source }
                  : {}),
              }))
            : items,
        next_cursor,
      };
    });
  }

  protected withWithdrawal<
    K extends string,
    M extends "read" | "restorePreview" | "preview" | "withdraw" | "restore",
  >(id: string, key: K, method: M, snapshot = false) {
    const run = async (db: SqliteWorker) => {
      const value = await new IntakeWithdrawalService(db)[method](id);
      const raw = await db.intakeBatches({
        operation: "get",
        request: { batch_id: id },
      });
      return {
        batch: snapshot ? parseIntakeBatch(raw) : raw,
        [key]: value,
      } as { batch: IntakeBatch } & Record<
        K,
        Awaited<ReturnType<IntakeWithdrawalService[M]>>
      >;
    };
    return this.tracked(() =>
      snapshot
        ? this.database.withReadSnapshot((r) => run(r as SqliteWorker))
        : run(this.database),
    );
  }
  withdrawalPreview(id: string) {
    return this.withWithdrawal(id, "withdrawal", "preview");
  }
  async close() {
    this.stop.abort();
    await Promise.allSettled([...this.pending]);
  }
}

/** Durable workflow; its read projections are the exact same read-only service. */
export class ImportSessionService extends ImportSessionReadService {
  withdrawal(id: string) {
    return this.withWithdrawal(id, "withdrawal", "read", true);
  }
  restorePreview(id: string) {
    return this.withWithdrawal(id, "restore", "restorePreview", true);
  }
  withdraw(id: string) {
    return this.withWithdrawal(id, "withdrawal", "withdraw");
  }
  restore(id: string) {
    return this.withWithdrawal(id, "restoration", "restore");
  }
  private readonly adapters: ReadonlyMap<string, ImportAdapter>;
  private readonly now: () => number;
  private readonly confirmations = new Map<string, Promise<IntakeBatch>>();
  private readonly admissions = new Map<string, Promise<IntakeBatch>>();
  private readonly background = new Map<string, Promise<void>>();
  private readonly preparedConfirmations = new Map<
    string,
    Awaited<ReturnType<ImportSessionService["prepare"]>>
  >();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly failures = new Map<
    string,
    { count: number; at: number; storage: boolean }
  >();
  private readonly stopping = new Set<string>();
  private readonly uploads = new Map<string, Set<Promise<unknown>>>();
  private readonly uploadStops = new Map<string, Set<AbortController>>();
  readonly fileChannel: ImportFileChannel;
  readonly fileItems: IntakeFileItems;
  readonly lookupItems: IntakeLookupItems;
  readonly possibleDuplicates: PossibleDuplicateService;
  private pagePdfHandler?: (
    s: StoredImportSession,
    item: StoredIntakeItem,
    chunks: AsyncIterable<Uint8Array>,
    signal: AbortSignal,
  ) => Promise<ImportFileStatus>;
  private waitPageCompletion?: (
    id: string,
    signal: AbortSignal,
  ) => Promise<void>;
  setPagePdfHandler(
    handler: NonNullable<ImportSessionService["pagePdfHandler"]>,
    waitCompletion?: (id: string, signal: AbortSignal) => Promise<void>,
  ) {
    this.pagePdfHandler = handler;
    if (waitCompletion) this.waitPageCompletion = waitCompletion;
  }
  private readonly logger = createLogger("import-sessions");
  private readonly marks: Pick<MarkService, "manageForIntake">;
  private readonly attachments: AttachmentService;
  private readonly ownedAttachments: boolean;
  private readonly notes: NoteService;
  private readonly annotations: SqliteAnnotationStorage;
  private readonly pageFrames: NonNullable<ImportSessionOptions["pageFrames"]>;
  private readonly onBatchNeedsMetadata: ImportSessionOptions["onBatchNeedsMetadata"];
  private readonly onMetadataImportIdle: ImportSessionOptions["onMetadataImportIdle"];
  private activeMetadataAdmissions = 0;
  private autoAdmitting = 0;
  private readonly annotationRuns = new Map<string, Promise<void>>();
  private readonly cleanups = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private maintenance: Promise<void> | undefined;
  constructor(
    database: SqliteWorker,
    private readonly identity: LiteratureIdentityService,
    private readonly folders: FolderService,
    private readonly files: FileStore,
    private readonly writes: CatalogWriteAdmission,
    private readonly recovery: ArtifactRecovery,
    options: ImportSessionOptions = {},
  ) {
    super(database);
    this.adapters = importAdapters(options.adapters);
    this.now = options.now ?? Date.now;
    this.onBatchNeedsMetadata = options.onBatchNeedsMetadata;
    this.onMetadataImportIdle = options.onMetadataImportIdle;
    // Creating a mark reads neither the paper's detail nor its page count.
    this.marks =
      options.marks ??
      new MarkService(
        database,
        () => Promise.reject(new Error("mark-detail-unavailable")),
        null,
      );
    this.ownedAttachments = options.attachments === undefined;
    this.attachments =
      options.attachments ?? new AttachmentService(database, files);
    this.notes =
      options.notes ??
      new NoteService(database, () =>
        Promise.reject(new Error("note-detail-unavailable")),
      );
    this.annotations =
      options.annotations ?? new SqliteAnnotationStorage(database, files);
    this.pageFrames =
      options.pageFrames ??
      ((asset, pages, signal) =>
        files.withVerifiedFile(
          asset.path,
          {
            sha256: asset.sha256,
            byte_size: asset.size_bytes,
            media_type: asset.media_type,
          },
          (file) => readPdfPageFrames(file, pages, signal),
          { maxBytes: 256 * 1024 * 1024, signal },
        ));
    const resources = new BrowserDownloadResources({
      temporary_bytes: Number.MAX_SAFE_INTEGER,
      disk_reserve_bytes: IMPORT_LIMITS.disk_reserve_bytes,
      ...(options.availableBytes
        ? { available_bytes: options.availableBytes }
        : {}),
    });
    this.fileChannel = new ImportFileChannel(
      database,
      files,
      writes,
      recovery,
      resources,
      this.now,
      this.attachments,
    );
    this.fileItems = new IntakeFileItems(
      database,
      files,
      writes,
      recovery,
      resources,
      options.recognition ??
        new IntakeRecognitionService({
          lookup: async () => [],
          search: async () => [],
          configured: () => ({ lookup: false, search: false }),
        }),
      options.clueReader,
      this.now,
    );
    this.fileItems.library = (s, identifier, title) =>
      this.libraryMatchIdentifier(s, identifier, title);
    this.lookupItems = new IntakeLookupItems(
      this.fileItems,
      writes,
      this.fileItems.recognition,
      this.now,
      (s, work) => this.libraryMatch(s, work),
    );
    this.possibleDuplicates = new PossibleDuplicateService(
      (title) =>
        this.fileItems.read<PossibleDuplicateCandidateQueryResult>({
          kind: "possible-duplicate-candidates",
          title,
        }),
      identity,
      () =>
        this.fileItems.read<number>({
          kind: "possible-duplicate-revision",
        }),
    );
    if (options.maintain === true) {
      this.timer = setInterval(() => {
        void this.sweep().catch(() =>
          this.logger.warn("Import maintenance failed"),
        );
      }, 60_000);
      this.timer.unref();
    }
  }
  private async write<T = unknown>(action: ImportWrite): Promise<T> {
    const r = await this.database.run<{ ok: boolean; value: T; code?: string }>(
      { kind: "import_write", action },
    );
    if (!r.ok) throw new ImportSessionError(r.code ?? "intake-unavailable");
    return r.value;
  }
  formats(): readonly string[] {
    return [...this.adapters.keys()]
      .filter((f) => f !== "web-page")
      .concat("file");
  }
  listFolders() {
    return this.tracked(() =>
      this.folders.query({ operation: "list", request: {} }),
    );
  }
  create(value: unknown, actor: ImportActor) {
    return this.tracked(() =>
      this.createOwned(parseIntakeCreate(value), actor),
    );
  }
  private async createOwned(
    r: ReturnType<typeof parseIntakeCreate>,
    actor: ImportActor,
    overrides?: {
      readonly label?: string;
      readonly referenceSource?: IntakeReferenceSource;
    },
  ) {
    if (r.source?.system === "bibliography-file")
      throw new ImportSessionError("intake-input-invalid");
    if (
      r.format === "web-page" ||
      (!this.adapters.has(r.format) && r.format !== "file")
    )
      throw new ImportSessionError("intake-format-unsupported");
    if (r.source?.identity === "local" && actor.kind !== "web-key")
      throw new ImportSessionError("intake-local-identity-required");
    // Named lines are not records of a source library.
    if (r.format === "lookup" && r.source !== null)
      throw new ImportSessionError("intake-input-invalid");
    // Zotero data is always one Zotero library (literature materials 6.4.9).
    if (r.format === "zotero-api" && r.source?.system !== "zotero")
      throw new ImportSessionError("intake-input-invalid");
    // path_folders builds a hierarchy under at most one target parent folder (6.4.18).
    if (r.path_folders && r.folder_ids.length > 1)
      throw new ImportSessionError("intake-path-folders-parent");
    const adhoc = r.source === null;
    const source = r.source ?? {
      system: "file",
      library_id: "",
      identity: "adhoc" as const,
      name: r.file_name ?? "",
    };
    const identity_scope = adhoc
      ? `adhoc:${randomUUID()}`
      : source.identity === "global"
        ? "global"
        : "local";
    const now = new Date(this.now()).toISOString(),
      batchId = parseIntakeBatchId(randomUUID());
    const origin = actor.kind === "web-key" ? "web" : actor.origin;
    const label =
      overrides?.label ??
      (adhoc
        ? (r.file_name ??
          (r.format === "lookup"
            ? "指定文献"
            : r.format === "file"
              ? "文件导入"
              : r.format))
        : source.name
      ).slice(0, 120);
    const batch: IntakeBatch = {
      batch_id: batchId,
      kind: "import",
      label,
      default_label: label,
      renamed: false,
      origin,
      created_at: now,
      finished_at: null,
      state: "collecting",
      result: null,
      confirmation: null,
      folder_ids: r.folder_ids,
      confirmed_at: null,
      initiated_by:
        actor.kind === "web-key" ? "web-key" : `local:${actor.origin}`,
      source,
      progress: null,
      file_items: 0,
      recognition: null,
      request: {
        format: r.format,
        file_name: r.file_name,
        metadata_only: r.metadata_only,
        path_folders: r.path_folders,
        ...(overrides?.referenceSource
          ? { source: overrides.referenceSource }
          : {}),
      },
      counts: {
        hits: 0,
        created: 0,
        enriched: 0,
        matched: 0,
        rejected: 0,
        restored: 0,
        conflicts: 0,
        possible_duplicates: 0,
        pending_decision: 0,
        needs_metadata: 0,
      },
      full_text: { total: 0, obtained: 0, missing: 0, exhausted: 0 },
      estimates: { acquire_pdf: 0, parse: 0 },
      pdf: { has_pdf: 0, unavailable: 0, pending: 0 },
      discovery_run_id: null,
      source_failures: 0,
    };
    await this.write({
      op: "create",
      batch,
      library_key: hash([
        "sciretriever.import-source.v1",
        source.system,
        identity_scope,
        source.library_id,
      ]),
      source,
      format: r.format,
      scope: r.scope,
      file_name: r.file_name,
      import_user_tags: adhoc ? false : r.import_user_tags,
      identity_scope,
    });
    return this.project(await this.stored(batchId));
  }
  private decode(
    format: string,
    data: unknown,
    sequence: number,
  ): ImportAdapterResult {
    const adapter = this.adapters.get(format);
    if (!adapter) throw new ImportSessionError("intake-format-unsupported");
    let result: ImportAdapterResult;
    try {
      result = adapter.decode(data, sequence);
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "intake-lookup-too-many"
      )
        throw new ImportSessionError("intake-lookup-too-many", {
          cause: error,
        });
      throw error;
    }
    if (result.items.length > IMPORT_LIMITS.records)
      throw new ImportSessionError("intake-batch-limit");
    return result;
  }
  putData(id: string, sequence: number, data: unknown) {
    return this.tracked(() => this.putDataOwned(id, sequence, data));
  }
  private async putDataOwned(id: string, sequence: number, data: unknown) {
    importInteger(sequence, IMPORT_LIMITS.parts - 1);
    const s = await this.stored(id);
    if (
      !["collecting", "awaiting-confirmation"].includes(s.state) ||
      s.recognition_started
    )
      throw new ImportSessionError("intake-batch-state");
    if (
      ([...INTAKE_BIBLIOGRAPHY_FORMATS, "lookup"] as string[]).includes(
        s.format,
      ) &&
      typeof data !== "string"
    )
      throw new ImportSessionError("intake-input-invalid");
    const decoded = this.decode(s.format, data, sequence);
    const bytes = canonicalJsonBytes({ import_data: data });
    if (bytes.byteLength > IMPORT_LIMITS.request_bytes)
      throw new ImportSessionError("intake-request-too-large");
    const stage = await this.files.stage({
      maxBytes: IMPORT_LIMITS.request_bytes,
      signal: this.stop.signal,
    });
    try {
      await stage.write(bytes);
      const description = await stage.seal();
      const artifact = {
        sha256: description.sha256,
        byte_size: description.size,
        media_type: "application/json",
      };
      const descriptor = {
        reference: artifactReference("import-source", artifact),
        artifact,
      };
      const bibliography = (
        INTAKE_BIBLIOGRAPHY_FORMATS as readonly string[]
      ).includes(s.format);
      const keys: { kind: string; id: string }[] = decoded.groups.map((g) => ({
        kind: "group",
        id: g.external_id,
      }));
      for (const item of decoded.items)
        if (item.record) {
          keys.push({ kind: "record", id: item.record.external_id });
          // A bibliography file may name one attachment twice; the first
          // record keeps it (prepare), so it is no staging conflict (6.4.14).
          if (!s.metadata_only && !bibliography)
            for (const f of item.record.files)
              keys.push({ kind: "file", id: f.external_id });
        }
      await this.writes.run(async () => {
        const staged = await this.read<ImportPart[]>({
          op: "parts",
          batch_id: id,
        });
        const old = staged.find((v) => v.sequence === sequence);
        // Every non-empty lookup line is one item; the limit covers the batch.
        if (
          s.format === "lookup" &&
          staged
            .filter((v) => v.sequence !== sequence)
            .reduce((n, v) => n + v.record_count, decoded.items.length) >
            IMPORT_LIMITS.lookup_lines
        )
          throw new ImportSessionError("intake-lookup-too-many");
        const ticket = await this.recovery.prepare([
          descriptor,
          ...(old
            ? [{ reference: old.reference, artifact: old.artifact }]
            : []),
        ]);
        try {
          await this.files.publish(stage, descriptor.reference);
          await this.write({
            op: "part",
            batch_id: id,
            sequence,
            part: descriptor,
            artifact_id: `import-source:${description.sha256}`,
            records: decoded.items.length,
            keys,
            now: new Date(this.now()).toISOString(),
          });
        } finally {
          await this.recovery.complete(ticket);
        }
      });
      return this.project(await this.stored(id));
    } finally {
      await stage.discard();
    }
  }
  private async decodePart(format: string, part: ImportPart) {
    const data = await this.files.withVerified(
      part.reference,
      part.artifact,
      async (chunks) => {
        const values: Buffer[] = [];
        for await (const chunk of chunks) values.push(Buffer.from(chunk));
        return JSON.parse(Buffer.concat(values).toString("utf8")) as {
          import_data: unknown;
        };
      },
      { maxBytes: IMPORT_LIMITS.request_bytes, signal: this.stop.signal },
    );
    return this.decode(format, data.import_data, part.sequence);
  }
  private async prepare(s: StoredImportSession) {
    const parts = await this.read<ImportPart[]>({
        op: "parts",
        batch_id: s.batch_id,
      }),
      groups = new Map<string, ImportGroup>(),
      references = new Set<string>(),
      decoded = new Map<number, ImportAdapterResult>(),
      summary = blank(s.path_folders),
      zotero = s.format === "zotero-api",
      zoteroAnnotations: {
        record: ImportRecord;
      }[] = [],
      annotationReasons = emptyIntakeAnnotationReasons(),
      notesTooLong: IntakeNoteTooLongItem[] = [];
    const seenFiles = new Set<string>();
    for (const part of parts) {
      let data = await this.decodePart(s.format, part);
      // Bibliography files: a later record naming an attachment reference
      // already named loses it; the first keeps it (6.4.14). Parts come in
      // sequence order.
      if ((INTAKE_BIBLIOGRAPHY_FORMATS as readonly string[]).includes(s.format))
        data = {
          ...data,
          items: data.items.map((item) => {
            const files = item.record?.files ?? [];
            const kept = files.filter((f) => !seenFiles.has(f.external_id));
            for (const f of kept) seenFiles.add(f.external_id);
            return kept.length === files.length
              ? item
              : { ...item, record: { ...item.record!, files: kept } };
          }),
        };
      decoded.set(part.sequence, data);
      if (data.notes_too_long?.length) {
        for (const entry of data.notes_too_long) {
          if (notesTooLong.length >= 200) break;
          notesTooLong.push({
            external_id: entry.external_id,
            record_external_id: entry.record_external_id,
            source_ref: sourceRefOf(s, entry.external_id) ?? entry.external_id,
            preview: entry.preview,
          });
        }
      }
      if (s.source.identity === "adhoc") {
        if (data.groups.length)
          addExcluded(summary, "groups", data.groups.length);
      } else
        for (const group of data.groups) groups.set(group.external_id, group);
      for (const e of data.excluded)
        if (zotero && annotationReasonKind(e.kind))
          annotationReasons[annotationReasonKind(e.kind)!] += e.count;
        else
          addExcluded(
            summary,
            s.metadata_only &&
              ["additional-file", "non-pdf-file"].includes(e.kind)
              ? "metadata-only-attachment"
              : e.kind,
            e.count,
          );
      for (const item of data.items)
        if (item.record) {
          const record = item.record,
            primary = s.metadata_only ? null : selected(record);
          if (s.source.identity !== "adhoc" && !data.optional_group_references)
            for (const id of record.groups) references.add(id);
          if (s.metadata_only) {
            const skippedAttachments =
              record.files.length +
              (record.links?.length ?? 0) +
              (record.notes?.length ?? 0);
            if (skippedAttachments)
              addExcluded(
                summary,
                "metadata-only-attachment",
                skippedAttachments,
              );
          } else {
            for (const f of record.files) {
              if (
                f !== primary &&
                f.size_bytes !== null &&
                f.size_bytes > ATTACHMENT_LIMITS.max_file_bytes
              )
                addExcluded(summary, "attachment-too-large");
            }
          }
          if (!s.import_user_tags && record.user_tags.length)
            addExcluded(summary, "user-tags-disabled", record.user_tags.length);
          if (s.format === "zotero-api") {
            if (record.annotations.length && !record.file_only)
              zoteroAnnotations.push({ record });
            continue;
          }
          for (const a of record.annotations) {
            if (
              !["highlight", "underline", "region"].includes(a.kind) ||
              a.note.length > 20000 ||
              a.quote.length > 4000
            ) {
              (summary.annotations as { unsupported: number }).unsupported++;
              addExcluded(
                summary,
                a.note.length > 20000
                  ? "annotation-note-too-long"
                  : a.quote.length > 4000
                    ? "annotation-quote-too-long"
                    : "unsupported-annotation",
              );
            } else {
              (summary.annotations as { supported: number; deferred: number })
                .supported++;
              (summary.annotations as { deferred: number }).deferred++;
            }
          }
        }
    }
    if (notesTooLong.length) {
      (summary as { attachments: IntakeAttachmentsSummary }).attachments = {
        ...(summary.attachments ?? emptyIntakeAttachmentsSummary()),
        notes_too_long_items: notesTooLong,
      };
    }
    const visiting = new Set<string>(),
      depths = new Map<string, number>();
    const visit = (id: string): number => {
      const cached = depths.get(id);
      if (cached !== undefined) return cached;
      if (visiting.has(id)) throw new ImportSessionError("intake-group-cycle");
      const group = groups.get(id);
      if (!group) throw new ImportSessionError("intake-group-missing");
      if (visiting.size >= 128)
        throw new ImportSessionError("intake-group-depth");
      visiting.add(id);
      const depth =
        group.parent_external_id === null
          ? 1
          : 1 + visit(group.parent_external_id);
      visiting.delete(id);
      if (depth > 128) throw new ImportSessionError("intake-group-depth");
      depths.set(id, depth);
      return depth;
    };
    for (const id of groups.keys()) visit(id);
    for (const id of references) visit(id);
    // Memberships in groups never sent are left out where the format allows it.
    for (const [sequence, data] of decoded)
      if (data.optional_group_references)
        decoded.set(sequence, {
          ...data,
          items: data.items.map((item) =>
            item.record?.groups.some((g) => !groups.has(g))
              ? {
                  ...item,
                  record: {
                    ...item.record,
                    groups: item.record.groups.filter((g) => groups.has(g)),
                  },
                }
              : item,
          ),
        });
    const fileItems = await this.fileItems.prepare(s, decoded);
    // Transfer annotations on released file-only records (standalone Zotero PDFs)
    // onto their corresponding delivered file items; count missing standalone files'
    // annotations as file-missing (6.4.13).
    const releasedAnnotations = new Map<string, readonly IntakeAnnotation[]>();
    let missingStandaloneSupported = 0;
    for (const [sequence, data] of decoded)
      if (
        sequence !== IMPORT_LIMITS.parts &&
        data.items.some((item) => item.record?.file_only)
      )
        decoded.set(sequence, {
          ...data,
          items: data.items.flatMap((item) => {
            if (!item.record?.file_only) return [item];
            const releasedItemId = fileItems.released.get(
              item.record.external_id,
            );
            if (releasedItemId) {
              if (item.record.annotations.length) {
                releasedAnnotations.set(
                  releasedItemId,
                  item.record.annotations.map((a) => ({
                    ...a,
                    file_external_id: releasedItemId,
                  })),
                );
              }
              return [];
            }
            if (zotero && item.record.annotations.length) {
              for (const a of item.record.annotations) {
                if (["highlight", "underline", "region"].includes(a.kind))
                  missingStandaloneSupported++;
                const reason = annotationReason(a) ?? "file-missing";
                annotationReasons[reason]++;
              }
            }
            return [
              {
                ...item,
                record: null,
                reason: "standalone-file-missing",
              },
            ];
          }),
        });
    if (releasedAnnotations.size) {
      const partData = decoded.get(IMPORT_LIMITS.parts);
      if (partData) {
        decoded.set(IMPORT_LIMITS.parts, {
          ...partData,
          items: partData.items.map((item) => {
            if (!item.record) return item;
            const anns = releasedAnnotations.get(item.record.external_id);
            if (!anns?.length) return item;
            const updatedRecord: ImportRecord = {
              ...item.record,
              annotations: anns,
            };
            if (zotero) zoteroAnnotations.push({ record: updatedRecord });
            return { ...item, record: updatedRecord };
          }),
        });
      }
    }
    if (zotero) {
      // Preview counts (6.4.13): what the kind, comment, quote, position and
      // earlier imports decide now; the rest waits for its file.
      let supported = missingStandaloneSupported,
        waiting = 0;
      for (const { record } of zoteroAnnotations) {
        const plan = await this.annotationPlan(s, record);
        supported += record.annotations.filter((a) =>
          ["highlight", "underline", "region"].includes(a.kind),
        ).length;
        for (const [reason, n] of Object.entries(plan.reasons))
          annotationReasons[reason as IntakeAnnotationReason] += n;
        waiting += plan.candidates.length;
      }
      (summary as { annotations: ImportSummary["annotations"] }).annotations = {
        supported,
        unsupported: annotationReasons["unsupported-kind"],
        imported: 0,
        deferred: waiting,
        importable: waiting,
        by_reason: annotationReasons,
      };
    }
    const dataItems: StoredIntakeItem[] = [];
    const lookup =
      s.format === "lookup"
        ? await this.lookupItems.stage(s, decoded, s.reference_source)
        : new Map<string, StoredIntakeItem>();
    if (s.format === "lookup")
      for (const [sequence, data] of decoded)
        if (sequence !== IMPORT_LIMITS.parts)
          decoded.set(sequence, {
            ...data,
            items: data.items.map((item) =>
              this.lookupItems.adapterItem(s.batch_id, sequence, item, lookup),
            ),
          });
    for (const [sequence, data] of decoded) {
      if (sequence === IMPORT_LIMITS.parts || s.format === "lookup") continue;
      for (const value of data.items)
        dataItems.push({
          item_id: intakeId([
            "intake-item",
            s.batch_id,
            sequence,
            value.record_index,
          ]),
          batch_id: s.batch_id,
          origin: "data",
          sequence,
          record_index: value.record_index,
          external_id: value.record?.external_id ?? value.external_id ?? null,
          title: value.record?.metadata.title ?? null,
          file_name: null,
          candidate_transfer_id: null,
          recognition: null,
          possible_duplicates: [],
          unpaired: false,
          needs_decision: false,
          decision: null,
          disposition: null,
          literature_id: null,
          decided_by: null,
          decided_at: null,
          work: value.record
            ? {
                relative_path: null,
                paired_to: null,
                clues: null,
                result: null,
                reason: null,
                source_url: null,
                record: value.record,
                ...(fileItems.paired.get(value.record.external_id)
                  ? {
                      retained_item_id: fileItems.paired.get(
                        value.record.external_id,
                      )!.item_id,
                    }
                  : {}),
              }
            : null,
        });
    }
    if (dataItems.length)
      await this.writes.run(() =>
        this.fileItems.write({
          kind: "stage-data",
          batch_id: s.batch_id,
          items: dataItems,
          now: new Date(this.now()).toISOString(),
        }),
      );
    (summary.files as { unpaired: number }).unpaired = fileItems.items.filter(
      (i) => i.unpaired,
    ).length;
    for (const item of fileItems.items)
      if (item.work?.clues?.reason)
        addExcluded(summary, item.work.clues.reason);
    if (s.format === "lookup")
      (summary as { lookup?: IntakeLookupSummary }).lookup = lookupSummary([
        ...lookup.values(),
      ]);
    return {
      parts,
      sequences: [...decoded.keys()],
      groups,
      summary,
      decoded,
      fileItems,
      lookup,
    };
  }
  private async assertFileSnapshot(
    id: string,
    items: readonly StoredIntakeItem[],
    lookup?: ReadonlyMap<string, StoredIntakeItem>,
  ) {
    const all = await this.fileItems.read<StoredIntakeItem[]>({
      kind: "all",
      batch_id: id,
    });
    const current = all.filter((i) => i.origin === "file");
    if (hash(current) !== hash(items))
      throw new ImportSessionError("intake-data-changed");
    // Lookup decisions and results confirmed are the ones prepared.
    const byId = (values: Iterable<StoredIntakeItem>) =>
      [...values].sort((a, b) => a.item_id.localeCompare(b.item_id));
    if (
      lookup?.size &&
      hash(byId(all.filter((i) => lookup.has(i.item_id)))) !==
        hash(byId(lookup.values()))
    )
      throw new ImportSessionError("intake-data-changed");
  }
  private mapping(
    library_key: string,
    object_kind: ExternalObjectMapping["object_kind"],
    external_id: string,
  ) {
    return this.read<ExternalObjectMapping | null>({
      op: "mapping",
      library_key,
      object_kind,
      external_id,
    });
  }
  /**
   * The record content a source record and its mapping are keyed by. Zotero
   * annotations, notes and links are user-owned / attachment items (ADR 0080):
   * changing them does not create a new bibliographic observation.
   */
  private content(s: StoredImportSession, record: ImportRecord) {
    if (
      s.format === "zotero-api" &&
      (record.annotations.length ||
        (record.links?.length ?? 0) > 0 ||
        (record.notes?.length ?? 0) > 0)
    ) {
      const { links: _links, notes: _notes, ...rest } = record;
      void _links;
      void _notes;
      return hash({ ...rest, annotations: [] });
    }
    return hash(record);
  }
  /**
   * What can be decided about a record's annotations before its files arrive,
   * and the candidates that wait for their PDF file (primary or attachment, 6.4.13).
   */
  private async annotationPlan(s: StoredImportSession, record: ImportRecord) {
    const reasons: Partial<Record<IntakeAnnotationReason, number>> = {};
    const add = (reason: IntakeAnnotationReason) =>
      (reasons[reason] = (reasons[reason] ?? 0) + 1);
    const pdfExternalIds = s.metadata_only
      ? new Set<string>()
      : new Set(
          record.files
            .filter(
              (f) =>
                f.media_type === "application/pdf" &&
                (f.preferred ||
                  f.size_bytes === null ||
                  f.size_bytes <= ATTACHMENT_LIMITS.max_file_bytes),
            )
            .map((f) => f.external_id),
        );
    const open: IntakeAnnotation[] = [];
    for (const a of record.annotations) {
      const reason =
        annotationReason(a) ??
        (!pdfExternalIds.has(a.file_external_id) ? "file-missing" : null);
      if (reason) add(reason);
      else open.push(a);
    }
    const imported = open.length
      ? new Set(
          await this.read<string[]>({
            op: "mapped",
            library_key: s.library_key,
            object_kind: "annotation",
            external_ids: open.map((a) => a.external_id),
          }),
        )
      : new Set<string>();
    const candidates = open.filter((a) => {
      if (!imported.has(a.external_id)) return true;
      add("already-imported");
      return false;
    });
    return { reasons, candidates };
  }
  /** Keep a record's waiting annotations on its item until each PDF file settles. */
  private async stageAnnotations(
    s: StoredImportSession,
    itemId: string,
    record: ImportRecord,
    queuedFileExternalIds: ReadonlySet<string>,
  ) {
    const plan = await this.annotationPlan(s, record);
    if (!plan.candidates.length) return;
    const stored = await this.fileItems.read<StoredIntakeItem>({
      kind: "one",
      batch_id: s.batch_id,
      item_id: itemId,
    });
    if (
      stored.work?.annotation_result ||
      stored.work?.annotation_results_by_file
    )
      return;
    const missingByFile: Record<string, Record<string, number>> = {};
    for (const a of plan.candidates) {
      if (!queuedFileExternalIds.has(a.file_external_id)) {
        const entry = (missingByFile[a.file_external_id] ??= {});
        entry["file-missing"] = (entry["file-missing"] ?? 0) + 1;
      }
    }
    await this.fileItems.write({
      kind: "update",
      batch_id: s.batch_id,
      item_id: itemId,
      work: {
        ...(stored.work ?? {
          relative_path: null,
          paired_to: null,
          clues: null,
          result: null,
          reason: null,
          source_url: null,
        }),
        annotations: plan.candidates,
        ...(Object.keys(missingByFile).length
          ? { annotation_results_by_file: missingByFile }
          : {}),
      },
      now: new Date(this.now()).toISOString(),
    });
  }
  /**
   * Import the waiting annotations of a settled PDF file (primary or attachment,
   * 6.4.13): whenever the settled bytes match either the paper's primary PDF or
   * an active PDF attachment byte-for-byte; positions through that PDF's page
   * frames; each mark through the marks owner, registered to this batch, then
   * its external mapping.
   */
  private importAnnotations(
    id: string,
    fileId: string,
    session?: StoredImportSession,
  ): Promise<void> {
    const key = `${id}\u0000${fileId}`;
    const running = this.annotationRuns.get(key);
    if (running) return running;
    const pending = this.importAnnotationsOwned(id, fileId, session).finally(
      () => this.annotationRuns.delete(key),
    );
    this.annotationRuns.set(key, pending);
    return pending;
  }
  private async importAnnotationsOwned(
    id: string,
    fileId: string,
    session?: StoredImportSession,
  ) {
    const s = session ?? (await this.stored(id));
    if (s.format !== "zotero-api" || s.state !== "running") return;
    if (
      s.metadata_complete &&
      s.summary !== null &&
      s.summary.annotations.supported === 0
    )
      return;
    const itemId = await this.read<string | null>({
      op: "file-item",
      batch_id: id,
      file_id: fileId,
    });
    if (!itemId) return;
    const item = await this.fileItems.read<StoredIntakeItem>({
      kind: "one",
      batch_id: id,
      item_id: itemId,
    });
    const allAnnotations = item.work?.annotations ?? [];
    if (!allAnnotations.length || item.work?.annotation_result) return;
    const file = await this.read<ImportFileStatus>({
      op: "file",
      batch_id: id,
      file_id: fileId,
    });
    if (file.status === "pending") return;
    if (item.work?.annotation_results_by_file?.[file.external_id]) return;
    const candidates = allAnnotations.filter(
      (a) => a.file_external_id === file.external_id,
    );
    if (!candidates.length) return;
    const result: Record<string, number> = {};
    const add = (key: string, n = 1) => (result[key] = (result[key] ?? 0) + n);
    let targetAsset: Asset | null = null;
    if (file.status !== "conflict" && file.sha256) {
      const facts = await this.database.currentFacts(file.literature_id);
      if (facts?.primary_asset && facts.primary_asset.sha256 === file.sha256) {
        targetAsset = facts.primary_asset;
      } else {
        const attPdf = await this.attachments.findPdfBySha256(
          file.literature_id,
          file.sha256,
          this.stop.signal,
        );
        if (attPdf) {
          targetAsset = {
            asset_id: attPdf.asset_id,
            sha256: attPdf.sha256,
            size_bytes: attPdf.size_bytes,
            media_type: attPdf.media_type,
            path: attPdf.relative_path,
          } as unknown as Asset;
        }
      }
    }
    if (!targetAsset) {
      add(
        file.status === "conflict" ? "pdf-differs" : "file-missing",
        candidates.length,
      );
    } else {
      let frames: PdfPageFrames | null = null;
      try {
        frames = await this.pageFrames(
          targetAsset,
          candidates.flatMap((a) =>
            a.page_index === null ? [] : [a.page_index],
          ),
          this.stop.signal,
        );
      } catch (error) {
        if (this.stop.signal.aborted) throw error;
        this.logger.warn("Annotation page frames could not be read");
      }
      for (const a of candidates) {
        const markId = intakeId(["import-mark", s.library_key, a.external_id]);
        if (await this.mapping(s.library_key, "annotation", a.external_id)) {
          add("already-imported");
          continue;
        }
        const planned = frames
          ? annotationMarkRequest(a, {
              literature_id: file.literature_id,
              sha256: targetAsset.sha256,
              mark_id: markId,
              page_count: frames.page_count,
              frames: frames.frames,
            })
          : { reason: "position-invalid" as const };
        if ("reason" in planned) {
          add(planned.reason);
          continue;
        }
        const written = await this.writes.run(async () => {
          try {
            await this.marks.manageForIntake(
              planned.request,
              id,
              this.stop.signal,
            );
          } catch (error) {
            const code =
              error instanceof ContractValidationError
                ? "mark-request-invalid"
                : (error as { code?: string }).code;
            // A replay after the mark was written but before its mapping.
            if (code !== "mark-exists") {
              if (
                code === "mark-request-invalid" ||
                code === "mark-anchor-invalid"
              )
                return false;
              throw error;
            }
          }
          await this.write({
            op: "mapping",
            mapping: {
              library_key: s.library_key,
              object_kind: "annotation",
              external_id: a.external_id,
              internal_id: markId,
              content_sha256: null,
              observation_id: null,
              state: "settled",
            },
          });
          return true;
        });
        add(written ? "imported" : "position-invalid");
      }
    }
    await this.writes.run(async () => {
      const current = await this.fileItems.read<StoredIntakeItem>({
        kind: "one",
        batch_id: id,
        item_id: itemId,
      });
      if (
        current.work &&
        !current.work.annotation_result &&
        !current.work.annotation_results_by_file?.[file.external_id]
      )
        await this.fileItems.write({
          kind: "update",
          batch_id: id,
          item_id: itemId,
          work: {
            ...current.work,
            annotation_results_by_file: {
              ...(current.work.annotation_results_by_file ?? {}),
              [file.external_id]: result,
            },
          },
          now: new Date(this.now()).toISOString(),
        });
    });
  }
  /** Settled files whose annotations a stopped process did not import yet. */
  private async recoverAnnotations(id: string) {
    const s = await this.stored(id);
    if (s.format !== "zotero-api" || s.state !== "running") return;
    for (const fileId of await this.read<string[]>({
      op: "annotation-files",
      batch_id: id,
    }))
      await this.importAnnotations(id, fileId);
  }
  private observation(
    s: StoredImportSession,
    record: ImportRecord,
    fileSha?: string,
  ): MetadataObservation {
    const content = this.content(s, record),
      legacy =
        s.source.identity === "adhoc" &&
        s.format !== "web-page" &&
        s.format !== "lookup" &&
        fileSha === undefined;
    return parseMetadataObservation({
      observation_id: intakeId([
        s.library_key,
        record.external_id,
        content,
        "observation",
      ]),
      provenance: {
        provenance_id: intakeId([
          s.library_key,
          record.external_id,
          content,
          "provenance",
        ]),
        source_kind: "user",
        source_name:
          s.format === "web-page"
            ? "web-capture"
            : legacy
              ? "bibliographic-import"
              : "import",
        source_record_id: legacy
          ? null
          : JSON.stringify([s.library_key, record.external_id]),
        observed_at: s.confirmed_at ?? s.created_at,
        input_sha256: legacy ? null : (fileSha ?? content),
        parameters_sha256: null,
      },
      source_type: record.source_type,
      source_type_mapping_version: SOURCE_TYPE_MAPPING_VERSION,
      metadata: record.metadata,
      version_role: null,
      version_links: record.metadata.identifiers.length
        ? [{ record_id: null, identifiers: [record.metadata.identifiers[0]!] }]
        : [],
      declared_keywords: record.metadata.keywords,
      reference_texts: [],
      reference_count: null,
      cited_by_count: null,
      asset_hints: [],
    });
  }
  private async assessRecord(
    s: StoredImportSession,
    record: ImportRecord,
    mapping: ExternalObjectMapping | null,
    fileSha?: string,
  ) {
    if (mapping?.content_sha256 === this.content(s, record)) {
      const facts = await this.database.currentFacts(mapping.internal_id);
      const withdrawn = await this.database.literatureWithdrawn(
        mapping.internal_id,
      );
      return facts
        ? {
            disposition: withdrawn
              ? ("restored" as const)
              : ("matched" as const),
            literature_id: mapping.internal_id,
            reason: null,
            unchanged: true,
          }
        : {
            disposition: "conflict" as const,
            literature_id: null,
            reason: "external-target-missing",
            unchanged: false,
          };
    }
    return {
      ...(await this.identity.preview(
        this.observation(s, record, fileSha),
        mapping?.internal_id,
      )),
      unchanged: false,
    };
  }
  private async observeRecord(
    s: StoredImportSession,
    record: ImportRecord,
    observation: MetadataObservation,
    mapping: ExternalObjectMapping | null,
    unchanged: boolean,
    resolving?: StoredIntakeItem,
  ): Promise<LiteratureIdentityDecision> {
    // Carry the same retained-item guard into identity publication, so a new
    // literature, its member and ownership commit together even after confirm.
    const resolution = resolving
      ? {
          item_id: resolving.item_id,
          now: new Date(this.now()).toISOString(),
        }
      : undefined;
    if (unchanged) {
      const facts = await this.database.currentFacts(mapping!.internal_id);
      const withdrawn = await this.database.literatureWithdrawn(
        mapping!.internal_id,
      );
      if (!facts)
        return { disposition: "rejected", reason: "external-target-missing" };
      await this.database.writeIntake({
        operation: "member",
        member: {
          batch_id: parseIntakeBatchId(s.batch_id!),
          literature_id: mapping!.internal_id,
          disposition: withdrawn ? "restored" : "matched",
          ...(resolution ? { resolution } : {}),
        },
      });
      return {
        disposition: "accepted",
        literature_id: mapping!.internal_id,
        meta_literature_id: facts.literature.meta_literature_id,
        outcome: withdrawn ? "restored" : "matched",
        created: false,
      };
    }
    try {
      return await this.identity.observe(observation, {
        intake_batch_id: parseIntakeBatchId(s.batch_id!),
        ...(resolution ? { intake_resolution: resolution } : {}),
        ...(mapping ? { target_literature_id: mapping.internal_id } : {}),
      });
    } catch (error) {
      if (s.source.identity !== "adhoc" || storageFailure(error)) throw error;
      return { disposition: "rejected", reason: "identity-failed" };
    }
  }
  /**
   * The library paper an identifier line names, by the same read-only identity
   * assessment an import preview uses; deleted and withdrawn papers match too.
   */
  private async libraryMatch(
    s: StoredImportSession,
    work: NonNullable<StoredIntakeItem["work"]>,
  ) {
    return this.libraryMatchRecord(s, {
      ...work.record!,
      metadata: lookupGiven(work),
    });
  }
  /**
   * The same assessment for one identifier a file carries (6.4.6 step 2).
   * Only a DOI may stand without a title; other identifiers borrow the
   * file's provisional title, which the caller then checks against the clues.
   */
  private async libraryMatchIdentifier(
    s: StoredImportSession,
    identifier: Identifier,
    title: string,
  ) {
    let metadata: LiteratureMetadata;
    try {
      metadata = parseLiteratureMetadata({
        ...EMPTY_METADATA,
        identifiers: [identifier],
        title: identifier.namespace === "doi" ? null : title || null,
      });
    } catch {
      return null;
    }
    return this.libraryMatchRecord(s, {
      external_id: "file-recognition",
      metadata,
      source_type: null,
      groups: [],
      user_tags: [],
      files: [],
      annotations: [],
    });
  }
  private async libraryMatchRecord(
    s: StoredImportSession,
    record: ImportRecord,
  ) {
    const assessed = await this.identity.preview(this.observation(s, record));
    if (
      (assessed.disposition !== "matched" &&
        assessed.disposition !== "restored") ||
      !assessed.literature_id
    )
      return null;
    const facts = await this.database.currentFacts(assessed.literature_id);
    return facts
      ? {
          literature_id: assessed.literature_id,
          metadata: facts.literature.metadata,
        }
      : null;
  }
  /** One recognition progress for the file items and lookup lines of a batch. */
  private progress(
    id: string,
    files: readonly StoredIntakeItem[],
    lookup: Iterable<StoredIntakeItem>,
  ) {
    const a = this.fileItems.progress(id, files),
      b = this.lookupItems.progress(id, lookup);
    if (!b.total) return a;
    if (!files.length) return b;
    return {
      state:
        a.state === "running" || b.state === "running"
          ? ("running" as const)
          : a.state === "cancelled" || b.state === "cancelled"
            ? ("cancelled" as const)
            : a.state === "done" && b.state === "done"
              ? ("done" as const)
              : ("idle" as const),
      recognized: a.recognized + b.recognized,
      total: a.total + b.total,
      current: a.state === "running" ? a.current : null,
      ...("reason" in a
        ? { reason: a.reason }
        : "reason" in b
          ? { reason: b.reason }
          : {}),
    };
  }
  private async setRecognitionState(
    batchId: string,
    state: {
      readonly previewed?: boolean;
      readonly running_pid?: number | null;
    },
  ): Promise<void> {
    if (this.stop.signal.aborted) return;
    await this.writes.run(() =>
      this.write({
        op: "recognition-state",
        batch_id: batchId,
        ...(state.previewed === undefined
          ? {}
          : { previewed: state.previewed }),
        ...(state.running_pid === undefined
          ? {}
          : { running_pid: state.running_pid }),
        now: new Date(this.now()).toISOString(),
      }),
    );
  }
  private async startFileRecognition(
    s: StoredImportSession,
    items: readonly StoredIntakeItem[],
    autoAdmit = true,
  ) {
    if (this.stop.signal.aborted || this.stopping.has(s.batch_id)) return;
    const hasPending = items.some(
      (i) =>
        i.work &&
        !i.work.reason &&
        !i.work.paired_to &&
        (!i.unpaired || i.work?.included === true) &&
        (!i.work.result || i.recognition?.state === "cancelled"),
    );
    if (items.length)
      await this.setRecognitionState(s.batch_id, {
        previewed: true,
        running_pid: hasPending ? process.pid : null,
      });
    if (this.stop.signal.aborted || this.stopping.has(s.batch_id)) {
      if (items.length && hasPending)
        await this.setRecognitionState(s.batch_id, { running_pid: null });
      return;
    }
    const onDone = autoAdmit
      ? () => this.autoAdmitAfterRecognition(s.batch_id)
      : undefined;
    const onFinish = () => {
      if (this.stopping.has(s.batch_id)) return;
      return this.setRecognitionState(s.batch_id, { running_pid: null });
    };
    const started = this.fileItems.start(s, items, onDone, onFinish);
    if (!started && hasPending)
      await this.setRecognitionState(s.batch_id, { running_pid: null });
  }
  private autoAdmitAfterRecognition(id: string) {
    if (this.stop.signal.aborted || this.stopping.has(id)) return;
    this.autoAdmitting++;
    void this.tracked(async () => {
      try {
        const current = await this.stored(id);
        if (
          !["collecting", "awaiting-confirmation"].includes(current.state) ||
          !current.recognition_started ||
          this.stopping.has(id)
        )
          return;
        const all = await this.fileItems.read<StoredIntakeItem[]>({
          kind: "all",
          batch_id: id,
        });
        const files = all.filter((i) => i.origin === "file");
        const lookup = all.filter((i) => i.origin === "data" && i.work?.lookup);
        const progress = this.progress(id, files, lookup);
        if (progress.state !== "done") {
          if (progress.state === "idle") {
            await this.startFileRecognition(current, files, true);
            this.lookupItems.start(current, lookup, () =>
              this.autoAdmitAfterRecognition(id),
            );
          }
          return;
        }
        try {
          await this.confirmInBackground(id);
        } catch (error) {
          if (
            error instanceof ImportSessionError &&
            error.code === "intake-data-changed"
          ) {
            const retry = await this.stored(id);
            if (
              ["collecting", "awaiting-confirmation"].includes(retry.state) &&
              retry.recognition_started &&
              !this.stopping.has(id)
            ) {
              const latestAll = await this.fileItems.read<StoredIntakeItem[]>({
                kind: "all",
                batch_id: id,
              });
              const latestFiles = latestAll.filter((i) => i.origin === "file");
              const latestLookup = latestAll.filter(
                (i) => i.origin === "data" && i.work?.lookup,
              );
              const nextProgress = this.progress(id, latestFiles, latestLookup);
              if (nextProgress.state === "idle") {
                await this.startFileRecognition(retry, latestFiles, true);
                this.lookupItems.start(retry, latestLookup, () =>
                  this.autoAdmitAfterRecognition(id),
                );
              } else if (nextProgress.state === "done")
                setImmediate(() => this.autoAdmitAfterRecognition(id));
            }
            return;
          }
          if (
            error instanceof ImportSessionError &&
            ["intake-batch-state", "intake-closed"].includes(error.code)
          )
            return;
          this.logger.warn("Auto-admission after recognition failed");
        }
      } finally {
        this.autoAdmitting--;
      }
    }).catch(() => undefined);
  }
  private async resumeAfterRecognition(id: string) {
    if (this.stop.signal.aborted || this.stopping.has(id)) return;
    try {
      const current = await this.stored(id);
      if (
        !["collecting", "awaiting-confirmation"].includes(current.state) ||
        !current.recognition_started ||
        this.stopping.has(id)
      )
        return;
      await this.writes.run(() =>
        this.write({
          op: "recognition-started",
          batch_id: id,
          started: true,
          claim_owner: true,
          now: new Date(this.now()).toISOString(),
        }),
      );
      const all = await this.fileItems.read<StoredIntakeItem[]>({
        kind: "all",
        batch_id: id,
      });
      const files = all.filter((i) => i.origin === "file");
      const lookup = all.filter((i) => i.origin === "data" && i.work?.lookup);
      const progress = this.progress(id, files, lookup);
      if (progress.state === "cancelled" || progress.state === "running")
        return;
      if (progress.state === "done") {
        this.autoAdmitAfterRecognition(id);
        return;
      }
      await this.startFileRecognition(current, files, true);
      this.lookupItems.start(current, lookup, () =>
        this.autoAdmitAfterRecognition(id),
      );
    } catch {
      this.logger.warn("Resume recognition batch failed");
    }
  }
  preview(id: string, options?: { readonly autoAdmit?: boolean }) {
    const autoAdmit = options?.autoAdmit !== false;
    return this.tracked(async () => {
      const previewMovedOn = async (current: StoredImportSession) => {
        const batch = await this.project(current);
        const all = await this.fileItems.read<StoredIntakeItem[]>({
          kind: "all",
          batch_id: id,
        });
        const files = all.filter((i) => i.origin === "file");
        const lookup = all.filter((i) => i.origin === "data" && i.work?.lookup);
        const rec = this.progress(id, files, lookup);
        const summary =
          current.state === "running" && !current.metadata_complete
            ? withCluesUnread(
                { ...blank(current.path_folders), ...current.summary },
                current.path_folders,
              )
            : await this.summary(current);
        return {
          batch,
          estimated: true as const,
          summary: { ...summary, full_text: batch.full_text },
          recognition: {
            ...rec,
            state: "done" as const,
            recognized: rec.total,
            current: null,
          },
        };
      };
      let s = await this.stored(id);
      if (s.state === "running" || s.state === "finished")
        return previewMovedOn(s);
      if (
        this.stopping.has(id) ||
        !["collecting", "awaiting-confirmation"].includes(s.state)
      )
        throw new ImportSessionError("intake-batch-state");
      let prepared: Awaited<ReturnType<ImportSessionService["prepare"]>>;
      try {
        prepared = await this.prepare(s);
      } catch (error) {
        if (
          error instanceof ImportSessionError &&
          error.code === "intake-batch-state"
        ) {
          const latest = await this.stored(id);
          if (latest.state === "running" || latest.state === "finished")
            return previewMovedOn(latest);
        }
        throw error;
      }
      const summary = prepared.summary,
        hasContent =
          prepared.parts.length > 0 || prepared.fileItems.items.length > 0;
      if (this.stopping.has(id))
        throw new ImportSessionError("intake-batch-state");
      s = await this.stored(id);
      if (s.state === "running" || s.state === "finished")
        return previewMovedOn(s);
      if (hasContent && !s.recognition_started) {
        s = await this.writes.run(async () => {
          const latest = await this.stored(id);
          if (
            latest.recognition_started ||
            !["collecting", "awaiting-confirmation"].includes(latest.state)
          )
            return latest;
          await this.write({
            op: "recognition-started",
            batch_id: id,
            started: true,
            now: new Date(this.now()).toISOString(),
          });
          return this.stored(id);
        });
      }
      if (s.state === "running" || s.state === "finished")
        return previewMovedOn(s);
      if (
        this.stopping.has(id) ||
        !["collecting", "awaiting-confirmation"].includes(s.state)
      )
        throw new ImportSessionError("intake-batch-state");
      await this.startFileRecognition(s, prepared.fileItems.items, autoAdmit);
      if (this.stopping.has(id))
        throw new ImportSessionError("intake-batch-state");
      this.lookupItems.start(
        s,
        prepared.lookup.values(),
        autoAdmit ? () => this.autoAdmitAfterRecognition(id) : undefined,
      );
      for (const sequence of prepared.sequences)
        for (const item of prepared.decoded.get(sequence)!.items) {
          if (!item.record) {
            if (
              item.reason !== "unpaired-file" &&
              item.reason !== "excluded" &&
              !NOT_ADMITTED.has(item.reason ?? "")
            )
              (summary.records as { rejected: number }).rejected++;
            continue;
          }
          const record = item.record;
          const named = prepared.lookup.get(
            lookupItemId(id, sequence, item.record_index),
          );
          const retained =
            sequence === IMPORT_LIMITS.parts
              ? prepared.fileItems.items.find(
                  (i) => i.item_id === record.external_id,
                )
              : prepared.fileItems.paired.get(record.external_id);
          let mapping = await this.mapping(
            s.library_key,
            "record",
            record.external_id,
          );
          const candidate = retained?.candidate_transfer_id
            ? await this.fileItems.transfers.recover(
                retained.candidate_transfer_id,
              )
            : null;
          const owner =
            candidate &&
            (s.source.identity === "adhoc" || sequence === IMPORT_LIMITS.parts)
              ? await this.fileItems.read<{
                  literature_id: string;
                  withdrawn: number;
                  ambiguous?: number;
                } | null>({ kind: "hash", sha256: candidate.sha256 })
              : null;
          if (owner)
            mapping = {
              library_key: s.library_key,
              object_kind: "record",
              external_id: record.external_id,
              internal_id: owner.literature_id,
              content_sha256: null,
              observation_id: null,
              state: "settled",
            };
          if (owner?.ambiguous) {
            (summary.records as { conflicts: number }).conflicts++;
            continue;
          }
          const decision = await this.assessRecord(
            s,
            record,
            mapping,
            sequence === IMPORT_LIMITS.parts ? candidate?.sha256 : undefined,
          );
          const namedResult = named?.work?.result;
          if (
            namedResult?.recognition.state === "recognized" &&
            !lookupLibraryMatch(namedResult)
          ) {
            // A recognized line already in the library is shown as such.
            const existing =
              decision.disposition === "matched" ||
              decision.disposition === "restored"
                ? decision.literature_id
                : null;
            if ((namedResult.recognition.literature_id ?? null) !== existing) {
              const outcome = await this.writes.run(async () => {
                const latest = await this.stored(id);
                if (
                  !["collecting", "awaiting-confirmation"].includes(
                    latest.state,
                  )
                )
                  return { moved: latest as StoredImportSession };
                // Only the match changes; a decision made meanwhile is kept.
                const current = await this.fileItems.read<StoredIntakeItem>({
                  kind: "one",
                  batch_id: id,
                  item_id: named!.item_id,
                });
                const result = current.work?.result;
                if (
                  !result ||
                  result.recognition.state !== "recognized" ||
                  hash(result.metadata) !== hash(namedResult.metadata)
                )
                  return { updated: current };
                return {
                  updated: await this.fileItems.write<StoredIntakeItem>({
                    kind: "update",
                    batch_id: id,
                    item_id: current.item_id,
                    work: {
                      ...current.work!,
                      result: {
                        ...result,
                        recognition: {
                          ...result.recognition,
                          literature_id:
                            existing === null
                              ? null
                              : parseLiteratureId(existing),
                        },
                      },
                    },
                    now: new Date(this.now()).toISOString(),
                  }),
                };
              });
              if ("moved" in outcome) {
                if (
                  outcome.moved.state === "running" ||
                  outcome.moved.state === "finished"
                )
                  return previewMovedOn(outcome.moved);
                throw new ImportSessionError("intake-batch-state");
              }
              prepared.lookup.set(outcome.updated.item_id, outcome.updated);
            }
          }
          if (decision.disposition === "conflict") {
            if (decision.reason === "missing-title-or-doi")
              (summary.records as { rejected: number }).rejected++;
            else (summary.records as { conflicts: number }).conflicts++;
            continue;
          }
          if (
            (s.source.identity === "adhoc" ||
              sequence === IMPORT_LIMITS.parts) &&
            (!record.metadata.identifiers.length ||
              !!retained?.possible_duplicates.length)
          ) {
            const candidates = owner
              ? []
              : await this.possibleDuplicates.find(
                  this.observation(s, record),
                  false,
                  { assessment: decision },
                );
            const itemId =
              sequence === IMPORT_LIMITS.parts
                ? record.external_id
                : intakeId(["intake-item", id, sequence, item.record_index]);
            const moved = await this.writes.run(async () => {
              const latest = await this.stored(id);
              // Do not mutate intake_items once admission has moved the batch
              // past previewable states (avoids both intake-batch-state errors
              // in preview() and intake-data-changed failures in running admission).
              if (
                !["collecting", "awaiting-confirmation"].includes(latest.state)
              )
                return latest;
              await this.fileItems.write({
                kind: "duplicates",
                batch_id: id,
                item_id: itemId,
                candidates,
                now: new Date(this.now()).toISOString(),
              });
              return null;
            });
            if (moved) {
              if (moved.state === "running" || moved.state === "finished")
                return previewMovedOn(moved);
              throw new ImportSessionError("intake-batch-state");
            }
            if (candidates.length) {
              (summary.records as { possible_duplicates: number })
                .possible_duplicates++;
            }
          }
          if (owner?.withdrawn || decision.disposition === "restored")
            (summary.records as { restored: number }).restored++;
          else if (owner) (summary.records as { matched: number }).matched++;
          else if (decision.disposition === "created")
            (summary.records as { created: number }).created++;
          else (summary.records as { matched: number }).matched++;
          const recognizedWork = retained?.work?.result ?? namedResult;
          if (
            !owner &&
            recognizedWork &&
            recognizedWork.recognition.state !== "recognized"
          )
            (summary.records as { needs_metadata: number }).needs_metadata++;
          if (!s.metadata_only) {
            const primary = selected(record);
            const mutableSummary = summary as {
              attachments?: ReturnType<typeof emptyIntakeAttachmentsSummary>;
            };
            const attSummary = (mutableSummary.attachments ??=
              emptyIntakeAttachmentsSummary()) as {
              files: number;
              notes: number;
              links: number;
              differs_from_primary: number;
            };
            if (primary && !candidate) {
              const facts = decision.literature_id
                ? await this.database.currentFacts(decision.literature_id)
                : null;
              const differsKnown = Boolean(
                facts?.primary_asset &&
                  primary.sha256 !== null &&
                  primary.sha256 !== facts.primary_asset.sha256,
              );
              if (facts?.primary_asset && !differsKnown)
                (summary.files as { hash: number }).hash++;
              else {
                (summary.files as { upload: number }).upload++;
                if (differsKnown) attSummary.differs_from_primary++;
              }
              (summary.files as { missing: number }).missing++;
            }
            for (const f of record.files) {
              if (f === primary) continue;
              if (
                f.size_bytes !== null &&
                f.size_bytes > ATTACHMENT_LIMITS.max_file_bytes
              )
                continue;
              (summary.files as { upload: number }).upload++;
              (summary.files as { missing: number }).missing++;
              attSummary.files++;
            }
            if (record.links?.length) attSummary.links += record.links.length;
            if (record.notes?.length) attSummary.notes += record.notes.length;
          }
        }
      // Clue reads continue in the background; each preview counts those saved so far.
      (summary.records as { clues_unread: unknown }).clues_unread =
        await this.fileItems.read({
          kind: "clues-unread",
          batch_id: s.batch_id,
        });
      if (s.format === "lookup")
        (summary as { lookup?: IntakeLookupSummary }).lookup = lookupSummary([
          ...prepared.lookup.values(),
        ]);
      const recognition = this.progress(
        id,
        prepared.fileItems.items,
        prepared.lookup.values(),
      );
      if (this.stopping.has(id))
        throw new ImportSessionError("intake-batch-state");
      let batch: IntakeBatch;
      if (autoAdmit && hasContent && recognition.state === "done") {
        try {
          batch = await this.confirmInBackground(id);
        } catch (error) {
          if (
            error instanceof ImportSessionError &&
            ["intake-batch-state", "intake-data-changed"].includes(error.code)
          ) {
            const latest = await this.stored(id);
            if (latest.state === "running" || latest.state === "finished")
              return previewMovedOn(latest);
          }
          throw error;
        }
      } else batch = await this.project(s);
      return {
        batch,
        estimated: true as const,
        summary: { ...summary, full_text: batch.full_text },
        recognition,
      };
    });
  }
  receiveFileItem(
    id: string,
    fileName: string,
    relativePath: string | null,
    chunks: AsyncIterable<Uint8Array>,
    signal?: AbortSignal,
    cancelSource?: () => void,
  ) {
    const control = new AbortController(),
      active = AbortSignal.any([
        control.signal,
        this.stop.signal,
        ...(signal ? [signal] : []),
      ]);
    const cancel = () => cancelSource?.();
    active.addEventListener("abort", cancel, { once: true });
    const stops = this.uploadStops.get(id) ?? new Set<AbortController>();
    stops.add(control);
    this.uploadStops.set(id, stops);
    const pending = this.tracked(async () => {
      if (this.stopping.has(id))
        throw new ImportSessionError("intake-batch-state");
      const name = parseIntakeFileName(fileName),
        path = parseIntakeRelativePath(relativePath, name);
      return this.fileItems.receive(
        await this.stored(id),
        name,
        path,
        chunks,
        active,
      );
    });
    const uploads = this.uploads.get(id) ?? new Set<Promise<unknown>>();
    uploads.add(pending);
    this.uploads.set(id, uploads);
    const done = () => {
      active.removeEventListener("abort", cancel);
      stops.delete(control);
      uploads.delete(pending);
      if (!stops.size) this.uploadStops.delete(id);
      if (!uploads.size) this.uploads.delete(id);
    };
    void pending.then(done, done);
    return pending;
  }
  items(
    id: string,
    cursor: string | null = null,
    limit = 50,
    needs: "unpaired" | null = null,
  ) {
    return this.tracked(async () => {
      await this.stored(id);
      const all = (
        await this.fileItems.read<StoredIntakeItem[]>({
          kind: "all",
          batch_id: id,
        })
      )
        .filter(
          (i) =>
            !i.work?.paired_to &&
            (!cursor || i.item_id > cursor) &&
            (needs === "unpaired" ? i.unpaired : true),
        )
        .sort((a, b) => a.item_id.localeCompare(b.item_id));
      return {
        items: all.slice(0, limit).map(publicIntakeItem),
        next_cursor: all.length > limit ? all[limit - 1]!.item_id : null,
      };
    });
  }
  item(id: string, itemId: string) {
    return this.tracked(async () =>
      publicIntakeItem(
        await this.fileItems.read<StoredIntakeItem>({
          kind: "one",
          batch_id: id,
          item_id: itemId,
        }),
      ),
    );
  }
  cancelPreview(id: string) {
    return this.tracked(async () => {
      const s = await this.stored(id);
      if (!["collecting", "awaiting-confirmation"].includes(s.state))
        throw new ImportSessionError("intake-batch-state");
      // ADR 0079 (03 6.4.2): stopping recognition cancels the batch; there is no paused state.
      let recognition: ReturnType<ImportSessionService["progress"]> | undefined;
      const batch = await this.terminate(id, "cancelled", {
        previewCancel: true,
        onBeforeClean: async (before) => {
          const items = await this.fileItems.read<StoredIntakeItem[]>({
            kind: "all",
            batch_id: id,
          });
          recognition =
            before.format === "lookup"
              ? this.progress(
                  id,
                  items.filter((i) => i.origin === "file"),
                  items.filter((i) => i.origin === "data" && i.work?.lookup),
                )
              : this.fileItems.progress(id, items);
        },
      });
      return {
        batch,
        recognition: recognition ?? this.fileItems.progress(id, []),
      };
    });
  }
  /** Background admission started automatically once preview recognition ends. */
  confirmInBackground(id: string): Promise<IntakeBatch> {
    const current = this.admissions.get(id);
    if (current) return current;
    const admitted = this.tracked(async () => {
      const s = await this.stored(id);
      let prepared:
        | Awaited<ReturnType<ImportSessionService["prepare"]>>
        | undefined;
      if (this.stopping.has(id))
        throw new ImportSessionError("intake-batch-state");
      if (s.state === "collecting" || s.state === "awaiting-confirmation") {
        const ready = await this.prepare(s);
        if (ready.parts.length === 0 && ready.fileItems.items.length === 0)
          throw new ImportSessionError("intake-batch-state");
        if (
          ready.fileItems.items.some(
            (i) =>
              !i.work?.reason &&
              !i.work?.paired_to &&
              (!i.unpaired || i.work?.included === true) &&
              !i.work?.result,
          ) ||
          this.lookupItems.pending(ready.lookup.values())
        )
          throw new ImportSessionError("intake-batch-state");
        await this.writes.run(async () => {
          const parts = await this.read<ImportPart[]>({
            op: "parts",
            batch_id: id,
          });
          if (hash(parts) !== hash(ready.parts))
            throw new ImportSessionError("intake-data-changed");
          await this.assertFileSnapshot(
            id,
            ready.fileItems.items,
            ready.lookup,
          );
          await this.write({
            op: "begin",
            batch_id: id,
            summary: ready.summary,
            now: new Date(this.now()).toISOString(),
          });
        });
        prepared = ready;
      } else if (!["running", "finished"].includes(s.state))
        throw new ImportSessionError("intake-batch-state");
      const batch = await this.status(id);
      if (prepared) this.preparedConfirmations.set(id, prepared);
      setImmediate(() => {
        if (!this.stop.signal.aborted) void this.runInBackground(id);
      });
      return batch;
    });
    this.admissions.set(id, admitted);
    const done = () => this.admissions.delete(id);
    void admitted.then(done, done);
    return admitted;
  }
  private scheduleRetry(id: string, due: number) {
    if (
      this.stop.signal.aborted ||
      this.stopping.has(id) ||
      this.retries.has(id)
    )
      return;
    const timer = setTimeout(
      () => {
        this.retries.delete(id);
        if (!this.stop.signal.aborted) void this.runInBackground(id);
      },
      Math.max(0, due - this.now()),
    );
    timer.unref();
    this.retries.set(id, timer);
  }
  private async checkpointFailure(
    id: string,
    failure: { count: number; at: number; storage: boolean },
  ) {
    try {
      await this.writes.run(() =>
        this.write({
          op: "processing-failure",
          batch_id: id,
          failures: failure.count,
          storage: failure.storage,
          now: new Date(failure.at).toISOString(),
        }),
      );
      const state = await this.stored(id);
      if (state.state !== "running" || state.metadata_complete) {
        this.failures.delete(id);
        if (state.state === "finished") await this.cleanParts(id);
      } else this.scheduleRetry(id, failure.at + 60_000);
    } catch {
      // Storage may also reject the failure checkpoint. Keep the processing
      // budget in memory; after three failures only this checkpoint is retried.
      this.logger.warn("Intake failure checkpoint unavailable");
      failure.at = this.now();
      this.scheduleRetry(id, failure.at + 60_000);
    }
  }
  private runInBackground(id: string): Promise<void> {
    const current = this.background.get(id);
    if (current) return current;
    if (
      this.confirmations.has(id) ||
      this.stop.signal.aborted ||
      this.stopping.has(id)
    )
      return Promise.resolve();
    const pending = this.tracked(async () => {
      try {
        const s = await this.stored(id);
        if (s.state !== "running" || s.metadata_complete) {
          this.failures.delete(id);
          return;
        }
        let failure = this.failures.get(id);
        if (s.storage_failures > (failure?.count ?? 0)) {
          failure = {
            count: s.storage_failures,
            at: Date.parse(s.updated_at),
            storage: true,
          };
          this.failures.set(id, failure);
        }
        if (failure && this.now() - failure.at < 60_000) {
          this.scheduleRetry(id, failure.at + 60_000);
          return;
        }
        const retry = this.retries.get(id);
        if (retry) {
          clearTimeout(retry);
          this.retries.delete(id);
        }
        if (failure && (!failure.storage || failure.count >= 3)) {
          await this.checkpointFailure(id, failure);
          return;
        }
        await this.confirm(id);
      } catch (error) {
        if (this.stop.signal.aborted || this.stopping.has(id)) return;
        const previous = this.failures.get(id);
        const failure =
          previous && (!previous.storage || previous.count >= 3)
            ? previous
            : {
                count: Math.min(3, (previous?.count ?? 0) + 1),
                at: this.now(),
                storage: storageFailure(error),
              };
        this.failures.set(id, failure);
        await this.checkpointFailure(id, failure);
      }
    });
    this.background.set(id, pending);
    const done = () => this.background.delete(id);
    void pending.then(done, done);
    return pending;
  }
  confirm(id: string): Promise<IntakeBatch> {
    if (this.stopping.has(id))
      return Promise.reject(new ImportSessionError("intake-batch-state"));
    const current = this.confirmations.get(id);
    if (current) return current;
    const pending = this.tracked(() => this.confirmOwned(id));
    this.confirmations.set(id, pending);
    void pending.then(
      () => this.confirmations.delete(id),
      () => this.confirmations.delete(id),
    );
    return pending;
  }
  isMetadataImportActive(): boolean {
    return this.activeMetadataAdmissions > 0;
  }
  /** True only when work is running now or a durable auto-advancing batch awaits pickup. */
  async hasActiveWork(): Promise<boolean> {
    if (
      [
        this.confirmations,
        this.admissions,
        this.background,
        this.retries,
        this.uploads,
        this.annotationRuns,
      ].some((m) => m.size > 0) ||
      this.activeMetadataAdmissions > 0 ||
      this.autoAdmitting > 0 ||
      this.fileItems.hasActiveRecognition() ||
      this.lookupItems.hasActiveRecognition()
    )
      return true;
    return hasPendingDurableImport(
      await this.read<StoredImportSession[]>({ op: "active" }),
      this.now(),
    );
  }
  private async confirmOwned(id: string): Promise<IntakeBatch> {
    this.activeMetadataAdmissions++;
    try {
      return await this.confirmOwnedBody(id);
    } finally {
      this.activeMetadataAdmissions--;
      if (this.activeMetadataAdmissions === 0) this.onMetadataImportIdle?.();
    }
  }
  private async confirmOwnedBody(id: string): Promise<IntakeBatch> {
    let s = await this.stored(id);
    if (
      s.state === "finished" ||
      (s.state === "running" && s.metadata_complete)
    )
      return this.project(s);
    const prepared =
      this.preparedConfirmations.get(id) ?? (await this.prepare(s));
    this.preparedConfirmations.delete(id);
    if (
      s.state !== "running" &&
      prepared.parts.length === 0 &&
      prepared.fileItems.items.length === 0
    )
      throw new ImportSessionError("intake-batch-state");
    if (
      prepared.fileItems.items.some(
        (i) =>
          !i.work?.reason &&
          !i.work?.paired_to &&
          (!i.unpaired || i.work?.included === true) &&
          !i.work?.result,
      ) ||
      this.lookupItems.pending(prepared.lookup.values())
    )
      throw new ImportSessionError("intake-batch-state");
    const wasRunning = s.state === "running";
    if (!wasRunning) {
      const tooLong = prepared.summary.attachments?.notes_too_long_items;
      (
        prepared.summary as { attachments: IntakeAttachmentsSummary }
      ).attachments = {
        ...emptyIntakeAttachmentsSummary(),
        ...(tooLong?.length ? { notes_too_long_items: [...tooLong] } : {}),
      };
    }
    await this.writes.run(async () => {
      const current = await this.read<ImportPart[]>({
        op: "parts",
        batch_id: id,
      });
      if (hash(current) !== hash(prepared.parts))
        throw new ImportSessionError("intake-data-changed");
      await this.assertFileSnapshot(
        id,
        prepared.fileItems.items,
        prepared.lookup,
      );
      await this.write({
        op: "begin",
        batch_id: id,
        summary: prepared.summary,
        now: new Date(this.now()).toISOString(),
      });
      s = await this.stored(id);
    });
    const pathState = s.path_folders
      ? restorePathFoldersCheckpoint(s.summary)
      : null;
    if (pathState) {
      (
        prepared.summary as { path_folders: IntakePathFoldersSummary | null }
      ).path_folders = summarizePathFolders(pathState);
      const savedMissing = s.summary?.excluded.find(
        (e) => e.kind === "intake-folder-target-missing",
      );
      if (savedMissing && savedMissing.count > 0)
        addExcluded(
          prepared.summary,
          "intake-folder-target-missing",
          savedMissing.count,
        );
    }
    if (wasRunning && s.summary?.attachments) {
      const saved = s.summary.attachments;
      const base =
        prepared.summary.attachments ?? emptyIntakeAttachmentsSummary();
      (
        prepared.summary as { attachments: IntakeAttachmentsSummary }
      ).attachments = {
        ...base,
        notes: saved.notes,
        links: saved.links,
        notes_updated: saved.notes_updated,
        notes_kept_local: saved.notes_kept_local,
        removed_not_restored: saved.removed_not_restored,
        ...(saved.notes_kept_local_items?.length
          ? { notes_kept_local_items: [...saved.notes_kept_local_items] }
          : {}),
        ...(base.notes_too_long_items?.length
          ? { notes_too_long_items: [...base.notes_too_long_items] }
          : saved.notes_too_long_items?.length
            ? { notes_too_long_items: [...saved.notes_too_long_items] }
            : {}),
      };
    }
    const groupCache = new Map<string, string>();
    const groupKeys = [...prepared.groups.keys()];
    for (let offset = 0; offset < groupKeys.length; offset += 20) {
      const slice = groupKeys.slice(offset, offset + 20);
      await this.writes.run(async () => {
        if (
          this.stop.signal.aborted ||
          this.stopping.has(id) ||
          (await this.stored(id)).state !== "running"
        )
          return;
        for (const group of slice) {
          if (this.stop.signal.aborted || this.stopping.has(id)) return;
          try {
            await this.sourceGroup(s, prepared.groups, group, groupCache);
          } catch (error) {
            if (!(error instanceof ImportSessionError) || storageFailure(error))
              throw error;
            addExcluded(prepared.summary, error.code);
          }
        }
      });
    }
    let chunkSize = 12;
    let chunksRun = 0;
    for (const sequence of prepared.sequences) {
      const items = prepared.decoded.get(sequence)!.items;
      let cursor = 0;
      while (cursor < items.length) {
        if (this.stop.signal.aborted || this.stopping.has(id))
          return this.project(await this.stored(id));
        const item = items[cursor]!;
        if (
          items.length <= 1 ||
          !this.canBatchAdmit(s, prepared, sequence, item, pathState)
        ) {
          await this.admitItem(s, prepared, sequence, item, pathState);
          cursor++;
          continue;
        }
        if (chunksRun > 0 || this.writes.hasQueuedForegroundWrites(true))
          await new Promise<void>((resolve) => setImmediate(resolve));
        const outcome = await this.admitChunk(
          s,
          prepared,
          sequence,
          items,
          cursor,
          chunkSize,
        );
        chunksRun++;
        if (outcome.stopped) return this.project(await this.stored(id));
        cursor += outcome.consumed;
        if (outcome.holdMs > 0 && outcome.committed > 0) {
          if (outcome.holdMs > 40)
            chunkSize = Math.max(
              1,
              Math.floor(outcome.committed * (32 / outcome.holdMs)),
            );
          else if (
            outcome.holdMs < 28 &&
            outcome.committed >= chunkSize &&
            !this.writes.hasQueuedForegroundWrites(true)
          )
            chunkSize = Math.min(
              40,
              Math.max(chunkSize + 2, Math.floor(chunkSize * 1.4)),
            );
        }
      }
    }
    const current = await this.stored(id);
    if (
      this.stop.signal.aborted ||
      current.state !== "running" ||
      this.stopping.has(id)
    )
      return this.project(current);
    const aggregate = await this.read<ImportAggregateCounts>({
      op: "aggregate",
      batch_id: id,
    });
    if (s.format === "lookup")
      (prepared.summary as { lookup?: IntakeLookupSummary }).lookup =
        lookupSummary([...(await this.lookupItems.read(id)).values()], true);
    await this.write({
      op: "metadata-done",
      batch_id: id,
      summary: mergeSummaryWithAggregate(
        prepared.summary,
        aggregate,
        s.path_folders,
      ),
      now: new Date(this.now()).toISOString(),
    });
    this.failures.delete(id);
    await this.finishIfComplete(id);
    return this.project(await this.stored(id));
  }
  private canBatchAdmit(
    s: StoredImportSession,
    prepared: Pick<
      Awaited<ReturnType<ImportSessionService["prepare"]>>,
      "fileItems" | "groups" | "summary"
    >,
    sequence: number,
    item: ImportAdapterResult["items"][number],
    pathState: PathFoldersCheckpoint | null,
  ): boolean {
    if (sequence === IMPORT_LIMITS.parts || s.format === "lookup" || pathState)
      return false;
    const record = item.record;
    if (!record) return true;
    if (prepared.fileItems.paired.has(record.external_id)) return false;
    if (s.format === "zotero-api" && record.annotations.length > 0)
      return false;
    if (
      !s.metadata_only &&
      (record.files.some((f) => !f.preferred || f.sha256 !== null) ||
        (record.links?.length ?? 0) > 0 ||
        (record.notes?.length ?? 0) > 0)
    )
      return false;
    if (
      s.source.identity === "adhoc" &&
      record.metadata.identifiers.length === 0
    )
      return false;
    return true;
  }

  private async admitChunk(
    s: StoredImportSession,
    prepared: Pick<
      Awaited<ReturnType<ImportSessionService["prepare"]>>,
      "fileItems" | "groups" | "summary"
    >,
    sequence: number,
    items: readonly ImportAdapterResult["items"][number][],
    start: number,
    maxCount: number,
  ): Promise<{
    readonly consumed: number;
    readonly committed: number;
    readonly holdMs: number;
    readonly stopped: boolean;
  }> {
    const id = s.batch_id;
    const seenExternal = new Set<string>();
    const seenStable = new Set<string>();
    const seenFallback = new Set<string>();
    const seenVersionKeys = new Set<string>();
    interface PreparedChunkEntry {
      readonly item: ImportAdapterResult["items"][number];
      readonly item_id: string;
      readonly content: string | null;
      readonly built: Awaited<
        ReturnType<LiteratureIdentityService["buildReadRequest"]>
      > | null;
      readonly sourceFolderKeys: readonly string[];
    }
    const chunk: PreparedChunkEntry[] = [];
    const folderKeySet = new Set<string>();

    for (
      let index = start;
      index < items.length && chunk.length < maxCount;
      index++
    ) {
      const item = items[index]!;
      if (!this.canBatchAdmit(s, prepared, sequence, item, null)) break;
      const record = item.record;
      const itemId = intakeId(["intake-item", id, sequence, item.record_index]);
      if (!record) {
        chunk.push({
          item,
          item_id: itemId,
          content: null,
          built: null,
          sourceFolderKeys: [],
        });
        continue;
      }
      if (seenExternal.has(record.external_id)) break;
      const content = this.content(s, record);
      const observation = this.observation(s, record);
      const built = await this.identity.buildReadRequest(observation);
      const stableKeys = built.stable.map(([ns, val]) => `${ns}\0${val}`);
      if (stableKeys.some((k) => seenStable.has(k))) break;
      if (built.fallback && seenFallback.has(built.fallback)) break;
      const versionKeys: string[] = [];
      for (const vk of built.request.version_link_keys) {
        if (vk.record_id !== null)
          versionKeys.push(`r:${vk.source_name}\0${vk.record_id}`);
        for (const [ns, val] of vk.stable_identifier_keys)
          versionKeys.push(`i:${ns}\0${val}`);
      }
      if (versionKeys.some((k) => seenVersionKeys.has(k))) break;
      seenExternal.add(record.external_id);
      for (const k of stableKeys) seenStable.add(k);
      if (built.fallback) seenFallback.add(built.fallback);
      for (const k of versionKeys) seenVersionKeys.add(k);

      const sourceFolderKeys: string[] = [];
      if (
        s.source.identity !== "adhoc" &&
        (record.groups.length > 0 ||
          (s.import_user_tags && record.user_tags.length > 0))
      ) {
        folderKeySet.add("root");
        for (const groupId of record.groups) {
          const fk = `source:${groupId}`;
          folderKeySet.add(fk);
          sourceFolderKeys.push(fk);
        }
        if (s.import_user_tags && record.user_tags.length > 0) {
          folderKeySet.add("user-tags");
          for (const tag of new Set(record.user_tags)) {
            const fk = `tag:${hash(tag)}`;
            folderKeySet.add(fk);
            sourceFolderKeys.push(fk);
          }
        }
      }
      chunk.push({
        item,
        item_id: itemId,
        content,
        built,
        sourceFolderKeys,
      });
    }
    if (!chunk.length)
      return { consumed: 0, committed: 0, holdMs: 0, stopped: false };

    let consumed = 0;
    let committed = 0;
    let holdMs = 0;
    let stopped = false;
    await this.writes.run(async () => {
      const lockStart = performance.now();
      try {
        if (this.stop.signal.aborted || this.stopping.has(id)) {
          stopped = true;
          return;
        }
        const prep = await this.database.importAdmitPrepare({
          batch_id: id,
          library_key: s.library_key,
          items: chunk.map((entry) => ({
            sequence,
            record_index: entry.item.record_index,
            external_id: entry.item.record?.external_id ?? null,
            identity_request: entry.built?.request ?? null,
            observation_id: entry.built?.observation.observation_id ?? null,
          })),
          folder_keys: [...folderKeySet],
          target_folder_ids: s.folder_ids,
        });
        if (!prep.running) {
          stopped = true;
          return;
        }
        const folderStatus = new Map(Object.entries(prep.folders));
        const resolvedFolderIds = new Map<string, string>();
        for (const [fk, info] of folderStatus)
          if (info.folder_id && info.exists && info.state === "settled")
            resolvedFolderIds.set(fk, info.folder_id);
        const touchedLitIds = new Set<string>();
        const touchedMetaIds = new Set<string>();
        const commitItems: Parameters<
          SqliteWorker["importAdmitBatch"]
        >[0]["items"][number][] = [];
        let summaryUpdated = false;
        const batchIdTyped = parseIntakeBatchId(id);

        for (let i = 0; i < chunk.length; i++) {
          const entry = chunk[i]!;
          const state = prep.items[i]!;
          if (state.already_recorded) {
            consumed = i + 1;
            continue;
          }
          const record = entry.item.record;
          if (record && state.context) {
            let overlaps = false;
            if (state.mapping && touchedLitIds.has(state.mapping.internal_id))
              overlaps = true;
            for (const lit of state.context.literatures)
              if (
                touchedLitIds.has(lit.literature_id) ||
                touchedMetaIds.has(lit.meta_literature_id)
              ) {
                overlaps = true;
                break;
              }
            for (const meta of state.context.meta_literatures)
              if (touchedMetaIds.has(meta.meta_literature_id)) {
                overlaps = true;
                break;
              }
            if (overlaps) break;
            if (state.mapping) touchedLitIds.add(state.mapping.internal_id);
            for (const lit of state.context.literatures) {
              touchedLitIds.add(lit.literature_id);
              touchedMetaIds.add(lit.meta_literature_id);
            }
            for (const meta of state.context.meta_literatures)
              touchedMetaIds.add(meta.meta_literature_id);
          }

          let result: ImportRecordResult = {
            sequence,
            record_index: entry.item.record_index,
            external_id:
              record?.external_id ??
              entry.item.external_id ??
              `rejected:${sequence}:${entry.item.record_index}`,
            disposition:
              entry.item.reason === "unpaired-file"
                ? "excluded"
                : entry.item.reason === "excluded" ||
                    NOT_ADMITTED.has(entry.item.reason ?? "")
                  ? "excluded"
                  : "rejected",
            literature_id: null,
            meta_literature_id: null,
            reason: entry.item.reason ?? "malformed-record",
          };
          let publication: Parameters<
            SqliteWorker["importAdmitBatch"]
          >[0]["items"][number]["publication"] = null;
          let intakeMember: Parameters<
            SqliteWorker["importAdmitBatch"]
          >[0]["items"][number]["intake_member"] = null;
          let mapping: ExternalObjectMapping | null = null;
          const files: ImportFileStatus[] = [];
          const targetFolderIds: string[] = [];
          const sourceFolderIds: string[] = [];

          if (record && entry.built && state.context) {
            const existing = state.mapping;
            const unchanged =
              existing !== null && existing.content_sha256 === entry.content;
            let accepted: {
              readonly literature_id: string;
              readonly meta_literature_id: string;
              readonly outcome: "created" | "enriched" | "matched" | "restored";
              readonly created: boolean;
            } | null = null;

            if (unchanged) {
              const fact = state.context.facts.find(
                (f) => f.literature.literature_id === existing.internal_id,
              );
              if (!fact) {
                result = {
                  ...result,
                  disposition: "conflict",
                  reason: "external-target-missing",
                };
              } else {
                const disposition = fact.withdrawn ? "restored" : "matched";
                intakeMember = {
                  batch_id: batchIdTyped,
                  literature_id: existing.internal_id,
                  disposition,
                };
                accepted = {
                  literature_id: existing.internal_id,
                  meta_literature_id: fact.literature.meta_literature_id,
                  outcome: disposition,
                  created: false,
                };
              }
            } else {
              let plan: Awaited<
                ReturnType<LiteratureIdentityService["planObservation"]>
              > | null = null;
              try {
                plan = await this.identity.planObservation(
                  entry.built.observation,
                  state.context,
                  {
                    intake_batch_id: batchIdTyped,
                    ...(existing
                      ? { target_literature_id: existing.internal_id }
                      : {}),
                    digest: entry.built.digest,
                  },
                );
              } catch (error) {
                if (s.source.identity !== "adhoc" || storageFailure(error))
                  throw error;
                result = {
                  ...result,
                  disposition: "rejected",
                  reason: "identity-failed",
                };
              }
              if (plan) {
                if (plan.decision.disposition !== "accepted") {
                  const adhocIdentifierOnly =
                    s.source.identity === "adhoc" &&
                    record.metadata.identifiers.length > 0;
                  result = {
                    ...result,
                    disposition: adhocIdentifierOnly
                      ? plan.decision.disposition === "rejected"
                        ? "rejected"
                        : "conflict"
                      : plan.decision.reason === "missing-title-or-doi"
                        ? "rejected"
                        : "conflict",
                    reason: plan.decision.reason,
                  };
                } else {
                  publication = plan.publication;
                  intakeMember = plan.intake_member;
                  accepted = {
                    literature_id: plan.decision.literature_id,
                    meta_literature_id: plan.decision.meta_literature_id,
                    outcome: plan.decision.outcome,
                    created: plan.decision.created,
                  };
                }
              }
            }

            if (accepted) {
              const replayDisposition =
                state.observation_exists && !unchanged
                  ? (state.replay_members[accepted.literature_id] as
                      | "created"
                      | "enriched"
                      | "matched"
                      | "restored"
                      | null
                      | undefined)
                  : null;
              result = {
                ...result,
                disposition: replayDisposition ?? accepted.outcome,
                literature_id: accepted.literature_id,
                meta_literature_id: accepted.meta_literature_id,
                reason: null,
              };
              mapping =
                s.source.identity === "adhoc"
                  ? null
                  : {
                      library_key: s.library_key,
                      object_kind: "record",
                      external_id: record.external_id,
                      internal_id: accepted.literature_id,
                      content_sha256: entry.content,
                      observation_id: entry.built.observation.observation_id,
                      state: "settled",
                    };
              for (const targetFolderId of s.folder_ids)
                targetFolderIds.push(targetFolderId);
              if (entry.sourceFolderKeys.length > 0) {
                try {
                  let rootId = resolvedFolderIds.get("root");
                  if (!rootId) {
                    rootId = await this.ensureFolder(
                      s,
                      "root",
                      s.source.name,
                      null,
                    );
                    resolvedFolderIds.set("root", rootId);
                  }
                  const groupCacheLocal = new Map<string, string>();
                  for (const groupId of record.groups) {
                    const fk = `source:${groupId}`;
                    let folderId = resolvedFolderIds.get(fk);
                    if (!folderId) {
                      folderId = await this.sourceGroup(
                        s,
                        prepared.groups,
                        groupId,
                        groupCacheLocal,
                      );
                      resolvedFolderIds.set(fk, folderId);
                    }
                    sourceFolderIds.push(folderId);
                  }
                  if (s.import_user_tags && record.user_tags.length > 0) {
                    let tagsRootId = resolvedFolderIds.get("user-tags");
                    if (!tagsRootId) {
                      tagsRootId = await this.ensureFolder(
                        s,
                        "user-tags",
                        "标签",
                        rootId,
                      );
                      resolvedFolderIds.set("user-tags", tagsRootId);
                    }
                    for (const tagName of new Set(record.user_tags)) {
                      const fk = `tag:${hash(tagName)}`;
                      let folderId = resolvedFolderIds.get(fk);
                      if (!folderId) {
                        folderId = await this.ensureFolder(
                          s,
                          fk,
                          tagName,
                          tagsRootId,
                        );
                        resolvedFolderIds.set(fk, folderId);
                      }
                      sourceFolderIds.push(folderId);
                    }
                  }
                } catch (error) {
                  if (
                    (!(error instanceof ImportSessionError) &&
                      !(error instanceof FolderError)) ||
                    storageFailure(error)
                  )
                    throw error;
                  addExcluded(
                    prepared.summary,
                    error instanceof FolderError
                      ? "intake-folder-target-missing"
                      : error.code,
                  );
                  summaryUpdated = true;
                }
              }
              const primary = s.metadata_only ? null : selected(record);
              if (primary) {
                const hasPrimary =
                  !accepted.created &&
                  state.has_primary_asset[accepted.literature_id] === true;
                files.push({
                  file_id: intakeId([id, primary.external_id]),
                  external_id: primary.external_id,
                  record_external_id: record.external_id,
                  literature_id: accepted.literature_id,
                  file_name: primary.file_name,
                  use: "primary-pdf",
                  size_bytes: primary.size_bytes,
                  expected_sha256: primary.sha256,
                  action: hasPrimary ? "hash" : "upload",
                  status: "pending",
                  sha256: null,
                  reason: null,
                });
              }
            }
          }

          commitItems.push({
            publication,
            intake_member: intakeMember,
            literature_id: result.literature_id,
            target_folder_ids: targetFolderIds,
            source_folder_ids: sourceFolderIds,
            result: {
              item: result,
              item_id: entry.item_id,
              title: record?.metadata.title ?? null,
              mapping,
              files,
            },
          });
          consumed = i + 1;
        }

        if (commitItems.length > 0) {
          const written = await this.database.importAdmitBatch({
            batch_id: id,
            now: new Date(this.now()).toISOString(),
            actor: activityContext().actor,
            items: commitItems,
            ...(summaryUpdated ? { summary: prepared.summary } : {}),
            summary_on_missing: prepared.summary,
          });
          if (written.missing_target_folders > 0)
            addExcluded(
              prepared.summary,
              "intake-folder-target-missing",
              written.missing_target_folders,
            );
          committed = written.committed;
          this.failures.delete(id);
        }
      } finally {
        holdMs = performance.now() - lockStart;
      }
    });
    return { consumed, committed, holdMs, stopped };
  }

  private async admitItem(
    s: StoredImportSession,
    prepared: Pick<
      Awaited<ReturnType<ImportSessionService["prepare"]>>,
      "fileItems" | "groups" | "summary"
    >,
    sequence: number,
    item: ImportAdapterResult["items"][number],
    pathState: PathFoldersCheckpoint | null = null,
  ) {
    await this.admitRecord(s, prepared, sequence, item, undefined, pathState);
    await this.admitRetainedFile(s.batch_id, prepared, sequence, item);
  }
  private async admitRecord(
    s: StoredImportSession,
    prepared: Pick<
      Awaited<ReturnType<ImportSessionService["prepare"]>>,
      "fileItems" | "groups" | "summary"
    >,
    sequence: number,
    item: ImportAdapterResult["items"][number],
    resolving?: StoredIntakeItem,
    pathState: PathFoldersCheckpoint | null = null,
  ) {
    const id = s.batch_id;
    // Prefetch bounded duplicate candidates outside the catalog write lock;
    // inside writes.run, PossibleDuplicateService reuses them if catalog
    // revision is unchanged and re-queries only on a concurrent write.
    const prefetchedDuplicates =
      !resolving &&
      item.record &&
      (s.source.identity === "adhoc" || sequence === IMPORT_LIMITS.parts) &&
      !item.record.metadata.identifiers.length &&
      item.record.metadata.title
        ? await this.possibleDuplicates.prefetch(item.record.metadata, false)
        : null;
    await this.writes.run(async () => {
      const current = await this.stored(id);
      if (
        this.stopping.has(id) ||
        current.state !== (resolving ? "finished" : "running")
      )
        return;
      const old = await this.read<ImportRecordResult | null>({
        op: "result",
        batch_id: id,
        sequence: sequence,
        record_index: item.record_index,
      });
      if (old && (!resolving || old.disposition !== "pending-decision")) return;
      const record = item.record;
      let result: ImportRecordResult = {
        sequence: sequence,
        record_index: item.record_index,
        external_id:
          record?.external_id ??
          item.external_id ??
          `rejected:${sequence}:${item.record_index}`,
        disposition:
          item.reason === "unpaired-file"
            ? "excluded"
            : item.reason === "excluded" || NOT_ADMITTED.has(item.reason ?? "")
              ? "excluded"
              : "rejected",
        literature_id: null,
        meta_literature_id: null,
        reason: item.reason ?? "malformed-record",
      };
      let mapping: ExternalObjectMapping | null = null;
      let summaryUpdated = false;
      const files: ImportFileInsert[] = [];
      const retained = record
        ? sequence === IMPORT_LIMITS.parts
          ? prepared.fileItems.items.find(
              (i) => i.item_id === record.external_id,
            )
          : prepared.fileItems.paired.get(record.external_id)
        : undefined;
      const retainedCandidate = retained?.candidate_transfer_id
        ? await this.fileItems.transfers.recover(retained.candidate_transfer_id)
        : null;
      // A lookup line carries its recognition like a standalone file does.
      const named =
        record && s.format === "lookup"
          ? (resolving ??
            (await this.fileItems.read<StoredIntakeItem>({
              kind: "one",
              batch_id: id,
              item_id: lookupItemId(id, sequence, item.record_index),
            })))
          : undefined;
      if (record) {
        let existing = await this.mapping(
          s.library_key,
          "record",
          record.external_id,
        );
        const hashOwner =
          retainedCandidate &&
          (s.source.identity === "adhoc" || sequence === IMPORT_LIMITS.parts)
            ? await this.fileItems.read<{
                literature_id: string;
                asset_id: string;
                role: string;
                withdrawn: number;
                ambiguous?: number;
              } | null>({ kind: "hash", sha256: retainedCandidate.sha256 })
            : null;
        if (hashOwner)
          existing = {
            library_key: s.library_key,
            object_kind: "record",
            external_id: record.external_id,
            internal_id: hashOwner.literature_id,
            content_sha256: null,
            observation_id: null,
            state: "settled",
          };
        const content = this.content(s, record),
          observation = this.observation(
            s,
            record,
            sequence === IMPORT_LIMITS.parts
              ? retainedCandidate?.sha256
              : undefined,
          );
        // A lookup line matched in the library only joins the batch: no new
        // source record; the member write restores a deleted or withdrawn paper.
        const known = lookupLibraryMatch(named?.work?.result);
        if (known)
          existing = {
            library_key: s.library_key,
            object_kind: "record",
            external_id: record.external_id,
            internal_id: known,
            content_sha256: null,
            observation_id: null,
            state: "settled",
          };
        const assessment = hashOwner?.ambiguous
          ? {
              disposition: "conflict" as const,
              literature_id: null,
              reason: "file-identity-conflict",
              unchanged: false,
            }
          : known
            ? {
                disposition: "matched" as const,
                literature_id: known,
                reason: null,
                unchanged: true,
              }
            : s.source.identity === "adhoc" &&
                !hashOwner &&
                record.metadata.identifiers.length > 0
              ? {
                  disposition: "created" as const,
                  literature_id: null,
                  reason: null,
                  unchanged: false,
                }
              : await this.assessRecord(
                  s,
                  record,
                  existing,
                  sequence === IMPORT_LIMITS.parts
                    ? retainedCandidate?.sha256
                    : undefined,
                );
        if (
          (s.source.identity === "adhoc" || sequence === IMPORT_LIMITS.parts) &&
          (!record.metadata.identifiers.length ||
            !!retained?.possible_duplicates.length) &&
          assessment.disposition !== "conflict"
        ) {
          const itemId =
            sequence === IMPORT_LIMITS.parts
              ? record.external_id
              : intakeId(["intake-item", id, sequence, item.record_index]);
          const stored =
            resolving ??
            (await this.fileItems.read<StoredIntakeItem>({
              kind: "one",
              batch_id: id,
              item_id: itemId,
            }));
          if (!resolving) {
            const candidates = hashOwner
              ? []
              : await this.possibleDuplicates.find(observation, false, {
                  assessment,
                  prefetched: prefetchedDuplicates,
                });
            await this.fileItems.write<StoredIntakeItem>({
              kind: "duplicates",
              batch_id: id,
              item_id: itemId,
              candidates,
              work: {
                ...(stored.work ?? {
                  relative_path: null,
                  paired_to: null,
                  clues: null,
                  result: null,
                  reason: null,
                  source_url: null,
                }),
                record,
                ...(retained && retained.item_id !== itemId
                  ? { retained_item_id: retained.item_id }
                  : {}),
              },
              now: new Date(this.now()).toISOString(),
            });
          }
        }
        if (assessment.disposition === "conflict")
          result = {
            ...result,
            disposition:
              assessment.reason === "missing-title-or-doi"
                ? "rejected"
                : "conflict",
            reason: hashOwner ? "file-identity-conflict" : assessment.reason,
          };
        else {
          const replay = await this.database.getObservation(
            observation.observation_id,
          );
          const createsOnResolution =
            resolving?.work?.creates_on_resolution ??
            (assessment.disposition === "created" && !existing);
          if (resolving && resolving.work?.creates_on_resolution === undefined)
            await this.fileItems.write({
              kind: "resolution-intent",
              batch_id: id,
              item_id: resolving.item_id,
              creates: createsOnResolution,
              now: new Date(this.now()).toISOString(),
            });
          const decision = await this.observeRecord(
            s,
            record,
            observation,
            existing,
            assessment.unchanged,
            resolving,
          );
          if (decision.disposition !== "accepted")
            result = {
              ...result,
              disposition:
                decision.disposition === "rejected" ? "rejected" : "conflict",
              reason: hashOwner ? "file-identity-conflict" : decision.reason,
            };
          else {
            // Replay after a process died between the identity commit and this checkpoint.
            const member = await this.read<{
              disposition: "created" | "enriched" | "matched" | "restored";
            } | null>({
              op: "intake-member",
              batch_id: s.batch_id!,
              literature_id: decision.literature_id,
            });
            result = {
              ...result,
              disposition: hashOwner?.withdrawn
                ? "restored"
                : hashOwner
                  ? "matched"
                  : replay && !assessment.unchanged
                    ? (member?.disposition ??
                      (resolving && createsOnResolution
                        ? "created"
                        : decision.outcome))
                    : decision.outcome,
              literature_id: decision.literature_id,
              meta_literature_id: decision.meta_literature_id,
              reason:
                hashOwner?.role !== undefined &&
                hashOwner.role !== "primary-pdf"
                  ? "matched-by-supplementary"
                  : (retained?.work?.clues?.reason ??
                    (named?.work?.result &&
                    named.work.result.recognition.state !== "recognized"
                      ? "lookup-unrecognized"
                      : null)),
            };
            if (hashOwner) {
              if (hashOwner.withdrawn)
                await this.fileItems.write({
                  kind: "restore",
                  literature_id: decision.literature_id,
                });
              await this.database.writeIntake({
                operation: "member",
                member: {
                  batch_id: parseIntakeBatchId(id),
                  literature_id: decision.literature_id,
                  disposition: hashOwner.withdrawn ? "restored" : "matched",
                  authoritative: true,
                },
              });
            }
            const recognized = retained?.work?.result ?? named?.work?.result;
            if (recognized?.observation)
              await this.identity.observe(recognized.observation, {
                target_literature_id: decision.literature_id,
              });
            if (
              recognized &&
              decision.outcome === "created" &&
              recognized.recognition.state !== "recognized"
            )
              await this.fileItems.write({
                kind: "needs",
                literature_id: decision.literature_id,
                needed: true,
                batch_id: id,
                now: new Date(this.now()).toISOString(),
              });
            mapping =
              s.source.identity === "adhoc" || sequence === IMPORT_LIMITS.parts
                ? null
                : {
                    library_key: s.library_key,
                    object_kind: "record",
                    external_id: record.external_id,
                    internal_id: decision.literature_id,
                    content_sha256: content,
                    observation_id: observation.observation_id,
                    state: "settled",
                  };
            try {
              const pathSegments =
                pathState && sequence === IMPORT_LIMITS.parts
                  ? pathFolderSegments(retained?.work?.relative_path)
                  : [];
              if (pathState && pathSegments.length > 0) {
                const parentMissing = await this.addPathFolders(
                  s,
                  pathState,
                  pathSegments,
                  decision.literature_id,
                );
                if (parentMissing)
                  addExcluded(
                    prepared.summary,
                    "intake-folder-target-missing",
                    1,
                  );
                (
                  prepared.summary as {
                    path_folders: IntakePathFoldersSummary | null;
                  }
                ).path_folders = summarizePathFolders(pathState);
                summaryUpdated = true;
              } else {
                const missingTargetFolders = await this.addFolders(
                  s,
                  record,
                  prepared.groups,
                  decision.literature_id,
                );
                if (missingTargetFolders > 0) {
                  addExcluded(
                    prepared.summary,
                    "intake-folder-target-missing",
                    missingTargetFolders,
                  );
                  summaryUpdated = true;
                }
              }
            } catch (error) {
              if (
                (!(error instanceof ImportSessionError) &&
                  !(error instanceof FolderError)) ||
                storageFailure(error)
              )
                throw error;
              addExcluded(
                prepared.summary,
                error instanceof FolderError
                  ? "intake-folder-target-missing"
                  : error.code,
              );
              summaryUpdated = true;
            }
            const primary = s.metadata_only ? null : selected(record);
            const nowIso = new Date(this.now()).toISOString();
            const mutableSummary = prepared.summary as {
              attachments?: ReturnType<typeof emptyIntakeAttachmentsSummary>;
            };
            const attSummary = (mutableSummary.attachments ??=
              emptyIntakeAttachmentsSummary()) as {
              files: number;
              notes: number;
              links: number;
              differs_from_primary: number;
              notes_updated: number;
              notes_kept_local: number;
              removed_not_restored: number;
              notes_kept_local_items?: IntakeNoteKeptLocalItem[];
              notes_too_long_items?: IntakeNoteTooLongItem[];
            };
            const facts = !s.metadata_only
              ? await this.database.currentFacts(decision.literature_id)
              : null;
            if (primary) {
              const differsKnown = Boolean(
                facts?.primary_asset &&
                  primary.sha256 !== null &&
                  primary.sha256 !== facts.primary_asset.sha256,
              );
              files.push({
                file_id: intakeId([id, primary.external_id]),
                external_id: primary.external_id,
                record_external_id: record.external_id,
                literature_id: decision.literature_id,
                file_name: primary.file_name,
                use: "primary-pdf",
                size_bytes: primary.size_bytes,
                expected_sha256: primary.sha256,
                action:
                  facts?.primary_asset && !differsKnown ? "hash" : "upload",
                status: "pending",
                sha256: null,
                reason: differsKnown ? "differs-from-primary" : null,
              });
            }
            if (!s.metadata_only) {
              for (const attFile of record.files) {
                if (attFile === primary) continue;
                if (
                  attFile.size_bytes !== null &&
                  attFile.size_bytes > ATTACHMENT_LIMITS.max_file_bytes
                )
                  continue;
                const sourceRef = sourceRefOf(s, attFile.external_id);
                if (sourceRef !== null) {
                  const existingRef =
                    await this.attachments.checkIntakeSourceRef(
                      decision.literature_id,
                      sourceRef,
                    );
                  if (existingRef.removed) {
                    attSummary.removed_not_restored++;
                    summaryUpdated = true;
                    continue;
                  }
                  if (
                    attFile.sha256 !== null &&
                    (facts?.primary_asset?.sha256 === attFile.sha256 ||
                      existingRef.active_sha256s.includes(attFile.sha256))
                  ) {
                    continue;
                  }
                }
                files.push({
                  file_id: intakeId([id, attFile.external_id]),
                  external_id: attFile.external_id,
                  record_external_id: record.external_id,
                  literature_id: decision.literature_id,
                  file_name: attFile.file_name,
                  use: "attachment",
                  media_type: attFile.media_type,
                  source_ref: sourceRef,
                  size_bytes: attFile.size_bytes,
                  expected_sha256: attFile.sha256,
                  action: "upload",
                  status: "pending",
                  sha256: null,
                  reason: null,
                });
              }
              for (const link of record.links ?? []) {
                const sourceRef = sourceRefOf(s, link.external_id);
                try {
                  const outcome = await this.attachments.importLink({
                    literature_id: decision.literature_id,
                    url: link.url,
                    label: link.label,
                    source_ref: sourceRef,
                    now: nowIso,
                  });
                  if (outcome.kind === "created") {
                    attSummary.links++;
                    summaryUpdated = true;
                  } else if (outcome.kind === "removed-not-restored") {
                    attSummary.removed_not_restored++;
                    summaryUpdated = true;
                  } else if (outcome.kind === "limit") {
                    addExcluded(prepared.summary, "attachment-limit");
                    summaryUpdated = true;
                  }
                } catch (error) {
                  if (
                    error instanceof AttachmentError &&
                    error.code === "link-invalid"
                  ) {
                    addExcluded(prepared.summary, "invalid-file-reference");
                    summaryUpdated = true;
                  } else {
                    throw error;
                  }
                }
              }
              const litTitle =
                facts?.literature.metadata.title ??
                record.metadata.title ??
                null;
              for (const note of record.notes ?? []) {
                const sourceRef = sourceRefOf(s, note.external_id);
                const bodyCheck = normalizeNoteBody(note.markdown);
                if (!bodyCheck.ok) {
                  addExcluded(prepared.summary, "note-too-long");
                  const list = (attSummary.notes_too_long_items ??= []);
                  if (list.length < 200) {
                    list.push({
                      external_id: note.external_id,
                      record_external_id: record.external_id,
                      source_ref: sourceRef ?? note.external_id,
                      preview: note.markdown.slice(0, 100).trim(),
                    });
                  }
                  summaryUpdated = true;
                  continue;
                }
                const incomingBody = bodyCheck.value;
                const incomingSha = createHash("sha256")
                  .update(incomingBody, "utf8")
                  .digest("hex");
                if (sourceRef !== null) {
                  const existingNote = await this.notes.findBySourceRef(
                    decision.literature_id,
                    sourceRef,
                  );
                  if (existingNote) {
                    if (existingNote.removed_at !== null) {
                      attSummary.removed_not_restored++;
                      summaryUpdated = true;
                      continue;
                    }
                    const currentSha = createHash("sha256")
                      .update(existingNote.body, "utf8")
                      .digest("hex");
                    const unmodified =
                      existingNote.source_sha256 !== null &&
                      currentSha === existingNote.source_sha256;
                    if (unmodified) {
                      if (incomingSha !== existingNote.source_sha256) {
                        try {
                          await this.notes.updateForIntake({
                            note_id: existingNote.note_id,
                            expected_revision: existingNote.revision,
                            body: incomingBody,
                            source_sha256: incomingSha,
                            batch_id: id,
                            now: nowIso,
                          });
                          attSummary.notes_updated++;
                          summaryUpdated = true;
                        } catch (error) {
                          const code =
                            error instanceof NoteError ||
                            (error &&
                              typeof error === "object" &&
                              "code" in error)
                              ? String((error as { code?: unknown }).code)
                              : "";
                          if (code === "note-revision-conflict") {
                            attSummary.notes_kept_local++;
                            const kept = (attSummary.notes_kept_local_items ??=
                              []);
                            if (kept.length < 200) {
                              kept.push({
                                literature_id: decision.literature_id,
                                literature_title: litTitle,
                                note_id: existingNote.note_id,
                                display_title: existingNote.display_title,
                              });
                            }
                            summaryUpdated = true;
                          } else {
                            throw error;
                          }
                        }
                      }
                    } else {
                      attSummary.notes_kept_local++;
                      const kept = (attSummary.notes_kept_local_items ??= []);
                      if (kept.length < 200) {
                        kept.push({
                          literature_id: decision.literature_id,
                          literature_title: litTitle,
                          note_id: existingNote.note_id,
                          display_title: existingNote.display_title,
                        });
                      }
                      summaryUpdated = true;
                    }
                    continue;
                  }
                }
                try {
                  await this.notes.createForIntake({
                    literature_id: decision.literature_id,
                    title: note.title,
                    body: incomingBody,
                    source_ref: sourceRef,
                    source_sha256: sourceRef ? incomingSha : null,
                    batch_id: id,
                    now: nowIso,
                  });
                  attSummary.notes++;
                  summaryUpdated = true;
                } catch (error) {
                  const code =
                    error instanceof NoteError ||
                    (error && typeof error === "object" && "code" in error)
                      ? String((error as { code?: unknown }).code)
                      : "";
                  if (code === "attachment-limit") {
                    addExcluded(prepared.summary, "attachment-limit");
                    summaryUpdated = true;
                  } else if (code === "note-too-long") {
                    addExcluded(prepared.summary, "note-too-long");
                    summaryUpdated = true;
                  } else {
                    throw error;
                  }
                }
              }
            }
          }
        }
      }
      if (s.format === "zotero-api" && record?.annotations.length && !resolving)
        await this.stageAnnotations(
          s,
          sequence === IMPORT_LIMITS.parts
            ? record.external_id
            : intakeId(["intake-item", id, sequence, item.record_index]),
          record,
          new Set(files.map((f) => f.external_id)),
        );
      await this.write({
        op: resolving ? "resolve-result" : "result",
        batch_id: id,
        item: result,
        item_id:
          (sequence === IMPORT_LIMITS.parts
            ? (record?.external_id ?? item.external_id)
            : null) ??
          intakeId(["intake-item", id, sequence, item.record_index]),
        title: record?.metadata.title ?? null,
        mapping,
        files,
        ...(summaryUpdated
          ? {
              summary:
                !resolving && pathState
                  ? ({
                      ...prepared.summary,
                      _path_folders_state: pathState,
                    } as SummaryWithCheckpoint)
                  : prepared.summary,
            }
          : {}),
        now: new Date(this.now()).toISOString(),
      });
      this.failures.delete(id);
    });
  }
  private async admitRetainedFile(
    id: string,
    prepared: Pick<
      Awaited<ReturnType<ImportSessionService["prepare"]>>,
      "fileItems"
    >,
    sequence: number,
    item: ImportAdapterResult["items"][number],
  ) {
    const record = item.record;
    const retained = record
      ? sequence === IMPORT_LIMITS.parts
        ? prepared.fileItems.items.find((i) => i.item_id === record.external_id)
        : prepared.fileItems.paired.get(record.external_id)
      : undefined;
    if (retained?.candidate_transfer_id && record && selected(record)) {
      const candidate = await this.fileItems.transfers.recover(
        retained.candidate_transfer_id,
      );
      const result = await this.read<ImportRecordResult | null>({
        op: "result",
        batch_id: id,
        sequence,
        record_index: item.record_index,
      });
      if (candidate && result?.literature_id) {
        const file = await this.read<ImportFileStatus>({
          op: "file",
          batch_id: id,
          file_id: intakeId([id, selected(record)!.external_id]),
        });
        if (file.status === "pending") {
          if (
            (file.size_bytes !== null &&
              file.size_bytes !== candidate.size_bytes) ||
            (file.expected_sha256 !== null &&
              file.expected_sha256 !== candidate.sha256)
          )
            await this.settleFile(id, file, candidate.sha256, null, false);
          else {
            const owner = await this.fileItems.read<{
              literature_id: string;
              asset_id: string;
              role: string;
            } | null>({ kind: "hash", sha256: candidate.sha256 });
            if (owner?.literature_id === result.literature_id)
              await this.settleFile(
                id,
                file,
                candidate.sha256,
                { asset_id: owner.asset_id, sha256: candidate.sha256 },
                false,
              );
            else if (file.action === "hash") {
              const checked = await this.reportHash(
                id,
                file.file_id,
                candidate.sha256,
              );
              if (checked.status === "pending" && checked.action === "upload") {
                try {
                  await this.fileItems.transfers.withCandidate(
                    candidate,
                    (input) => this.upload(id, file.file_id, input.chunks()),
                  );
                } catch (error) {
                  if (
                    !(error instanceof ImportSessionError) ||
                    (error.code !== "attachment-too-large" &&
                      error.code !== "attachment-limit")
                  )
                    throw error;
                }
              }
            } else {
              try {
                await this.fileItems.transfers.withCandidate(
                  candidate,
                  (input) => this.upload(id, file.file_id, input.chunks()),
                );
              } catch (error) {
                if (
                  !(error instanceof ImportSessionError) ||
                  (error.code !== "attachment-too-large" &&
                    error.code !== "attachment-limit")
                )
                  throw error;
              }
            }
          }
        }
      }
    }
  }
  private async ensureFolder(
    s: StoredImportSession,
    key: string,
    name: string,
    parent: string | null,
  ): Promise<string> {
    const mapped = await this.mapping(s.library_key, "group", key);
    const context = await this.read<{
      folder: { folder_id: string } | null;
      names: string[];
    }>({
      op: "folder",
      folder_id: mapped?.internal_id ?? null,
      parent_id: parent,
    });
    const folderId =
      mapped?.internal_id ?? intakeId(["import-folder", s.library_key, key]);
    const mapping = (state: "pending" | "settled") =>
      this.write({
        op: "mapping",
        mapping: {
          library_key: s.library_key,
          object_kind: "group",
          external_id: key,
          internal_id: folderId,
          content_sha256: null,
          observation_id: null,
          state,
        },
      });
    if (mapped && context.folder) {
      if (mapped.state === "pending") await mapping("settled");
      return mapped.internal_id;
    }
    if (mapped?.state === "settled")
      throw new ImportSessionError("intake-folder-target-missing");
    if (!mapped) await mapping("pending");
    const truncate = (value: string, max: number) => {
      let result = "";
      for (const character of value) {
        if (result.length + character.length > max) break;
        result += character;
      }
      return result;
    };
    const base = truncate(name, 128);
    let candidate = base,
      index = 2;
    while (context.names.includes(candidate)) {
      const suffix = ` (${index++})`;
      candidate = truncate(base, 128 - suffix.length) + suffix;
    }
    const command = parseFolderOperation({
      operation: "create",
      request: { parent_id: parent, name: candidate, position: null },
    });
    await this.database.folders({
      ...command,
      folder_id: folderId,
      intake_batch_id: s.batch_id,
      actor: activityContext().actor,
      now: new Date(this.now()).toISOString(),
    });
    await mapping("settled");
    return folderId;
  }
  private async sourceGroup(
    s: StoredImportSession,
    groups: Map<string, ImportGroup>,
    id: string,
    cache: Map<string, string>,
  ): Promise<string> {
    const old = cache.get(id);
    if (old) return old;
    const group = groups.get(id)!;
    const parent =
      group.parent_external_id === null
        ? await this.ensureFolder(s, "root", s.source.name, null)
        : await this.sourceGroup(s, groups, group.parent_external_id, cache);
    const folder = await this.ensureFolder(
      s,
      `source:${id}`,
      group.name,
      parent,
    );
    cache.set(id, folder);
    return folder;
  }
  private async addPathFolders(
    s: StoredImportSession,
    pathState: PathFoldersCheckpoint,
    segments: readonly string[],
    literatureId: string,
  ): Promise<boolean> {
    let parentMissingNow = false;
    let rootParentId: string | null = null;
    if (s.folder_ids.length === 1) {
      if (!pathState.parent_missing) {
        const visible = await this.read<boolean>({
          op: "folder-visible",
          folder_id: s.folder_ids[0]!,
        });
        if (visible) rootParentId = s.folder_ids[0]!;
        else {
          pathState.parent_missing = true;
          parentMissingNow = true;
        }
      }
    }
    let parentId: string | null = rootParentId;
    for (let depth = 0; depth < segments.length; depth++) {
      const segment = segments[depth]!;
      const key = JSON.stringify([
        rootParentId ?? "",
        ...segments.slice(0, depth + 1),
      ]);
      const cached = pathState.folders[key];
      if (
        cached &&
        (await this.read<boolean>({
          op: "folder-visible",
          folder_id: cached.folder_id,
        }))
      ) {
        parentId = cached.folder_id;
        continue;
      }
      const found = await this.read<{
        folder_id: string;
        withdrawn: boolean;
        owned: boolean;
      } | null>({
        op: "folder-by-name",
        parent_id: parentId,
        name: segment,
        batch_id: s.batch_id,
      });
      if (found) {
        if (found.withdrawn)
          await this.write({
            op: "restore-folder",
            folder_id: found.folder_id,
          });
        pathState.folders[key] = {
          folder_id: found.folder_id,
          kind: found.owned ? "created" : "reused",
        };
        parentId = found.folder_id;
        continue;
      }
      const folderId = randomUUID();
      const command = parseFolderOperation({
        operation: "create",
        request: { parent_id: parentId, name: segment, position: null },
      });
      await this.database.folders({
        ...command,
        folder_id: folderId,
        intake_batch_id: s.batch_id,
        actor: activityContext().actor,
        now: new Date(this.now()).toISOString(),
      });
      pathState.folders[key] = { folder_id: folderId, kind: "created" };
      parentId = folderId;
    }
    await this.folders.manage(
      {
        operation: "add",
        request: {
          folder_id: parentId!,
          literature_ids: [literatureId],
        },
      },
      undefined,
      s.batch_id,
    );
    if (!pathState.placed.includes(literatureId))
      pathState.placed.push(literatureId);
    return parentMissingNow;
  }
  private async addFolders(
    s: StoredImportSession,
    record: ImportRecord,
    groups: Map<string, ImportGroup>,
    literatureId: string,
  ): Promise<number> {
    let missingTargets = 0;
    for (const folderId of s.folder_ids) {
      try {
        await this.folders.manage(
          {
            operation: "add",
            request: {
              folder_id: folderId,
              literature_ids: [literatureId],
            },
          },
          undefined,
          s.batch_id,
        );
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "folder-not-found") {
          missingTargets++;
          continue;
        }
        throw error;
      }
    }
    if (
      !record.groups.length &&
      (!s.import_user_tags || !record.user_tags.length)
    )
      return missingTargets;
    if (s.source.identity === "adhoc") return missingTargets;
    const root = await this.ensureFolder(s, "root", s.source.name, null),
      cache = new Map<string, string>();
    for (const id of record.groups)
      await this.folders.manage(
        {
          operation: "add",
          request: {
            folder_id: await this.sourceGroup(s, groups, id, cache),
            literature_ids: [literatureId],
          },
        },
        undefined,
        s.batch_id,
      );
    if (s.import_user_tags && record.user_tags.length) {
      const tags = await this.ensureFolder(s, "user-tags", "标签", root);
      for (const name of new Set(record.user_tags))
        await this.folders.manage(
          {
            operation: "add",
            request: {
              folder_id: await this.ensureFolder(
                s,
                `tag:${hash(name)}`,
                name,
                tags,
              ),
              literature_ids: [literatureId],
            },
          },
          undefined,
          s.batch_id,
        );
    }
    return missingTargets;
  }
  missingFiles(
    id: string,
    cursor: string | null = null,
    limit: number = IMPORT_LIMITS.page_items,
    pending = true,
  ) {
    return this.tracked(() =>
      this.read<{ items: ImportFileStatus[]; next_cursor: string | null }>({
        op: "files",
        batch_id: id,
        cursor,
        limit,
        pending,
      }),
    );
  }
  private cleanParts(id: string): Promise<void> {
    const prior = this.cleanups.get(id) ?? Promise.resolve();
    const next = prior
      .catch(() => undefined)
      .then(async () => {
        await this.writes.run(async () => {
          const parts = await this.read<ImportPart[]>({
            op: "parts",
            batch_id: id,
          });
          if (parts.length) {
            const ticket = await this.recovery.prepare(
              parts.map((p) => ({
                reference: p.reference,
                artifact: p.artifact,
              })),
            );
            await this.write({ op: "retire-parts", batch_id: id });
            await this.recovery.complete(ticket);
          }
          await this.fileItems.cleanup(id, undefined, false);
          await this.fileItems.write({
            kind: "discard-settled-work",
            batch_id: id,
            now: new Date(this.now()).toISOString(),
          });
        });
      });
    this.cleanups.set(id, next);
    void next.finally(() => {
      if (this.cleanups.get(id) === next) this.cleanups.delete(id);
    });
    return next;
  }
  private async finishIfComplete(id: string) {
    const s = await this.stored(id);
    if (
      s.state === "running" &&
      s.confirmation !== "per-item" &&
      s.metadata_complete &&
      s.pending_files === 0
    )
      await this.finishOwned(id, "finished");
  }
  private async finishOwned(
    id: string,
    state: "finished" | "cancelled",
    options?: {
      readonly cancelRecognition?: boolean;
      readonly previewCancel?: boolean;
      readonly onBeforeClean?: (
        session: StoredImportSession,
      ) => Promise<void> | void;
    },
  ) {
    try {
      await this.recoverAnnotations(id);
    } catch (error) {
      if (this.stop.signal.aborted) throw error;
      this.logger.warn("Annotation import at batch end failed");
    }
    let sessionBeforeFinish!: StoredImportSession;
    await this.writes.run(async () => {
      const s = await this.stored(id);
      sessionBeforeFinish = s;
      const now = new Date(this.now()).toISOString();
      if (options?.cancelRecognition) {
        await this.fileItems.markCancelledLocked(s);
        await this.lookupItems.markCancelledLocked(s);
        if (
          s.recognition_started &&
          (s.state === "collecting" || s.state === "awaiting-confirmation")
        )
          await this.write({
            op: "recognition-started",
            batch_id: id,
            started: false,
            now,
          });
        await this.write({
          op: "recognition-state",
          batch_id: id,
          ...(options.previewCancel ? { previewed: true } : {}),
          running_pid: null,
          now,
        });
      }
      const summary = await this.summary(s);
      const annotations = summary.annotations;
      await this.write({
        op: "finish",
        batch_id: id,
        state,
        // Annotations whose file never arrived are file-missing (6.4.13).
        summary:
          s.format === "zotero-api" && annotations.by_reason
            ? {
                ...summary,
                annotations: {
                  ...annotations,
                  deferred: 0,
                  importable: annotations.imported,
                  by_reason: {
                    ...annotations.by_reason,
                    "file-missing":
                      annotations.by_reason["file-missing"] +
                      annotations.deferred,
                  },
                },
              }
            : summary,
        now,
      });
    });
    if (options?.onBeforeClean)
      await options.onBeforeClean(sessionBeforeFinish);
    this.failures.delete(id);
    await this.cleanParts(id);
    if (state === "finished" && this.onBatchNeedsMetadata) {
      try {
        const needsIds = await this.fileItems.read<string[]>({
          kind: "batch-needs-pdf-literatures",
          batch_id: id,
        });
        if (needsIds.length) await this.onBatchNeedsMetadata(id, needsIds);
      } catch {
        this.logger.warn(
          "Original-text bibliography task submission after batch finish failed",
        );
      }
    }
    return this.project(await this.stored(id));
  }
  private async terminate(
    id: string,
    state: "finished" | "cancelled",
    options?: {
      readonly previewCancel?: boolean;
      readonly onBeforeClean?: (
        session: StoredImportSession,
      ) => Promise<void> | void;
    },
  ) {
    this.stopping.add(id);
    this.preparedConfirmations.delete(id);
    const retry = this.retries.get(id);
    if (retry) {
      clearTimeout(retry);
      this.retries.delete(id);
    }
    // Synchronously abort in-flight recognition and uploads before any await.
    this.fileItems.abort(id);
    this.lookupItems.abort(id);
    for (const stop of this.uploadStops.get(id) ?? []) stop.abort();
    try {
      const admission = this.admissions.get(id);
      const confirmation = this.confirmations.get(id);
      await Promise.allSettled([
        this.fileItems.stopRecognition(id),
        this.lookupItems.stopRecognition(id),
        ...(this.uploads.get(id) ?? []),
        ...(admission ? [admission] : []),
        ...(confirmation ? [confirmation] : []),
      ]);
      return await this.finishOwned(id, state, {
        cancelRecognition: true,
        ...(options?.previewCancel ? { previewCancel: true } : {}),
        ...(options?.onBeforeClean
          ? { onBeforeClean: options.onBeforeClean }
          : {}),
      });
    } finally {
      this.stopping.delete(id);
    }
  }
  finish(id: string) {
    return this.tracked(async () => {
      const s = await this.stored(id);
      if (s.state !== "running" && s.state !== "finished")
        throw new ImportSessionError("intake-batch-state");
      if (!s.metadata_complete)
        throw new ImportSessionError("intake-metadata-pending");
      return this.terminate(id, "finished");
    });
  }
  cancel(id: string) {
    return this.tracked(() => this.terminate(id, "cancelled"));
  }
  private async settleFile(
    id: string,
    file: ImportFileStatus,
    sha256: string,
    asset: { asset_id: string; sha256: string } | null,
    uploaded: boolean,
    outcome?: SettledFileOutcome,
  ) {
    let settledSession: StoredImportSession | null = null;
    let wasResolving = false;
    let hasPending = true;
    const result = await this.writes.run(async () => {
      // Another upload/hash request may have settled this file while we waited.
      const current = await this.read<ImportFileStatus>({
        op: "file",
        batch_id: id,
        file_id: file.file_id,
      });
      if (current.status !== "pending") {
        return settleFileState(current, sha256, asset, uploaded, outcome);
      }
      const s = await this.stored(id);
      settledSession = s;
      const resolving =
        s.state === "running"
          ? null
          : await this.resolutionFile(id, file.file_id);
      if (s.state !== "running" && !resolving)
        throw new ImportSessionError("intake-batch-state");
      const settled = settleFileState(
        current,
        sha256,
        asset,
        uploaded,
        outcome,
      );
      if (resolving) {
        wasResolving = true;
        await this.write({
          op: "resolved-file",
          batch_id: id,
          item_id: resolving,
          file_id: current.file_id,
          status: settled.status as
            | "conflict"
            | "uploaded"
            | "existing"
            | "attached",
          sha256,
          reason: settled.reason,
          now: new Date(this.now()).toISOString(),
        });
        return this.read<ImportFileStatus>({
          op: "file",
          batch_id: id,
          file_id: current.file_id,
        });
      }
      const updated = await this.write<{
        readonly file: ImportFileStatus;
        readonly has_pending: boolean;
      }>({
        op: "file-result",
        batch_id: id,
        file_id: current.file_id,
        status: settled.status as
          | "conflict"
          | "uploaded"
          | "existing"
          | "attached",
        sha256,
        internal_id:
          settled.status === "conflict" || !asset ? null : asset.asset_id,
        reason: settled.reason,
        now: new Date(this.now()).toISOString(),
      });
      hasPending = updated.has_pending;
      return updated.file;
    });
    if (result.status !== "pending")
      try {
        await this.importAnnotations(
          id,
          result.file_id,
          settledSession ?? undefined,
        );
      } catch (error) {
        // The file stays settled; the batch end imports what is left.
        if (this.stop.signal.aborted) throw error;
        this.logger.warn("Annotation import failed; retried at batch end");
      }
    if (!hasPending) await this.finishIfComplete(id);
    if (wasResolving) await this.cleanParts(id);
    return result;
  }
  private resolutionFile(id: string, fileId: string) {
    return this.fileItems.read<string | null>({
      kind: "resolution-file",
      batch_id: id,
      file_id: fileId,
      now: new Date(this.now()).toISOString(),
    });
  }
  settleRetainedHash(id: string, fileId: string, sha256: string) {
    return this.tracked(async () => {
      const file = await this.read<ImportFileStatus>({
        op: "file",
        batch_id: id,
        file_id: fileId,
      });
      const owner = await this.fileItems.read<{
        literature_id: string;
        asset_id: string;
      } | null>({ kind: "hash", sha256 });
      if (!owner || owner.literature_id !== file.literature_id)
        throw new ImportSessionError("intake-file-conflict");
      return this.settleFile(
        id,
        file,
        sha256,
        { asset_id: owner.asset_id, sha256 },
        false,
      );
    });
  }
  reportHash(id: string, fileId: string, sha256: string) {
    return this.tracked(async () => {
      const file = await this.read<ImportFileStatus>({
        op: "file",
        batch_id: id,
        file_id: fileId,
      });
      return this.fileChannel.reportHash(
        file,
        sha256,
        (file, sha, asset, uploaded, outcome) =>
          this.settleFile(id, file, sha, asset, uploaded, outcome),
        async (target) =>
          this.writes.run(() =>
            this.write<ImportFileStatus>({
              op: "file-require-upload",
              batch_id: id,
              file_id: target.file_id,
              sha256,
              now: new Date(this.now()).toISOString(),
            }),
          ),
      );
    });
  }
  upload(
    id: string,
    fileId: string,
    chunks: AsyncIterable<Uint8Array>,
    signal?: AbortSignal,
    cancelSource?: () => void,
    onAccepted?: (receipt: CandidatePublicationReceipt) => void,
  ) {
    const control = new AbortController(),
      active = AbortSignal.any([
        control.signal,
        this.stop.signal,
        ...(signal ? [signal] : []),
      ]),
      abortSource = () => cancelSource?.(),
      stops = this.uploadStops.get(id) ?? new Set<AbortController>();
    active.addEventListener("abort", abortSource, { once: true });
    this.uploadStops.set(id, stops.add(control));
    const operation = this.tracked(async () => {
      if (this.stopping.has(id))
        throw new ImportSessionError("intake-batch-state");
      let fileDetail: ImportFileMetaDetail;
      try {
        fileDetail = await this.read<ImportFileMetaDetail>({
          op: "file-meta",
          batch_id: id,
          file_id: fileId,
        });
      } catch (error) {
        const missing =
          error instanceof ImportSessionError &&
          error.code === "intake-file-missing";
        if (!missing || !this.pagePdfHandler) throw error;
        const item = await this.fileItems
          .read<StoredIntakeItem>({
            kind: "one",
            batch_id: id,
            item_id: fileId,
          })
          .catch((e) => {
            throw e instanceof ImportSessionError &&
              e.code === "intake-item-missing"
              ? error
              : e;
          });
        if (item.origin !== "page" || !item.work?.page?.is_pdf) throw error;
        if (item.disposition !== null)
          throw new ImportSessionError("intake-file-conflict");
        return this.pagePdfHandler(await this.stored(id), item, chunks, active);
      }
      const { file } = fileDetail,
        session = await this.stored(id),
        sourceRef =
          fileDetail.source_ref ?? sourceRefOf(session, file.external_id);
      let checkedBeforeUpload = false;
      const source =
        session.format === "web-page"
          ? "web-capture"
          : session.format === "pdf"
            ? "manual-pdf"
            : "import";
      return this.fileChannel.upload(
        id,
        file,
        chunks,
        active,
        async () => {
          const current = checkedBeforeUpload ? await this.stored(id) : session;
          checkedBeforeUpload = true;
          if (
            this.stopping.has(id) ||
            (current.state !== "running" &&
              !(await this.resolutionFile(id, fileId)))
          )
            throw new ImportSessionError("intake-batch-state");
        },
        (f, sha, asset, uploaded, outcome) =>
          this.settleFile(id, f, sha, asset, uploaded, outcome),
        source,
        onAccepted,
        {
          media_type: fileDetail.media_type,
          source_ref: sourceRef,
          beforeAccept:
            session.format === "web-page" && this.waitPageCompletion
              ? (s: AbortSignal) =>
                  this.waitPageCompletion!(file.record_external_id, s)
              : undefined,
          recordPendingReason: async (reason) => {
            await this.writes.run(() =>
              this.write({
                op: "file-pending-reason",
                batch_id: id,
                file_id: fileId,
                reason,
                now: new Date(this.now()).toISOString(),
              }),
            );
          },
        },
      );
    });
    const uploads = this.uploads.get(id) ?? new Set<Promise<unknown>>();
    this.uploads.set(id, uploads.add(operation));
    const done = () => {
      active.removeEventListener("abort", abortSource);
      if (stops.delete(control) && !stops.size) this.uploadStops.delete(id);
      if (uploads.delete(operation) && !uploads.size) this.uploads.delete(id);
    };
    void operation.then(done, done);
    return operation;
  }
  supplementPdf(
    literatureId: string,
    chunks: AsyncIterable<Uint8Array>,
    originOrActor: "web" | "cli" | "mcp" | ImportActor,
    signal?: AbortSignal,
    cancelSource?: () => void,
    onAccepted?: (receipt: CandidatePublicationReceipt) => void,
    descriptor: {
      file_name?: string;
      size_bytes?: number;
      sha256?: string;
    } = {},
  ) {
    return this.tracked(async () => {
      const facts = await this.database.currentFacts(literatureId);
      if (!facts) throw new ImportSessionError("intake-literature-missing");
      const actor: ImportActor =
        typeof originOrActor === "string"
          ? { kind: "local", origin: originOrActor }
          : originOrActor;
      const origin = actor.kind === "web-key" ? "web" : actor.origin;
      const initiatedBy =
        actor.kind === "web-key" ? "web-key" : `local:${actor.origin}`;
      const opener =
        actor.kind === "web-key"
          ? "supplement:web-key"
          : `supplement:${actor.origin}`;
      const at = new Date(this.now()),
        day = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
      const fileId = randomUUID(),
        itemId = randomUUID();
      const base = this.createBatchProjection(
        origin,
        initiatedBy,
        at.toISOString(),
        day,
      );
      const file: ImportFileStatus = {
        file_id: fileId,
        external_id: fileId,
        record_external_id: itemId,
        literature_id: literatureId,
        file_name: descriptor.file_name ?? "document.pdf",
        use: "primary-pdf",
        size_bytes: descriptor.size_bytes ?? null,
        expected_sha256: descriptor.sha256 ?? null,
        action: "upload",
        status: "pending",
        sha256: null,
        reason: null,
      };
      const id = await this.writes.run(() =>
        this.write<string>({
          op: "supplement",
          batch: base,
          day,
          opener,
          item_id: itemId,
          file,
          title: facts.literature.metadata.title,
        }),
      );
      return {
        batch_id: id,
        file: await this.upload(
          id,
          fileId,
          chunks,
          signal,
          cancelSource,
          onAccepted,
        ),
      };
    });
  }
  private createBatchProjection(
    origin: "web" | "cli" | "mcp",
    initiatedBy: string,
    at: string,
    day: string,
  ): IntakeBatch {
    return {
      batch_id: parseIntakeBatchId(randomUUID()),
      kind: "import",
      label: `补充文件 ${day}`,
      default_label: `补充文件 ${day}`,
      renamed: false,
      origin,
      created_at: at,
      finished_at: null,
      state: "running",
      result: null,
      confirmation: "per-item",
      folder_ids: [],
      confirmed_at: at,
      initiated_by: initiatedBy,
      source: {
        system: "file",
        library_id: "",
        identity: "adhoc",
        name: "补充文件",
      },
      progress: null,
      file_items: 0,
      recognition: null,
      request: { format: "pdf", file_name: null },
      counts: {
        hits: 0,
        created: 0,
        enriched: 0,
        matched: 0,
        rejected: 0,
        restored: 0,
        conflicts: 0,
        possible_duplicates: 0,
        pending_decision: 0,
        needs_metadata: 0,
      },
      full_text: { total: 0, obtained: 0, missing: 0, exhausted: 0 },
      estimates: { acquire_pdf: 0, parse: 0 },
      pdf: { has_pdf: 0, unavailable: 0, pending: 0 },
      discovery_run_id: null,
      source_failures: 0,
    };
  }
  /** Startup/periodic recovery; progress is checkpointed per record, never resets valid facts. */
  sweep(): Promise<void> {
    if (this.maintenance) return this.maintenance;
    const pending = this.tracked(async () => {
      if (this.stop.signal.aborted) return;
      await this.writes.run(() =>
        this.database.writeIntake({
          operation: "sweep-orphaned",
          now: new Date(this.now()).toISOString(),
        }),
      );
      if (this.stop.signal.aborted) return;
      const sessions = await this.read<StoredImportSession[]>({ op: "active" });
      const dayKey = (d: Date) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const day = dayKey(new Date(this.now()));
      for (const s of sessions) {
        if (s.confirmation === "per-item") {
          if (dayKey(new Date(s.created_at)) < day)
            await this.terminate(s.batch_id, "finished");
          continue;
        }
        if (this.stop.signal.aborted) return;
        if (s.owner_pid !== null && s.owner_pid !== process.pid) {
          try {
            process.kill(s.owner_pid, 0);
            continue;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        }
        if (importSessionExpired(s, this.now()))
          await this.terminate(
            s.batch_id,
            s.state === "running" ? "finished" : "cancelled",
          );
        else if (s.state === "running" && !s.metadata_complete) {
          void this.runInBackground(s.batch_id);
        } else if (
          ["collecting", "awaiting-confirmation"].includes(s.state) &&
          s.recognition_started
        ) {
          void this.resumeAfterRecognition(s.batch_id);
        }
      }
      for (const id of await this.read<string[]>({ op: "cleanup" })) {
        if (this.stop.signal.aborted) return;
        await this.cleanParts(id);
      }
      const expired = await this.writes.run(() =>
        this.fileItems.write<string[]>({
          kind: "expire-decisions",
          now: new Date(this.now()).toISOString(),
        }),
      );
      for (const id of new Set(expired)) await this.cleanParts(id);
    });
    this.maintenance = pending;
    void pending.then(
      () => {
        this.maintenance = undefined;
      },
      () => {
        this.maintenance = undefined;
      },
    );
    return pending;
  }
  /**
   * `format` null: recognized from the file name, else the content (6.4.14).
   * Text formats that are not UTF-8 are read as GB18030; CSL JSON stays
   * UTF-8 only.
   */
  importBibliography(
    bytes: Uint8Array,
    requested: BibliographyInputFormat | null,
    fileName: string | null,
    origin: "web" | "cli" | "mcp",
  ): Promise<BibliographyImportResult> {
    return this.tracked(async () => {
      let format = requested ?? ("ris" as BibliographyInputFormat);
      const rejected = (reason: string): BibliographyImportResult => ({
        format,
        items: [
          {
            record_index: 0,
            disposition: "rejected",
            literature_id: null,
            meta_literature_id: null,
            reason,
          },
        ],
      });
      if (bytes.byteLength > IMPORT_LIMITS.request_bytes)
        return rejected("input-too-large");
      let decoded: ReturnType<typeof decodeBibliographyBytes>;
      try {
        decoded = decodeBibliographyBytes(bytes);
      } catch {
        if (requested === null)
          throw new ImportSessionError("intake-format-unsupported");
        return rejected("malformed-document");
      }
      const text = decoded.text;
      const chosen = requested ?? detectBibliographyFormat(fileName, text);
      if (!chosen) throw new ImportSessionError("intake-format-unsupported");
      format = chosen;
      if (!bibliographyEncodingAccepted(format, decoded.encoding))
        return rejected("malformed-document");
      if (
        canonicalJsonBytes({ import_data: text }).byteLength >
        IMPORT_LIMITS.request_bytes
      )
        return rejected("input-too-large");
      const s = await this.create(
        {
          format,
          source: null,
          scope: "single bibliography file",
          file_name: fileName,
          import_user_tags: false,
          metadata_only: true,
        },
        { kind: "local", origin },
      );
      try {
        await this.putData(s.batch_id, 0, text);
        const done = await this.confirm(s.batch_id),
          items: ImportRecordResult[] = [];
        let cursor: string | null = null;
        do {
          const page = await this.report(s.batch_id, cursor);
          items.push(...page.items);
          cursor = page.next_cursor;
        } while (cursor !== null);
        return {
          format,
          intake_batch_id: parseIntakeBatchId(done.batch_id),
          items: items.map(({ sequence, external_id, ...item }) => {
            void sequence;
            void external_id;
            return {
              ...item,
              disposition: ["created", "enriched", "matched"].includes(
                item.disposition,
              )
                ? (item.disposition as "created" | "enriched" | "matched")
                : ("rejected" as const),
            };
          }),
        };
      } catch (error) {
        await this.finishOwned(s.batch_id, "cancelled");
        throw error;
      }
    });
  }
  /**
   * Local synchronous lookup (CLI and stdio MCP; literature materials 6.4.12):
   * recognized lines are admitted; lines needing a choice and unrecognized
   * lines are not, and are listed with their candidates instead.
   */
  addLiteratures(
    text: string,
    origin: "web" | "cli" | "mcp",
  ): Promise<IntakeLookupResult> {
    return this.tracked(async () => {
      const s = await this.create(
        { format: "lookup", source: null, scope: "named literatures" },
        { kind: "local", origin },
      );
      try {
        await this.putData(s.batch_id, 0, text);
        await this.preview(s.batch_id, { autoAdmit: false });
        await this.lookupItems.wait(s.batch_id);
        // Read before confirmation: finishing discards the recognition work.
        const lines = await this.lookupItems.read(s.batch_id);
        await this.confirm(s.batch_id);
        const results: ImportRecordResult[] = [];
        let cursor: string | null = null,
          summary: IntakeLookupSummary | undefined;
        do {
          const page = await this.report(s.batch_id, cursor);
          summary ??= page.summary.lookup;
          results.push(...page.items);
          cursor = page.next_cursor;
        } while (cursor !== null);
        const added: Mutable<IntakeLookupResult["added"]> = [],
          notAdded: Mutable<IntakeLookupResult["not_added"]> = [];
        for (const r of results) {
          const work = lines.get(
              lookupItemId(s.batch_id, r.sequence, r.record_index),
            )?.work,
            line = { line: r.record_index + 1, text: r.external_id };
          if (
            r.literature_id &&
            (r.disposition === "created" ||
              r.disposition === "enriched" ||
              r.disposition === "matched" ||
              r.disposition === "restored")
          )
            added.push({
              ...line,
              disposition: r.disposition,
              literature_id: r.literature_id,
              title: work?.result?.metadata.title ?? null,
            });
          else
            notAdded.push({
              ...line,
              disposition: r.disposition,
              reason: r.reason,
              candidates:
                r.reason === "lookup-candidates"
                  ? (work?.result?.recognition.candidates ?? []).map((c) => ({
                      title: c.title,
                      first_author: c.authors[0]?.display_name ?? null,
                      publication_year: c.publication_year,
                      identifiers: c.identifiers,
                    }))
                  : [],
            });
        }
        return {
          intake_batch_id: parseIntakeBatchId(s.batch_id),
          summary: summary ?? lookupSummary([]),
          added,
          not_added: notAdded,
        };
      } catch (error) {
        const current = await this.stored(s.batch_id).catch(() => null);
        if (current && current.state !== "finished")
          await this.finishOwned(s.batch_id, "cancelled");
        throw error;
      }
    });
  }
  private async resolveReferenceForIntake(
    literatureId: string,
    referenceId: string,
    fallbackDoi: string | undefined,
    signal?: AbortSignal,
  ): Promise<{
    readonly readingTitle: string | null;
    readonly doi: Identifier;
    readonly fallbackMetadata: LiteratureMetadata;
  }> {
    const snapshot = await this.database.literatureDetailSnapshot(literatureId);
    if (!snapshot) throw new ImportSessionError("reference-not-found");
    const detail = await parseLiteratureDetail(snapshot.detail);
    const readingTitle = detail.literature.metadata.title?.trim() ?? null;
    const requestDoi = fallbackDoi
      ? parseIdentifier({ namespace: "doi", value: fallbackDoi })
      : null;
    if (detail.primary_pdf) {
      const defaultDoc = await this.database.documentDefault(
        literatureId,
        detail.primary_pdf.asset.asset_id,
        detail.primary_pdf.asset.sha256,
      );
      if (defaultDoc) {
        let entry:
          | {
              readonly reference_index: number;
              readonly text: string;
              readonly doi: string | null;
            }
          | undefined;
        if (/^(?:0|[1-9]\d*)$/u.test(referenceId)) {
          const index = Number(referenceId);
          const annotation = await this.annotations.current(
            defaultDoc.document_version_id,
            signal,
          );
          entry = annotation?.references.find(
            (item) => item.reference_index === index,
          );
        } else {
          const pinned = /^([a-f0-9]{64}):(0|[1-9]\d*)$/u.exec(referenceId);
          if (pinned) {
            const annotation = await this.annotations.byId(pinned[1]!, signal);
            if (
              annotation &&
              annotation.document_version_id === defaultDoc.document_version_id
            ) {
              const index = Number(pinned[2]!);
              entry = annotation.references.find(
                (item) => item.reference_index === index,
              );
            }
          }
        }
        if (entry) {
          let parsedDoi: Identifier | null = null;
          if (entry.doi !== null) {
            try {
              parsedDoi = parseIdentifier({
                namespace: "doi",
                value: entry.doi,
              });
            } catch {
              parsedDoi = null;
            }
          }
          const doi = parsedDoi ?? requestDoi;
          if (!doi) throw new ImportSessionError("reference-without-doi");
          return {
            readingTitle,
            doi,
            fallbackMetadata: parseReferenceCitationMetadata(entry.text, doi),
          };
        }
      }
    }
    let parsedRefId: string | null = null;
    try {
      parsedRefId = parseReferenceId(referenceId);
    } catch {
      parsedRefId = null;
    }
    if (parsedRefId) {
      const rows = await this.database.referenceQuerySnapshot({
        reference_id: parsedRefId,
      });
      const row = rows?.length === 1 ? rows[0]! : null;
      if (row && row.reference.source_literature_id === literatureId) {
        const parsedDoi =
          row.target.literature.metadata.identifiers.find(
            (identifier) => identifier.namespace === "doi",
          ) ?? null;
        const doi = parsedDoi ?? requestDoi;
        if (!doi) throw new ImportSessionError("reference-without-doi");
        return {
          readingTitle,
          doi,
          fallbackMetadata: row.target.literature.metadata,
        };
      }
    }
    throw new ImportSessionError("reference-not-found");
  }
  /**
   * Synchronously add one paper from a parsed reference (literature materials
   * 6.4.15): local exact DOI lookup first (already in library -> in-library,
   * candidate -> collect into library without creating a batch), otherwise
   * create a single-item `lookup` batch, recognize by DOI, or fall back to
   * parsed reference bibliography marked `needs_metadata`.
   */
  addFromReference(
    input: unknown,
    origin: "web" | "cli" | "mcp",
    signal?: AbortSignal,
  ): Promise<AddFromReferenceResult> {
    const request: AddFromReferenceRequest =
      parseAddFromReferenceRequest(input);
    return this.tracked(async () => {
      if (signal?.aborted) throw new ImportSessionError("operation-cancelled");
      const resolved = await this.resolveReferenceForIntake(
        request.literature_id,
        request.reference_id,
        request.doi,
        signal,
      );
      if (signal?.aborted) throw new ImportSessionError("operation-cancelled");
      const nowIso = new Date(this.now()).toISOString();
      const probeMetadata = parseLiteratureMetadata({
        ...EMPTY_METADATA,
        identifiers: [resolved.doi],
      });
      const probeObservation = parseMetadataObservation({
        observation_id: intakeId([
          "reference-probe",
          request.literature_id,
          request.reference_id,
          resolved.doi.value,
          "observation",
        ]),
        provenance: {
          provenance_id: intakeId([
            "reference-probe",
            request.literature_id,
            request.reference_id,
            resolved.doi.value,
            "provenance",
          ]),
          source_kind: "user",
          source_name: "bibliographic-import",
          source_record_id: null,
          observed_at: nowIso,
          input_sha256: null,
          parameters_sha256: null,
        },
        source_type: null,
        source_type_mapping_version: SOURCE_TYPE_MAPPING_VERSION,
        metadata: probeMetadata,
        version_role: null,
        version_links: [{ record_id: null, identifiers: [resolved.doi] }],
        declared_keywords: [],
        reference_texts: [],
        reference_count: null,
        cited_by_count: null,
        asset_hints: [],
      });
      const assessed = await this.identity.preview(probeObservation);
      if (assessed.disposition === "matched" && assessed.literature_id) {
        const existingId = parseLiteratureId(assessed.literature_id);
        const collected = await this.database.collectLiteratures(
          {
            selector: { kind: "literatures", literature_ids: [existingId] },
            ftsQuery: null,
          },
          signal,
        );
        if (collected !== null) {
          const facts = await this.database.currentFacts(existingId);
          return parseAddFromReferenceResult({
            outcome:
              collected.newly_collected === 0 ? "in-library" : "collected",
            literature_id: existingId,
            batch_id: null,
            title: facts?.literature.metadata.title ?? null,
          });
        }
      }
      if (signal?.aborted) throw new ImportSessionError("operation-cancelled");
      const cleanTitle =
        resolved.readingTitle
          ?.replace(/[\p{Cc}\p{Cf}]/gu, " ")
          .replace(/\s+/gu, " ")
          .trim() ?? "";
      const batchLabel = (
        cleanTitle ? `《${cleanTitle}》的参考文献` : "参考文献"
      ).slice(0, 8192);
      const referenceSource: IntakeReferenceSource = {
        kind: "reference",
        literature_id: request.literature_id,
        reference_id: request.reference_id,
      };
      const s = await this.createOwned(
        {
          format: "lookup",
          source: null,
          scope: batchLabel,
          file_name: null,
          import_user_tags: false,
          metadata_only: false,
          folder_ids: [],
          path_folders: false,
        },
        { kind: "local", origin },
        { label: batchLabel, referenceSource },
      );
      try {
        await this.putData(s.batch_id, 0, resolved.doi.value);
        const onAbort = () => {
          void this.stored(s.batch_id)
            .then((current) => this.lookupItems.cancel(current))
            .catch(() => undefined);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          await this.preview(s.batch_id, { autoAdmit: false });
          await this.lookupItems.wait(s.batch_id);
        } finally {
          signal?.removeEventListener("abort", onAbort);
        }
        if (signal?.aborted)
          throw new ImportSessionError("operation-cancelled");
        const lines = await this.lookupItems.read(s.batch_id);
        const item = [...lines.values()][0];
        if (!item?.work?.result)
          throw new ImportSessionError("intake-unavailable");
        if (item.work.result.recognition.state !== "recognized") {
          await this.writes.run(() =>
            this.fileItems.write({
              kind: "update",
              batch_id: s.batch_id,
              item_id: item.item_id,
              work: {
                ...item.work!,
                included: true,
                result: {
                  ...item.work!.result!,
                  metadata: resolved.fallbackMetadata,
                },
              },
              needs_decision: false,
              now: new Date(this.now()).toISOString(),
            }),
          );
        }
        await this.confirm(s.batch_id);
        const report = await this.report(s.batch_id, null, 10);
        const admitted = report.items[0];
        if (!admitted?.literature_id)
          throw new ImportSessionError(
            admitted?.reason ?? "intake-identity-conflict",
          );
        const targetId = parseLiteratureId(admitted.literature_id);
        const finalFacts = await this.database.currentFacts(targetId);
        return parseAddFromReferenceResult({
          outcome: "added",
          literature_id: targetId,
          batch_id: parseIntakeBatchId(s.batch_id),
          title: finalFacts?.literature.metadata.title ?? null,
        });
      } catch (error) {
        const current = await this.stored(s.batch_id).catch(() => null);
        if (current && current.state !== "finished")
          await this.finishOwned(s.batch_id, "cancelled");
        throw error;
      }
    });
  }
  override async close() {
    if (this.timer) clearInterval(this.timer);
    for (const retry of this.retries.values()) clearTimeout(retry);
    this.retries.clear();
    if (this.ownedAttachments) this.attachments.close();
    await this.fileItems.close();
    await this.lookupItems.close();
    await super.close();
    this.failures.clear();
    this.preparedConfirmations.clear();
  }
}
