import {
  openProcessingEntry,
  showAllLibraryStatuses,
} from "./next-workspace-fixture.js";
import { SCHEMA_VERSION } from "../../server/src/storage/sqlite/schema.js";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { runCli } from "../../server/src/cli/main.js";
import * as shippedAssets from "../../server/src/workbench/assets.js";
import {
  initializeCatalogSchema,
  inspectCatalogSchema,
} from "../../server/src/storage/sqlite/catalog-schema.js";
import { TypeScriptConfigurationOwner } from "../../server/src/configuration/owner.js";
import { motionOptions, nextAssets } from "./next-workspace-fixture.js";
import { importExport } from "./import-flow-fixture.js";

async function assets() {
  const result = new Map(await nextAssets());
  result.set("/", result.get("/")!);
  return result;
}
/**
 * `web` serves the portal with accounts: one signs in by name. The first
 * start makes the administrator “admin” whose password is the key file's
 * key (ADR 0077); a password alone is refused as incomplete input (400).
 */
async function signInAsAdministrator(
  page: Page,
  origin: string,
  password: string,
) {
  const response = await page.request.post(`${origin}/auth/login`, {
    headers: { Origin: origin, "X-Workbench-Init": "1" },
    data: { username: "admin", password },
  });
  if (!response.ok())
    throw new Error(`Administrator sign-in failed: ${response.status()}`);
}

/** The library files are under 系统 → 文献库位置 (page specs “设置”). */
async function pathsSection(page: Page) {
  await page
    .getByRole("navigation", { name: "设置分区" })
    .getByRole("link", { name: "系统", exact: true })
    .click();
}
/** A library location's row, opened: its form. */
async function openPath(page: Page, name: string) {
  await page.getByRole("button", { name, exact: true }).click();
  return page.getByRole("group", { name, exact: true });
}

