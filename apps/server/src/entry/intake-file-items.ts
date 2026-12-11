import { randomUUID } from "node:crypto";
import {
  EMPTY_METADATA,
  IMPORT_LIMITS,
  type ImportAdapterResult,
  type ImportFile,
  type IntakeBatchItem,
  type IntakeRecognitionCurrent,
  type IntakeRecognitionProgress,
  type IntakeRecognitionStep,
  type Identifier,
} from "@sciretriever/contracts";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import type { FileStore } from "../storage/files/store.js";
import type { CatalogWriteAdmission } from "../storage/write-admission.js";
import type { ArtifactRecovery } from "../storage/files/recovery.js";
import type { BrowserDownloadResources } from "../browser/resources.js";
import { BrowserTransferCollector } from "../browser/transfer.js";
import {
  acceptPdfFile,
  PdfAcceptanceError,
} from "../acquisition/pdf-acceptance.js";
import { CandidateAbandonmentService } from "../acquisition/candidate-abandonment.js";
import { FileClueReader } from "../literature/file-clues.js";
import {
  clueArxiv,
  clueDois,
  isPlaceholderTitle,
} from "../literature/import-clues.js";
import {
  fileRecognitionClues,
  IntakeRecognitionService,
  type RecognitionLibrary,
} from "../literature/intake-recognition.js";
import type {
  IntakeItemRead,
  IntakeItemWrite,
  StoredIntakeItem,
} from "../storage/sqlite/intake-items.js";
import type { StoredImportSession } from "../storage/sqlite/import-engine.js";
import {
  ImportSessionError,
  uploadChunks,
  intakeResourceFailure,
} from "./import-files.js";
import { createLogger } from "../logging/index.js";
import { lookupView } from "./intake-lookup-items.js";

export function publicIntakeItem(item: StoredIntakeItem): IntakeBatchItem {
  const {
    batch_id,
    candidate_transfer_id,
    literature_id,
    work,
    retain_until,
    needs_decision,
    decision,
    decided_by,
    decided_at,
    ...value
  } = item;
  void batch_id;
  void candidate_transfer_id;
  void literature_id;
  void work;
  void retain_until;
  void needs_decision;
  void decision;
  void decided_by;
  void decided_at;
  const lookup = lookupView(item);
  const source = work?.reference_source
    ? { source: work.reference_source }
    : {};
  const refused =
    item.origin === "file" && item.disposition === "rejected" && work?.reason
      ? { reason: work.reason }
      : {};
  return lookup
    ? { ...value, ...refused, ...source, lookup }
    : { ...value, ...refused, ...source };
}
function suffix(a: string, b: string) {
  const left = a.replace(/\\/gu, "/").toLowerCase().split("/"),
    right = b.toLowerCase().split("/");
  let count = 0;
  while (
    count < Math.min(left.length, right.length) &&
    left[left.length - count - 1] === right[right.length - count - 1]
  )
    count++;
  return count;
}
/**
 * A reference named by the source's own ID rather than a path (one segment,
 * not the file name, no scheme such as `local-file:`) compares as
 * `<ID>/<file name>`, and only a match that reaches the ID counts as a path
 * match (literature materials 6.4.3, step 1). Path references are unchanged.
 */
