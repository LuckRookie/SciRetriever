import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import {
  startWebSupervisor,
  type WebSupervisor,
} from "../../server/src/cli/web-supervisor.js";
import { withOfflineSources } from "../../server/test/offline-sources.js";
import { workbenchTestAccess } from "../../server/test/workbench-auth-fixture.js";

/**
 * A service with accounts for browser tests (technical 10): the portal on
 * port 0 over a temporary home and data root, its library processes from
 * the built worker, its pages from the built assets (`pnpm build` first).
 * The first administrator is migrated as `admin` with the test password.
 */
export interface Portal {
  readonly origin: string;
  readonly home: string;
  /** Where member libraries live, one directory per account id. */
  readonly dataRoot: string;
  readonly browser: Browser;
  close(): Promise<void>;
}
export async function startPortal(
  /**
   * More of the system configuration: lines that follow the `[accounts]`
   * table's `data_root` (its other keys first, then any tables).
   */
  more: readonly string[] = [],
): Promise<Portal> {
  const home = await mkdtemp(join(tmpdir(), "sr-web-portal-home-"));
  const dataRoot = await mkdtemp(join(tmpdir(), "sr-web-portal-data-"));
  let server: WebSupervisor | undefined;
  let browser: Browser | undefined;
  try {
    await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
    await writeFile(
      join(home, ".sciretriever", "config.toml"),
      withOfflineSources(
        [
          "[paths]",
          `catalog_path = ${JSON.stringify(join(home, ".sciretriever", "catalog.sqlite"))}`,
          `artifact_root = ${JSON.stringify(join(home, ".sciretriever", "artifacts"))}`,
          "[execution]",
          "max_concurrency = 1",
          "[accounts]",
          `data_root = ${JSON.stringify(dataRoot)}`,
          ...more,
          "",
        ].join("\n"),
      ),
      { mode: 0o600 },
    );
    server = await startWebSupervisor({
      home,
      port: 0,
      access: workbenchTestAccess,
      workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
    });
    browser = await chromium.launch({
      ...(process.env.SCIRETRIEVER_BROWSER_EXECUTABLE
        ? { executablePath: process.env.SCIRETRIEVER_BROWSER_EXECUTABLE }
        : {}),
      headless: true,
    });
  } catch (error) {
    await server?.close();
    await rm(home, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
    throw error;
  }
  const running = server,
    opened = browser;
  const origin = new URL(
    running.ready.urls.find((url) => url.startsWith("http://127.0.0.1:"))!,
  ).origin;
  return {
    origin,
    home,
    dataRoot,
    browser: opened,
    async close() {
      await opened.close();
      await running.close();
      await rm(home, { recursive: true, force: true });
      await rm(dataRoot, { recursive: true, force: true });
    },
  };
}
