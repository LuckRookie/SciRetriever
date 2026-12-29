import { expect, it } from "vitest";
import { chromium } from "playwright";
import { parseMetadataObservation } from "@sciretriever/contracts";
import { coreProcessingFixture } from "../../server/test/core-processing-fixture.js";
import { createQueryApplication } from "../../server/src/bootstrap/application.js";
import { createMetadataOperations } from "../../server/src/entry/metadata-operations.js";
import { decodeBibliography } from "../../server/src/literature/bibliography-import.js";
import { startWorkbenchHttp } from "../../server/src/workbench/http.js";
import { ProductionWorkbenchSession } from "../../server/src/workbench/production-session.js";
import {
  loginWorkbenchPage,
  workbenchTestAccess,
} from "../../server/test/workbench-auth-fixture.js";
import { nextAssets } from "./next-workspace-fixture.js";
import { importExport } from "./import-flow-fixture.js";
import {
  intakeArtifactRoutes,
  MachineRouteRegistry,
} from "../../server/src/workbench/machine-http.js";
import { importHttpRoutes } from "../../server/src/workbench/import-http.js";

it(
  "renders actual import receipts and discovery batches through HTTP without mocking business endpoints",
  { timeout: 0 },
  async () => {
    let mode: "success" | "partial" | "failed" = "success";
    const env = await coreProcessingFixture({
      metadata: {
        topic_search_ports: ["crossref", "arxiv"].map((provider_name) => ({
          provider_name,
          open_topic_search() {
            if (
              mode === "failed" ||
              (mode === "partial" && provider_name === "arxiv")
            )
              throw new Error("synthetic provider failure");
            const imported = decodeBibliography(
              Buffer.from(
                "@article{discovery,title={Synthetic discovered paper},doi={10.1000/intake-discovery},year={2026}}",
              ),
              "bibtex",
            ).items[0]!.observation!;
            const observation = parseMetadataObservation({
              ...imported,
              provenance: {
                ...imported.provenance,
                source_kind: "metadata-provider" as const,
                source_name: provider_name,
                source_record_id: "10.1000/intake-discovery",
                input_sha256: "1".repeat(64),
              },
            });
            let delivered = provider_name === "arxiv";
            return {
              pull_raw_item() {
                if (delivered) return null;
                delivered = true;
                return { raw_item: observation, source_exhausted_after: true };
              },
              convert_raw_item() {
                return { observations: [observation], relations: [] };
              },
            };
          },
        })),
      },
    });
    const close: (() => Promise<unknown>)[] = [() => env.close()];
    try {
      const query = await createQueryApplication(env.home);
      close.push(() => query.close());
      const session = new ProductionWorkbenchSession(null, async () => {
        throw new Error("Unexpected browser action");
      });
      close.push(() => session.close());
      const server = await startWorkbenchHttp({
        access: workbenchTestAccess,
        session,
        assets: await nextAssets(),
        ...createMetadataOperations(env.app),
        query: { application: query },
        machine: {
          routes: new MachineRouteRegistry([
            ...importHttpRoutes(env.app.importSessions),
            ...intakeArtifactRoutes(),
          ]),
        },
        library: {
          queries: env.app.library,
          artifacts: env.app.literatureArtifacts,
        },
      });
      close.push(() => server.close());
      const browser = await chromium.launch({ headless: true });
      close.push(() => browser.close());
      const page = await browser.newPage();
      await loginWorkbenchPage(page, server.origin);
      await page.goto(server.origin + "/?view=disc");
      // Import goes through a real import session and reports from the owner.
      const file = {
        name: "fixture.bib",
        content:
          "@article{import,title={Synthetic imported paper},doi={10.1000/intake-contract},year={2026}}",
      };
      const first = await importExport(page, file);
      await first.getByText("新增 1").waitFor();
      await first.getByRole("button", { name: "返回添加文献" }).click();
      const again = await importExport(page, file);
      await again.getByText(/^(已在库|补全) 1$/u).waitFor();
      // A zero is not written.
      expect(await again.getByText(/^新增/u).count()).toBe(0);
      await again.getByRole("button", { name: "返回添加文献" }).click();
      // Discovery batches, named by the query, newest first.
      const found = page
        .getByRole("region", { name: "以前的查找", exact: true })
        .getByRole("listitem")
        .filter({ hasText: "synthetic" });
      let runs = 0;
      const discover = async () => {
        await page
          .getByRole("tab", { name: "按主题查找", exact: true })
          .click();
        await page
          .getByRole("textbox", { name: "主题或检索式", exact: true })
          .fill("synthetic");
        await page
          .getByRole("button", { name: "开始查找", exact: true })
          .click();
        const response = page.waitForResponse(
          (r) =>
            new URL(r.url()).pathname === "/api/discovery" &&
            r.request().method() === "POST",
        );
        await page
          .getByRole("dialog", { name: "确认发现文献", exact: true })
          .getByRole("button", { name: "开始查找", exact: true })
          .click();
        const result = await response;
        const receipt = (await result.json()) as { job_id?: unknown };
        expect(result.status(), JSON.stringify(receipt)).toBe(200);
        // ADR 0079: the start answers its task; the run goes on as one.
        expect(typeof receipt.job_id).toBe("string");
        await expect
          .poll(
            async () =>
              (await env.app.processingTasks!.read(String(receipt.job_id))).job
                .status,
            { timeout: 30_000 },
          )
          .toMatch(/^(completed|failed)$/u);
        // Its batch is the newest record, its state and counts read back.
        await page.reload();
        // The records are read after the page loads: wait for the new one,
        // then nothing more than it.
        await found.nth(runs).waitFor();
        expect(await found.count()).toBe(++runs);
      };
      const latest = found.first();
      const result = () => latest.locator(".ui-outcome-result p").textContent();
      await discover();
      await expect
        .poll(result, { timeout: 20_000 })
        .toBe("命中 1 篇 · 文献池新增 1 篇");
      mode = "partial";
      await discover();
      // A source that did not return in full is the batch page's to say.
      await expect
        .poll(result, { timeout: 20_000 })
        .toBe("命中 1 篇 · 文献池新增 0 篇");
      mode = "failed";
      await discover();
      await expect.poll(result, { timeout: 20_000 }).toBe("失败");
      expect(await latest.innerText()).not.toContain(
        "synthetic provider failure",
      );
      expect(env.modelCalls).toBe(0);
      expect(env.parseCalls).toBe(0);
    } finally {
      for (const action of close.reverse()) await action();
    }
  },
);