describe("formal Web launch and database binding", () => {
  it("rejects unsupported identities and invalid ports before starting a service", async () => {
    for (const args of [
      ["web", "--home", "/untrusted"],
      ["web", "--config", "other.toml"],
      ["web", "--port", "-1"],
      ["web", "--port", "65536"],
      ["web", "--port"],
    ]) {
      expect((await runCli(args)).code).toBe(2);
    }
  });

  it.each(["default", "configured"])(
    "launches Web with %s storage, imports literature and keeps the running binding fixed after path publication",
    async (mode) => {
      const home = await mkdtemp(join(tmpdir(), "sciretriever-web-launch-"));
      const catalog =
        mode === "default"
          ? join(home, ".sciretriever", "catalog.sqlite")
          : join(home, "library.sqlite");
      const artifacts =
        mode === "default"
          ? join(home, ".sciretriever", "artifacts")
          : join(home, "materials");
      if (mode === "configured") {
        await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
        await writeFile(
          join(home, ".sciretriever", "config.toml"),
          `[paths]\ncatalog_path=${JSON.stringify(catalog)}\nartifact_root=${JSON.stringify(artifacts)}\n[sources.metadata]\nmode="custom"\nproviders=[]\n[sources.acquisition]\nmode="custom"\nproviders=[]\n`,
          { mode: 0o600 },
        );
        await initializeCatalogSchema(catalog);
      }
      const owner = new TypeScriptConfigurationOwner(home);
      const assetLoader = vi
        .spyOn(shippedAssets, "loadWorkbenchAssets")
        .mockResolvedValue(await assets());
      const stop = new AbortController();
      vi.stubEnv("SCIRETRIEVER_WEB_PASSWORD", undefined);
      let address = "";
      let apiKey = "";
      const errors: string[] = [];
      const running = runCli(["web", "--host", "127.0.0.1", "--port", "0"], {
        home,
        signal: stop.signal,
        stdout: (value) => {
          // ADR 0077: the ready output names the key file, not the key.
          const startup = JSON.parse(value) as {
            url: string;
            key_file: string;
          };
          address = startup.url;
          apiKey = readFileSync(startup.key_file, "utf8").trim();
        },
        stderr: (value) => errors.push(value),
      });
      const browser = await chromium.launch({
        ...(process.env.SCIRETRIEVER_BROWSER_EXECUTABLE
          ? { executablePath: process.env.SCIRETRIEVER_BROWSER_EXECUTABLE }
          : {}),
        headless: true,
      });
      try {
        // The CLI builds and opens the catalog first; under Full load that
        // takes longer than the default one-second poll window.
        await expect.poll(() => address, { timeout: 20000 }).not.toBe("");
        expect(await inspectCatalogSchema(catalog)).toMatchObject({
          status: "ready",
          schema_version: SCHEMA_VERSION,
        });
        expect((await owner.read()).configuration.paths).toEqual({
          catalog_path: catalog,
          artifact_root: artifacts,
        });
        const page = await browser.newPage({
          ...motionOptions(),
          viewport: { width: 1280, height: 900 },
        });
        page.setDefaultTimeout(20_000);
        const failures: string[] = [];
        page.on("pageerror", (error) => failures.push(error.message));
        await page.route("**/*", async (route) => {
          if (new URL(route.request().url()).origin === new URL(address).origin)
            await route.continue();
          else {
            failures.push("unexpected external browser request");
            await route.abort();
          }
        });
        await signInAsAdministrator(page, new URL(address).origin, apiKey);
        await page.goto(address);
        await page
          .getByLabel("主导航")
          .getByRole("button", { name: /^文献库/ })
          .click();
        await expect
          .poll(() =>
            page.getByLabel("文献列表", { exact: true }).textContent(),
          )
          // A new library has nothing collected yet (page specs “文献库”).
          .toContain("文献库中尚无文献");
        // 添加文献 is in the sidebar; the library header has no button for it.
        await page
          .getByRole("complementary", { name: "主导航" })
          .getByRole("button", { name: "添加文献", exact: true })
          .click();
        const imported = await importExport(page, {
          name: "fixture.bib",
          content:
            "@article{web-fixture, title={A synthetic Web workbench article}, author={Reader, Alice}, year={2026}, doi={10.5555/web.fixture}}",
        });
        await imported.getByText("新增 1").waitFor();
        await page
          .getByLabel("主导航")
          .getByRole("button", { name: /^文献库/ })
          .click();
        await showAllLibraryStatuses(page);
        await expect
          .poll(() =>
            page.getByLabel("文献列表", { exact: true }).textContent(),
          )
          .toContain("A synthetic Web workbench article");
        await page
          .getByLabel("主导航")
          .getByRole("button", { name: "设置", exact: true })
          .click();
        await pathsSection(page);
        // Each location is edited in its row and saved there.
        const catalogForm = await openPath(page, "文献库文件");
        await expect
          .poll(() =>
            catalogForm
              .getByRole("textbox", { name: "文献库文件", exact: true })
              .inputValue(),
          )
          .toBe(catalog);
        const nextCatalog = join(home, "other.sqlite");
        const nextArtifacts = join(home, "other-materials");
        await catalogForm
          .getByRole("textbox", { name: "文献库文件", exact: true })
          .fill(nextCatalog);
        await catalogForm
          .getByRole("button", { name: "保存", exact: true })
          .click();
        await catalogForm
          .getByText("已保存，点页头的“应用配置”后生效")
          .waitFor();
        const artifactsForm = await openPath(page, "文件存放位置");
        await artifactsForm
          .getByRole("textbox", { name: "文件存放位置", exact: true })
          .fill(nextArtifacts);
        await artifactsForm
          .getByRole("button", { name: "保存", exact: true })
          .click();
        await artifactsForm
          .getByText("已保存，点页头的“应用配置”后生效")
          .waitFor();
        expect((await owner.read()).configuration.paths).toMatchObject({
          catalog_path: nextCatalog,
          artifact_root: nextArtifacts,
        });
        expect(await page.locator("main").textContent()).toContain(catalog);
        await expect(stat(nextCatalog)).rejects.toMatchObject({
          code: "ENOENT",
        });
        await expect(stat(nextArtifacts)).rejects.toMatchObject({
          code: "ENOENT",
        });
        await page.reload();
        await pathsSection(page);
        const reopened = await openPath(page, "文献库文件");
        await expect
          .poll(() =>
            reopened
              .getByRole("textbox", { name: "文献库文件", exact: true })
              .inputValue(),
          )
          .toBe(nextCatalog);
        expect(await page.locator("main").textContent()).toContain(catalog);
        await page
          .getByLabel("主导航")
          .getByRole("button", { name: /^文献库/ })
          .click();
        await showAllLibraryStatuses(page);
        await expect
          .poll(() =>
            page.getByLabel("文献列表", { exact: true }).textContent(),
          )
          .toContain("A synthetic Web workbench article");
        for (const width of [1280, 850, 390]) {
          await page.setViewportSize({ width, height: 900 });
          const overflow = await page.evaluate(() =>
            [...document.querySelectorAll("body *")]
              .filter((el) => el.getBoundingClientRect().right > innerWidth + 1)
              .map((el) => ({
                tag: el.tagName,
                class: el.className,
                width: el.getBoundingClientRect().width,
                right: el.getBoundingClientRect().right,
              }))
              .slice(0, 15),
          );
          expect(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
            JSON.stringify({ width, overflow }),
          ).toBe(true);
        }
        await page
          .getByRole("button", { name: "打开导航", exact: true })
          .click();
        await openProcessingEntry(
          page.getByRole("dialog", { name: "导航", exact: true }),
          "快照",
        );
        await expect
          .poll(() =>
            page.getByRole("dialog", { name: "导航", exact: true }).count(),
          )
          .toBe(0);
        await expect
          .poll(() =>
            page
              .getByRole("tab", { name: "快照", exact: true, selected: true })
              .isVisible(),
          )
          .toBe(true);
        expect(failures).toEqual([]);
      } finally {
        await browser.close();
        stop.abort();
        const result = await running;
        assetLoader.mockRestore();
        vi.unstubAllEnvs();
        await rm(home, { recursive: true, force: true });
        expect(result.code, errors.join("\n")).toBe(0);
      }
      await expect(fetch(address)).rejects.toThrow();
    },
    30_000,
  );
});
