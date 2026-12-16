import {
  parseIntakePageSave as parseCaptureSave,
  parseIntakePagePreview,
  parseIntakeBatchId,
  IntakeItemEmptyError,
  type Identifier,
  type LiteratureMetadata,
  type ImportFileStatus,
  type WebPageData,
  intakeSourceUrl,
  type IntakePageMatchedBy,
  type IntakePagePreview,
  type IntakePageResult as CaptureResult,
  type IntakePageCompletion as CaptureCompletion,
} from "@sciretriever/contracts";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import type { CatalogWriteAdmission } from "../storage/write-admission.js";
import {
  makeCaptureBatch,
  type StoredCapture,
  type CaptureWrite,
  type RecentCaptureCompletion,
} from "../storage/sqlite/capture-engine.js";
import {
  hasNewIdentifiers,
  pendingPdfFile,
} from "../storage/sqlite/capture-queries.js";
import type { LiteratureIdentityService } from "../literature/identity.js";
import { FolderError, type FolderService } from "../literature/folders.js";
import { decodeWebPage } from "../literature/web-page-adapter.js";
import type { ImportSessionService } from "./import-sessions.js";
import type { StoredImportSession } from "../storage/sqlite/import-engine.js";
import type { StoredIntakeItem } from "../storage/sqlite/intake-items.js";
import {
  PossibleDuplicateService,
  type PossibleDuplicateCandidateQueryResult,
} from "../literature/possible-duplicates.js";

