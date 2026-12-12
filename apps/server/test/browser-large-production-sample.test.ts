import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  parseLiteratureId,
  type WorkbenchObservation,
} from "@sciretriever/contracts";
import { describe, expect, it, vi } from "vitest";
import * as pdfAcceptance from "../src/acquisition/pdf-acceptance.js";
import {
  createApplication,
  type Application,
} from "../src/bootstrap/application.js";
import { verifyInstalledCloakRuntime } from "../src/configuration/cloak-runtime.js";
import { exportArtifact } from "../src/entry/artifact-export.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import { latestBrowserObservationMessage } from "./browser-model-fixture.js";
import {
  BROWSER_FIXTURE_MIB as MIB,
  browserActionCompletionBody,
  closeLoopback,
  createLoopbackBrowserNetwork,
  hashByteChunks,
  listenLoopback,
  measureDirectoryBytes,
  seedLandingPageLiterature,
  startResourceSampler,
  syntheticPdfChunks,
  writeOfflineBrowserConfig,
} from "./browser-production-fixture.js";

type Scenario = "slow" | "interrupt-recover" | "cancel" | "fetch";
const sampleCases: [Scenario, number][] = [
  ["slow", 17],
  ["interrupt-recover", 17],
  ["cancel", 17],
  ["fetch", 17],
];
// The complete 513 MiB Browser sample is an explicit live-matrix run, outside ordinary Full.
if (process.env.SCIRETRIEVER_BROWSER_513_MIB === "1")
  sampleCases.push(["slow", 513]);

it("generates deterministic, structurally complete large synthetic PDF bytes matching streamed sha256", async () => {
  const first = await hashByteChunks(syntheticPdfChunks(2));
  const collected: Buffer[] = [];
  for await (const chunk of syntheticPdfChunks(2)) collected.push(chunk);
  const full = Buffer.concat(collected);
  const second = await hashByteChunks(
    (async function* () {
      yield full;
    })(),
  );
  expect(first).toEqual(second);
  expect(first.byte_size).toBeGreaterThan(2 * MIB);
  expect(full.subarray(0, 9).toString("utf8")).toBe("%PDF-1.7\n");
  expect(full.subarray(full.length - 6).toString("utf8")).toBe("%%EOF\n");
  expect(full.toString("latin1")).toContain(`/Length ${2 * MIB}`);
});

interface SourceTransfer {
  readonly path: string;
  readonly started_ms: number;
  written_bytes: number;
  finished_ms: number | null;
  closed_ms: number | null;
  interrupted: boolean;
  readonly session_header_preserved: boolean;
}

async function startFixture(scenario: Scenario, mib: number) {
  const transfers: SourceTransfer[] = [];
  const requests: string[] = [];
  const operations = new Set<Promise<void>>();
  const failures: unknown[] = [];
  const pump = async (
    response: ServerResponse,
    transfer: SourceTransfer,
  ): Promise<void> => {
    const controller = new AbortController();
    const signal = controller.signal;
    response.once("finish", () => {
      transfer.finished_ms = performance.now();
    });
    response.once("close", () => {
      transfer.closed_ms = performance.now();
      controller.abort();
    });
    response.writeHead(200, {
      "content-type": "application/pdf",
      "content-disposition": "attachment; filename=generated.pdf",
      // Deliberately omit Content-Length. Every write obeys HTTP backpressure.
    });
    try {
      let index = 0;
      for await (const chunk of syntheticPdfChunks(mib)) {
        if (signal.aborted) return;
        if (index > 0 && index <= mib) {
          await delay(
            scenario === "slow" || scenario === "fetch"
              ? Math.ceil(30_600 / mib)
              : 250,
            undefined,
            { signal },
          );
          if (
            (scenario === "slow" || scenario === "fetch") &&
            index === Math.floor(mib / 2)
          )
            await delay(4000, undefined, { signal });
        }
        if (signal.aborted) return;
        transfer.written_bytes += chunk.length;
        if (!response.write(chunk)) await once(response, "drain", { signal });
        index++;
        if (transfer.path === "/interrupted.pdf" && index === 4) {
          // Stop a real source connection after several native progress events.
          await delay(750, undefined, { signal });
          transfer.interrupted = true;
          response.destroy();
          return;
        }
      }
      response.end();
    } catch (error) {
      if (!signal.aborted) {
        failures.push(error);
        response.destroy();
      }
    }
  };
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    if (request.url === "/article") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        `<title>Generated large PDF article</title><main><h1>Generated large PDF article</h1>${
          scenario === "interrupt-recover"
            ? '<a href="/interrupted.pdf" download>Interrupted PDF</a><br><a href="/download.pdf" download>Recover PDF</a>'
            : scenario === "fetch"
              ? "<button onclick=\"fetch('/download.pdf', {headers: {'x-fixture-session': 'synthetic'}}).then(response => response.text()).catch(() => {})\">Download PDF</button>"
              : '<a href="/download.pdf" download>Download PDF</a>'
        }</main>`,
      );
      return;
    }
    if (request.url !== "/download.pdf" && request.url !== "/interrupted.pdf") {
      response.writeHead(404);
      response.end();
      return;
    }
    const transfer: SourceTransfer = {
      path: request.url,
      started_ms: performance.now(),
      written_bytes: 0,
      finished_ms: null,
      closed_ms: null,
      interrupted: false,
      session_header_preserved:
        request.headers["x-fixture-session"] === "synthetic",
    };
    transfers.push(transfer);
    const operation = pump(response, transfer);
    operations.add(operation);
    void operation.finally(() => operations.delete(operation));
  });
  const port = await listenLoopback(server);
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    transfers,
    requests,
    failures,
    close: async () => {
      await closeLoopback(server);
      await Promise.all(operations);
    },
  };
}

