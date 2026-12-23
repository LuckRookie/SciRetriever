import {
  workbenchTestAccess,
  loginWorkbenchPage,
} from "./workbench-auth-fixture.js";
import { mkdtemp, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { nextAssets } from "../../web/test/next-workspace-fixture.js";
import {
  readerNavigation,
  readerPanel,
  readerToLibrary,
} from "../../web/test/reader-controls.js";
import { readingAssets } from "../../web/test/reading-assets-fixture.js";
import { chromium, type Browser } from "playwright";
import { parseLiterature, parseWorkbenchView } from "@sciretriever/contracts";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { startProductionWorkbench } from "../src/bootstrap/workbench.js";
import { verifyInstalledCloakRuntime } from "../src/configuration/cloak-runtime.js";
import {
  FIXTURE_LITERATURE,
  startWorkbenchFixture,
} from "../src/workbench/synthetic-fixture.js";
import {
  browserActionCompletionBody,
  createGate,
  createLoopbackBrowserNetwork,
  decodeBrowserModelObservation,
  seedLandingPageLiterature,
  writeOfflineBrowserConfig,
} from "./browser-production-fixture.js";

const SECOND_LITERATURE = parseLiterature({
  ...FIXTURE_LITERATURE,
  literature_id: "00000000-0000-0000-0000-000000000003",
  meta_literature_id: "00000000-0000-0000-0000-000000000004",
});

it.runIf(!!process.env.SCIRETRIEVER_CLOAK_BUNDLE)(
  "connects explicit HTTP acquisition, live control and human capture to the same production article flow",
  async () => {
    const runtime = await verifyInstalledCloakRuntime(
      process.env.SCIRETRIEVER_CLOAK_BUNDLE!,
    );
    const home = await mkdtemp(join(tmpdir(), "sciretriever-collaboration-"));
    await writeOfflineBrowserConfig(home, {
      modelBaseUrl: "http://127.0.0.1:9/v1",
      modelName: "browser-model",
      profile: "synthetic",
      includePaths: true,
    });
    const fixture = await startWorkbenchFixture();
    const port = Number(new URL(fixture.origin).port);
    const network = createLoopbackBrowserNetwork({
      port,
      maxConcurrency: 4,
      maxHostConcurrency: 4,
      maxResponseBytes: 16 * 1024 * 1024,
    });
    let workbench:
      | Awaited<ReturnType<typeof startProductionWorkbench>>
      | undefined;
    let uiBrowser: Browser | undefined;
    let seed: Awaited<ReturnType<typeof createApplication>> | undefined;
    const modelGate = createGate();
    const secondModelGate = createGate();
    const thirdModelGate = createGate();
    let modelCalls = 0;
    try {
      seed = await createApplication(home, {
        browserHost: () => null,
      });
      for (const [index, literature] of [
        FIXTURE_LITERATURE,
        SECOND_LITERATURE,
      ].entries()) {
        await seedLandingPageLiterature(seed, {
          literature,
          observationId: `00000000-0000-0000-0000-00000000020${index * 2 + 1}`,
          provenanceId: `00000000-0000-0000-0000-00000000020${index * 2 + 2}`,
          sourceRecordId: "fixture-article",
          landingUrl: `${fixture.origin}/article`,
          observedAt: "2026-09-10T00:00:00Z",
        });
      }
      await seed.close();
      seed = undefined;
      const assets = new Map(await readingAssets());
      for (const [path, value] of await nextAssets()) assets.set(path, value);
      workbench = await startProductionWorkbench({
        access: workbenchTestAccess,
        home,
        literature_id: FIXTURE_LITERATURE.literature_id,
        assets,
        configurationProbeSeams: { browser_site_factory: async () => null },
        applicationOptions: {
          browserRuntime: runtime,
          ...(await network.startApplicationNetworkOptions()),
          agentTransportFactory:
            () =>
            async ({ body }) => {
              modelCalls += 1;
              const observation = decodeBrowserModelObservation(body);
              // Both calls intentionally ignore AbortSignal. Their stale returns
              // must never dispatch after a human takes control.
              await (modelCalls === 1
                ? modelGate.promise
                : modelCalls === 2
                  ? secondModelGate.promise
                  : thirdModelGate.promise);
              const download = observation.elements.find(
                (item) => item.name === "Download PDF",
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
        },
      });
      const origin = workbench.origin;
      uiBrowser = await chromium.launch({
        ...(process.env.SCIRETRIEVER_BROWSER_EXECUTABLE
          ? { executablePath: process.env.SCIRETRIEVER_BROWSER_EXECUTABLE }
          : {}),
        headless: true,
      });
      const ui = await uiBrowser.newPage({
        viewport: { width: 1440, height: 900 },
      });
      const pageErrors: string[] = [];
      ui.on("pageerror", (error) => pageErrors.push(error.message));
      await loginWorkbenchPage(ui, origin);
      await ui.goto(`${origin}/?view=web`);
      await expect
        .poll(() => ui.locator("main").textContent())
        .toContain("尚无使用中的会话");
      expect(
        (
          await workbench.application.library.detail(
            FIXTURE_LITERATURE.literature_id,
          )
        ).primary_pdf,
      ).toBeNull();
      // Share the authenticated synthetic browser session; signing in again
      // would intentionally revoke its grant under the production contract.
      const cookie = (await ui.context().cookies(origin))
        .map((value) => `${value.name}=${value.value}`)
        .join("; ");
      expect(cookie).toBeTruthy();
      const post = async (
        path: string,
        body: unknown,
        client?: { id: string; csrf: string },
      ) => {
        const payload =
          path === "/api/control"
            ? {
                session_id: workbench!.session.view().session_id,
                article_id: workbench!.session.view().article_id,
                ...(body as Record<string, unknown>),
              }
            : body;
        const response = await fetch(
          `${origin}${path}${client ? `?client_id=${client.id}` : ""}`,
          {
            method: "POST",
            headers: {
              Cookie: cookie!,
              Origin: origin,
              "Content-Type": "application/json",
              ...(client
                ? { "X-Workbench-Csrf": client.csrf }
                : { "X-Workbench-Init": "1" }),
            },
            body: JSON.stringify(payload),
          },
        );
        return {
          status: response.status,
          body: (await response.json()) as Record<string, unknown>,
        };
      };
      const a = await post("/api/clients", {}),
        b = await post("/api/clients", {});
      expect(a.status).toBe(201);
      expect(b.status).toBe(201);
      const c1 = {
        id: a.body.client_id as string,
        csrf: a.body.csrf as string,
      };
      const c2 = {
        id: b.body.client_id as string,
        csrf: b.body.csrf as string,
      };
      expect(parseWorkbenchView(a.body.view).observation).toBeNull();
      expect(
        (
          await workbench.application.library.detail(
            FIXTURE_LITERATURE.literature_id,
          )
        ).primary_pdf,
      ).toBeNull();
      expect(
        (
          await post(
            "/api/acquisition/start",
            { article_id: FIXTURE_LITERATURE.literature_id },
            c1,
          )
        ).status,
      ).toBe(202);
      await vi.waitFor(
        () => {
          expect(modelCalls).toBe(1);
          expect(workbench!.session.view().observation).not.toBeNull();
        },
        { timeout: 30_000 },
      );
      const before = workbench.session.view();
      expect(before.control.viewers).toBe(3);
      expect(
        parseWorkbenchView(before).operation_feedback?.targets,
      ).toMatchObject({ total: 1, running: 1, not_started: 0 });
      const secondView = await fetch(`${origin}/api/view?client_id=${c2.id}`, {
        headers: { Cookie: cookie! },
      });
      expect(
        parseWorkbenchView(await secondView.json()).observation?.page_id,
      ).toBe(before.observation?.page_id);
      const frame = await fetch(
        `${origin}/api/frame?client_id=${c2.id}&frame_seq=${before.observation!.frame_seq}`,
        { headers: { Cookie: cookie! } },
      );
      expect(frame.status).toBe(404);
      const assisted = await post(
        "/api/guidance",
        {
          guidance_id: "human-hint-1",
          session_id: before.session_id,
          article_id: before.article_id,
          control_epoch: before.control.epoch,
          text: "Use the visible PDF button",
        },
        c2,
      );
      expect(assisted.status).toBe(200);
      expect((assisted.body.guidance as { state: string }).state).toBe(
        "accepted",
      );
      const takeover = await post(
        "/api/control",
        {
          kind: "takeover",
          control_epoch: workbench.session.view().control.epoch,
        },
        c1,
      );
      expect(takeover.status).toBe(200);
      modelGate.release();
      await vi.waitFor(() =>
        expect(workbench!.session.view().guidance?.[0]?.state).toBe("expired"),
      );
      const released = await post(
        "/api/control",
        {
          kind: "release",
          control_epoch: workbench.session.view().control.epoch,
        },
        c1,
      );
      expect(released.status).toBe(200);
      await vi.waitFor(() => expect(modelCalls).toBeGreaterThanOrEqual(2));
      const returned = await post(
        "/api/control",
        {
          kind: "takeover",
          control_epoch: workbench.session.view().control.epoch,
        },
        c1,
      );
      expect(returned.status).toBe(200);
      secondModelGate.release();
      const watched = parseWorkbenchView(workbench.session.view());
      expect(watched.control.controller_id).toBe(c1.id);
      expect(
        (
          await workbench.application.library.detail(
            FIXTURE_LITERATURE.literature_id,
          )
        ).primary_pdf,
      ).toBeNull();
      const download = watched.observation?.elements.find(
        (element) => element.name === "Download PDF",
      );
      expect(download).toBeDefined();
      const action = await post(
        "/api/action",
        {
          session_id: watched.session_id,
          page_id: watched.observation!.page_id,
          document_generation: watched.observation!.document_generation,
          observation_revision: watched.observation!.observation_revision,
          viewport_revision: watched.observation!.viewport_revision,
          control_epoch: watched.control.epoch,
          request_id: "human-download-1",
          input: {
            kind: "click-element",
            element_id: download!.element_id,
            revision: watched.observation!.observation_revision,
          },
        },
        c1,
      );
      expect(action.status).toBe(200);
      const finished = await workbench.session.waitForCompletion();
      expect(finished.state).toBe("finished");
      expect(
        parseWorkbenchView(finished).operation_feedback?.report?.completed,
      ).toHaveLength(1);
      expect(finished.operation_feedback?.targets).toMatchObject({
        total: 1,
        completed: 1,
        running: 0,
      });
      expect(finished.operation_feedback?.primary_pdf_status).toBe("verified");
      expect(finished.candidates).toHaveLength(1);
      expect(finished.candidates[0]?.disposition).toBe("accepted");
      expect(finished.operation_feedback?.primary_pdf?.sha256).toBe(
        finished.candidates[0]?.sha256,
      );
      expect(
        (
          await workbench.application.library.detail(
            FIXTURE_LITERATURE.literature_id,
          )
        ).primary_pdf,
      ).not.toBeNull();
      const artifact = await fetch(
        `${origin}/api/library/artifact?client_id=${c1.id}`,
        {
          method: "POST",
          headers: {
            Cookie: cookie!,
            Origin: origin,
            "Content-Type": "application/json",
            "X-Workbench-Csrf": c1.csrf,
          },
          body: JSON.stringify({
            literature_id: FIXTURE_LITERATURE.literature_id,
            kind: "primary-pdf",
          }),
        },
      );
      expect(artifact.status).toBe(200);
      expect(artifact.headers.get("content-type")).toBe("application/pdf");
      expect((await artifact.arrayBuffer()).byteLength).toBeGreaterThan(100);
      await ui
        .getByLabel("主导航")
        .getByRole("button", { name: /^文献库/ })
        .click();
      await ui
        .locator(
          `[data-literature-id="${FIXTURE_LITERATURE.literature_id}"] .paper-open`,
        )
        .dblclick();
      await expect
        .poll(() => ui.url())
        .toContain(`literature=${FIXTURE_LITERATURE.literature_id}`);
      const completionRun = vi.spyOn(
        workbench.application.databaseCompletion!,
        "run",
      );
      await ui.reload();
      await readerPanel(ui);
      await ui.locator(".reader-information .reader-fields").first().waitFor();
      await readerToLibrary(ui);
      // The second paper, never given a PDF, is a candidate (ADR 0067 §3, §4).
      await ui.getByRole("button", { name: "候选 1 篇", exact: true }).click();
      await ui
        .locator(
          `[data-literature-id="${SECOND_LITERATURE.literature_id}"] .paper-open`,
        )
        .dblclick();
      await readerPanel(ui);
      await ui.locator(".reader-information .reader-fields").first().waitFor();
      // 浏览器 opens from the task page's “⋯” (page specs “任务与 Agent 会话”).
      await (await readerNavigation(ui))
        .getByRole("button", { name: /^任务/u })
        .click();
      await ui.getByRole("button", { name: "更多页面", exact: true }).click();
      await ui.getByRole("menuitem", { name: "浏览器", exact: true }).click();
      expect(completionRun).not.toHaveBeenCalled();
      completionRun.mockRestore();
      expect(
        await workbench.application.database.hasAutomaticPdfExhaustion(
          FIXTURE_LITERATURE.literature_id,
        ),
      ).toBe(false);
      expect(
        (
          await post(
            "/api/acquisition/start",
            { article_id: SECOND_LITERATURE.literature_id },
            c1,
          )
        ).status,
      ).toBe(202);
      await vi.waitFor(() => expect(modelCalls).toBeGreaterThanOrEqual(3), {
        timeout: 30_000,
      });
      const secondArticle = workbench.session.view();
      expect(secondArticle.article_id).toBe(SECOND_LITERATURE.literature_id);
      expect(secondArticle.session_id).not.toBe(finished.session_id);
      expect(
        (
          await post(
            "/api/control",
            {
              kind: "takeover",
              control_epoch: secondArticle.control.epoch,
              session_id: finished.session_id,
              article_id: finished.article_id,
            },
            c1,
          )
        ).status,
      ).toBe(409);
      expect(workbench.session.view().control.controller_id).not.toBe(c1.id);
      expect(
        (
          await post(
            "/api/control",
            { kind: "takeover", control_epoch: secondArticle.control.epoch },
            c1,
          )
        ).status,
      ).toBe(200);
      thirdModelGate.release();
      expect(
        (
          await post(
            "/api/control",
            {
              kind: "cancel",
              control_epoch: workbench.session.view().control.epoch,
            },
            c1,
          )
        ).status,
      ).toBe(200);
      const cancelled = await workbench.session.waitForCompletion();
      expect(cancelled.state).toBe("cancelled");
      expect(cancelled.operation_feedback?.report?.interrupted).toHaveLength(1);
      expect(
        (
          await workbench.application.library.detail(
            SECOND_LITERATURE.literature_id,
          )
        ).primary_pdf,
      ).toBeNull();
      expect(
        (
          await workbench.application.library.detail(
            FIXTURE_LITERATURE.literature_id,
          )
        ).primary_pdf?.asset.sha256,
      ).toBe(finished.operation_feedback?.primary_pdf?.sha256);
      await ui.getByRole("button", { name: "设置", exact: true }).click();
      // 运行状态 is in 系统, the browser switch in 获取 PDF, and a switch
      // saves as it flips (page specs “设置”).
      const section = (name: string) =>
        ui
          .getByRole("navigation", { name: "设置分区" })
          .getByRole("link", { name, exact: true })
          .click();
      const runtimeState = ui.locator(
        '[data-item="runtime"] .settings-runtime',
      );
      await section("系统");
      await expect
        .poll(() => runtimeState.getAttribute("data-state"))
        .toBe("current");
      await section("文献来源与 PDF");
      const browserEnabled = ui.getByRole("switch", {
        name: "启用浏览器",
        exact: true,
      });
      expect(await browserEnabled.isChecked()).toBe(true);
      await browserEnabled.focus();
      await browserEnabled.press("Space");
      await expect.poll(() => browserEnabled.isChecked()).toBe(false);
      await section("系统");
      await expect
        .poll(() => runtimeState.textContent())
        .toContain("已保存的配置需重启服务后生效");
      expect(pageErrors).toEqual([]);
      const closingWorkbench = workbench;
      const closeApplication = closingWorkbench.application.close.bind(
        closingWorkbench.application,
      );
      const sessionClose = vi.spyOn(closingWorkbench.session, "close");
      const appClose = vi
        .spyOn(closingWorkbench.application, "close")
        .mockImplementationOnce(() => {
          throw new Error("synchronous application close failure");
        });
      const firstClose = closingWorkbench.close();
      expect(closingWorkbench.close()).toBe(firstClose);
      await expect(firstClose).rejects.toThrow(
        "production workbench shutdown failed",
      );
      expect(sessionClose).toHaveBeenCalledTimes(1);
      expect(appClose).toHaveBeenCalledTimes(1);
      expect(
        (
          await closingWorkbench.application.library.detail(
            FIXTURE_LITERATURE.literature_id,
          )
        ).primary_pdf?.asset.sha256,
      ).toBe(finished.operation_feedback?.primary_pdf?.sha256);
      appClose.mockRestore();
      await closeApplication();
      const agentQuery = await createQueryApplication(home);
      try {
        const agentDetail = await agentQuery.query!.detail(
          FIXTURE_LITERATURE.literature_id,
        );
        expect(agentDetail.primary_pdf?.asset.sha256).toBe(
          finished.operation_feedback?.primary_pdf?.sha256,
        );
        const bytes: Uint8Array[] = [];
        await agentQuery.literatureArtifacts!.withArtifact(
          agentDetail.primary_pdf!.asset,
          async (chunks) => {
            for await (const chunk of chunks) bytes.push(chunk);
          },
        );
        expect(
          createHash("sha256").update(Buffer.concat(bytes)).digest("hex"),
        ).toBe(finished.operation_feedback?.primary_pdf?.sha256);
      } finally {
        await agentQuery.close();
      }
      workbench = undefined;
    } finally {
      modelGate.release();
      secondModelGate.release();
      thirdModelGate.release();
      await uiBrowser?.close();
      await workbench?.close();
      await seed?.close();
      await network.close();
      await fixture.close();
      await rm(home, { recursive: true, force: true });
    }
  },
  90_000,
);
