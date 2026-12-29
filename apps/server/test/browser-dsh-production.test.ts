import { DatabaseSync } from "node:sqlite";
import { workbenchTestAccess } from "./workbench-auth-fixture.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadImage } from "@napi-rs/canvas";
import { expect, it } from "vitest";
import {
  parseLiterature,
  type WorkbenchObservation,
} from "@sciretriever/contracts";
import {
  createApplication,
  type Application,
} from "../src/bootstrap/application.js";
import {
  agentFramesDirectory,
  readBrowserFrame,
} from "../src/application/browser-steps.js";
import { readBrowserSteps } from "../src/storage/sqlite/browser-steps-engine.js";
import { withActivity } from "../src/logging/activity.js";
import { startProductionWorkbench } from "../src/bootstrap/workbench.js";
import { verifyInstalledCloakRuntime } from "../src/configuration/cloak-runtime.js";
import {
  FIXTURE_LITERATURE,
  workbenchPdf,
} from "../src/workbench/synthetic-fixture.js";
import {
  BROWSER_FIXTURE_MIB,
  attachProductionWorkbenchClient,
  browserActionCompletionBody,
  closeLoopback,
  createGate,
  createLoopbackBrowserNetwork,
  hashByteChunks,
  listenLoopback,
  readBrowserModelRequest,
  seedLandingPageLiterature,
  writeOfflineBrowserConfig,
} from "./browser-production-fixture.js";

