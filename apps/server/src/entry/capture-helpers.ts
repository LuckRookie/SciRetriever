import {
  parseMetadataObservation,
  type Identifier,
  type ImportFileStatus,
  type IntakePageCompletion,
  type IntakePageFollowUp,
  type IntakePageFollowUpResult,
  type IntakePageResult,
  type LiteratureMetadata,
  type WebPageData,
} from "@sciretriever/contracts";
import type { Application } from "../bootstrap/application.js";
import { clueArxiv, clueDois } from "../literature/import-clues.js";
import { SOURCE_TYPE_MAPPING_VERSION } from "../literature/metadata-types.js";
import type {
  StoredCapture,
  StoredCaptureFollowUp,
} from "../storage/sqlite/capture-engine.js";
import type { StoredImportSession } from "../storage/sqlite/import-engine.js";
import type { StoredIntakeItem } from "../storage/sqlite/intake-items.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import { intakeDigest as hash } from "./intake-digest.js";
import { runMetadataTask } from "./metadata-task.js";

const id = (value: unknown) => hash(value, "uuid");

export async function runCaptureMetadataCompletion(
  application: Application,
  literatureId: string,
  captureId: string,
  signal: AbortSignal,
): Promise<IntakePageCompletion> {
  if (
    !application.metadata.lookup_selection.length ||
    !application.processingTasks
  )
    return {
      status: "unavailable",
      job_id: null,
      code: "metadata-unavailable",
    };
  try {
    const result = await runMetadataTask(
      application,
      { kind: "lookup", literature_ids: [literatureId], scan_limit: 1 },
      signal,
      `web-capture-${captureId}`,
    );
    const done = "status" in result ? result.status : null;
    return {
      status:
        done === "COMPLETED"
          ? "completed"
          : done === "PARTIAL"
            ? "partial"
            : "failed",
      job_id: result.job_id,
      code: done !== "COMPLETED" ? "metadata-source-failed" : null,
    };
  } catch {
    return { status: "failed", job_id: null, code: "metadata-task-failed" };
  }
}

export function pdfPageIdentifiers(url: string, page: readonly Identifier[]) {
  const address = [...clueDois(url), ...clueArxiv(url)];
  return [
    ...address,
    ...page.filter(
      (i) =>
        (i.namespace === "doi" || i.namespace === "arxiv") &&
        !address.some((own) => own.namespace === i.namespace),
    ),
  ];
}

export function buildCaptureObservation(
  metadata: LiteratureMetadata,
  captureId: string,
  at: string,
  pdfUrl: string | null = null,
) {
  return parseMetadataObservation({
    observation_id: id([captureId, "observation"]),
    provenance: {
      provenance_id: id([captureId, "provenance"]),
      source_kind: "user",
      source_name: "web-capture",
      source_record_id: metadata.identifiers.length
        ? JSON.stringify(
            metadata.identifiers
              .filter((i) => ["doi", "arxiv"].includes(i.namespace))
              .sort((a, b) => a.namespace.localeCompare(b.namespace)),
          )
        : captureId,
      observed_at: at,
      input_sha256: hash(metadata),
      parameters_sha256: null,
    },
    source_type: null,
    source_type_mapping_version: SOURCE_TYPE_MAPPING_VERSION,
    metadata,
    version_role: null,
    version_links: [],
    declared_keywords: metadata.keywords,
    reference_texts: [],
    reference_count: null,
    cited_by_count: null,
    asset_hints: pdfUrl
      ? [
          {
            url: pdfUrl,
            kind: "direct-file",
            media_type: "application/pdf",
            asset_role: "primary-pdf",
            version_role: null,
            access_status: null,
            license: null,
          },
        ]
      : [],
  });
}

