import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { parseLiterature } from "@sciretriever/contracts";
import { expect, it } from "vitest";
import { startProductionWorkbench } from "../../server/src/bootstrap/workbench.js";
import {
  FIXTURE_LITERATURE,
  workbenchPdf,
} from "../../server/src/workbench/synthetic-fixture.js";
import {
  loginWorkbenchPage,
  workbenchLogin,
  WORKBENCH_TEST_PASSWORD,
} from "../../server/test/workbench-auth-fixture.js";
import {
  libraryStatus,
  motionOptions,
  nextAssets,
  nextWorkspace,
} from "./next-workspace-fixture.js";

/**
 * Page specs “设置”, its first bullet: the page's last part, in no section,
 * lists the signed-in browsers, each with 退出, then 退出所有浏览器 (asked
 * once) and 退出登录. Web guide “启动与数据库绑定”: a login outlives a
 * restart while the page's grant does not, so a refused grant is taken
 * again quietly while /auth/status says signed in.
 */
const SHOTS = process.env.SCIRETRIEVER_SETTINGS_BROWSERS_SHOTS;
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};
/** Signs another browser in, as its User-Agent names it. */
async function signInAs(origin: string, userAgent: string) {
  const response = await fetch(`${origin}/auth/login`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "X-Workbench-Init": "1",
      "User-Agent": userAgent,
    },
    body: JSON.stringify({ password: WORKBENCH_TEST_PASSWORD }),
  });
  if (!response.ok) throw new Error(`login failed: ${response.status}`);
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0]!)
    .join("; ");
}
/** Whether a browser holding `cookie` is still signed in. */
const signedIn = async (origin: string, cookie: string) =>
  (
    (await (
      await fetch(`${origin}/auth/status`, { headers: { Cookie: cookie } })
    ).json()) as { authenticated: boolean }
  ).authenticated;
/** Design core rule 6 for today: the clock only. */
const TODAY = /^\d\d:\d\d$/u;