function referencePath(reference: ImportFile): { path: string; least: number } {
  const id = reference.external_id;
  return /[/\\:]/u.test(id) ||
    id.toLowerCase() === reference.file_name.toLowerCase()
    ? { path: id, least: 1 }
    : { path: `${id}/${reference.file_name}`, least: 2 };
}
export function pairIntakeFile(
  reference: ImportFile,
  items: readonly StoredIntakeItem[],
  sizes: ReadonlyMap<string, number>,
) {
  const { path, least } = referencePath(reference);
  const paths = items
    .filter((i) => i.work?.relative_path)
    .map((i) => ({
      item: i,
      count: suffix(path, i.work!.relative_path!),
    }));
  const best = Math.max(0, ...paths.map((p) => p.count));
  const found = paths.filter((p) => p.count === best && best >= least);
  if (found.length === 1) return found[0]!.item;
  const names = items.filter(
    (i) => i.file_name?.toLowerCase() === reference.file_name.toLowerCase(),
  );
  return names.length === 1 &&
    (reference.size_bytes === null ||
      reference.size_bytes === undefined ||
      sizes.get(names[0]!.item_id) === reference.size_bytes)
    ? names[0]!
    : null;
}
async function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    signal.throwIfAborted();
  }
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      }),
    ]);
  } catch (error) {
    if (signal.aborted) {
      void work.catch(() => undefined);
      signal.throwIfAborted();
    }
    throw error;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Maximum number of intake items recognized concurrently in one batch (spec 6.4.6). */
export const INTAKE_RECOGNITION_MAX_CONCURRENCY = 4;

/**
 * Run `worker` over `items` with at most `limit` concurrent executions.
 * Stops starting new items once `stop.signal` aborts; if a worker throws a
 * batch-fatal error while not aborted, aborts sibling workers, waits for all
 * in-flight workers to settle, and rethrows the first fatal error.
 */
export async function runBoundedRecognition<T>(
  items: readonly T[],
  limit: number,
  stop: AbortController,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (!items.length || stop.signal.aborted) return;
  let next = 0;
  let fatal: unknown;
  let failed = false;
  const run = async () => {
    for (;;) {
      if (stop.signal.aborted) return;
      const index = next++;
      if (index >= items.length) return;
      try {
        await worker(items[index]!, index);
      } catch (error) {
        if (!stop.signal.aborted) {
          if (!failed) {
            failed = true;
            fatal = error;
          }
          stop.abort(error);
        }
        return;
      }
    }
  };
  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: count }, () => run()));
  if (failed) throw fatal;
}