export function reconstructTitleOnlyWebPage(
  metadata: LiteratureMetadata,
): WebPageData {
  const meta: Array<{ attribute: "name"; key: string; content: string }> = [];
  if (metadata.title)
    meta.push({
      attribute: "name",
      key: "citation_title",
      content: metadata.title,
    });
  for (const author of metadata.authors)
    meta.push({
      attribute: "name",
      key: "citation_author",
      content: author.display_name,
    });
  if (metadata.publication_year !== null)
    meta.push({
      attribute: "name",
      key: "citation_publication_date",
      content: String(metadata.publication_year),
    });
  return {
    url: "https://capture.invalid/",
    title: metadata.title,
    meta,
    json_ld: [],
    is_pdf: false,
  };
}

export interface PagePdfHooks {
  readonly pdf: (
    s: StoredImportSession,
    item: StoredIntakeItem,
    chunks: AsyncIterable<Uint8Array>,
    signal: AbortSignal,
  ) => Promise<ImportFileStatus>;
  readonly wait?: (id: string, signal: AbortSignal) => Promise<void>;
  readonly settled?: (itemId: string) => void;
}

export function initialCaptureFollowUp(
  intent: IntakePageFollowUp | null | undefined,
  actor: string,
): StoredCaptureFollowUp | null {
  if (!intent || (!intent.acquire_pdf && !intent.archive)) return null;
  return {
    acquire_pdf: intent.acquire_pdf ? "pending" : null,
    archive: intent.archive ? "pending" : null,
    actor: actor || "web-key",
    acquire_job_id: null,
    archive_job_id: null,
  };
}

function presentCaptureFollowUp(
  stored: StoredCaptureFollowUp | null,
): IntakePageFollowUpResult | null {
  return stored
    ? { acquire_pdf: stored.acquire_pdf, archive: stored.archive }
    : null;
}

export function hasPendingCaptureFollowUp(
  stored: StoredCaptureFollowUp | null,
): boolean {
  return (
    stored !== null &&
    (stored.acquire_pdf === "pending" || stored.archive === "pending")
  );
}

export function isCaptureMetadataPending(stored: StoredCapture): boolean {
  return (
    (stored.result?.metadata.status ?? stored.metadata?.status) === "pending"
  );
}

export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      Math.max(0, ms),
    );
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function presentCaptureResult(
  database: SqliteWorker,
  stored: StoredCapture,
  fail: (code: string) => never,
): Promise<IntakePageResult> {
  if (!stored.result) fail("intake-metadata-pending");
  if (
    !stored.literature_id &&
    stored.file?.literature_id !== null &&
    stored.result.metadata.status !== "failed"
  )
    fail("intake-literature-missing");
  let file = stored.file;
  if (file?.status === "pending" && file.literature_id !== null) {
    const primary = (await database.currentFacts(file.literature_id))
      ?.primary_asset;
    const differs =
      file.reason === "differs-from-primary" ||
      (primary != null &&
        file.expected_sha256 !== null &&
        file.expected_sha256 !== primary.sha256);
    file = { ...file, action: primary && !differs ? "hash" : "upload" };
  }
  return {
    ...stored.result,
    matched_by: stored.result.matched_by === "identity" ? "identity" : null,
    library_title: stored.result.library_title ?? null,
    possible_duplicates: stored.possible_duplicates,
    file,
    follow_up: presentCaptureFollowUp(stored.follow_up),
  };
}

export function waitAbortable(
  promise: Promise<unknown> | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (!promise || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    void promise.then(done, done);
  });
}

export class ItemDeliveryTracker {
  private readonly active = new Map<string, Set<Promise<unknown>>>();
  onDone: ((itemId: string) => void) | undefined;

  track<T>(itemId: string, run: () => Promise<T>): Promise<T> {
    const set = this.active.get(itemId) ?? new Set<Promise<unknown>>();
    const promise: Promise<T> = Promise.resolve()
      .then(run)
      .finally(() => {
        if (set.delete(promise) && !set.size) this.active.delete(itemId);
        this.onDone?.(itemId);
      });
    this.active.set(itemId, set.add(promise));
    return promise;
  }

  has(itemId: string): boolean {
    return (this.active.get(itemId)?.size ?? 0) > 0;
  }

  async wait(itemId: string, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const set = this.active.get(itemId);
      if (!set?.size) return;
      await waitAbortable(Promise.allSettled([...set]), signal);
    }
  }
}
