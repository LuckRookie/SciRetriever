import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseLiteratureId,
  type AcquisitionAttempt,
  type PdfSourceResult,
} from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { createBrowserNetworkAdmission } from "../src/network/browser-admission.js";
import { NetworkBudgetCoordinator } from "../src/network/budget.js";
import { verifyInstalledCloakRuntime } from "../src/configuration/cloak-runtime.js";
import {
  FIXTURE_LITERATURE,
  startWorkbenchFixture,
  workbenchPdf,
} from "../src/workbench/synthetic-fixture.js";
import {
  browserActionCompletionBody,
  closeLoopback,
  createLoopbackBrowserNetwork,
  decodeBrowserModelObservation,
  listenLoopback,
  seedLandingPageLiterature,
  writeOfflineBrowserConfig,
} from "./browser-production-fixture.js";

async function startCrossOriginFixture() {
  const requests: string[] = [];
  let port = 0;
  const server = createServer((request, response) => {
    requests.push(`${request.headers.host}${request.url}`);
    const cdn = `http://cdn.fixture.test:${port}`;
    if (request.headers.host === `cdn.fixture.test:${port}`) {
      if (request.url === "/article.css") {
        response.writeHead(200, { "Content-Type": "text/css" });
        response.end(
          "#article { display: block !important; font: 20px sans-serif; }",
        );
      } else if (request.url === "/article.js") {
        response.writeHead(200, { "Content-Type": "text/javascript" });
        response.end(
          `const link=document.createElement('a');link.href='${cdn}/paper%2Fmain.pdf?token=synthetic%2Fcap&key=synthetic';link.textContent='CDN PDF';document.getElementById('article').append(link);`,
        );
      } else if (
        request.url === "/paper%2Fmain.pdf?token=synthetic%2Fcap&key=synthetic"
      ) {
        response.writeHead(200, { "Content-Type": "application/pdf" });
        response.end(workbenchPdf("", "", false));
      } else {
        response.writeHead(404);
        response.end();
      }
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(
      `<title>Institutional article fixture</title><link rel="stylesheet" href="${cdn}/article.css"><main id="article" style="display:none">Access through the current institutional network. </main><script src="${cdn}/article.js"></script>`,
    );
  });
  port = await listenLoopback(server);
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () => closeLoopback(server),
  };
}

it("refuses loopback in the default production Browser Network policy", async () => {
  const budget = new NetworkBudgetCoordinator();
  const network = createBrowserNetworkAdmission({ budget });
  try {
    await expect(
      network.admitNavigation("http://127.0.0.1:12345/article"),
    ).rejects.toBeDefined();
    await expect(
      network.admitNavigation("https://127.0.0.1/article"),
    ).rejects.toBeDefined();
  } finally {
    await network.proxy.close();
    budget.close();
  }
});

describe.runIf(!!process.env.SCIRETRIEVER_CLOAK_BUNDLE)(
  "formal Browser acquisition on verified Cloak loopback",
  () => {
    it.each(["Download PDF", "View PDF", "CDN PDF"])(
      "commits a primary PDF through %s, formal Completion and real host capture",
      async (linkName) => {
        const runtime = await verifyInstalledCloakRuntime(
          process.env.SCIRETRIEVER_CLOAK_BUNDLE!,
        );
        const home = await mkdtemp(
          join(tmpdir(), "sciretriever-browser-production-"),
        );
        await writeOfflineBrowserConfig(home, {
          modelBaseUrl: "http://127.0.0.1:9/v1",
          modelName: "browser-model",
          profile: "synthetic",
        });
        const fixture =
          linkName === "CDN PDF"
            ? await startCrossOriginFixture()
            : await startWorkbenchFixture();
        const port = Number(new URL(fixture.origin).port);
        const network = createLoopbackBrowserNetwork({
          port,
          maxConcurrency: 4,
          maxHostConcurrency: 4,
          maxResponseBytes: 16 * 1024 * 1024,
        });
        let application:
          | Awaited<ReturnType<typeof createApplication>>
          | undefined;
        try {
          application = await createApplication(home, {
            browserRuntime: runtime,
            ...(await network.startApplicationNetworkOptions()),
            agentTransportFactory:
              () =>
              async ({ body, onDispatched }) => {
                onDispatched?.();
                const observation = decodeBrowserModelObservation(body);
                const download = observation.elements.find(
                  (element) => element.name === linkName,
                );
                const action = download
                  ? {
                      kind: "click-element",
                      element_id: download.element_id,
                      revision: observation.observation_revision,
                    }
                  : { kind: "stop", reason: "budget" };
                return {
                  status: 200,
                  headers: [],
                  body: new TextEncoder().encode(
                    browserActionCompletionBody(action, {
                      model: "browser-model",
                    }),
                  ),
                };
              },
          });
          expect(application.agents.readiness("browser").configured).toBe(true);
          await seedLandingPageLiterature(application, {
            literature: FIXTURE_LITERATURE,
            observationId: "00000000-0000-0000-0000-000000000101",
            provenanceId: "00000000-0000-0000-0000-000000000102",
            sourceRecordId: "fixture-article",
            landingUrl: `${fixture.origin}/article`,
            observedAt: "2026-09-10T00:00:00Z",
          });
          expect(application.databaseCompletion).not.toBeNull();
          const attempts: AcquisitionAttempt[] = [];
          const publications: PdfSourceResult[] = [];
          const report = await application.databaseCompletion!.run(
            {
              selector: {
                kind: "literatures",
                literature_ids: [
                  parseLiteratureId(FIXTURE_LITERATURE.literature_id),
                ],
              },
              goal: "ASSET_READY",
            },
            {
              on_acquisition_attempt: async (_target, _id, attempt) => {
                attempts.push(attempt);
              },
              on_pdf_source_result: async (_target, result) => {
                publications.push(result);
              },
            },
          );
          expect(report.completed, JSON.stringify(report)).toMatchObject([
            { literature_id: FIXTURE_LITERATURE.literature_id },
          ]);
          expect(attempts.filter((a) => a.source === "browser")).toMatchObject([
            { result: "escalated", requested: false },
            { result: "hit", requested: true },
          ]);
          expect(publications).toMatchObject([
            {
              result: "obtained",
              source: "browser",
              stage: "browser",
              receipt_id: expect.any(String),
            },
          ]);
          expect(
            (await application.library.detail(FIXTURE_LITERATURE.literature_id))
              .primary_pdf?.article_identity_status,
          ).toBe("unverified");
          expect(
            await application.database.hasAutomaticPdfExhaustion(
              FIXTURE_LITERATURE.literature_id,
            ),
          ).toBe(false);
          if ("requests" in fixture) {
            expect(fixture.requests).toEqual(
              expect.arrayContaining([
                `127.0.0.1:${port}/article`,
                `cdn.fixture.test:${port}/article.css`,
                `cdn.fixture.test:${port}/article.js`,
                `cdn.fixture.test:${port}/paper%2Fmain.pdf?token=synthetic%2Fcap&key=synthetic`,
              ]),
            );
          }
        } finally {
          await application?.close();
          await network.close();
          await fixture.close();
          await rm(home, { recursive: true, force: true });
        }
      },
      90_000,
    );
  },
);