it("lists the signed-in devices under 账号, signs one out, signs the others out after asking, and signs out (page specs “设置 → 账号”)", async () => {
  const w = await nextWorkspace({
    path: "/?view=set",
    ready: ".settings-content",
  });
  try {
    const page = w.page;
    const firefox = await signInAs(
      w.origin,
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
    );
    const unknown = await signInAs(w.origin, "synthetic-client/1.0");
    await page.setViewportSize({ width: 2000, height: 1000 });
    await page.reload();
    // 账号 is the first section; 登录的设备 is part of it.
    expect(
      await page
        .getByRole("navigation", { name: "设置分区" })
        .getByRole("link", { name: "账号", exact: true })
        .getAttribute("aria-current"),
    ).toBe("page");
    const part = page.getByRole("region", { name: "登录的设备" });
    const rows = part.locator('[data-item="device"]');
    await part.waitFor();
    await expect.poll(() => rows.count()).toBe(3);
    // The current one first, marked; neither name known: 未知浏览器.
    const names = await rows.locator(".ui-row-name").allTextContents();
    expect(names[0]).toBe("Chrome · Linux");
    expect(
      await rows.first().locator(".settings-device-current").textContent(),
    ).toBe("当前");
    expect(names.slice(1).sort()).toEqual(["Firefox · Windows", "未知浏览器"]);
    // Times by design core rule 6, the full time on hover.
    for (const used of await rows
      .locator(".settings-device-used")
      .allTextContents())
      expect(used.replace(/^最近使用 /u, "")).toMatch(TODAY);
    expect(
      await rows.first().locator(".settings-device-used").getAttribute("title"),
    ).toMatch(/^\d{4}\/\d\d\/\d\d \d\d:\d\d$/u);
    await part.scrollIntoViewIfNeeded();
    await shot(page, "settings-browsers");
    await page.setViewportSize({ width: 1280, height: 800 });
    await part.scrollIntoViewIfNeeded();
    await shot(page, "settings-browsers-1280");

    // 退出 one: it goes from the list and its login ends; this one stays.
    await part
      .getByRole("button", { name: "退出：Firefox · Windows", exact: true })
      .click();
    await expect.poll(() => rows.count()).toBe(2);
    expect(await signedIn(w.origin, firefox)).toBe(false);
    expect(await signedIn(w.origin, unknown)).toBe(true);
    expect(new URL(page.url()).pathname).toBe("/");

    // 退出其他设备: asked once; every other login ends, this one stays.
    await part
      .getByRole("button", { name: "退出其他设备", exact: true })
      .click();
    const ask = page.getByRole("dialog", { name: "退出其他设备？" });
    await ask
      .getByRole("button", { name: "退出其他设备", exact: true })
      .click();
    await expect.poll(() => rows.count()).toBe(1);
    expect(await signedIn(w.origin, unknown)).toBe(false);
    expect(new URL(page.url()).pathname).toBe("/");
    // 退出登录: this browser, then the login page.
    await part.getByRole("button", { name: "退出登录", exact: true }).click();
    await page.waitForURL((url) => url.pathname === "/auth");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);

/** A free loopback port, so the restarted server listens where the page points. */
async function freePort() {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("no port");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return address.port;
}

it("carries on after a real restart on the same home with a new grant taken quietly, and goes to the login page only once the login is gone", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-restart-"));
  const port = await freePort();
  const assets = await nextAssets();
  const start = (password = WORKBENCH_TEST_PASSWORD) =>
    startProductionWorkbench({
      home,
      port,
      assets,
      access: { host: "127.0.0.1", password },
      applicationOptions: { browserHost: () => null, metadata: {} },
    });
  let server = await start();
  const origin = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.SCIRETRIEVER_BROWSER_EXECUTABLE
      ? { executablePath: process.env.SCIRETRIEVER_BROWSER_EXECUTABLE }
      : {}),
  });
  try {
    await server.application.database.putLiterature(FIXTURE_LITERATURE);
    await server.application.maintenance!.ingestPdf({
      literature_id: FIXTURE_LITERATURE.literature_id,
      bytes: workbenchPdf(),
    });
    // A second paper without a PDF, so the quick filters show.
    const bare = "00000000-0000-0000-0000-000000005101";
    await server.application.database.putLiterature(
      parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: bare,
        meta_literature_id: "00000000-0000-0000-0000-000000005102",
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title: "Unparsed source",
          identifiers: [],
        },
      }),
    );
    await server.application.database.collectLiteratures([
      FIXTURE_LITERATURE.literature_id,
      bare,
    ]);
    const context = await browser.newContext({
      ...motionOptions(),
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const grants: string[] = [];
    page.on("response", async (response) => {
      const url = new URL(response.url());
      if (url.pathname !== "/api/clients" || !response.ok()) return;
      grants.push(((await response.json()) as { client_id: string }).client_id);
    });
    await loginWorkbenchPage(page, origin);
    await page.goto(`${origin}/`);
    await page.locator(".paper-row").first().waitFor();
    await expect.poll(() => grants.length).toBe(1);

    // The service restarts on the same home: the login is kept, the grant
    // is not.
    await server.close();
    server = await start();
    expect(
      await (
        await fetch(`${origin}/api/view?client_id=${grants[0]}`, {
          headers: { Cookie: await workbenchLogin(origin) },
        })
      ).status,
    ).toBe(401);
    await libraryStatus(page, "有 PDF");
    await expect.poll(() => grants.length, { timeout: 15_000 }).toBe(2);
    await expect.poll(() => page.locator(".paper-row").count()).toBe(1);
    expect(new URL(page.url()).pathname).toBe("/");
    expect(await page.locator("#access-password").count()).toBe(0);
    await libraryStatus(page, "全部");
    await expect.poll(() => page.locator(".paper-row").count()).toBe(2);
    expect(grants).toHaveLength(2);

    // Restarted with another password, every login ends (web guide): only
    // then the login page.
    await server.close();
    server = await start("another-synthetic-password");
    await libraryStatus(page, "有 PDF");
    await page.waitForURL((url) => url.pathname === "/auth");
    expect(grants).toHaveLength(2);
    expect(errors).toEqual([]);
    await context.close();
  } finally {
    await browser.close();
    await server.close();
    await rm(home, { recursive: true, force: true });
  }
}, 120_000);
