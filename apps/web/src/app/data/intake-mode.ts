import type { ApiClient } from "./api.js";

/**
 * Dropped PDFs enter the library once recognized (technical 03 6.4.2 “三种确认
 * 方式”, “入库的目标文件夹”; product interface 2.4.2): the batch is created
 * with `confirmation: "after-recognition"` and its target folders, the
 * service confirms it and fills the folders, and “进行中” reads the batches
 * that wait for a person by state.
 *
 * This is the one place that decides which path the page takes. `false`
 * keeps the earlier one: the page asks for 确认入库 and adds the papers to
 * the folder itself, and the waiting batches come from the newest page of
 * the batch list.
 */
export const AFTER_RECOGNITION = true;

/**
 * The third confirmation, until the shared contract carries it (backend
 * task 20). The contract's parser takes only “batch” and “per-item”, so a
 * batch confirmed after recognition is read as “batch” and remembered here.
 */
export type BatchConfirmation =
  | "batch"
  | "per-item"
  | "after-recognition"
  | null;
const afterRecognition = new Set<string>();
/**
 * Recognition of a batch's file-only items before confirmation (06 2.1.6
 * `recognition`, values as the preview's, technical 03 6.4.6): `idle` when
 * no preview was ever asked for; absent once confirmed or without files.
 */
export interface BatchRecognition {
  readonly state: "idle" | "running" | "done" | "cancelled";
  readonly recognized: number;
  readonly total: number;
}
/** What the batch carries that the contract's parser does not know yet. */
export interface BatchExtras {
  /** File-only items sent (06 2.1.6 `file_items`). */
  readonly file_items: number;
  readonly recognition: BatchRecognition | null;
  /** The folders its papers go into (technical 03 “入库的目标文件夹”). */
  readonly folder_ids: readonly string[];
}
const extras = new Map<string, BatchExtras>();
const count = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
function readRecognition(value: unknown): BatchRecognition | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  const state = ["idle", "running", "done", "cancelled"].includes(
    String(r.state),
  )
    ? (r.state as BatchRecognition["state"])
    : "idle";
  return { state, recognized: count(r.recognized), total: count(r.total) };
}
function readExtras(batch: Record<string, unknown>): BatchExtras | null {
  if (
    batch.file_items === undefined &&
    batch.recognition === undefined &&
    batch.folder_ids === undefined
  )
    return null;
  return {
    file_items: count(batch.file_items),
    recognition: readRecognition(batch.recognition),
    folder_ids: Array.isArray(batch.folder_ids)
      ? batch.folder_ids.filter((id): id is string => typeof id === "string")
      : [],
  };
}
/** The fields above for a batch read before, when the service sent them. */
export const extrasOf = (batchId: string) => extras.get(batchId) ?? null;
/** A batch value made readable by the contract's parser, its kind kept. */
export function acceptBatch<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  const batch = { ...(value as Record<string, unknown>) };
  const more = readExtras(batch);
  if (typeof batch.batch_id === "string") {
    if (more) extras.set(batch.batch_id, more);
    if (batch.confirmation === "after-recognition")
      afterRecognition.add(batch.batch_id);
  }
  // Fields the contract does not know yet go.
  delete batch.folder_ids;
  delete batch.file_items;
  delete batch.recognition;
  if (batch.confirmation === "after-recognition") batch.confirmation = "batch";
  return batch as T;
}
/** A page of batches, each made readable. */
export function acceptBatchPage<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  const page = value as Record<string, unknown>;
  return Array.isArray(page.items)
    ? ({ ...page, items: page.items.map(acceptBatch) } as T)
    : value;
}
/** How a batch is confirmed, the third way included. */
export const confirmationOf = (batch: {
  readonly batch_id: string;
  readonly confirmation: string | null;
}): BatchConfirmation =>
  afterRecognition.has(batch.batch_id)
    ? "after-recognition"
    : (batch.confirmation as BatchConfirmation);
