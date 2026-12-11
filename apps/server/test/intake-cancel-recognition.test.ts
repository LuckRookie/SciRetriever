import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  EMPTY_METADATA,
  parseMetadataObservation,
  type FolderNode,
  type IntakeBatch,
} from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import {
  FileClueReader,
  type FileClues,
} from "../src/literature/file-clues.js";
import type {
  MetadataLookupPort,
  TopicSearchPort,
} from "../src/metadata/ports.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import { recognitionPdf } from "./intake-recognition-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

function fakeClueReader(files: Readonly<Record<string, FileClues>>) {
  const reader = new FileClueReader();
  reader.read = async (_file, fileName, signal) => {
    signal?.throwIfAborted();
    return (
      files[fileName] ?? {
        file_name: fileName.replace(/\.pdf$/iu, ""),
        status: "read",
        reason: null,
        unread: null,
        info: {
          title: fileName.replace(/\.pdf$/iu, ""),
          subject: null,
          keywords: null,
        },
        xmp: { title: null, identifier: null, dois: [] },
        pages: [{ page_index: 0, text: fileName }],
        prominent_titles: [fileName.replace(/\.pdf$/iu, "")],
        identifiers: [],
      }
    );
  };
  return reader;
}

function pdfClues(index: number): FileClues {
  const doi = `10.5555/slow-cancel-${index}`;
  const title = `Synthetic Slow Cancel Paper ${index}`;
  return {
    file_name: `paper-${index}`,
    status: "read",
    reason: null,
    unread: null,
    info: { title, subject: doi, keywords: null },
    xmp: { title, identifier: doi, dois: [doi] },
    pages: [{ page_index: 0, text: `${title} DOI: ${doi} 2025` }],
    prominent_titles: [title],
    identifiers: [{ namespace: "doi", value: doi }],
  };
}

function sixPdfClues(): Record<string, FileClues> {
  const clues: Record<string, FileClues> = {};
  for (let i = 1; i <= 6; i++) clues[`paper-${i}.pdf`] = pdfClues(i);
  return clues;
}

function observationFor(index: number) {
  const doi = `10.5555/slow-cancel-${index}`;
  return parseMetadataObservation({
    observation_id: `00000000-0000-4000-8000-00000000000${index}`,
    provenance: {
      provenance_id: `00000000-0000-4000-8000-00000000001${index}`,
      source_kind: "metadata-provider",
      source_name: "crossref",
      source_record_id: doi,
      observed_at: "2026-12-07T00:00:00Z",
      input_sha256: "a".repeat(64),
      parameters_sha256: null,
    },
    metadata: {
      ...EMPTY_METADATA,
      title: `Synthetic Slow Cancel Paper ${index}`,
      publication_year: 2025,
      identifiers: [{ namespace: "doi", value: doi }],
    },
    source_type: null,
    source_type_mapping_version: null,
    version_role: null,
    version_links: [],
    declared_keywords: [],
    reference_texts: [],
    reference_count: null,
    cited_by_count: null,
    asset_hints: [],
  });
}

