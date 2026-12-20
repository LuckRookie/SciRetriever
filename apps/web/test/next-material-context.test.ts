import { correctedDocumentFixture } from "../../server/test/corrected-document-fixture.js";
import { mkdtemp, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  independentNextAssets,
  motionOptions,
} from "./next-workspace-fixture.js";
import { readingAssets } from "./reading-assets-fixture.js";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { createParserFixtureApplication as createApplication } from "../../server/test/parser-application-fixture.js";
import { startMaintenanceWorkbench } from "../../server/src/bootstrap/workbench.js";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";
import { workbenchPdf } from "../../server/src/workbench/synthetic-fixture.js";
import {
  parseAsset,
  parseProvenance,
  sha256,
  type ArtifactRef,
} from "@sciretriever/contracts";
import { TypeScriptParserArtifactRules } from "../../server/src/parsing/artifact-rules.js";
import type { ParserBackend } from "../../server/test/parser-fixture-types.js";
import type { WorkbenchStaticAsset } from "../../server/src/workbench/http.js";

async function assets(): Promise<Map<string, WorkbenchStaticAsset>> {
  return new Map([
    ...(await readingAssets()),
    ...(await independentNextAssets("maintenance")),
  ]);
}

it("rebuilds the v4 index explicitly and searches Context in the real browser pages", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-context-web-"));
  const app = await createApplication(home, {});
  let web: Awaited<ReturnType<typeof startMaintenanceWorkbench>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await app.database.putLiterature(FIXTURE_LITERATURE);
    await app.close();
    const markdown = Buffer.from("# Results\nSynthetic evidence paragraph.\n");
    const parser: ParserBackend = {
      parse: async (input) => ({
        source_asset_id: input.source_asset_id,
        source_sha256: input.source_sha256,
        page_count: 1,
        markdown: {
          artifact: {
            sha256: createHash("sha256")
              .update(markdown)
              .digest("hex") as ArtifactRef["sha256"],
            byte_size: markdown.length,
            media_type: "text/markdown",
          },
          bytes: markdown,
        },
        resources: [],
        provenance: {
          provenance: parseProvenance({
            provenance_id: "00000000-0000-0000-0000-000000000921",
            source_kind: "parser",
            source_name: "fixture",
            source_record_id: null,
            observed_at: "2026-09-29T00:00:00Z",
            input_sha256: input.source_sha256,
            parameters_sha256: "a".repeat(64),
          }),
          parser_version: "fixture",
          mode: null,
          model_identity: null,
        },
      }),
    };
    const documentApp = await createApplication(home, {
      parsing: { parser, rules: new TypeScriptParserArtifactRules() },
    });
    try {
      const pdf = workbenchPdf();
      const stage = await documentApp.files.stage();
      await stage.write(pdf);
      await documentApp.files.publish(stage, "objects/source.pdf");
      const asset = parseAsset({
        asset_id: "00000000-0000-0000-0000-000000000922",
        sha256: await sha256(pdf),
        size_bytes: pdf.length,
        media_type: "application/pdf",
        path: "objects/source.pdf",
      });
      await documentApp.database.putLiteratureAsset({
        literature_asset_id: "00000000-0000-0000-0000-000000000923",
        literature_id: FIXTURE_LITERATURE.literature_id,
        asset,
        role: "primary-pdf",
        source_url: null,
        provenance: {
          provenance_id: "00000000-0000-0000-0000-000000000924",
          source_kind: "asset-provider",
          source_name: "fixture",
          source_record_id: null,
          observed_at: "2026-09-29T00:00:00Z",
          input_sha256: asset.sha256,
          parameters_sha256: null,
        },
      });
      await correctedDocumentFixture(documentApp).parseDocuments({
        literature_id: FIXTURE_LITERATURE.literature_id,
        asset_id: asset.asset_id,
        asset_sha256: asset.sha256,
        mode: "reparse",
        expected_default_revision: null,
      });
    } finally {
      await documentApp.close();
    }
    web = await startMaintenanceWorkbench({ home, assets: await assets() });
    browser = await chromium.launch({
      ...(process.env.SCIRETRIEVER_BROWSER_EXECUTABLE
        ? { executablePath: process.env.SCIRETRIEVER_BROWSER_EXECUTABLE }
        : {}),
      headless: true,
    });
    const page = await browser.newPage(motionOptions());
    page.setDefaultTimeout(20_000);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    // The Web rebuild is covered under 设置 → 系统; here the application
    // rebuilds it, as CLI and MCP do.
    await web.application.maintenance!.rebuildIndex();
    await page.goto(`${web.origin}/query?view=ask`);
    await page
      .getByRole("searchbox", { name: "问题或关键词", exact: true })
      .fill("synthetic");
    await page
      .getByRole("main")
      .getByRole("button", { name: "检索", exact: true })
      .click();
    await expect
      .poll(() => page.locator('[data-testid="retrieval-result"]').count())
      .toBe(2);
    expect(
      await page.locator('[data-testid="retrieval-status"]').textContent(),
    ).toContain("2 条结果");
    expect(await page.locator(".retrieval-page").textContent()).not.toContain(
      "此版本的库尚不提供知识检索",
    );
    const document = page.locator(
      '[data-testid="retrieval-result"][data-kind="source"]',
    );
    await document
      .getByRole("button", { name: "核对出处", exact: true })
      .click();
    await expect
      .poll(() => document.locator(".fixed-source").textContent())
      .toContain("Synthetic evidence paragraph.");
    expect(errors).toEqual([]);
  } finally {
    await browser?.close();
    await web?.close();
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 60000);