/** Marks a batch this page created to be confirmed after recognition. */
export const rememberAfterRecognition = (batchId: string) =>
  void afterRecognition.add(batchId);

/** What the batch list carries that “进行中” needs. */
export interface WaitingBatch extends BatchExtras {
  readonly batch_id: string;
  readonly label: string;
  readonly default_label: string;
  readonly state: string;
  readonly result: string | null;
  readonly confirmation: BatchConfirmation;
  readonly created_at: string;
  readonly confirmed_at: string | null;
  readonly finished_at: string | null;
  readonly request: { readonly format?: string };
  readonly counts: {
    readonly pending_decision: number;
    readonly created: number;
    readonly matched: number;
    readonly enriched: number;
    readonly restored: number;
  };
}
const text = (v: unknown) => (typeof v === "string" ? v : "");
const nullable = (v: unknown) => (typeof v === "string" ? v : null);
const number = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v : 0;
function readWaiting(value: unknown): WaitingBatch | null {
  if (!value || typeof value !== "object") return null;
  const b = value as Record<string, unknown>;
  if (typeof b.batch_id !== "string") return null;
  if (b.confirmation === "after-recognition") afterRecognition.add(b.batch_id);
  const more = readExtras(b);
  if (more) extras.set(b.batch_id, more);
  const counts = (b.counts ?? {}) as Record<string, unknown>;
  const request = (b.request ?? {}) as Record<string, unknown>;
  return {
    file_items: more?.file_items ?? 0,
    recognition: more?.recognition ?? null,
    folder_ids: more?.folder_ids ?? [],
    batch_id: b.batch_id,
    label: text(b.label),
    default_label: text(b.default_label),
    state: text(b.state),
    result: nullable(b.result),
    confirmation: nullable(b.confirmation) as BatchConfirmation,
    created_at: text(b.created_at),
    confirmed_at: nullable(b.confirmed_at),
    finished_at: nullable(b.finished_at),
    request:
      typeof request.format === "string" ? { format: request.format } : {},
    counts: {
      pending_decision: number(counts.pending_decision),
      created: number(counts.created),
      matched: number(counts.matched),
      enriched: number(counts.enriched),
      restored: number(counts.restored),
    },
  };
}
/** States of a batch that waits for a person or is still being formed. */
export const WAITING_STATES = ["collecting", "awaiting-confirmation"] as const;
/**
 * The batches waiting for a person, whatever their number (product
 * interface 2.4.2: `states` and `needs_decision`). Without the filter, the
 * newest page of the list stands in.
 */
export async function readWaitingBatches(
  api: ApiClient,
  signal?: AbortSignal,
): Promise<WaitingBatch[]> {
  const rows: unknown[] = [];
  if (AFTER_RECOGNITION) {
    let cursor: string | null = null;
    // A few pages at most: each is a batch someone has to look at.
    for (let page = 0; page < 5; page++) {
      const value: Record<string, unknown> = await api.call(
        "/api/v1/intake/batches/list",
        {
          cursor,
          limit: 100,
          states: [...WAITING_STATES],
          needs_decision: true,
        },
        signal,
      );
      rows.push(...(Array.isArray(value.items) ? value.items : []));
      cursor = typeof value.next_cursor === "string" ? value.next_cursor : null;
      if (!cursor) break;
    }
  } else {
    const value = await api.query(
      "intake-batches",
      { operation: "list-summary", request: { limit: 50, cursor: null } },
      signal,
    );
    const page = value.result as { items?: unknown[] } | undefined;
    rows.push(...(page?.items ?? []));
  }
  return rows.flatMap((row) => {
    const batch = readWaiting(row);
    if (!batch) return [];
    const waiting =
      (WAITING_STATES as readonly string[]).includes(batch.state) ||
      batch.counts.pending_decision > 0;
    return waiting ? [batch] : [];
  });
}

/** How many files a batch holds before it is confirmed (06 2.1.6 `file_items`). */
export const filesOf = (batchId: string) => extrasOf(batchId)?.file_items ?? 0;
