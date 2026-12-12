import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { parseLiterature } from "@sciretriever/contracts";
import {
  createApplication,
  type Application,
} from "../src/bootstrap/application.js";
import { browserDecisionFixture } from "./browser-decision-fixture.js";
import { exportArtifact } from "../src/entry/artifact-export.js";
import { BrowserArticleScheduler } from "../src/entry/browser-scheduler.js";
import { verifyInstalledCloakRuntime } from "../src/configuration/cloak-runtime.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import {
  FIXTURE_LITERATURE,
  workbenchPdf,
} from "../src/workbench/synthetic-fixture.js";
import {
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

type Scenario = "cooldown" | "retry-after" | "no-retry-after";
const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(at: number): Promise<void> {
  await delay(Math.max(0, at - performance.now()));
}

it
  .runIf(Boolean(process.env.SCIRETRIEVER_CLOAK_BUNDLE))
  .each<Scenario>(["cooldown", "retry-after", "no-retry-after"])(
  "enforces real shared platform %s through the formal Application and Cloak",
  async (scenario) => {
    const home = await mkdtemp(
      join(tmpdir(), "sciretriever-policy-production-"),
    );
    const papers = (["a", "b", "c"] as const).map((name, index) => ({
      name,
      host: name === "c" ? "independent-policy.test" : "publisher-policy.test",
      literature: parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: `00000000-0000-0000-0000-00000000970${index}`,
        meta_literature_id: `10000000-0000-0000-0000-00000000970${index}`,
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title: `Policy article ${name}`,
          identifiers: [{ namespace: "doi", value: `10.1000/policy-${name}` }],
        },
      }),
      bytes: workbenchPdf(`10.1000/policy-${name}`, "published"),
    }));
    const requests: { article: string; path: string; at_ms: number }[] = [];
    const calls: { article: string; at_ms: number }[] = [];
    const nativeTerminals = new Map<string, number>();
    const schedulers = new Set<BrowserArticleScheduler>();
    const deliver = BrowserArticleScheduler.prototype.deliver;
    const deliverySpy = vi
      .spyOn(BrowserArticleScheduler.prototype, "deliver")
      .mockImplementation(function (this: BrowserArticleScheduler, ...args) {
        schedulers.add(this);
        return deliver.apply(this, args);
      });
    const fixtureFailures: string[] = [];
    let throttleAt: number | undefined;
    let sourceEof: number | undefined;
    const slow = createGate();
    const origin = createServer((request, response) => {
      const path = request.url ?? "";
      const name = /^\/(?:article|paper)\/([abc])(?:\.pdf)?$/u.exec(path)?.[1];
      const paper = papers.find((item) => item.name === name);
      requests.push({
        article: name ?? "other",
        path,
        at_ms: performance.now(),
      });
      if (!paper) {
        response.writeHead(404);
        response.end();
        return;
      }
      if (path.startsWith("/article/")) {
        const first =
          requests.filter((item) => item.path === path).length === 1;
        if (paper.name === "a" && scenario !== "cooldown" && first) {
          throttleAt = performance.now();
          response.writeHead(429, {
            "content-type": "text/html",
            ...(scenario === "retry-after" ? { "retry-after": "1" } : {}),
          });
          response.end("<title>Busy</title><main>Try later.</main>");
          return;
        }
        response.writeHead(200, { "content-type": "text/html" });
        response.end(
          `<title>${paper.literature.metadata.title}</title><main><h1>${paper.literature.metadata.title}</h1><a href="/paper/${paper.name}.pdf" download>Download PDF</a></main>`,
        );
        return;
      }
      response.writeHead(200, {
        "content-type": "application/pdf",
        "content-disposition": "attachment; filename=policy.pdf",
        "content-length": paper.bytes.length,
      });
      if (scenario === "cooldown" && paper.name === "a") {
        response.write(paper.bytes.slice(0, 100));
        void slow.promise.then(() => {
          if (response.destroyed) return;
          sourceEof = performance.now();
          response.end(paper.bytes.slice(100));
        });
      } else response.end(paper.bytes);
    });
    const port = await listenLoopback(origin);
    const model = createServer((request, response) => {
      void (async () => {
        const { observation } = await readBrowserModelRequest(request);
        const paper = papers.find(
          (item) => item.literature.literature_id === observation.article_id,
        )!;
        calls.push({ article: paper.name, at_ms: performance.now() });
        const pdf = observation.elements.find(
          (element) => element.name === "Download PDF",
        );
        const action = pdf
          ? {
              kind: "click-element",
              element_id: pdf.element_id,
              revision: observation.observation_revision,
            }
          : { kind: "stop", reason: "user" };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(browserActionCompletionBody(action));
      })().catch((error: unknown) => {
        fixtureFailures.push(error instanceof Error ? error.name : "unknown");
        response.destroy();
      });
    });
    const modelPort = await listenLoopback(model);
    const network = createLoopbackBrowserNetwork({ port });
    let app: Application | undefined;
    let pending:
      | ReturnType<NonNullable<Application["databaseCompletion"]>["run"]>
      | undefined;
    const cancel = new AbortController();
    const workbench = new ProductionWorkbenchSession(
      papers[0]!.literature.literature_id,
      (o, f, s, g, t, h, feedback, lifecycle) =>
        browserDecisionFixture(app!.agents)(
          o,
          f,
          s,
          g,
          t,
          h,
          feedback,
          lifecycle,
        ),
    );
    const registered = workbench.registered.bind(workbench);
    vi.spyOn(workbench, "registered").mockImplementation((execution, input) => {
      const completed = execution.transferCompleted.bind(execution);
      vi.spyOn(execution, "transferCompleted").mockImplementation((id) => {
        nativeTerminals.set(input.literature_id, performance.now());
        completed(id);
      });
      return registered(execution, input);
    });
    try {
      await writeOfflineBrowserConfig(home, {
        modelBaseUrl: `http://127.0.0.1:${modelPort}/v1`,
        profile: "policy-fixture",
      });
      app = await createApplication(home, {
        browserRuntime: await verifyInstalledCloakRuntime(
          process.env.SCIRETRIEVER_CLOAK_BUNDLE!,
        ),
        ...(await network.startApplicationNetworkOptions()),
        browserCollaboration: workbench,
      });
      for (const [index, paper] of papers.entries()) {
        await seedLandingPageLiterature(app, {
          literature: paper.literature,
          observationId: `20000000-0000-0000-0000-00000000970${index}`,
          provenanceId: `30000000-0000-0000-0000-00000000970${index}`,
          sourceRecordId: paper.name,
          landingUrl: `http://${paper.host}:${port}/article/${paper.name}`,
        });
      }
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
        { signal: cancel.signal },
      );
      void pending.catch(() => undefined);
      const bRequests = () => requests.filter((item) => item.article === "b");
      const asset = async (name: string) =>
        (await app!.database.currentFacts(
          papers.find((paper) => paper.name === name)!.literature.literature_id,
        ))!.primary_asset;
      await expect.poll(() => asset("c"), { timeout: 30_000 }).not.toBeNull();
      expect(bRequests()).toEqual([]);
      let boundary: number;
      if (scenario === "cooldown") {
        await expect
          .poll(() => requests.some((item) => item.path === "/paper/a.pdf"), {
            timeout: 30_000,
          })
          .toBe(true);
        expect(await asset("a")).toBeNull();
        expect(nativeTerminals.has(papers[0]!.literature.literature_id)).toBe(
          false,
        );
        slow.release();
        await expect
          .poll(
            () => nativeTerminals.has(papers[0]!.literature.literature_id),
            { timeout: 20_000 },
          )
          .toBe(true);
        boundary = nativeTerminals.get(papers[0]!.literature.literature_id)!;
        await until(boundary + 29_900);
        expect(bRequests()).toEqual([]);
        expect(sourceEof).toBeDefined();
      } else {
        expect(throttleAt).toBeDefined();
        boundary = throttleAt!;
        await until(boundary + 59_900);
        expect(bRequests()).toEqual([]);
        expect(
          requests.filter((item) => item.path === "/article/a"),
        ).toHaveLength(1);
      }
      await expect
        .poll(() => bRequests().length, { timeout: 20_000 })
        .toBeGreaterThan(0);
      const firstB = bRequests()[0]!.at_ms;
      expect(firstB - boundary).toBeGreaterThanOrEqual(
        scenario === "cooldown" ? 30_000 : 60_000,
      );
      const report = await pending;
      const expectedNames =
        scenario === "no-retry-after" ? ["b", "c"] : ["a", "b", "c"];
      expect(report.completed).toHaveLength(expectedNames.length);
      if (scenario === "no-retry-after") {
        expect(report.failed).toMatchObject([
          {
            literature_id: papers[0]!.literature.literature_id,
            failure: { code: "pdf-browser-rate-limited" },
          },
        ]);
        expect(
          requests.filter((item) => item.path === "/article/a"),
        ).toHaveLength(1);
        expect(calls.some((item) => item.article === "a")).toBe(false);
      } else expect(report.failed).toEqual([]);
      if (scenario === "retry-after") {
        const retries = requests.filter((item) => item.path === "/article/a");
        expect(retries).toHaveLength(2);
        expect(retries[1]!.at_ms - throttleAt!).toBeGreaterThanOrEqual(60_000);
      }
      await mkdir(join(home, "exports"));
      for (const paper of papers) {
        expect(
          await app.database.hasAutomaticPdfExhaustion(
            paper.literature.literature_id,
          ),
        ).toBe(false);
        if (!expectedNames.includes(paper.name)) continue;
        const primary = (await asset(paper.name))!;
        const hash = createHash("sha256").update(paper.bytes).digest("hex");
        expect(primary.sha256).toBe(hash);
        expect(
          (await app.library.detail(paper.literature.literature_id)).primary_pdf
            ?.article_identity_status,
        ).toBe("unverified");
        const target = join(home, "exports", `${paper.name}.pdf`);
        await exportArtifact(app.literatureArtifacts, primary, target);
        expect((await hashByteChunks(createReadStream(target))).sha256).toBe(
          hash,
        );
      }
      expect(
        app.execution!.transfers.resources.snapshot().temporary_bytes,
      ).toBe(0);
      await expect
        .poll(() => [...schedulers].map((scheduler) => scheduler.snapshot()), {
          timeout: 20_000,
        })
        .toEqual([{ sessions: 0, queued: 0, workers: 0, platform_active: 0 }]);
      await app.close();
      expect([...schedulers].map((scheduler) => scheduler.snapshot())).toEqual([
        { sessions: 0, queued: 0, workers: 0, platform_active: 0 },
      ]);
      const resourcesAfterClose = app.execution!.transfers.resources.snapshot();
      expect(resourcesAfterClose).toMatchObject({
        temporary_bytes: 0,
        pending_write_bytes: 0,
        native_bytes: 0,
        staging_bytes: 0,
        preparation_bytes: 0,
      });
      expect(fixtureFailures).toEqual([]);
      const evidence = await mkdtemp(
        join(tmpdir(), "sciretriever-policy-evidence-"),
      );
      await writeFile(
        join(evidence, "evidence.json"),
        JSON.stringify(
          {
            passed: true,
            scenario,
            requests,
            calls,
            source_eof_ms: sourceEof ?? null,
            native_terminals: [...nativeTerminals],
            throttle_at_ms: throttleAt ?? null,
            first_b_ms: firstB,
            wait_after_boundary_ms: firstB - boundary,
            report,
            resources: app.execution!.transfers.resources.snapshot(),
            scheduler_after_close: [...schedulers][0]!.snapshot(),
            resources_after_close: resourcesAfterClose,
            fixture_failures: fixtureFailures,
          },
          null,
          2,
        ),
      );
      process.stdout.write(`Browser policy evidence: ${evidence}\n`);
    } finally {
      slow.release();
      cancel.abort();
      await app?.close();
      await pending?.catch(() => undefined);
      await workbench.close();
      deliverySpy.mockRestore();
      await network.close();
      await closeLoopback(origin, model);
      await rm(home, { recursive: true, force: true });
    }
  },
  240_000,
);