export class IntakeFileItems {
  private readonly logger = createLogger("intake-file-items");
  readonly transfers: BrowserTransferCollector;
  private readonly abandonment: CandidateAbandonmentService;
  private readonly recognizing = new Map<
    string,
    {
      stop: AbortController;
      promise: Promise<void>;
      onDone?: () => void;
      onFinish?: () => Promise<void> | void;
      active: Map<
        string,
        {
          readonly order: number;
          readonly file_name: string;
          step: IntakeRecognitionStep;
        }
      >;
    }
  >();
  /**
   * The library paper an identifier names, by the same assessment as a
   * `lookup` line (6.4.6 step 2, 6.4.12); set by the import session owner.
   */
  library?: (
    s: StoredImportSession,
    identifier: Identifier,
    title: string,
  ) => ReturnType<RecognitionLibrary>;
  constructor(
    private readonly database: SqliteWorker,
    files: FileStore,
    private readonly writes: CatalogWriteAdmission,
    recovery: ArtifactRecovery,
    resources: BrowserDownloadResources,
    readonly recognition: IntakeRecognitionService,
    private readonly clues = new FileClueReader(),
    private readonly now = Date.now,
  ) {
    this.transfers = new BrowserTransferCollector(files, database, resources);
    this.abandonment = new CandidateAbandonmentService(
      database,
      this.transfers,
      recovery,
      writes,
    );
  }
  async read<T>(query: IntakeItemRead): Promise<T> {
    const r = await this.database.run<{ ok: boolean; value: T; code?: string }>(
      { kind: "import_read", action: { op: "items-read", query } },
    );
    if (!r.ok) throw new ImportSessionError(r.code ?? "intake-unavailable");
    return r.value;
  }
  async write<T = unknown>(action: IntakeItemWrite): Promise<T> {
    const r = await this.database.run<{ ok: boolean; value: T; code?: string }>(
      { kind: "import_write", action: { op: "items-write", action } },
    );
    if (!r.ok) throw new ImportSessionError(r.code ?? "intake-unavailable");
    return r.value;
  }
  async receive(
    s: StoredImportSession,
    fileName: string,
    relativePath: string | null,
    chunks: AsyncIterable<Uint8Array>,
    signal: AbortSignal,
    pageItem?: StoredIntakeItem,
  ) {
    if (!pageItem && s.record_count >= IMPORT_LIMITS.records)
      throw new ImportSessionError("intake-batch-limit");
    if (
      (pageItem
        ? s.state !== "running"
        : !["collecting", "awaiting-confirmation"].includes(s.state) ||
          s.recognition_started) ||
      s.metadata_only
    )
      throw new ImportSessionError("intake-batch-state");
    const itemId = pageItem?.item_id ?? randomUUID(),
      transferId = `intake-${randomUUID()}`,
      now = new Date(this.now()).toISOString();
    let retained = false,
      completed = false;
    try {
      await this.transfers.begin(
        transferId,
        Number.MAX_SAFE_INTEGER,
        {
          session_id: s.batch_id,
          article_id: itemId,
          page_id: itemId,
          document_generation: 0,
          source_url: "https://sciretriever.local/intake",
          captured_at: now,
        },
        "import",
        null,
        signal,
      );
      for await (const chunk of uploadChunks(chunks, signal))
        if (chunk.length) await this.transfers.append(transferId, chunk);
      let reason: string | null = null;
      try {
        await this.transfers.withStaged(transferId, (file) =>
          acceptPdfFile(file, 10000, signal),
        );
      } catch (error) {
        if (!(error instanceof PdfAcceptanceError) || error.cause) throw error;
        reason = error.reason;
      }
      signal.throwIfAborted();
      if (!reason) {
        await this.transfers.complete(transferId);
        completed = true;
      }
      const item = pageItem
        ? await this.writes.run(() => {
            signal.throwIfAborted();
            return this.write<StoredIntakeItem>({
              kind: "attach",
              batch_id: s.batch_id,
              item_id: itemId,
              transfer_id: reason ? null : transferId,
              work: { ...pageItem.work!, reason },
            });
          })
        : await this.writes.run(() => {
            signal.throwIfAborted();
            return this.write<StoredIntakeItem>({
              kind: "put",
              now,
              item: {
                item_id: itemId,
                batch_id: s.batch_id,
                origin: "file",
                sequence: null,
                record_index: null,
                external_id: itemId,
                title: (() => {
                  const baseTitle = fileName.replace(/\.[^.]+$/u, "");
                  return isPlaceholderTitle(baseTitle) ? null : baseTitle;
                })(),
                file_name: fileName,
                candidate_transfer_id: reason ? null : transferId,
                recognition: null,
                possible_duplicates: [],
                unpaired: s.format !== "file",
                needs_decision: false,
                decision: null,
                disposition: reason ? "rejected" : null,
                literature_id: null,
                decided_by: null,
                decided_at: null,
                work: {
                  relative_path: relativePath,
                  paired_to: null,
                  clues: null,
                  result: null,
                  reason,
                  source_url: null,
                },
              },
            });
          });
      retained = true;
      if (signal.aborted) {
        await this.cleanup(s.batch_id, itemId);
        signal.throwIfAborted();
      }
      return publicIntakeItem(item);
    } catch (error) {
      throw intakeResourceFailure(error);
    } finally {
      if (!completed) await this.transfers.discard(transferId);
      else if (!retained) {
        const c = await this.transfers.recover(transferId);
        if (c)
          await this.abandonment.abandon({
            article_id: itemId,
            transfer_id: transferId,
            sha256: c.sha256,
          });
      }
    }
  }
  async prepare(
    s: StoredImportSession,
    decoded: Map<number, ImportAdapterResult>,
  ) {
    let items = (
      await this.read<StoredIntakeItem[]>({ kind: "all", batch_id: s.batch_id })
    ).filter((i) => i.origin === "file");
    const sizes = new Map<string, number>();
    for (const item of items)
      if (item.candidate_transfer_id) {
        const c = await this.transfers.recover(item.candidate_transfer_id);
        if (c) sizes.set(item.item_id, c.size_bytes);
      }
    const paired = new Map<string, StoredIntakeItem>(),
      assignments = new Map<string, string>(),
      // A file-only record (a source's standalone PDF) gives its delivered
      // file the record's place: the file stays a file-only item, included.
      released = new Map<string, string>();
    if (!s.metadata_only)
      for (const data of decoded.values())
        for (const value of data.items)
          if (value.record) {
            const ref = value.record.files.find(
              (f) => f.preferred && f.media_type === "application/pdf",
            );
            if (!ref) continue;
            const item = pairIntakeFile(
              ref,
              items.filter(
                (i) => !i.work?.reason && !assignments.has(i.item_id),
              ),
              sizes,
            );
            if (item) {
              assignments.set(item.item_id, value.record.external_id);
              if (value.record.file_only)
                released.set(value.record.external_id, item.item_id);
              else paired.set(value.record.external_id, item);
            }
          }
    const releasedItems = new Set(released.values());
    for (const item of items)
      if (item.work) {
        const own = releasedItems.has(item.item_id),
          paired_to = own ? null : (assignments.get(item.item_id) ?? null),
          unpaired = !own && !paired_to && s.format !== "file";
        if (item.work.paired_to !== paired_to || item.unpaired !== unpaired)
          await this.writes.run(() =>
            this.write({
              kind: "update",
              batch_id: s.batch_id,
              item_id: item.item_id,
              work: { ...item.work!, paired_to },
              unpaired,
              needs_decision: false,
              now: new Date(this.now()).toISOString(),
            }),
          );
      }
    items = (
      await this.read<StoredIntakeItem[]>({ kind: "all", batch_id: s.batch_id })
    ).filter((i) => i.origin === "file");
    const standalone = items.filter((i) => !i.work?.paired_to);
    if (standalone.length)
      decoded.set(IMPORT_LIMITS.parts, {
        groups: [],
        excluded: [],
        items: standalone.map((item, record_index) => {
          const reason =
            item.work?.reason ??
            (item.unpaired && !item.work?.included ? "unpaired-file" : null);
          const metadata = item.work?.result?.metadata ?? {
            ...EMPTY_METADATA,
            title:
              item.title && !isPlaceholderTitle(item.title)
                ? item.title
                : "document",
          };
          return {
            record_index,
            external_id: item.item_id,
            reason,
            record: reason
              ? null
              : {
                  external_id: item.item_id,
                  metadata,
                  source_type: null,
                  groups: [],
                  user_tags: [],
                  annotations: [],
                  files: [
                    {
                      external_id: item.item_id,
                      file_name: item.file_name!,
                      media_type: "application/pdf",
                      preferred: true,
                      size_bytes: sizes.get(item.item_id) ?? null,
                      sha256: null,
                    },
                  ],
                },
          };
        }),
      });
    return { items, paired, standalone, released };
  }
  private currentOf(batchId: string): IntakeRecognitionCurrent | null {
    const running = this.recognizing.get(batchId);
    if (!running || !running.active.size) return null;
    let earliest:
      | {
          readonly order: number;
          readonly file_name: string;
          readonly step: IntakeRecognitionStep;
        }
      | undefined;
    for (const entry of running.active.values())
      if (!earliest || entry.order < earliest.order) earliest = entry;
    return earliest
      ? { file_name: earliest.file_name, step: earliest.step }
      : null;
  }
  progress(
    batchId: string,
    items: readonly StoredIntakeItem[],
  ): IntakeRecognitionProgress {
    const eligible = items.filter(
      (i) =>
        !i.work?.reason &&
        !i.work?.paired_to &&
        (!i.unpaired || i.work?.included === true),
    );
    const running = this.recognizing.has(batchId);
    return {
      state: running
        ? ("running" as const)
        : eligible.some((i) => i.recognition?.state === "cancelled")
          ? ("cancelled" as const)
          : eligible.every((i) => i.work?.result)
            ? ("done" as const)
            : ("idle" as const),
      recognized: eligible.filter((i) => i.work?.result).length,
      total: eligible.length,
      current: running ? this.currentOf(batchId) : null,
      // Nothing to ask: every file ends unrecognized for this reason.
      ...(eligible.length && !this.recognition.sourcesConfigured()
        ? { reason: "no-metadata-source" as const }
        : {}),
    };
  }
  start(
    s: StoredImportSession,
    items: readonly StoredIntakeItem[],
    onDone?: () => void,
    onFinish?: () => Promise<void> | void,
  ): boolean {
    const running = this.recognizing.get(s.batch_id);
    if (running) {
      if (onDone && !running.onDone) running.onDone = onDone;
      if (onFinish && !running.onFinish) running.onFinish = onFinish;
      return true;
    }
    const pending = items.filter(
      (i) =>
        i.work &&
        !i.work.reason &&
        !i.work.paired_to &&
        (!i.unpaired || i.work?.included === true) &&
        (!i.work.result || i.recognition?.state === "cancelled"),
    );
    if (!pending.length) return false;
    const stop = new AbortController();
    const active = new Map<
      string,
      {
        readonly order: number;
        readonly file_name: string;
        step: IntakeRecognitionStep;
      }
    >();
    const initialCount = Math.min(
      INTAKE_RECOGNITION_MAX_CONCURRENCY,
      pending.length,
    );
    for (let index = 0; index < initialCount; index++) {
      const item = pending[index]!;
      if (item.file_name)
        active.set(item.item_id, {
          order: index,
          file_name: item.file_name,
          step: 1,
        });
    }
    let completed = false;
    const promise = new Promise<void>((resolve) => setImmediate(resolve))
      .then(async () => {
        await runBoundedRecognition(
          pending,
          INTAKE_RECOGNITION_MAX_CONCURRENCY,
          stop,
          async (item, index) => {
            if (stop.signal.aborted) return;
            if (item.file_name && !active.has(item.item_id))
              active.set(item.item_id, {
                order: index,
                file_name: item.file_name,
                step: 1,
              });
            try {
              const candidate = item.candidate_transfer_id
                ? await this.transfers.recover(item.candidate_transfer_id)
                : null;
              if (!candidate)
                throw new ImportSessionError("intake-file-missing");
              if (stop.signal.aborted) return;
              const clues =
                item.work?.clues ??
                (await raceAbort(
                  this.transfers.withCandidate(candidate, (file) =>
                    this.clues.read(file, item.file_name!, stop.signal),
                  ),
                  stop.signal,
                ));
              const input = fileRecognitionClues(clues);
              let result;
              try {
                result = await raceAbort(
                  this.recognition.recognize(
                    input,
                    stop.signal,
                    false,
                    this.library
                      ? (id) => this.library!(s, id, input.fallback)
                      : undefined,
                    (step) => {
                      const entry = active.get(item.item_id);
                      if (entry) entry.step = step;
                    },
                  ),
                  stop.signal,
                );
              } catch (error) {
                if (stop.signal.aborted) return;
                result = this.recognition.fallback(input);
                void error;
              }
              if (stop.signal.aborted) return;
              await this.writes.run(async () => {
                if (stop.signal.aborted) return;
                await this.write({
                  kind: "update",
                  batch_id: s.batch_id,
                  item_id: item.item_id,
                  work: { ...item.work!, clues, result },
                  needs_decision: false,
                  now: new Date(this.now()).toISOString(),
                });
              });
            } finally {
              active.delete(item.item_id);
            }
          },
        );
        if (!stop.signal.aborted) completed = true;
      })
      .finally(async () => {
        const entry = this.recognizing.get(s.batch_id);
        this.recognizing.delete(s.batch_id);
        try {
          await entry?.onFinish?.();
        } catch {
          // Best-effort status cleanup on shutdown; liveness check handles stale PIDs.
        }
        if (completed) entry?.onDone?.();
      });
    this.recognizing.set(s.batch_id, {
      stop,
      promise,
      active,
      ...(onDone ? { onDone } : {}),
      ...(onFinish ? { onFinish } : {}),
    });
    void promise.catch(() =>
      this.logger.warn(
        "Recognition work interrupted; a later preview may retry",
      ),
    );
    return true;
  }
  abort(batchId: string): void {
    this.recognizing.get(batchId)?.stop.abort();
  }
  async stopRecognition(batchId: string): Promise<void> {
    const current = this.recognizing.get(batchId);
    current?.stop.abort();
    if (current) await current.promise.catch(() => undefined);
  }
  async markCancelledLocked(s: StoredImportSession): Promise<void> {
    if (!["collecting", "awaiting-confirmation", "running"].includes(s.state))
      return;
    const items = await this.read<StoredIntakeItem[]>({
      kind: "all",
      batch_id: s.batch_id,
    });
    const now = new Date(this.now()).toISOString();
    for (const i of items)
      if (
        i.origin === "file" &&
        i.work &&
        !i.work.result &&
        !i.work.reason &&
        !i.work.paired_to
      ) {
        const fallbackName = [
          i.title,
          i.file_name ? i.file_name.replace(/\.[^.]+$/u, "") : null,
        ].find((v): v is string => !!v && !isPlaceholderTitle(v));
        const input = {
          identifiers: [],
          titles: [],
          text: "",
          corroboration: "",
          fallback: fallbackName ?? "",
        };
        await this.write({
          kind: "update",
          batch_id: s.batch_id,
          item_id: i.item_id,
          work: {
            ...i.work!,
            result: this.recognition.fallback(input, "cancelled"),
          },
          now,
        });
      }
  }
  async cancel(s: StoredImportSession) {
    await this.stopRecognition(s.batch_id);
    if (!["collecting", "awaiting-confirmation", "running"].includes(s.state))
      return;
    await this.writes.run(() => this.markCancelledLocked(s));
  }
  async cleanup(batchId: string, itemId?: string, preservePending = false) {
    const items = await this.read<StoredIntakeItem[]>({
      kind: "all",
      batch_id: batchId,
    });
    const pendingFiles = new Set(
      preservePending
        ? await this.read<string[]>({
            kind: "pending-resolution-files",
            batch_id: batchId,
            now: new Date(this.now()).toISOString(),
          })
        : [],
    );
    const kept = new Set(
      items
        .filter(
          (i) =>
            preservePending &&
            (i.disposition === "pending-decision" ||
              pendingFiles.has(i.item_id)) &&
            !!i.work?.record &&
            !!i.retain_until &&
            i.retain_until > new Date(this.now()).toISOString(),
        )
        .flatMap((i) => [
          i.item_id,
          ...(i.work?.retained_item_id ? [i.work.retained_item_id] : []),
        ]),
    );
    await this.writes.run(async () => {
      for (const item of items) {
        if (itemId && item.item_id !== itemId) continue;
        if (kept.has(item.item_id)) continue;
        const transferId =
          item.candidate_transfer_id ?? item.work?.retiring_transfer_id;
        if (!transferId) continue;
        const candidate = await this.transfers.recover(transferId);
        await this.write({
          kind: "detach",
          batch_id: batchId,
          item_id: item.item_id,
        });
        if (candidate)
          await this.abandonment.abandon({
            article_id: item.item_id,
            transfer_id: candidate.transfer_id,
            sha256: candidate.sha256,
          });
        await this.write({
          kind: "retired",
          batch_id: batchId,
          item_id: item.item_id,
        });
      }
      // A process can stop after a transfer commits but before its item is linked.
      // The immutable capture scope also owns these unpublished orphan candidates.
      const orphans = await this.read<
        import("@sciretriever/contracts").DurableCandidate[]
      >({
        kind: "batch-candidates",
        batch_id: batchId,
        ...(itemId ? { item_id: itemId } : {}),
      });
      for (const candidate of orphans)
        if (candidate.capture && !kept.has(candidate.capture.article_id))
          await this.abandonment.abandon({
            article_id: candidate.capture.article_id,
            transfer_id: candidate.transfer_id,
            sha256: candidate.sha256,
          });
    });
  }
  async recognizeItem(item: StoredIntakeItem, signal: AbortSignal) {
    if (!item.candidate_transfer_id)
      throw new ImportSessionError("intake-file-missing");
    const candidate = await this.transfers.recover(item.candidate_transfer_id);
    if (!candidate) throw new ImportSessionError("intake-file-missing");
    const clues = await this.transfers.withCandidate(candidate, (file) =>
      this.clues.read(file, item.file_name!, signal),
    );
    const input = fileRecognitionClues(clues);
    return this.recognition.recognize(
      {
        ...input,
        identifiers: input.identifiers.length
          ? input.identifiers
          : item.work?.url_identifiers?.length
            ? item.work.url_identifiers
            : item.work?.page
              ? [
                  ...clueDois(item.work.page.url),
                  ...clueArxiv(item.work.page.url),
                ]
              : [],
      },
      signal,
    );
  }
  async close() {
    for (const r of this.recognizing.values()) r.stop.abort();
    await Promise.allSettled(
      [...this.recognizing.values()].map((r) => r.promise),
    );
  }
}