it.runIf(Boolean(process.env.SCIRETRIEVER_CLOAK_BUNDLE))(
  "runs one production DSH article history through human control, background transfer failure and sibling publication",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-dsh-production-"));
    const firstModel = createGate();
    const slowDownload = createGate();
    const papers = (["a", "b"] as const).map((name, index) => ({
      name,
      literature: parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: `00000000-0000-0000-0000-00000000870${index}`,
        meta_literature_id: `10000000-0000-0000-0000-00000000870${index}`,
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title: `DSH article ${name}`,
          identifiers: [{ namespace: "doi", value: `10.1000/dsh-${name}` }],
        },
      }),
      bytes: workbenchPdf(`10.1000/dsh-${name}`, "published"),
    }));
    const pageRequests: { article: string; path: string }[] = [];
    const calls: {
      article: string;
      observation: WorkbenchObservation;
      wire: {
        messages: readonly {
          role: string;
          content: unknown;
          tool_call_id?: string;
        }[];
      };
    }[] = [];
    const fixtureErrors: unknown[] = [];
    let aDownloads = 0;
    const origin = createServer((request, response) => {
      const article = (request.headers.host ?? "").startsWith("a-dsh.test:")
        ? "a"
        : "b";
      const paper = papers.find((item) => item.name === article)!;
      pageRequests.push({ article, path: request.url ?? "" });
      if (request.url === "/article") {
        response.writeHead(200, { "content-type": "text/html" });
        response.end(
          `<title>${paper.literature.metadata.title}</title><main><h1>${paper.literature.metadata.title}</h1><a href="/download-page">Open download page</a></main>`,
        );
      } else if (request.url === "/download-page") {
        response.writeHead(200, { "content-type": "text/html" });
        response.end(
          `<title>${paper.literature.metadata.title}</title><main><h1>${paper.literature.metadata.title}</h1><a href="/paper.pdf" download>Download PDF</a></main>`,
        );
      } else if (request.url === "/paper.pdf") {
        response.writeHead(200, {
          "content-type": "application/pdf",
          "content-disposition": "attachment; filename=article.pdf",
          "content-length": paper.bytes.length,
        });
        if (article === "a" && ++aDownloads === 1) {
          response.write(paper.bytes.slice(0, 100));
          void slowDownload.promise.then(() => response.destroy());
        } else response.end(paper.bytes);
      } else {
        response.writeHead(404);
        response.end();
      }
    });
    const port = await listenLoopback(origin);
    const model = createServer((request, response) => {
      void (async () => {
        const { wire, observation } =
          await readBrowserModelRequest<(typeof calls)[number]["wire"]>(
            request,
          );
        const article = papers.find(
          (paper) => paper.literature.literature_id === observation.article_id,
        )!.name;
        calls.push({ article, observation, wire });
        if (
          article === "a" &&
          calls.filter((call) => call.article === "a").length === 1
        )
          await firstModel.promise;
        if (response.destroyed) return;
        const element =
          observation.elements.find((item) => item.name === "Download PDF") ??
          observation.elements.find(
            (item) => item.name === "Open download page",
          );
        const action = element
          ? {
              kind: "click-element",
              element_id: element.element_id,
              revision: observation.observation_revision,
            }
          : {
              kind: "wait-for-change",
              timeout_ms: 100,
              revision: observation.observation_revision,
            };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          browserActionCompletionBody(action, {
            includeAssistantRole: true,
            promptTokens: 10,
            completionTokens: 5,
          }),
        );
      })().catch((error: unknown) => {
        fixtureErrors.push(error);
        response.destroy();
      });
    });
    const modelPort = await listenLoopback(model);
    const network = createLoopbackBrowserNetwork({
      port,
      maxConcurrency: 8,
      maxHostConcurrency: 8,
      maxResponseBytes: 16 * BROWSER_FIXTURE_MIB,
    });
    let seed: Application | undefined;
    let workbench:
      | Awaited<ReturnType<typeof startProductionWorkbench>>
      | undefined;
    let pending: Promise<unknown> | undefined;
    const cohort = new AbortController();
    try {
      await writeOfflineBrowserConfig(home, {
        modelBaseUrl: `http://127.0.0.1:${modelPort}/v1`,
        profile: "dsh-fixture",
        includePaths: true,
      });
      seed = await createApplication(home, {});
      for (const [index, paper] of papers.entries()) {
        await seedLandingPageLiterature(seed, {
          literature: paper.literature,
          observationId: `20000000-0000-0000-0000-00000000870${index}`,
          provenanceId: `30000000-0000-0000-0000-00000000870${index}`,
          sourceRecordId: paper.name,
          landingUrl: `http://${paper.name}-dsh.test:${port}/article`,
          observedAt: "2026-10-13T00:00:00Z",
        });
      }
      await seed.close();
      seed = undefined;
      workbench = await startProductionWorkbench({
        access: workbenchTestAccess,
        home,
        literature_id: papers[0]!.literature.literature_id,
        assets: new Map([
          [
            "/",
            {
              contentType: "text/html",
              body: new TextEncoder().encode(
                "<main>DSH production fixture</main>",
              ),
            },
          ],
        ]),
        configurationProbeSeams: { browser_site_factory: async () => null },
        applicationOptions: {
          browserRuntime: await verifyInstalledCloakRuntime(
            process.env.SCIRETRIEVER_CLOAK_BUNDLE!,
          ),
          ...(await network.startApplicationNetworkOptions()),
        },
      });
      const app = workbench.application;
      const { client, view, post } = await attachProductionWorkbenchClient(
        workbench.origin,
        {
          formatPostError: ({ path, status, requested, result, clientId }) => {
            const current = workbench!.session.view(clientId);
            return JSON.stringify(
              {
                path,
                status,
                code: result.code,
                requested,
                current: {
                  control_epoch: current.control.epoch,
                  page_id: current.observation?.page_id,
                  document_generation: current.observation?.document_generation,
                  observation_revision:
                    current.observation?.observation_revision,
                  viewport_revision: current.observation?.viewport_revision,
                  loading: current.observation?.loading,
                  partial: current.observation?.partial,
                  error: current.error,
                },
              },
              null,
              2,
            );
          },
        },
      );
      await app.jobs!.createJob({
        job_id: "dsh-job",
        target_kind: "selector",
        selector: { schema_version: 1, goal: "pdf" },
        policy_version: "fixture",
        policy: {},
        idempotency_key: "dsh-job",
      });
      pending = withActivity({ job_id: "dsh-job" }, () =>
        app.databaseCompletion!.run(
          {
            selector: {
              kind: "literatures",
              literature_ids: papers.map(
                (paper) => paper.literature.literature_id,
              ),
            },
            goal: "ASSET_READY",
          },
          { signal: cohort.signal },
        ),
      );
      void pending.catch(() => undefined);
      await expect
        .poll(() => calls.filter((call) => call.article === "a").length, {
          timeout: 30_000,
        })
        .toBe(1);
      const listed = await view();
      const sidA = listed.sessions!.find(
        (session) => session.article_id === papers[0]!.literature.literature_id,
      )!.session_id;
      const selected = await post("/api/sessions/select", { session_id: sidA });
      const takeover = await post("/api/control", {
        kind: "takeover",
        session_id: sidA,
        article_id: selected.article_id,
        control_epoch: selected.control.epoch,
      });
      // Takeover returns a new control binding, not a refreshed page observation.
      // Re-selecting the same session waits for its human-side observation before
      // constructing the single command; stale commands must still be rejected.
      const human = await post("/api/sessions/select", { session_id: sidA });
      expect(human).toMatchObject({
        session_id: sidA,
        article_id: selected.article_id,
        control: {
          controller_id: client.client_id,
          epoch: takeover.control.epoch,
        },
        observation: {
          page_id: takeover.observation!.page_id,
          document_generation: takeover.observation!.document_generation,
          loading: false,
          partial: false,
        },
      });
      const observed = human.observation!;
      const link = observed.elements.find(
        (element) => element.name === "Open download page",
      )!;
      expect(link).toBeDefined();
      const moved = await post("/api/action", {
        session_id: sidA,
        page_id: observed.page_id,
        document_generation: observed.document_generation,
        observation_revision: observed.observation_revision,
        viewport_revision: observed.viewport_revision,
        control_epoch: human.control.epoch,
        request_id: `human-${randomUUID()}`,
        input: {
          kind: "click-element",
          element_id: link.element_id,
          revision: observed.observation_revision,
        },
      });
      firstModel.release();
      const released = await post("/api/control", {
        kind: "release",
        session_id: sidA,
        article_id: selected.article_id,
        control_epoch: moved.control.epoch,
      });
      await post("/api/guidance", {
        session_id: sidA,
        article_id: selected.article_id,
        control_epoch: released.control.epoch,
        guidance_id: "guidance-a",
        text: "Use the visible Download PDF control on this article.",
      });
      await expect.poll(() => aDownloads, { timeout: 30_000 }).toBe(1);
      await expect
        .poll(
          async () =>
            (await app.database.currentFacts(
              papers[1]!.literature.literature_id,
            ))!.primary_asset,
          { timeout: 30_000 },
        )
        .not.toBeNull();
      expect(
        (await app.database.currentFacts(papers[0]!.literature.literature_id))!
          .primary_asset,
      ).toBeNull();
      // A's native writer is still pending while B has completed formal publication.
      expect(
        app.execution!.transfers.resources.snapshot().native_bytes,
      ).toBeGreaterThan(0);
      slowDownload.release();
      const report = (await pending) as {
        completed: readonly { literature_id: string }[];
      };
      expect(report.completed).toHaveLength(2);
      expect(aDownloads).toBe(2);
      expect(
        pageRequests.filter(
          (request) =>
            request.article === "a" && request.path === "/download-page",
        ),
      ).toHaveLength(1);
      const aCalls = calls.filter((call) => call.article === "a");
      const bCalls = calls.filter((call) => call.article === "b");
      expect(
        new Set(aCalls.map((call) => call.observation.session_id)),
      ).toEqual(new Set([sidA]));
      const aHistory = JSON.stringify(aCalls.at(-1)!.wire);
      expect(aHistory).toContain("human-action");
      expect(aHistory).toContain("transfer-failed");
      expect(aHistory).toContain("Use the visible Download PDF control");
      expect(aHistory).toContain("browser-action-applied");
      expect(aHistory).not.toContain("DSH article b");
      expect(JSON.stringify(bCalls.at(-1)!.wire)).not.toContain("guidance-a");
      expect(
        bCalls.some((call) =>
          call.wire.messages.some(
            (message) =>
              message.role === "tool" && Boolean(message.tool_call_id),
          ),
        ),
      ).toBe(true);
      expect(
        (await view()).guidance?.find(
          (guidance) => guidance.guidance_id === "guidance-a",
        )?.state,
      ).toBe("consumed");
      for (const paper of papers) {
        const asset = (await app.library.detail(paper.literature.literature_id))
          .primary_pdf!.asset;
        const { sha256: actual } = await app.literatureArtifacts.withArtifact(
          asset,
          hashByteChunks,
        );
        expect(actual).toBe(
          createHash("sha256").update(paper.bytes).digest("hex"),
        );
      }
      const readKept = () => {
        const catalog = new DatabaseSync(join(home, "catalog.sqlite"), {
          readOnly: true,
        });
        try {
          return readBrowserSteps(catalog, {
            job_id: "dsh-job",
            literature_id: papers[0]!.literature.literature_id,
            used_until: null,
            now: new Date().toISOString(),
          }).steps;
        } finally {
          catalog.close();
        }
      };
      await expect
        .poll(() => readKept().at(-1)?.label, { timeout: 20_000 })
        .toBe("published");
      const kept = readKept();
      const person = kept.filter((step) => step.actor === "human");
      expect(person).toMatchObject([{ kind: "click-element" }]);
      expect(person[0]!.frame).toBeUndefined();
      const clicked = kept.filter(
        (step) => step.actor === "agent" && step.kind === "click-element",
      );
      expect(clicked.length).toBeGreaterThan(0);
      for (const step of clicked) {
        const bytes = await readBrowserFrame(
          agentFramesDirectory(join(home, "catalog.sqlite")),
          { session_id: step.session_id, frame: step.frame! },
        );
        const image = await loadImage(Buffer.from(bytes!));
        // The picture covers the viewport the point is in.
        expect(image.width / image.height).toBeCloseTo(
          step.viewport!.width / step.viewport!.height,
          1,
        );
        expect(step.point!.x).toBeLessThan(step.viewport!.width);
      }
      expect(kept.map((step) => step.kind)).toContain("download-failed");
      expect(fixtureErrors).toEqual([]);
    } finally {
      cohort.abort();
      firstModel.release();
      slowDownload.release();
      await workbench?.close();
      await seed?.close();
      await pending?.catch(() => undefined);
      await network.close();
      await closeLoopback(model, origin);
      await rm(home, { recursive: true, force: true });
    }
  },
  180_000,
);