async function startServer(options: Parameters<typeof createApplication>[1]) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-cancel-rec-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    ...options,
  });
  const session = new ProductionWorkbenchSession(null, undefined);
  const server = await startWorkbenchHttp({
    session,
    access: workbenchTestAccess,
    assets: new Map([["/", { contentType: "text/html", body: "Synthetic" }]]),
    machine: { routes: machineBusinessRoutes(app) },
  });

  async function post<T = Record<string, unknown>>(
    path: string,
    request: unknown = {},
  ): Promise<{ status: number; body: { result?: T; code?: string } }> {
    const response = await fetch(server.origin + "/api/v1/intake/" + path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
        "Content-Type": "application/json",
        "X-Sciretriever-Protocol-Version": "1",
      },
      body: JSON.stringify({ protocol_version: 1, request }),
    });
    return {
      status: response.status,
      body: (await response.json()) as { result?: T; code?: string },
    };
  }

  async function uploadSixPathPdfs(batchId: string, prefix: string) {
    for (let i = 1; i <= 6; i++) {
      const seed = `${prefix}-${i}`;
      const bytes = recognitionPdf({
        info: { title: seed },
        pages: [[{ text: seed }]],
      });
      const response = await fetch(
        server.origin + `/api/v1/intake/batches/${batchId}/file-items`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
            "Content-Type": "application/pdf",
            "X-Sciretriever-Protocol-Version": "1",
            "X-Sciretriever-File-Name": encodeURIComponent(`paper-${i}.pdf`),
            "X-Sciretriever-Relative-Path": encodeURIComponent(
              `FolderRoot/Sub${(i % 2) + 1}/paper-${i}.pdf`,
            ),
          },
          body: Buffer.from(bytes),
        },
      );
      expect(response.status).toBe(200);
    }
  }

  async function listFolders(): Promise<FolderNode[]> {
    return (
      (await app.folders.query({ operation: "list", request: {} })) as {
        items: FolderNode[];
      }
    ).items;
  }

  return {
    app,
    post,
    uploadSixPathPdfs,
    listFolders,
    async close() {
      await server.close();
      await session.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

it("cancels a 6-PDF path_folders batch promptly mid-recognition even when a metadata port is slow (15s), under concurrent preview polling, leaving no folders", async () => {
  const QUERY_DELAY_MS = 15_000;
  let slowQueryEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    slowQueryEntered = resolve;
  });
  let slowCalls = 0;

  const slowLookup: MetadataLookupPort = {
    provider_name: "crossref",
    open_lookup(key) {
      const doi = key.identifiers.find((id) => id.namespace === "doi")?.value;
      const match = doi?.match(/slow-cancel-(\d+)$/u);
      const index = match ? Number(match[1]) : 99;
      let delivered = false;
      return {
        async pull_raw_item() {
          if (delivered) return null;
          delivered = true;
          if (index <= 2) {
            return { raw_item: index, source_exhausted_after: true };
          }
          slowCalls++;
          if (slowCalls === 1) slowQueryEntered();
          await new Promise((resolve) => setTimeout(resolve, QUERY_DELAY_MS));
          return null;
        },
        async convert_raw_item(raw) {
          return {
            observations: [observationFor(Number(raw))],
            relations: [],
          };
        },
      };
    },
  };
  const slowTopic: TopicSearchPort = {
    provider_name: "crossref",
    open_topic_search() {
      return {
        async pull_raw_item() {
          await new Promise((resolve) => setTimeout(resolve, QUERY_DELAY_MS));
          return null;
        },
        async convert_raw_item() {
          return { observations: [], relations: [] };
        },
      };
    },
  };

  const f = await startServer({
    importSessions: {
      maintain: false,
      clueReader: fakeClueReader(sixPdfClues()),
    },
    metadata: {
      lookup_ports: [slowLookup],
      topic_search_ports: [slowTopic],
    },
  });

  try {
    const created = await f.post<{ batch: IntakeBatch }>("batches", {
      format: "file",
      source: null,
      scope: "Mid-recognition cancel regression",
      path_folders: true,
    });
    expect(created.status).toBe(200);
    const batchId = created.body.result!.batch.batch_id;
    await f.uploadSixPathPdfs(batchId, "slow-port");

    const preview = await f.post(`batches/${batchId}/preview`, {});
    expect(preview.status).toBe(200);
    await entered;

    // Recognition must never create path_folders before admission.
    expect(await f.listFolders()).toHaveLength(0);

    // Concurrent preview polling (matching Web UI followIntake) races with /cancel.
    const concurrentPreview = f.post(`batches/${batchId}/preview`, {});
    const t0 = performance.now();
    const cancelRes = await f.post<{ batch: IntakeBatch }>(
      `batches/${batchId}/cancel`,
      {},
    );
    const cancelResponseMs = performance.now() - t0;
    await concurrentPreview;

    expect(cancelRes.status).toBe(200);
    expect(cancelResponseMs).toBeLessThan(1_000);

    const tAfterCancel = performance.now();
    let batch = cancelRes.body.result!.batch;
    while (batch.state !== "cancelled") {
      await new Promise((resolve) => setTimeout(resolve, 25));
      batch = (
        await f.post<{ batch: IntakeBatch }>(`batches/${batchId}/status`, {})
      ).body.result!.batch;
    }
    const cancelToCancelledMs = performance.now() - tAfterCancel;
    const totalToCancelledMs = performance.now() - t0;

    expect(batch.state).toBe("cancelled");
    expect(batch.finished_at).not.toBeNull();
    expect(cancelToCancelledMs).toBeLessThan(2_000);
    expect(totalToCancelledMs).toBeLessThan(2_000);
    const callsAtCancel = slowCalls;
    expect(callsAtCancel).toBeGreaterThanOrEqual(1);
    expect(callsAtCancel).toBeLessThanOrEqual(4);

    // A later preview must not restart recognition on the cancelled batch.
    const latePreview = await f.post(`batches/${batchId}/preview`, {});
    expect(latePreview.status).toBe(409);
    expect(latePreview.body.code).toBe("intake-batch-state");

    // No further queries were dispatched after cancel and zero path_folders remain.
    expect(slowCalls).toBe(callsAtCancel);
    expect(await f.listFolders()).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 20_000);

it("delivers AbortSignal to in-flight metadata transport queries and cancels within 1s without creating path_folders", async () => {
  const QUERY_DELAY_MS = 15_000;
  let queryEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    queryEntered = resolve;
  });
  let abortDelivered = false;
  let requestCount = 0;

  const f = await startServer({
    importSessions: {
      maintain: false,
      clueReader: fakeClueReader(sixPdfClues()),
    },
    metadataAssembly: {
      transportFactory: () => ({
        async request(_url, options) {
          requestCount++;
          if (requestCount === 1) queryEntered();
          return new Promise((_resolve, reject) => {
            const signal = options?.signal;
            const onAbort = () => {
              abortDelivered = true;
              clearTimeout(timer);
              reject(new Error("aborted"));
            };
            const timer = setTimeout(() => {
              signal?.removeEventListener("abort", onAbort);
              reject(new Error("timed out"));
            }, QUERY_DELAY_MS);
            if (signal?.aborted) onAbort();
            else signal?.addEventListener("abort", onAbort, { once: true });
          });
        },
      }),
    },
  });

  try {
    const created = await f.post<{ batch: IntakeBatch }>("batches", {
      format: "file",
      source: null,
      scope: "AbortSignal delivery regression",
      path_folders: true,
    });
    expect(created.status).toBe(200);
    const batchId = created.body.result!.batch.batch_id;
    await f.uploadSixPathPdfs(batchId, "abort-transport");

    const preview = await f.post(`batches/${batchId}/preview`, {});
    expect(preview.status).toBe(200);
    await entered;

    const t0 = performance.now();
    const cancelRes = await f.post<{ batch: IntakeBatch }>(
      `batches/${batchId}/cancel`,
      {},
    );
    const cancelResponseMs = performance.now() - t0;

    expect(cancelRes.status).toBe(200);
    expect(cancelResponseMs).toBeLessThan(1_000);
    expect(abortDelivered).toBe(true);
    expect(cancelRes.body.result!.batch.state).toBe("cancelled");
    expect(cancelRes.body.result!.batch.finished_at).not.toBeNull();
    expect(await f.listFolders()).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 20_000);

it("aborts slow DNS resolution during metadata recognition and cancels a 6-PDF path_folders batch within 1s", async () => {
  const DNS_DELAY_MS = 15_000;
  let dnsEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    dnsEntered = resolve;
  });
  let dnsCalls = 0;

  const f = await startServer({
    importSessions: {
      maintain: false,
      clueReader: fakeClueReader(sixPdfClues()),
    },
    metadataAssembly: {
      resolver: async () => {
        dnsCalls++;
        if (dnsCalls === 1) dnsEntered();
        await new Promise((resolve) => setTimeout(resolve, DNS_DELAY_MS));
        return ["93.184.216.34"];
      },
    },
  });

  try {
    const created = await f.post<{ batch: IntakeBatch }>("batches", {
      format: "file",
      source: null,
      scope: "Slow DNS cancel regression",
      path_folders: true,
    });
    expect(created.status).toBe(200);
    const batchId = created.body.result!.batch.batch_id;
    await f.uploadSixPathPdfs(batchId, "slow-dns");

    const preview = await f.post(`batches/${batchId}/preview`, {});
    expect(preview.status).toBe(200);
    await entered;

    const t0 = performance.now();
    const cancelRes = await f.post<{ batch: IntakeBatch }>(
      `batches/${batchId}/cancel`,
      {},
    );
    const cancelResponseMs = performance.now() - t0;

    expect(cancelRes.status).toBe(200);
    expect(cancelResponseMs).toBeLessThan(1_000);
    expect(cancelRes.body.result!.batch.state).toBe("cancelled");
    expect(cancelRes.body.result!.batch.finished_at).not.toBeNull();
    expect(await f.listFolders()).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 20_000);
