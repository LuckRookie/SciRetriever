import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseLiterature } from "@sciretriever/contracts";
import { expect, it, vi } from "vitest";
import {
  createApplication,
  type Application,
} from "../src/bootstrap/application.js";
import { verifyInstalledCloakRuntime } from "../src/configuration/cloak-runtime.js";
import { exportArtifact } from "../src/entry/artifact-export.js";
import {
  FIXTURE_LITERATURE,
  workbenchPdf,
} from "../src/workbench/synthetic-fixture.js";
import {
  BROWSER_FIXTURE_MIB as MIB,
  browserActionCompletionBody,
  closeLoopback,
  createGate,
  createLoopbackBrowserNetwork,
  hashByteChunks,
  listenLoopback,
  measureDirectoryBytes,
  readBrowserModelRequest,
  seedLandingPageLiterature,
  startResourceSampler,
  syntheticPdfChunks,
  writeOfflineBrowserConfig,
} from "./browser-production-fixture.js";

const LARGE_MIB = 17;

it("samples temporary bytes strictly for this fixture's own directories while isolating sibling fixtures and symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "sciretriever-sampler-scope-"));
  try {
    const filesA = join(root, "a-artifacts");
    const filesB = join(root, "b-artifacts");
    const nativeA = join(root, "a-native");
    const nativeB = join(root, "b-native");
    const externalDir = join(root, "external");
    await Promise.all([
      mkdir(join(filesA, ".staging"), { recursive: true }),
      mkdir(join(filesB, ".staging"), { recursive: true }),
      mkdir(nativeA, { recursive: true }),
      mkdir(nativeB, { recursive: true }),
      mkdir(externalDir, { recursive: true }),
    ]);
    // Example A's own temporary files (counted by sampler A only).
    await writeFile(
      join(filesA, ".staging", "part.bin"),
      Buffer.alloc(4096, 1),
    );
    await writeFile(
      join(filesA, ".sciretriever-publication-1"),
      Buffer.alloc(2048, 2),
    );
    await writeFile(
      join(nativeA, "download.crdownload"),
      Buffer.alloc(1024, 3),
    );
    // Committed artifact in A (not staging/publication) and symlink to large external file must be excluded.
    await writeFile(join(filesA, "committed.pdf"), Buffer.alloc(65_536, 4));
    await writeFile(join(externalDir, "outside.bin"), Buffer.alloc(131_072, 5));
    await symlink(
      join(externalDir, "outside.bin"),
      join(nativeA, "escape-link.bin"),
    );
    // Sibling fixture B's own temporary files (counted by sampler B only).
    await writeFile(join(filesB, ".staging", "b.bin"), Buffer.alloc(16_384, 6));
    await writeFile(join(nativeB, "b.crdownload"), Buffer.alloc(8192, 7));

    const samplerA = await startResourceSampler({
      filesRoot: filesA,
      nativeDirectories: new Set([nativeA]),
      intervalMs: 25,
      snapshotLedger: () => ({ scope: "a" }),
    });
    const samplerB = await startResourceSampler({
      filesRoot: filesB,
      nativeDirectories: new Set([nativeB]),
      intervalMs: 25,
    });
    try {
      await delay(60);
    } finally {
      await samplerA.stop();
      await samplerB.stop();
    }
    expect(samplerA.measurements.temporary_logical_sampled_peak).toBe(
      4096 + 2048 + 1024,
    );
    expect(samplerB.measurements.temporary_logical_sampled_peak).toBe(
      16_384 + 8192,
    );
    expect(samplerA.measurements.sample_count).toBeGreaterThanOrEqual(2);
    expect(
      samplerA.measurements.samples?.every((s) => s.ledger.scope === "a"),
    ).toBe(true);
    expect(samplerB.measurements.samples).toBeUndefined();
    expect(await measureDirectoryBytes(nativeA)).toMatchObject({
      logical: 1024,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.runIf(!!process.env.SCIRETRIEVER_CLOAK_BUNDLE)(
  "publishes two articles through real model HTTP while a 17 MiB production Browser stream remains active, then publishes and exports all three",
  async () => {
    const home = await mkdtemp(
      join(tmpdir(), "sciretriever-large-mixed-browser-production-"),
    );
    const evidenceDirectory = await mkdtemp(
      join(tmpdir(), "sciretriever-large-mixed-browser-evidence-"),
    );
    const models = createGate();
    const smallPublished = createGate();
    const controller = new AbortController();
    const { byte_size: largeSize, sha256: largeHash } = await hashByteChunks(
      syntheticPdfChunks(LARGE_MIB),
    );
    const papers = (["a", "b", "c"] as const).map((name, index) => {
      const bytes =
        name === "a"
          ? undefined
          : workbenchPdf(`10.1000/large-mixed-${name}`, "published");
      return {
        name,
        literature: parseLiterature({
          ...FIXTURE_LITERATURE,
          literature_id: `00000000-0000-0000-0000-00000000930${index}`,
          meta_literature_id: `10000000-0000-0000-0000-00000000930${index}`,
          metadata: {
            ...FIXTURE_LITERATURE.metadata,
            title: `Large mixed article ${name}`,
            identifiers: [
              { namespace: "doi", value: `10.1000/large-mixed-${name}` },
            ],
          },
        }),
        bytes,
        byte_size: bytes?.length ?? largeSize,
        sha256: bytes
          ? createHash("sha256").update(bytes).digest("hex")
          : largeHash,
      };
    });
    const requests: { host: string; path: string; at_ms: number }[] = [];
    const sourceTransfers: {
      article: string;
      started_ms: number;
      written_bytes: number;
      finished_ms: number | null;
      closed_ms: number | null;
    }[] = [];
    const fixtureFailures: { boundary: string; name: string }[] = [];
    const operations = new Set<Promise<void>>();
    const pump = async (
      response: ServerResponse,
      paper: (typeof papers)[number],
    ) => {
      const source = {
        article: paper.name,
        started_ms: performance.now(),
        written_bytes: 0,
        finished_ms: null as number | null,
        closed_ms: null as number | null,
      };
      sourceTransfers.push(source);
      const sourceController = new AbortController();
      const signal = sourceController.signal;
      response.once("finish", () => {
        source.finished_ms = performance.now();
      });
      response.once("close", () => {
        source.closed_ms = performance.now();
        sourceController.abort();
      });
      response.writeHead(200, {
        "content-type": "application/pdf",
        "content-disposition": `attachment; filename=${paper.name}.pdf`,
        // Unknown-length response, with every PDF byte actually generated.
      });
      try {
        const chunks =
          paper.name === "a" ? syntheticPdfChunks(LARGE_MIB) : [paper.bytes!];
        let index = 0;
        for await (const chunk of chunks) {
          if (signal.aborted) return;
          if (paper.name === "a" && index > 0 && index <= LARGE_MIB) {
            await delay(Math.ceil(30_600 / LARGE_MIB), undefined, { signal });
            if (index === Math.floor(LARGE_MIB / 2))
              await delay(4000, undefined, { signal });
          }
          // Keep EOF deterministic if the two small publications are slow. The
          // preceding 17 MiB still flows in real chunks throughout the sample.
          if (paper.name === "a" && index === LARGE_MIB + 1)
            await smallPublished.promise;
          if (signal.aborted) return;
          source.written_bytes += chunk.length;
          if (!response.write(chunk)) await once(response, "drain", { signal });
          index++;
        }
        response.end();
      } catch (error) {
        if (!signal.aborted) {
          fixtureFailures.push({
            boundary: "origin",
            name: error instanceof Error ? error.name : "unknown",
          });
          response.destroy();
        }
      }
    };
    const origin = createServer((request, response) => {
      const host = (request.headers.host ?? "").split(":")[0]!;
      requests.push({
        host,
        path: request.url ?? "",
        at_ms: performance.now(),
      });
      const paper = papers.find(
        (item) => host === `${item.name}-publisher.test`,
      );
      if (paper && request.url === "/article") {
        response.writeHead(200, { "content-type": "text/html" });
        response.end(
          `<title>${paper.literature.metadata.title}</title><main><h1>${paper.literature.metadata.title}</h1><p>Institutional access available.</p><a href="/paper.pdf" download>Download PDF</a></main>`,
        );
      } else if (paper && request.url === "/paper.pdf") {
        const operation = pump(response, paper);
        operations.add(operation);
        void operation.finally(() => operations.delete(operation));
      } else {
        response.writeHead(404);
        response.end();
      }
    });
    const port = await listenLoopback(origin);
    const calls: {
      article: string;
      article_id: string;
      session_id: string;
      path: string;
      at_ms: number;
      end_ms: number | null;
      action: string | null;
    }[] = [];
    let activeModels = 0;
    let heldModels = 0;
    let peakModels = 0;
    const handleModel = async (
      request: IncomingMessage,
      response: ServerResponse,
    ) => {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404);
        response.end();
        return;
      }
      const { observation } = await readBrowserModelRequest(request);
      const paper = papers.find(
        (item) => item.literature.literature_id === observation.article_id,
      )!;
      const call = {
        article: paper.name,
        article_id: observation.article_id,
        session_id: observation.session_id,
        path: request.url,
        at_ms: performance.now(),
        end_ms: null as number | null,
        action: null as string | null,
      };
      calls.push(call);
      peakModels = Math.max(peakModels, ++activeModels);
      try {
        // Initial page readiness is independent of article order. Do not occupy
        // both decision workers until the large article has started its writer.
        const overlap =
          paper.name !== "a" &&
          sourceTransfers.some(
            (source) =>
              source.article === "a" && source.written_bytes >= 2 * MIB,
          );
        if (overlap) {
          heldModels++;
          try {
            await models.promise;
          } finally {
            heldModels--;
          }
        }
        const pdf = observation.elements.find(
          (element) => element.name === "Download PDF",
        );
        const action =
          pdf && (paper.name === "a" || overlap)
            ? {
                kind: "click-element",
                element_id: pdf.element_id,
                revision: observation.observation_revision,
              }
            : {
                kind: "wait-for-change",
                timeout_ms: 100,
                revision: observation.observation_revision,
              };
        call.action = action.kind;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(browserActionCompletionBody(action));
        call.end_ms = performance.now();
      } finally {
        activeModels--;
      }
    };
    const model = createServer((request, response) => {
      void handleModel(request, response).catch((error: unknown) => {
        fixtureFailures.push({
          boundary: "model",
          name: error instanceof Error ? error.name : "unknown",
        });
        response.destroy();
      });
    });
    const modelPort = await listenLoopback(model);
    const network = createLoopbackBrowserNetwork({
      port,
      maxConcurrency: 8,
      maxHostConcurrency: 8,
      maxResponseBytes: 64 * MIB,
    });
    const runtime = await verifyInstalledCloakRuntime(
      process.env.SCIRETRIEVER_CLOAK_BUNDLE!,
    );
    const nativeDirectories = new Set<string>();
    const nativeProgress: {
      transfer_id: string;
      received_bytes: number;
      at_ms: number;
    }[] = [];
    let app: Application | undefined;
    let pending:
      | ReturnType<NonNullable<Application["databaseCompletion"]>["run"]>
      | undefined;
    let report: Awaited<NonNullable<typeof pending>> | undefined;
    let samples:
      | Awaited<ReturnType<typeof startResourceSampler<unknown>>>
      | undefined;
    let modelOverlap:
      | {
          at_ms: number;
          active_models: number;
          a_written_bytes: number;
          ledger: unknown;
        }
      | undefined;
    let smallPublications:
      | {
          at_ms: number;
          a_written_bytes: number;
          ledger: unknown;
          articles: string[];
        }
      | undefined;
    let passed = false;
    const started = performance.now();
    try {
      await writeOfflineBrowserConfig(home, {
        modelBaseUrl: `http://127.0.0.1:${modelPort}/v1`,
        profile: "large-mixed-fixture",
      });
      app = await createApplication(home, {
        browserRuntime: runtime,
        ...(await network.startApplicationNetworkOptions()),
        // The normal model runtime and HTTP transport reach the loopback server.
      });
      const resources = app.execution!.transfers.resources;
      const updateNative = resources.updateNative.bind(resources);
      vi.spyOn(resources, "updateNative").mockImplementation(
        async (transferId, directory, bytes) => {
          nativeDirectories.add(directory);
          nativeProgress.push({
            transfer_id: transferId,
            received_bytes: bytes,
            at_ms: performance.now(),
          });
          await updateNative(transferId, directory, bytes);
        },
      );
      for (const [index, paper] of papers.entries()) {
        await seedLandingPageLiterature(app, {
          literature: paper.literature,
          observationId: `00000000-0000-0000-0000-00000000940${index}`,
          provenanceId: `00000000-0000-0000-0000-00000000950${index}`,
          sourceRecordId: paper.name,
          landingUrl: `http://${paper.name}-publisher.test:${port}/article`,
        });
      }
      samples = await startResourceSampler({
        filesRoot: app.files.root,
        nativeDirectories,
        snapshotLedger: () => resources.snapshot(),
      });
      pending = app.databaseCompletion!.run(
        {
          selector: {
            kind: "literatures",
            literature_ids: papers.map(
              (paper) => paper.literature.literature_id,
            ),
          },
          goal: "ASSET_READY",
        },
        { signal: controller.signal },
      );
      void pending.catch(() => undefined);
      await expect.poll(() => heldModels, { timeout: 30_000 }).toBe(2);
      await expect
        .poll(() => resources.snapshot().native_bytes, { timeout: 30_000 })
        .toBeGreaterThanOrEqual(2 * MIB);
      const sourceA = sourceTransfers.find((source) => source.article === "a")!;
      expect(sourceA.finished_ms).toBeNull();
      expect(activeModels).toBe(2);
      modelOverlap = {
        at_ms: performance.now(),
        active_models: activeModels,
        a_written_bytes: sourceA.written_bytes,
        ledger: resources.snapshot(),
      };
      models.release();
      await expect
        .poll(
          async () => {
            const facts = await Promise.all(
              papers
                .slice(1)
                .map((paper) =>
                  app!.database.currentFacts(paper.literature.literature_id),
                ),
            );
            return facts.filter((item) => Boolean(item?.primary_asset)).length;
          },
          { timeout: 45_000 },
        )
        .toBe(2);
      expect(sourceA.finished_ms).toBeNull();
      expect(
        (await app.database.currentFacts(papers[0]!.literature.literature_id))!
          .primary_asset,
      ).toBeNull();
      smallPublications = {
        at_ms: performance.now(),
        a_written_bytes: sourceA.written_bytes,
        ledger: resources.snapshot(),
        articles: papers.slice(1).map((paper) => paper.name),
      };
      smallPublished.release();
      report = await pending;
      expect(report.completed, JSON.stringify(report)).toHaveLength(3);
      expect(peakModels).toBe(2);
      expect(sourceA.finished_ms! - sourceA.started_ms).toBeGreaterThan(30_000);
      expect(sourceA.written_bytes).toBe(largeSize);
      expect(modelOverlap.at_ms).toBeGreaterThan(sourceA.started_ms);
      expect(smallPublications.at_ms).toBeLessThan(sourceA.finished_ms!);
      expect(
        calls.filter(
          (call) => call.article === "a" && call.action === "click-element",
        ),
      ).toHaveLength(1);
      await mkdir(join(home, "exports"));
      for (const paper of papers) {
        const facts = (await app.database.currentFacts(
          paper.literature.literature_id,
        ))!;
        expect(facts.primary_asset).toMatchObject({
          sha256: paper.sha256,
          size_bytes: paper.byte_size,
        });
        const candidates = await app.database.listCandidates(
          paper.literature.literature_id,
        );
        expect(candidates).toHaveLength(1);
        expect(candidates[0]).toMatchObject({
          sha256: paper.sha256,
          size_bytes: paper.byte_size,
          capture: {
            article_id: paper.literature.literature_id,
            session_id: calls.find((call) => call.article === paper.name)!
              .session_id,
          },
        });
        expect(
          await app.execution!.transfers.recover(candidates[0]!.transfer_id),
        ).toEqual(candidates[0]);
        expect(
          (await app.library.detail(paper.literature.literature_id)).primary_pdf
            ?.article_identity_status,
        ).toBe("unverified");
        expect(
          await app.database.hasAutomaticPdfExhaustion(
            paper.literature.literature_id,
          ),
        ).toBe(false);
        const target = join(home, "exports", `${paper.name}.pdf`);
        await exportArtifact(
          app.literatureArtifacts,
          facts.primary_asset!,
          target,
        );
        expect(
          await hashByteChunks(
            createReadStream(target, { highWaterMark: MIB }),
          ),
        ).toEqual({
          byte_size: paper.byte_size,
          sha256: paper.sha256,
        });
        expect(
          requests.filter(
            (request) =>
              request.host === `${paper.name}-publisher.test` &&
              request.path === "/paper.pdf",
          ),
        ).toHaveLength(1);
        if (paper.name !== "a") {
          const turns = calls.filter((call) => call.article === paper.name);
          expect(turns).toHaveLength(2);
          expect(turns[1]!.at_ms).toBeGreaterThan(sourceA.started_ms);
          expect(turns[1]!.at_ms).toBeLessThan(smallPublications.at_ms);
          expect(turns[1]!.at_ms - turns[0]!.end_ms!).toBeGreaterThanOrEqual(
            5000,
          );
          expect(turns[1]!.action).toBe("click-element");
        }
      }
      await expect
        .poll(() => resources.snapshot().temporary_bytes, { timeout: 20_000 })
        .toBe(0);
      for (const directory of nativeDirectories)
        expect(await measureDirectoryBytes(directory)).toEqual({
          logical: 0,
          allocated: 0,
        });
      expect(
        await measureDirectoryBytes(join(app.files.root, ".staging")),
      ).toEqual({ logical: 0, allocated: 0 });
      expect(samples.measurements.peak_descendant_count).toBeGreaterThan(0);
      expect(fixtureFailures).toEqual([]);
      passed = true;
    } finally {
      models.release();
      smallPublished.release();
      controller.abort();
      await app?.close();
      await pending?.catch(() => undefined);
      await samples?.stop();
      vi.restoreAllMocks();
      await network.close();
      await closeLoopback(origin, model);
      await Promise.all(operations);
      await writeFile(
        join(evidenceDirectory, "evidence.json"),
        JSON.stringify(
          {
            passed,
            cloak_version: runtime.version,
            playwright_version: "1.55.0",
            elapsed_ms: performance.now() - started,
            peak_model_requests: peakModels,
            calls,
            source_requests: requests,
            source_transfers: sourceTransfers,
            native_progress: nativeProgress,
            model_overlap: modelOverlap,
            small_publications_during_a_download: smallPublications,
            report,
            files: papers.map((paper) => ({
              article: paper.name,
              sha256: paper.sha256,
              byte_size: paper.byte_size,
            })),
            temporary_resource_snapshot:
              app?.execution?.transfers.resources.snapshot(),
            measured_resources: samples?.measurements,
            fixture_failures: fixtureFailures,
            sample_limits: [
              "100 ms target sampling can miss short peaks and skips overlapping samples",
              "RSS sums current Node and observable descendants, including Cloak and PDF readers; shared pages may be counted more than once",
              "Reparented processes or processes exiting between reads may escape the process-tree sample",
              "Disk stats include fixture native originals, staging and publication temporary files; durable candidates, assets and exports are excluded",
              "Native CDP progress/accounting can lag actual writes by about 500 ms; the owner ledger retains reservation and confirmed-write peaks",
              "A emits all 17 MiB through real paced, backpressure-aware chunks; only its final trailer/EOF can wait for B and C publication",
            ],
            model_transport:
              "production OpenAI-compatible HTTP transport against a loopback fixture, without agentTransportFactory injection",
          },
          null,
          2,
        ),
      );
      process.stdout.write(
        `Large mixed Browser evidence: ${evidenceDirectory}\n`,
      );
      await rm(home, { recursive: true, force: true });
    }
  },
  150_000,
);