export class CaptureError extends Error {
  constructor(readonly code: string) {
    super("Capture request rejected");
  }
}
import { activityContext } from "../logging/activity.js";
import {
  CaptureFollowUpCoordinator,
  type CaptureFollowUpRuntime,
} from "./capture-follow-up.js";
import {
  buildCaptureObservation,
  hasPendingCaptureFollowUp,
  initialCaptureFollowUp,
  pdfPageIdentifiers,
  presentCaptureResult,
  reconstructTitleOnlyWebPage,
  waitAbortable,
} from "./capture-helpers.js";
import { intakeDigest as hash } from "./intake-digest.js";
const id = (value: unknown) => hash(value, "uuid");
const CAPTURE_RECENT_COMPLETION_WINDOW_MS = 24 * 60 * 60 * 1000;
export interface CaptureOptions {
  readonly now?: () => number;
  readonly recognizePage?: (
    literatureId: string,
    page: WebPageData,
    signal: AbortSignal,
  ) => Promise<CaptureCompletion>;
  readonly followUp?: CaptureFollowUpRuntime;
  readonly followUpFileTimeoutMs?: number;
  readonly followUpPollMs?: number;
  readonly followUpMaxPollMs?: number;
  readonly recoverFollowUps?: boolean;
}
export class CaptureService {
  private readonly stop = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly saves = new Map<
    string,
    { hash: string; promise: Promise<CaptureResult> }
  >();
  private readonly now: () => number;
  private readonly completing = new Map<string, Promise<void>>();
  private readonly pdfUploads = new Map<string, Promise<ImportFileStatus>>();
  private readonly duplicates: PossibleDuplicateService;
  private readonly followUp: CaptureFollowUpCoordinator;
  constructor(
    private readonly database: SqliteWorker,
    private readonly writes: CatalogWriteAdmission,
    private readonly identity: LiteratureIdentityService,
    private readonly folders: FolderService,
    private readonly complete: (
      literatureId: string,
      captureId: string,
      signal: AbortSignal,
    ) => Promise<CaptureCompletion>,
    private readonly options: CaptureOptions = {},
    private readonly intake?: ImportSessionService,
  ) {
    this.now = options.now ?? Date.now;
    const dupRead = async <T>(
      query:
        | { kind: "possible-duplicate-candidates"; title: string }
        | { kind: "possible-duplicate-revision" },
    ) => {
      const value = await database.run<{ ok: boolean; value: T }>({
        kind: "import_read",
        action: { op: "items-read", query },
      });
      if (!value.ok) throw new CaptureError("intake-unavailable");
      return value.value;
    };
    this.duplicates =
      intake?.possibleDuplicates ??
      new PossibleDuplicateService(
        (title) =>
          dupRead<PossibleDuplicateCandidateQueryResult>({
            kind: "possible-duplicate-candidates",
            title,
          }),
        identity,
        () => dupRead<number>({ kind: "possible-duplicate-revision" }),
      );
    this.followUp = new CaptureFollowUpCoordinator(
      database,
      this.now,
      options.followUp,
      {
        waitForCompletion: (itemId, signal) =>
          this.waitForCompletion(itemId, signal),
        waitForPdfUpload: async (itemId, signal) => {
          await waitAbortable(this.pdfUploads.get(itemId), signal);
          if (!signal.aborted)
            await this.intake?.itemDeliveries.wait(itemId, signal);
        },
        hasActiveFileDelivery: (itemId) =>
          this.pdfUploads.has(itemId) ||
          (this.intake?.itemDeliveries.has(itemId) ?? false),
        ensureCompletion: (stored) => this.resumeCompletion(stored),
        write: (action) => this.write(action),
      },
      {
        ...(options.followUpFileTimeoutMs !== undefined
          ? { fileWaitTimeoutMs: options.followUpFileTimeoutMs }
          : {}),
        ...(options.followUpPollMs !== undefined
          ? { pollMs: options.followUpPollMs }
          : {}),
        ...(options.followUpMaxPollMs !== undefined
          ? { maxPollMs: options.followUpMaxPollMs }
          : {}),
      },
    );
    intake?.setPagePdfHandler({
      pdf: (s, item, chunks, signal) => {
        const previous = this.pdfUploads.get(item.item_id),
          active = AbortSignal.any([signal, this.stop.signal]);
        const operation = this.tracked(async () => {
          try {
            if (previous) await previous.catch(() => undefined);
            active.throwIfAborted();
            const current = await this.intake!.fileItems.read<StoredIntakeItem>(
              { kind: "one", batch_id: s.batch_id, item_id: item.item_id },
            );
            if (current.literature_id)
              return this.intake!.upload(
                s.batch_id,
                item.item_id,
                chunks,
                active,
              );
            if (current.candidate_transfer_id)
              await this.intake!.fileItems.cleanup(s.batch_id, item.item_id);
            try {
              return await this.receivePdf(s, current, chunks, active);
            } finally {
              if (active.aborted)
                await this.intake!.fileItems.cleanup(s.batch_id, item.item_id);
            }
          } finally {
            if (this.pdfUploads.get(item.item_id) === operation)
              this.pdfUploads.delete(item.item_id);
          }
        });
        this.pdfUploads.set(item.item_id, operation);
        return operation;
      },
      wait: (itemId, signal) => this.waitForCompletion(itemId, signal),
      settled: (itemId) => this.followUp.notifyFileSettled(itemId),
    });
  }
  recoverFollowUps(): void {
    this.followUp.recover();
  }
  private tracked<T>(fn: () => Promise<T>): Promise<T> {
    if (this.stop.signal.aborted)
      return Promise.reject(new CaptureError("intake-closed"));
    const p = Promise.resolve().then(fn);
    this.pending.add(p);
    const del = () => this.pending.delete(p);
    void p.then(del, del);
    return p;
  }
  private async recentCompletion(
    literatureId: string,
    excludeItemId: string,
  ): Promise<RecentCaptureCompletion | null> {
    const now = this.now(),
      res = await this.database.run<{
        ok: boolean;
        value: RecentCaptureCompletion | null;
      }>({
        kind: "capture_read",
        action: {
          op: "recent-completion",
          literature_id: literatureId,
          exclude_item_id: excludeItemId,
          since: new Date(
            now - CAPTURE_RECENT_COMPLETION_WINDOW_MS,
          ).toISOString(),
          now: new Date(now).toISOString(),
        },
      });
    return res.ok ? res.value : null;
  }
  private async write(r: CaptureWrite): Promise<StoredCapture> {
    const v = await this.database.run<{
      ok: boolean;
      value: StoredCapture;
      code?: string;
    }>({ kind: "capture_write", action: r });
    if (!v.ok) throw new CaptureError(v.code ?? "intake-unavailable");
    return v.value;
  }
  private async addFolders(
    folderIds: readonly string[],
    literatureId: string,
    batchId: string,
  ): Promise<string[]> {
    const missing: string[] = [];
    for (const folder_id of folderIds) {
      try {
        await this.folders.manage(
          {
            operation: "add",
            request: { folder_id, literature_ids: [literatureId] },
          },
          undefined,
          batchId,
        );
      } catch (error) {
        if (
          !(error instanceof FolderError) ||
          error.code !== "folder-not-found"
        )
          throw error;
        missing.push(folder_id);
      }
    }
    return missing;
  }
  /**
   * Whether the paper is in the library, and the folders it is directly in
   * (withdrawn folders and memberships left out by the detail); none for a
   * candidate.
   */
  private async standing(literatureId: string) {
    const detail = (await this.database.literatureDetailSnapshot(literatureId))
      ?.detail as { collected?: unknown; folder_ids?: unknown } | undefined;
    const collected = detail?.collected === true;
    const folders = collected ? detail?.folder_ids : undefined;
    return {
      collected,
      folder_ids: Array.isArray(folders)
        ? folders.filter((id): id is string => typeof id === "string")
        : [],
    };
  }
  lookup(value: unknown): Promise<IntakePagePreview> {
    return this.tracked(async () => {
      const { page } = parseIntakePagePreview(value),
        { metadata, pdf_url } = decodeWebPage(page);
      const obs = buildCaptureObservation(
        metadata,
        id(["preview", metadata]),
        "1970-01-01T00:00:00Z",
      );
      const held = async (
        literatureId: string,
        matchedBy: IntakePageMatchedBy,
      ): Promise<IntakePagePreview | null> => {
        const facts = await this.database.currentFacts(literatureId);
        if (facts === null) return null;
        return {
          found: true,
          ...(await this.standing(facts.literature.literature_id)),
          matched_by: matchedBy,
          literature_id: facts.literature.literature_id,
          library_title: facts.literature.metadata.title,
          metadata,
          has_pdf: !!facts.primary_asset,
          pdf_url,
        };
      };
      const absent: IntakePagePreview = {
        found: false,
        collected: false,
        folder_ids: [],
        matched_by: null,
        literature_id: null,
        library_title: null,
        metadata,
        has_pdf: false,
        pdf_url,
      };
      const similar = async (
        options?: Parameters<PossibleDuplicateService["find"]>[2],
      ) => {
        const candidates = await this.duplicates.find(obs, false, options);
        return (
          (candidates.length
            ? await held(candidates[0]!.literature_id, "similarity")
            : null) ?? absent
        );
      };
      if (page.is_pdf) return similar();
      const decision = await this.identity.preview(obs);
      if (decision.disposition === "conflict")
        throw new CaptureError("intake-identity-conflict");
      return (
        (decision.literature_id
          ? await held(decision.literature_id, "identity")
          : null) ?? (await similar({ assessment: decision }))
      );
    });
  }
  save(value: unknown) {
    const connection = "web-key";
    const request = parseCaptureSave(value),
      decoded = decodeWebPage(request.page),
      r = {
        ...request,
        metadata: decoded.metadata,
        excluded: decoded.excluded,
      },
      captureId = id([connection, r.request_id]),
      requestHash = hash(r);
    if (
      !r.page.is_pdf &&
      !r.metadata.title &&
      !r.metadata.identifiers.length &&
      !r.file
    )
      throw new IntakeItemEmptyError();
    if (r.page.is_pdf && (!r.file || !this.intake))
      throw new IntakeItemEmptyError();
    const active = this.saves.get(captureId);
    if (active) {
      if (active.hash !== requestHash)
        return Promise.reject(new CaptureError("intake-request-conflict"));
      return active.promise;
    }
    const promise = this.tracked(async () => {
      // Keep duplicate assessment and identity/checkpoint publication in one
      // short catalog admission. Completion and all file preparation stay out.
      const prefetchedDuplicates = !r.page.is_pdf
        ? await this.duplicates.prefetch(r.metadata, false)
        : null;
      const admitted = await this.writes.run(async () => {
        const prior = await this.database.run<{
          ok: boolean;
          value: StoredCapture;
          code?: string;
        }>({
          kind: "capture_read",
          action: { item_id: captureId, connection_id: connection },
        });
        if (prior.ok && prior.value.request_sha256 !== requestHash)
          throw new CaptureError("intake-request-conflict");
        if (prior.ok && prior.value.result && prior.value.literature_id)
          return { stored: prior.value, ready: true };
        if (!prior.ok && prior.code !== "intake-item-missing")
          throw new CaptureError(prior.code ?? "intake-unavailable");
        const at = new Date(this.now()).toISOString(),
          date = new Date(this.now()),
          day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`,
          batchId = parseIntakeBatchId(id([connection, day, "intake-batch"]));
        let stored = await this.write({
          op: "ensure",
          item_id: captureId,
          connection_id: connection,
          request_id: r.request_id,
          request_sha256: requestHash,
          day,
          now: at,
          title: r.metadata.title,
          file_name: r.file?.file_name ?? null,
          batch: makeCaptureBatch(batchId, day, at),
        });
        if (stored.disposition !== null && stored.literature_id === null)
          throw new CaptureError("intake-literature-missing");
        if (stored.result) return { stored, ready: true };
        if (r.page.is_pdf) {
          if (!r.file || !this.intake)
            throw new CaptureError("intake-item-empty");
          const address = intakeSourceUrl(r.page.url);
          if (!address) throw new CaptureError("intake-input-invalid");
          await this.write({
            op: "pending",
            item_id: captureId,
            connection_id: connection,
            work: {
              page: {
                url: address,
                title: null,
                meta: [],
                json_ld: [],
                is_pdf: true,
              },
              // The address's identifiers, and one the page or the user gave
              // (the extension adds a typed DOI as `citation_doi`) where the
              // address has none of that kind: the file's own clues still
              // come first in recognition, so a scan keeps the typed DOI.
              url_identifiers: pdfPageIdentifiers(
                r.page.url,
                r.metadata.identifiers,
              ),
              excluded: r.excluded,
              folder_ids: r.folder_ids,
              source_url: r.file.source_url,
              declared_file: r.file,
              relative_path: null,
              paired_to: null,
              clues: null,
              result: null,
              reason: null,
            },
          });
          stored = await this.write({
            op: "result",
            item_id: captureId,
            connection_id: connection,
            follow_up: initialCaptureFollowUp(
              r.follow_up,
              activityContext().actor,
            ),
            result: {
              item_id: captureId,
              batch_id: stored.batch_id,
              literature_id: null,
              disposition: null,
              matched_by: null,
              library_title: null,
              metadata: { status: "pending", job_id: null, code: null },
              missing_folder_ids: [],
            },
          });
          return { stored, ready: true };
        }
        if (!stored.literature_id) {
          let matchedBy: IntakePageMatchedBy | null = null;
          let existingTitle: string | null = null;
          let hasNewIdentifier = true;
          const obs = buildCaptureObservation(
            r.metadata,
            captureId,
            stored.created_at,
            decoded.pdf_url,
          );
          const replay =
            (await this.database.getObservation(obs.observation_id)) !== null;
          const preview = await this.identity.preview(obs);
          if (preview.disposition === "conflict")
            throw new CaptureError("intake-identity-conflict");
          let targetId: string | undefined;
          let priorIdentifiers: readonly Identifier[] | null = null;
          if (preview.literature_id) {
            matchedBy = "identity";
            const prior = await this.database.currentFacts(
              preview.literature_id,
            );
            existingTitle = prior?.literature.metadata.title ?? null;
            priorIdentifiers = prior?.literature.metadata.identifiers ?? null;
          } else {
            const candidates = await this.duplicates.find(obs, false, {
              assessment: preview,
              prefetched: prefetchedDuplicates,
            });
            if (candidates.length) {
              targetId = candidates[0]!.literature_id;
              matchedBy = "similarity";
              const prior = await this.database.currentFacts(targetId);
              existingTitle =
                candidates[0]!.title ??
                prior?.literature.metadata.title ??
                null;
              priorIdentifiers = prior?.literature.metadata.identifiers ?? null;
              await this.write({
                op: "decision",
                item_id: captureId,
                connection_id: connection,
                candidates,
                decision: null,
                now: at,
              });
            }
          }
          const decision = await this.identity.observe(obs, {
            intake_batch_id: parseIntakeBatchId(stored.batch_id),
            ...(targetId ? { target_literature_id: targetId } : {}),
          });
          if (decision.disposition !== "accepted")
            throw new CaptureError("intake-identity-conflict");
          if (decision.outcome === "created") {
            matchedBy = null;
            existingTitle = null;
          } else {
            matchedBy ??= "identity";
            hasNewIdentifier = hasNewIdentifiers(
              obs.metadata.identifiers,
              priorIdentifiers,
            );
          }
          const facts = await this.database.currentFacts(
            decision.literature_id,
          );
          if (decision.outcome !== "created" && existingTitle === null)
            existingTitle = facts?.literature.metadata.title ?? null;
          const recent =
            decision.outcome !== "created" && !hasNewIdentifier
              ? await this.recentCompletion(decision.literature_id, captureId)
              : null;
          stored = await this.write({
            op: "accepted",
            item_id: captureId,
            connection_id: connection,
            literature_id: decision.literature_id,
            disposition: decision.outcome,
            replay,
            now: at,
            source_url: r.file?.source_url ?? null,
            excluded: r.excluded,
            accepted: {
              matched_by:
                decision.outcome === "created"
                  ? null
                  : (matchedBy ?? "identity"),
              library_title:
                decision.outcome === "created" ? null : existingTitle,
              has_new_identifier: hasNewIdentifier,
              reused_job_id: recent?.job_id ?? null,
              completion_state: recent ? "reused" : "scheduled",
            },
            follow_up: initialCaptureFollowUp(
              r.follow_up,
              activityContext().actor,
            ),
            file: r.file
              ? pendingPdfFile(
                  captureId,
                  decision.literature_id,
                  { ...r.file, file_id: id([captureId, "pdf"]) },
                  facts?.primary_asset?.sha256,
                )
              : null,
          });
        }
        return { stored, ready: false };
      });
      let stored = admitted.stored;
      const recognizeInput = r.metadata.identifiers.length ? null : r.page;
      if (admitted.ready) {
        if (
          !r.page.is_pdf &&
          stored.result?.metadata.status === "pending" &&
          stored.literature_id
        )
          this.scheduleCompletion(stored, recognizeInput);
        if (hasPendingCaptureFollowUp(stored.follow_up))
          this.followUp.schedule(stored);
        return this.present(stored);
      }
      const missing = await this.addFolders(
        r.folder_ids,
        stored.literature_id!,
        stored.batch_id,
      );
      const isExisting =
          stored.disposition !== null && stored.disposition !== "created",
        acc = stored.accepted,
        finalFacts =
          isExisting && (acc?.library_title ?? null) === null
            ? await this.database.currentFacts(stored.literature_id!)
            : null,
        metadata: CaptureCompletion =
          stored.metadata && stored.metadata.status !== "pending"
            ? stored.metadata
            : acc?.completion_state === "reused"
              ? { status: "completed", job_id: acc.reused_job_id, code: null }
              : { status: "pending", job_id: null, code: null };
      stored = await this.write({
        op: "result",
        item_id: captureId,
        connection_id: connection,
        follow_up: initialCaptureFollowUp(r.follow_up, activityContext().actor),
        result: {
          item_id: captureId,
          batch_id: stored.batch_id,
          literature_id: stored.literature_id!,
          disposition: stored.disposition!,
          matched_by: isExisting ? (acc?.matched_by ?? "identity") : null,
          library_title: isExisting
            ? (acc?.library_title ??
              finalFacts?.literature.metadata.title ??
              null)
            : null,
          metadata,
          missing_folder_ids: missing,
        },
      });
      if (stored.result?.metadata.status === "pending")
        this.scheduleCompletion(stored, recognizeInput);
      if (hasPendingCaptureFollowUp(stored.follow_up))
        this.followUp.schedule(stored);
      return this.present(stored);
    });
    this.saves.set(captureId, { hash: requestHash, promise });
    const clear = () => this.saves.delete(captureId);
    void promise.then(clear, clear);
    return promise;
  }
  private present(stored: StoredCapture): Promise<CaptureResult> {
    return presentCaptureResult(this.database, stored, (code) => {
      throw new CaptureError(code);
    });
  }
  private waitForCompletion(itemId: string, signal: AbortSignal) {
    return waitAbortable(this.completing.get(itemId), signal);
  }
  private async resumeCompletion(stored: StoredCapture): Promise<void> {
    if (this.completing.has(stored.item_id) || !stored.literature_id) return;
    const obs = await this.database.getObservation(
      id([stored.item_id, "observation"]),
    );
    this.scheduleCompletion(
      stored,
      obs && obs.metadata.identifiers.length === 0
        ? reconstructTitleOnlyWebPage(obs.metadata)
        : null,
    );
  }
  private scheduleCompletion(
    stored: Pick<StoredCapture, "item_id" | "connection_id" | "literature_id">,
    page: WebPageData | null,
  ) {
    const literatureId = stored.literature_id;
    if (
      page?.is_pdf ||
      this.stop.signal.aborted ||
      !literatureId ||
      this.completing.has(stored.item_id)
    )
      return;
    const { recognizePage } = this.options;
    const pending: Promise<void> = this.tracked(async () => {
      try {
        await new Promise<void>((r) => setImmediate(r));
        if (this.stop.signal.aborted) return;
        const completion: CaptureCompletion = await (
          page !== null && recognizePage
            ? recognizePage(literatureId, page, this.stop.signal)
            : this.complete(literatureId, stored.item_id, this.stop.signal)
        ).catch(
          (): CaptureCompletion => ({
            status: "failed",
            job_id: null,
            code: "metadata-source-failed",
          }),
        );
        if (!this.stop.signal.aborted)
          await this.write({
            op: "completion",
            item_id: stored.item_id,
            connection_id: stored.connection_id,
            completion,
          });
      } finally {
        if (this.completing.get(stored.item_id) === pending)
          this.completing.delete(stored.item_id);
      }
    });
    this.completing.set(stored.item_id, pending);
  }
  private async receivePdf(
    s: StoredImportSession,
    item: StoredIntakeItem,
    chunks: AsyncIterable<Uint8Array>,
    signal: AbortSignal,
  ): Promise<ImportFileStatus> {
    const intake = this.intake!;
    const connection = s.initiated_by.startsWith("device:")
      ? s.initiated_by.slice("device:".length)
      : s.initiated_by;
    const original = await this.database.run<{
      ok: boolean;
      value: StoredCapture;
    }>({
      kind: "capture_read",
      action: { item_id: item.item_id, connection_id: connection },
    });
    if (!original.ok) throw new CaptureError("intake-item-missing");
    await intake.fileItems.receive(
      s,
      item.file_name!,
      null,
      chunks,
      signal,
      item,
    );
    const staged = await intake.fileItems.read<StoredIntakeItem>({
      kind: "one",
      batch_id: s.batch_id,
      item_id: item.item_id,
    });
    if (staged.work?.reason) throw new CaptureError("intake-pdf-invalid");
    const candidate = await intake.fileItems.transfers.recover(
      staged.candidate_transfer_id!,
    );
    if (!candidate) throw new CaptureError("intake-unavailable");
    const declared = item.work?.declared_file,
      badHash = Boolean(
        declared?.sha256 && declared.sha256 !== candidate.sha256,
      ),
      badSize =
        declared?.size_bytes != null &&
        declared.size_bytes !== candidate.size_bytes;
    if (badHash || badSize) {
      await intake.fileItems.cleanup(s.batch_id, item.item_id);
      throw new CaptureError(
        badHash ? "intake-file-hash-mismatch" : "intake-file-size-mismatch",
      );
    }
    const recognized = await intake.fileItems.recognizeItem(staged, signal);
    const pageIds = staged.work?.url_identifiers ?? [],
      metadata: LiteratureMetadata =
        recognized.recognition.state !== "recognized" &&
        !recognized.metadata.identifiers.length &&
        pageIds.length
          ? { ...recognized.metadata, identifiers: [...pageIds] }
          : recognized.metadata,
      prefetchedDuplicates = await this.duplicates.prefetch(metadata, false);
    const { owner, accepted, disposition, file, matchedBy, libraryTitle } =
      await this.writes.run(async () => {
        const owner = await intake.fileItems.read<{
          literature_id: string;
          asset_id: string;
          role: string;
          ambiguous?: number;
        } | null>({ kind: "hash", sha256: candidate.sha256 });
        signal.throwIfAborted();
        const observation = buildCaptureObservation(
          metadata,
          item.item_id,
          original.value.created_at,
        );
        const duplicates = owner
          ? []
          : await this.duplicates.find(observation, false, {
              prefetched: prefetchedDuplicates,
            });
        const bestDuplicate = duplicates[0] ?? null;
        const previewBefore =
          !owner && !bestDuplicate
            ? await this.identity.preview(observation)
            : null;
        const existingId =
          owner?.literature_id ??
          bestDuplicate?.literature_id ??
          (previewBefore?.disposition !== "conflict"
            ? (previewBefore?.literature_id ?? null)
            : null);
        const preExistingTitle =
          bestDuplicate?.title ??
          (existingId
            ? ((await this.database.currentFacts(existingId))?.literature
                .metadata.title ?? null)
            : null);
        if (duplicates.length)
          await this.write({
            op: "decision",
            item_id: item.item_id,
            connection_id: connection,
            candidates: duplicates,
            decision: null,
            now: new Date(this.now()).toISOString(),
          });
        const accepted = owner?.ambiguous
          ? {
              disposition: "rejected" as const,
              reason: "file-identity-conflict",
            }
          : await this.identity.observe(observation, {
              signal,
              intake_batch_id: parseIntakeBatchId(s.batch_id),
              ...(owner
                ? { target_literature_id: owner.literature_id }
                : bestDuplicate
                  ? { target_literature_id: bestDuplicate.literature_id }
                  : {}),
            });
        if (accepted.disposition !== "accepted") {
          await this.write({
            op: "file-rejected",
            item_id: item.item_id,
            connection_id: connection,
            reason: owner ? "file-identity-conflict" : accepted.reason,
            result: {
              item_id: item.item_id,
              batch_id: s.batch_id,
              literature_id: null,
              disposition: null,
              matched_by: null,
              library_title: null,
              metadata: {
                status: "failed",
                job_id: null,
                code: owner
                  ? "file-identity-conflict"
                  : "intake-identity-conflict",
              },
              missing_folder_ids: [],
            },
          });
          await intake.fileItems.cleanup(s.batch_id, item.item_id);
          throw new CaptureError("intake-identity-conflict");
        }
        if (recognized.observation)
          await this.identity.observe(recognized.observation, {
            signal,
            target_literature_id: accepted.literature_id,
          });
        if (
          accepted.outcome === "created" &&
          recognized.recognition.state !== "recognized"
        )
          await intake.fileItems.write({
            kind: "needs",
            literature_id: accepted.literature_id,
            needed: true,
            batch_id: s.batch_id,
            now: new Date(this.now()).toISOString(),
          });
        const facts = await this.database.currentFacts(accepted.literature_id),
          disposition =
            owner && accepted.outcome !== "restored"
              ? ("matched" as const)
              : accepted.outcome,
          matchedBy: IntakePageMatchedBy | null =
            disposition === "created"
              ? null
              : bestDuplicate
                ? "similarity"
                : "identity",
          libraryTitle =
            disposition === "created"
              ? null
              : (preExistingTitle ?? facts?.literature.metadata.title ?? null),
          file = pendingPdfFile(
            item.item_id,
            accepted.literature_id,
            {
              file_id: item.item_id,
              file_name: item.file_name!,
              size_bytes: candidate.size_bytes,
              sha256: candidate.sha256,
            },
            facts?.primary_asset?.sha256,
          );
        await this.write({
          op: "accepted",
          item_id: item.item_id,
          connection_id: connection,
          literature_id: accepted.literature_id,
          disposition,
          replay: false,
          file,
          source_url: item.work?.source_url ?? null,
          excluded: item.work?.excluded ?? [],
          now: new Date(this.now()).toISOString(),
        });
        return { owner, accepted, disposition, file, matchedBy, libraryTitle };
      }, signal);
    const missing = await this.addFolders(
      item.work?.folder_ids ?? [],
      accepted.literature_id,
      item.batch_id,
    );
    const result = owner
      ? await intake.settleRetainedHash(
          s.batch_id,
          file.file_id,
          candidate.sha256,
        )
      : await intake.fileItems.transfers.withCandidate(candidate, (input) =>
          intake.upload(s.batch_id, file.file_id, input.chunks(), signal),
        );
    const saved = await this.write({
      op: "result",
      item_id: item.item_id,
      connection_id: connection,
      result: {
        item_id: item.item_id,
        batch_id: s.batch_id,
        literature_id: accepted.literature_id,
        disposition,
        matched_by: matchedBy,
        library_title: libraryTitle,
        metadata: {
          status: recognized.observation ? "completed" : "partial",
          job_id: null,
          code: recognized.observation ? null : "intake-needs-metadata",
        },
        missing_folder_ids: missing,
      },
    });
    await intake.fileItems.cleanup(s.batch_id, item.item_id);
    this.followUp.notifyFileSettled(item.item_id);
    if (hasPendingCaptureFollowUp(saved.follow_up))
      this.followUp.schedule(saved);
    return result;
  }
  async close() {
    this.stop.abort();
    await Promise.allSettled([...this.pending, this.followUp.close()]);
  }
}
