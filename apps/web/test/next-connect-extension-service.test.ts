import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { authEntry } from "./auth-entry-fixture.js";
import { LibraryClient } from "../../browser-extension/src/capture.js";
import { createApplication } from "../../server/src/bootstrap/application.js";
import { machineBusinessRoutes } from "../../server/src/bootstrap/machine-routes.js";
import { loadAuthAssets } from "../../server/src/workbench/assets.js";
import { startWorkbenchHttp } from "../../server/src/workbench/http.js";
import { ProductionWorkbenchSession } from "../../server/src/workbench/production-session.js";

/**
 * “允许浏览器扩展” against the real service (technical 10 §9.6): the login
 * entry's own build in Chromium, and the extension's own client taking the
 * key. The page's states on both kinds of service are in
 * `next-connect-extension.test.ts`, against a stand-in.
 */
const entry = authEntry();
const card = (page: Page) => page.locator("main.auth-main");

it("connects for real on a single library: signed in through the login page, allowed, and the key the extension takes opens the library (technical 10 §9.6)", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-connect-home-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false },
  });
  const assets = new Map(
    await loadAuthAssets(pathToFileURL(`${entry.directory()}/`)),
  );
  // The workbench page only sets its cookie here; its content is not used.
  assets.set("/", { contentType: "text/html", body: Buffer.from("workbench") });
  const server = await startWorkbenchHttp({
    session: new ProductionWorkbenchSession(null, undefined),
    assets,
    access: { host: "127.0.0.1", home },
    machine: { routes: machineBusinessRoutes(app) },
  });
  const page = await entry.browser().newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    // What the extension keeps and what it sends (connect.ts).
    const secret = randomBytes(32).toString("base64url");
    const request = createHash("sha256").update(secret).digest("base64url");
    await page.goto(
      `${server.origin}/connect/extension?request=${request}&browser=Edge`,
    );
    await page.getByRole("heading", { name: "打开文献库" }).waitFor();
    await page.getByLabel("密码或 API key").fill(server.apiKey!);
    await page.getByRole("button", { name: "进入文献库" }).click();
    await card(page)
      .getByText("让 Edge 上的 SciRetriever 扩展把网页收进这个文献库？")
      .waitFor();
    await page.getByRole("button", { name: "允许", exact: true }).click();
    await card(page).getByText("已连接，可以回到原来的页面。").waitFor();
    expect(new URL(page.url()).searchParams.get("done")).toBe("1");
    // The extension's own client takes the key once, and it opens the library.
    const { key, account } = await new LibraryClient(server.origin, null).claim(
      secret,
    );
    expect(account).toBeNull();
    await expect(
      new LibraryClient(server.origin, key).folders(),
    ).resolves.toEqual([]);
    await expect(
      new LibraryClient(server.origin, null).claim(secret),
    ).rejects.toMatchObject({ code: "extension-request-unknown" });
    expect(errors).toEqual([]);
  } finally {
    await page.close();
    await server.close();
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 120_000);