describe.runIf(!!process.env.SCIRETRIEVER_CLOAK_BUNDLE)(
  "large PDF through production Cloak, shared resources and formal Completion",
  () => {
    it.each(sampleCases)(
      "handles the unknown-length %s %i MiB sample with bounded file handoff",
      async (scenario, mib) => {
        const home = await mkdtemp(
          join(tmpdir(), "sciretriever-large-browser-production-"),
        );
        const evidenceDirectory = await mkdtemp(
          join(tmpdir(), "sciretriever-large-browser-evidence-"),
        );
        const runtime = await verifyInstalledCloakRuntime(
          process.env.SCIRETRIEVER_CLOAK_BUNDLE!,
        );
        const fixture = await startFixture(scenario, mib);
        const network = createLoopbackBrowserNetwork({
          port: fixture.port,
          maxConcurrency: 4,
          maxHostConcurrency: 4,
          maxResponseBytes: Math.max(64, mib + 1) * MIB,
        });
        const controller = new AbortController();
        const nativeDirectories = new Set<string>();
        const progress: {
          transfer_id: string;
          received_bytes: number;
          at: number;
        }[] = [];
        const intakeChunks: { byte_size: number; at: number }[] = [];
        const calls: {
          session_id: string;
          article_id: string;
          link: string;
          at: number;
        }[] = [];
        const readerChecks: { started_ms: number; elapsed_ms: number }[] = [];
        const acceptPdfFile = pdfAcceptance.acceptPdfFile;
        const reader = vi
          .spyOn(pdfAcceptance, "acceptPdfFile")
          .mockImplementation(async (...args) => {
            const at = performance.now();
            try {
              return await acceptPdfFile(...args);
            } finally {
              readerChecks.push({
                started_ms: at,
                elapsed_ms: performance.now() - at,
              });
            }
          });
        let app: Application | undefined;
        let pending:
          | ReturnType<NonNullable<Application["databaseCompletion"]>["run"]>
          | undefined;
        let samples:
          | Awaited<ReturnType<typeof startResourceSampler>>
          | undefined;
        let report: Awaited<NonNullable<typeof pending>> | undefined;
        let passed = false;
        const started = performance.now();
        const { byte_size: inputSize, sha256: expectedHash } =
          await hashByteChunks(syntheticPdfChunks(mib));
        try {
          await writeOfflineBrowserConfig(home, {
            modelBaseUrl: "http://127.0.0.1:9/v1",
            modelName: "browser-model",
            profile: "synthetic",
          });
          app = await createApplication(home, {
            browserRuntime: runtime,
            ...(await network.startApplicationNetworkOptions()),
            agentTransportFactory:
              () =>
              async ({ body, onDispatched }) => {
                onDispatched?.();
                const wire = JSON.parse(new TextDecoder().decode(body)) as {
                  messages: { content: { type: string; text?: string }[] }[];
                };
                const text = latestBrowserObservationMessage(wire).content.find(
                  (part) => part.type === "text",
                )?.text;
                if (!text) throw new Error("observation unavailable");
                const observation = JSON.parse(text) as WorkbenchObservation;
                const link =
                  scenario === "interrupt-recover"
                    ? fixture.transfers.length === 0
                      ? "Interrupted PDF"
                      : "Recover PDF"
                    : "Download PDF";
                const target = observation.elements.find(
                  (element) => element.name === link,
                );
                calls.push({
                  session_id: observation.session_id,
                  article_id: observation.article_id,
                  link,
                  at: performance.now(),
                });
                const action = target
                  ? {
                      kind: "click-element",
                      element_id: target.element_id,
                      revision: observation.observation_revision,
                    }
                  : { kind: "stop", reason: "budget" };
                return {
                  status: 200,
                  headers: [],
                  body: Buffer.from(
                    browserActionCompletionBody(action, {
                      model: "browser-model",
                    }),
                  ),
                };
              },
          });
          const resources = app.execution!.transfers.resources;
          const collector = app.execution!.transfers;
          const append = collector.append.bind(collector);
          vi.spyOn(collector, "append").mockImplementation(
            async (transferId, bytes) => {
              intakeChunks.push({
                byte_size: bytes.length,
                at: performance.now(),
              });
              return append(transferId, bytes);
            },
          );
          const updateNative = resources.updateNative.bind(resources);
          vi.spyOn(resources, "updateNative").mockImplementation(
            async (transferId, directory, bytes) => {
              nativeDirectories.add(directory);
              progress.push({
                transfer_id: transferId,
                received_bytes: bytes,
                at: performance.now(),
              });
              await updateNative(transferId, directory, bytes);
            },
          );
          const receipts = vi.spyOn(app.database, "prepareReceipt");
          await seedLandingPageLiterature(app, {
            literature: FIXTURE_LITERATURE,
            observationId: "00000000-0000-0000-0000-000000000111",
            provenanceId: "00000000-0000-0000-0000-000000000112",
            sourceRecordId: "generated-large-article",
            landingUrl: `${fixture.origin}/article`,
          });
          samples = await startResourceSampler({
            filesRoot: app.files.root,
            nativeDirectories,
          });
          pending = app.databaseCompletion!.run(
            {
              selector: {
                kind: "literatures",
                literature_ids: [
                  parseLiteratureId(FIXTURE_LITERATURE.literature_id),
                ],
              },
              goal: "ASSET_READY",
            },
            { signal: controller.signal },
          );
          void pending.catch(() => undefined);
          if (scenario === "cancel") {
            await expect
              .poll(() => resources.snapshot().native_bytes, {
                timeout: 30_000,
              })
              .toBeGreaterThan(0);
            expect(fixture.transfers[0]?.finished_ms).toBeNull();
            controller.abort();
          }
          report = await pending;
          await expect
            .poll(() => resources.snapshot().temporary_bytes, {
              timeout: 20_000,
            })
            .toBe(0);
          const id = FIXTURE_LITERATURE.literature_id;
          const facts = (await app.database.currentFacts(id))!;
          const candidates = await app.database.listCandidates(id);
          expect(await app.database.hasAutomaticPdfExhaustion(id)).toBe(false);
          if (scenario === "cancel") {
            expect(report.completed).toEqual([]);
            expect(report.interrupted).toHaveLength(1);
            expect(facts.primary_asset).toBeNull();
            expect(candidates).toEqual([]);
            expect(receipts).not.toHaveBeenCalled();
            expect(readerChecks).toEqual([]);
            await expect
              .poll(() => fixture.transfers[0]?.closed_ms, { timeout: 20_000 })
              .not.toBeNull();
            const partial = fixture.transfers[0]!;
            expect(partial.finished_ms).toBeNull();
            expect(partial.written_bytes).toBeGreaterThan(0);
            expect(partial.written_bytes).toBeLessThan(inputSize);
            const stoppedAt = partial.written_bytes;
            await delay(600);
            expect(partial.written_bytes).toBe(stoppedAt);
          } else {
            expect(report.completed, JSON.stringify(report)).toHaveLength(1);
            expect(facts.primary_asset).toMatchObject({
              sha256: expectedHash,
              size_bytes: inputSize,
            });
            expect(candidates).toHaveLength(1);
            expect(candidates[0]).toMatchObject({
              sha256: expectedHash,
              size_bytes: inputSize,
              capture: { session_id: calls[0]!.session_id, article_id: id },
            });
            expect(
              await app.execution!.transfers.recover(
                candidates[0]!.transfer_id,
              ),
            ).toEqual(candidates[0]);
            for (const [intent] of receipts.mock.calls) {
              expect(
                await app.database.getReceiptResult(intent.receipt_id),
              ).toMatchObject({ sha256: expectedHash, literature_id: id });
            }
            expect(receipts).toHaveBeenCalled();
            expect(readerChecks).toHaveLength(2);
            const detail = await app.library.detail(id);
            expect(detail.primary_pdf?.article_identity_status).toBe(
              "unverified",
            );
            await mkdir(join(home, "exports"));
            const target = join(home, "exports", "large.pdf");
            await exportArtifact(
              app.literatureArtifacts,
              facts.primary_asset,
              target,
            );
            expect(
              await hashByteChunks(
                createReadStream(target, { highWaterMark: MIB }),
              ),
            ).toEqual({
              byte_size: inputSize,
              sha256: expectedHash,
            });
            const completedSource = fixture.transfers.at(-1)!;
            expect(completedSource.written_bytes).toBe(inputSize);
            expect(completedSource.finished_ms).not.toBeNull();
            if (scenario === "slow" || scenario === "fetch") {
              expect(
                completedSource.finished_ms! - completedSource.started_ms,
              ).toBeGreaterThan(30_000);
              expect(calls).toHaveLength(1);
              if (scenario === "fetch") {
                expect(completedSource.session_header_preserved).toBe(true);
                expect(fixture.transfers).toHaveLength(1);
                expect(intakeChunks.length).toBeGreaterThan(17);
                expect(
                  intakeChunks.every((item) => item.byte_size <= 65536),
                ).toBe(true);
                expect(intakeChunks[0]!.at).toBeLessThan(
                  completedSource.finished_ms!,
                );
              } else {
                expect(
                  progress.filter((item) => item.received_bytes > 0).length,
                ).toBeGreaterThan(10);
              }
            } else {
              expect(fixture.transfers.map((item) => item.path)).toEqual([
                "/interrupted.pdf",
                "/download.pdf",
              ]);
              expect(fixture.transfers[0]!.interrupted).toBe(true);
              expect(fixture.transfers[0]!.finished_ms).toBeNull();
              expect(calls.map((item) => item.link)).toEqual([
                "Interrupted PDF",
                "Recover PDF",
              ]);
              expect(new Set(calls.map((item) => item.session_id)).size).toBe(
                1,
              );
              expect(
                fixture.requests.filter((path) => path === "/article"),
              ).toHaveLength(1);
            }
          }
          for (const directory of nativeDirectories)
            expect(await measureDirectoryBytes(directory)).toEqual({
              logical: 0,
              allocated: 0,
            });
          expect(
            await measureDirectoryBytes(join(app.files.root, ".staging")),
          ).toEqual({ logical: 0, allocated: 0 });
          expect(fixture.failures).toEqual([]);
          if (scenario === "fetch") expect(nativeDirectories.size).toBe(0);
          else expect(nativeDirectories.size).toBeGreaterThan(0);
          expect(samples.measurements.peak_descendant_count).toBeGreaterThan(0);
          passed = true;
        } finally {
          controller.abort();
          await app?.close();
          await pending?.catch(() => undefined);
          await samples?.stop();
          reader.mockRestore();
          await network.close();
          await fixture.close();
          await writeFile(
            join(evidenceDirectory, "evidence.json"),
            JSON.stringify(
              {
                scenario,
                passed,
                cloak_version: runtime.version,
                playwright_version: "1.55.0",
                generated_stream_mib: mib,
                actual_complete_bytes: inputSize,
                expected_sha256: expectedHash,
                elapsed_ms: performance.now() - started,
                calls,
                source_transfers: fixture.transfers,
                source_requests: fixture.requests,
                native_progress: progress,
                intake_chunks: intakeChunks,
                pdf_reader_checks: readerChecks,
                report,
                temporary_resource_snapshot:
                  app?.execution?.transfers.resources.snapshot(),
                measured_resources: samples?.measurements,
                sample_limits: [
                  "100 ms target sampling can miss short peaks and skips overlapping samples",
                  "RSS is the sum of current Node and all observable descendants, including Cloak and a transient PDF reader; shared pages may be counted more than once",
                  "Processes that are reparented or exit between reads may escape the process-tree sample",
                  "Disk samples stat fixture-owned native originals, Storage staging and publication temporary files; durable candidates, assets and exports are excluded",
                  "Native progress/accounting follows real CDP events and may lag writes by about 500 ms; the ledger peak records reservations and confirmed writes",
                ],
                transport:
                  "all PDF bytes generated and served through backpressure-aware chunks, no sparse transport or whole-file body",
              },
              null,
              2,
            ),
          );
          process.stdout.write(
            `Large Browser ${mib} MiB ${scenario} evidence: ${evidenceDirectory}\n`,
          );
          await rm(home, { recursive: true, force: true });
        }
      },
      240_000,
    );
  },
);
