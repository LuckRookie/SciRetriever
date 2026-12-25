import { pathToFileURL } from "node:url";
import { createMetadataOperations } from "../../server/src/entry/metadata-operations.js";
import {
  workbenchTestAccess,
  loginWorkbenchPage,
} from "../../server/test/workbench-auth-fixture.js";
import { readingAssets } from "./reading-assets-fixture.js";
import { chromium } from "playwright";
import {
  parseLiterature,
  type ProcessorBatchRequest,
} from "@sciretriever/contracts";
import { processorFixture as coreProcessingFixture } from "../../server/test/processor-fixture.js";
import { createQueryApplication } from "../../server/src/bootstrap/application.js";
import {
  processorHttpAdapters,
  taskHttpAdapters,
} from "../../server/src/bootstrap/workbench.js";
import {
  startWorkbenchHttp,
  type WorkbenchStaticAsset,
  type WorkbenchHttpOptions,
} from "../../server/src/workbench/http.js";
import { ProductionWorkbenchSession } from "../../server/src/workbench/production-session.js";
import {
  createSharedShowValidator,
  SharedViewService,
} from "../../server/src/workbench/shared-view.js";
import { machineBusinessRoutes } from "../../server/src/bootstrap/machine-routes.js";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";

export const missingId = "00000000-0000-0000-0000-000000005101";
/**
 * Runs the archive build with no layers runtime, so the orchestrator skips
 * the `layers` step as a runtime without it does.
 */
async function withoutLayers<T>(
  app: { archiveLayers?: unknown },
  run: () => Promise<T>,
): Promise<T> {
  const kept = Object.getOwnPropertyDescriptor(app, "archiveLayers");
  if (!kept?.configurable)
    throw new Error("The application's layers runtime cannot be set aside");
  Object.defineProperty(app, "archiveLayers", { ...kept, value: undefined });
  try {
    return await run();
  } finally {
    Object.defineProperty(app, "archiveLayers", kept);
  }
}
export async function workspace(
  analysisModel = true,
  setup?: (
    env: Awaited<ReturnType<typeof coreProcessingFixture>>,
  ) => Promise<void>,
  options?: {
    assets: ReadonlyMap<string, WorkbenchStaticAsset>;
    path?: string;
    ready?: string;
    configuration?: (
      env: Awaited<ReturnType<typeof coreProcessingFixture>>,
    ) => NonNullable<WorkbenchHttpOptions["configuration"]>;
    /** Reader translation is served (its models from the fixture's configuration); default true. */
    translation?: boolean;
    /** Options of the application fixture, such as fake metadata sources. */
    core?: Parameters<typeof coreProcessingFixture>[0];
    /**
     * Whether the paper is built with its reading layers (ADR 0069/0070, an
     * annotated copy in the reader); default true. False builds a paper
     * without them, as one whose layers step did not run.
     */
    layers?: boolean;
  },
) {
  if (!options?.assets)
    throw new Error("Workspace fixture requires production React assets");
  const env = await coreProcessingFixture(options.core);
  if (options.layers === false) {
    // Every build of this workspace, a test's later ones included.
    const build = env.build;
    env.build = (request) => withoutLayers(env.app, () => build(request));
  }
  const dispose: (() => Promise<void>)[] = [() => env.close()];
  const close = async () => {
    for (const action of dispose.reverse()) await action();
  };
  try {
    await env.app.database.putLiterature(
      parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: missingId,
        meta_literature_id: "00000000-0000-0000-0000-000000005102",
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title: "Unparsed source",
          identifiers: [],
        },
      }),
    );
    // Both papers are in hand: the library lists the collected papers
    // (ADR 0065 §2), and this one was never parsed or opened.
    await env.app.database.collectLiteratures([missingId]);
    env.setText(
      "# Measurements\nThe measured energy was 4.2 eV.\n\n## Context\nA separate discussion.\n",
    );
    if (setup) await setup(env);
    const parsed = await env.build(env.parseRequest);
    if (!analysisModel) {
      await env.disableAnalysis();
      await env.reopen();
    }
    env.setModel((input) => ({
      answer: true,
      source_ids: [input.segments![0]!.segment_id],
      reason: null,
    }));
    // As the workbench does: its reads see a translation being made (ADR 0089).
    const query = await createQueryApplication(env.home, {
      ...("translating" in env.app ? { translating: env.app.translating } : {}),
    } as Parameters<typeof createQueryApplication>[1]);
    dispose.push(() => query.close());
    const session = new ProductionWorkbenchSession(null, async () => {
      throw new Error("unexpected browser action");
    });
    dispose.push(() => session.close());
    // 共同视野: the service's own, so a test can send a “给你看” as an Agent.
    const sharedView = await SharedViewService.create({
      home: env.home,
      validator: createSharedShowValidator(env.app),
    });
    dispose.push(() => sharedView.close());
    const assets = new Map<string, WorkbenchStaticAsset>(await readingAssets());
    for (const [path, asset] of options.assets) assets.set(path, asset);
    const server = await startWorkbenchHttp({
      access: workbenchTestAccess,
      ...taskHttpAdapters(env.app),
      session,
      sharedView,
      maintenance: env.app.maintenance!,
      query: {
        application: query,
        maintenance: env.app.maintenance!,
        ...processorHttpAdapters(env.app),
      },
      library: {
        queries: env.app.library,
        artifacts: env.app.literatureArtifacts,
      },
      // Bibliography import is local and network-free, so the real one runs.
      importBibliography: createMetadataOperations(env.app).importBibliography,
      // Web-key machine routes and import sessions are the real owners.
      artifactDirectory: pathToFileURL(`${env.home}/`),
      machine: {
        routes: machineBusinessRoutes(
          env.app,
          query,
          pathToFileURL(`${env.home}/`),
          { sharedView },
        ),
      },
      assets,
      ...(options?.configuration
        ? { configuration: options.configuration(env) }
        : {}),
      // As the application serves it; a selection is never translated unasked.
      ...(options?.translation === false
        ? {}
        : { translation: env.app.translation }),
    });
    dispose.push(() => server.close());
    const browser = await chromium.launch({
      ...(process.env.SCIRETRIEVER_BROWSER_EXECUTABLE
        ? { executablePath: process.env.SCIRETRIEVER_BROWSER_EXECUTABLE }
        : {}),
      headless: true,
    });
    dispose.push(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1440, height: 1000 },
      reducedMotion:
        process.env.SCIRETRIEVER_REDUCED_MOTION === "reduce"
          ? "reduce"
          : "no-preference",
    });
    page.setDefaultTimeout(20_000);
    const errors: string[] = [],
      submissions: ProcessorBatchRequest[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      if (
        new URL(request.url()).pathname ===
        "/api/v1/maintenance/processor-submit"
      )
        submissions.push(
          (request.postDataJSON() as { request: ProcessorBatchRequest })
            .request,
        );
    });
    await loginWorkbenchPage(page, server.origin);
    await page.goto(server.origin + (options?.path ?? ""));
    await page
      .locator(options.ready ?? ".paper-row")
      .first()
      .waitFor();
    return {
      env,
      sharedView,
      page,
      parsed,
      setupCalls: { parser: env.parseCalls, model: env.modelCalls },
      submissions,
      errors,
      close,
      origin: server.origin,
      browser,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
