import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { startQueryOnlyWorkbench } from "../../server/src/bootstrap/workbench.js";
import {
  independentNextAssets,
  motionOptions,
} from "./next-workspace-fixture.js";
const launch = () =>
  chromium.launch({
    ...(process.env.SCIRETRIEVER_BROWSER_EXECUTABLE
      ? { executablePath: process.env.SCIRETRIEVER_BROWSER_EXECUTABLE }
      : {}),
    headless: true,
  });

it("shows an uninitialized React query entry without creating any database or obtaining a Browser grant", async () => {
  const parent = await mkdtemp(
    join(tmpdir(), "sciretriever-react-query-empty-"),
  );
  const workbench = await startQueryOnlyWorkbench({
    home: join(parent, "not-created"),
    assets: await independentNextAssets("query"),
  });
  const browser = await launch();
  try {
    const page = await browser.newPage(motionOptions());
    const paths: string[] = [],
      errors: string[] = [];
    page.on("request", (request) =>
      paths.push(new URL(request.url()).pathname),
    );
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${workbench.origin}/`);
    await page.getByText(/文献库尚未初始化/).waitFor();
    expect(await readdir(parent)).toEqual([]);
    expect(paths).not.toContain("/api/clients");
    expect(paths).not.toContain("/auth/status");
    expect(paths.some((path) => path.startsWith("/api/v1/maintenance/"))).toBe(
      false,
    );
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await workbench.close();
    await rm(parent, { recursive: true, force: true });
  }
}, 60000);
