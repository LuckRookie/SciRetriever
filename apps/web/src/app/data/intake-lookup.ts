import {
  IMPORT_LIMITS,
  type IntakeBatch,
  type IntakeBatchItem,
  type IntakeLookupItem,
} from "@sciretriever/contracts";
import type { ApiClient } from "./api.js";
import { intakeRoute, readBatch, readItem, readResult } from "./imports.js";

/** At most this many non-empty lines go in one batch (literature materials 6.4.12). */
export const LOOKUP_LINE_LIMIT = IMPORT_LIMITS.lookup_lines;

/** Lines the service counts: blank ones (after trimming) are left out. */
const lookupLineCount = (text: string) =>
  text.split(/\r\n|\r|\n/u).filter((line) => line.trim()).length;

/**
 * A lookup whose data or preview step failed, and what that left in the
 * library: `unchanged` only when the batch is read back cancelled with
 * nothing taken in; `unconfirmed` when it could not be read back.
 */
export class LookupFailure extends Error {
  constructor(
    readonly error: unknown,
    readonly batchId: string,
    readonly library: "unchanged" | "unconfirmed",
  ) {
    super(error instanceof Error ? error.message : String(error));
  }
}

/**
 * “指定文献” (page specs “添加文献”): the pasted text becomes one batch, sent
 * whole as its one data part; the one preview then starts recognition, and
 * the service takes the batch in by itself once it is done (ADR 0079).
 *
 * The batch's id is what opens its page. When the data or preview step
 * fails, the batch is cancelled and read back: still going, or ended having
 * taken papers in (recognition can finish within the preview, a cancel can
 * fail with the network), its page is opened as on success, since it says
 * what happened; cancelled with nothing taken in, or unreadable, the step's
 * error is thrown as a `LookupFailure` saying which.
 *
 * `folderIds` go with the batch: the service puts the papers it takes in,
 * new ones and those already in the library, into these folders (technical
 * 03 6.4.12 “文件夹”).
 */
export async function submitLookup(
  api: ApiClient,
  text: string,
  folderIds: readonly string[] = [],
): Promise<string> {
  const { batch } = await api.call("/api/v1/intake/batches", {
    format: "lookup",
    source: null,
    scope: `网页指定 ${lookupLineCount(text)} 行`,
    ...(folderIds.length ? { folder_ids: [...folderIds] } : {}),
  });
  const id = readBatch(batch).batch_id;
  try {
    await api.call(intakeRoute(id, "data"), { sequence: 0, data: text });
    await api.call(intakeRoute(id, "preview"), {});
  } catch (error) {
    await api.call(intakeRoute(id, "cancel"), {}).catch(() => undefined);
    let after: IntakeBatch;
    try {
      after = readBatch((await api.call(intakeRoute(id, "status"), {})).batch);
    } catch {
      throw new LookupFailure(error, id, "unconfirmed");
    }
    const { created, enriched, restored } = after.counts;
    if (after.state === "cancelled" && created + enriched + restored === 0)
      throw new LookupFailure(error, id, "unchanged");
    return id;
  }
  return id;
}

export type LookupItem = IntakeBatchItem & { lookup: IntakeLookupItem };
/** Every line of a `lookup` batch, in the order it was pasted. */
export async function lookupItems(
  api: ApiClient,
  id: string,
  signal?: AbortSignal,
): Promise<LookupItem[]> {
  const all: LookupItem[] = [];
  let cursor: string | null = null;
  do {
    const page = await api.call(
      intakeRoute(id, "items"),
      { cursor, limit: 200 },
      signal,
    );
    for (const value of Array.isArray(page.items) ? page.items : []) {
      const item = readItem(value);
      if (item.lookup) all.push(item as LookupItem);
    }
    cursor = typeof page.next_cursor === "string" ? page.next_cursor : null;
  } while (cursor);
  // The service lists items by their ids; the page follows the pasted lines.
  return all.sort((a, b) => a.lookup.line - b.lookup.line);
}

/**
 * The lines a finished batch did not take in, as they were written, to be
 * written again: refused, unrecognized or with several possible works; a
 * repeated line is not among them. A batch holds at most 200 lines, one page
 * of its report.
 */
export async function unmatchedTexts(
  api: ApiClient,
  id: string,
): Promise<string[]> {
  const report = await api.call(intakeRoute(id, "report"), {
    limit: LOOKUP_LINE_LIMIT,
  });
  return (Array.isArray(report.items) ? report.items : [])
    .map(readResult)
    .filter(
      (item) =>
        (item.disposition === "rejected" || item.disposition === "excluded") &&
        item.reason !== "duplicate-line",
    )
    .flatMap((item) => (item.line ? [item.line.text] : []));
}

/** The parts of a lookup batch's page (page specs “添加文献 · 指定文献”). */
export interface LookupParts {
  /** Several possible works: not taken in; a DOI is asked for. */
  candidates: LookupItem[];
  /** Not recognized: not taken in. */
  unrecognized: LookupItem[];
  recognized: LookupItem[];
  existing: LookupItem[];
  /** Refused or repeated lines, never looked up. */
  refused: LookupItem[];
  pending: LookupItem[];
}
export function lookupParts(items: readonly LookupItem[]): LookupParts {
  const parts: LookupParts = {
    candidates: [],
    unrecognized: [],
    recognized: [],
    existing: [],
    refused: [],
    pending: [],
  };
  for (const item of items) {
    const outcome = item.lookup.outcome;
    if (outcome === "candidates") parts.candidates.push(item);
    else if (outcome === "rejected" || outcome === "duplicate")
      parts.refused.push(item);
    else if (outcome === "existing") parts.existing.push(item);
    else if (outcome === "recognized") parts.recognized.push(item);
    else if (outcome === "unrecognized") parts.unrecognized.push(item);
    else parts.pending.push(item);
  }
  return parts;
}
