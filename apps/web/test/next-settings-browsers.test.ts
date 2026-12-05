import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { libraryStatus, nextWorkspace } from "./next-workspace-fixture.js";
import { standInBrowserSessions } from "./browser-sessions-stand-in.js";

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
const DAY = 86_400_000;
const at = (ms: number) => new Date(ms).toISOString();
const clock = (iso: string) => {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

it("lists the signed-in browsers at the page's foot, signs one out, and signs every browser out after asking", async () => {
  const w = await nextWorkspace({
    path: "/?view=set",
    ready: ".settings-content",
  });
  try {
    const page = w.page;
    // 10:12 today: “今天” holds whenever the test runs.
    const today = new Date();
    today.setHours(10, 12, 0, 0);
    const now = today.getTime();
    const sessions = await standInBrowserSessions(page, [
      {
        id: "s-firefox",
        browser: "Firefox",
        os: "Windows",
        created_at: at(now - 12 * DAY),
        last_used_at: at(now - 3 * DAY),
        current: false,
      },
      {
        id: "s-chrome",
        browser: "Chrome",
        os: "macOS",
        created_at: at(now - 3 * DAY),
        last_used_at: at(now),
        current: true,
      },
      {
        id: "s-unknown",
        browser: null,
        os: null,
        created_at: at(now - 20 * DAY),
        last_used_at: at(now - DAY),
        current: false,
      },
    ]);
    await page.setViewportSize({ width: 2000, height: 1000 });
    await page.reload();
    const part = page.getByRole("region", { name: "已登录的浏览器" });
    const rows = part.locator(".settings-browser");
    await part.waitFor();
    await expect.poll(() => rows.count()).toBe(3);
    // The current one first, the rest by last use; neither name: 未知浏览器.
    expect(
      await rows.locator(".settings-browser-name").allTextContents(),
    ).toEqual(["Chrome · macOS当前", "未知浏览器", "Firefox · Windows"]);
    expect(
      await rows.locator(".settings-browser-times").allTextContents(),
    ).toEqual([
      `登录 3 天前 · 最近使用 今天 ${clock(at(now))}`,
      `登录 20 天前 · 最近使用 昨天 ${clock(at(now - DAY))}`,
      "登录 12 天前 · 最近使用 3 天前",
    ]);
    // The full time on hover.
    expect(
      await rows
        .first()
        .locator(".settings-browser-times > span")
        .first()
        .getAttribute("title"),
    ).toMatch(/^\d{4}\/\d\d\/\d\d \d\d:\d\d$/u);
    // In no section: the page's last part, under a rule.
    expect(
      await page.evaluate(() =>
        document
          .querySelector(".settings-content")!
          .lastElementChild?.classList.contains("settings-browsers"),
      ),
    ).toBe(true);
    await part.scrollIntoViewIfNeeded();
    await shot(page, "settings-browsers");
    await page.setViewportSize({ width: 1280, height: 800 });
    await part.scrollIntoViewIfNeeded();
    await shot(page, "settings-browsers-1280");

    // 退出 one: it goes from the list, this browser stays signed in.
    await part
      .getByRole("button", { name: "退出：Firefox · Windows", exact: true })
      .click();
    await expect.poll(() => rows.count()).toBe(2);
    expect(sessions.revoked).toEqual(["s-firefox"]);
    expect(new URL(page.url()).pathname).toBe("/");

    // 退出所有浏览器: asked once, then the login page.
    await part
      .getByRole("button", { name: "退出所有浏览器", exact: true })
      .click();
    const ask = page.getByRole("dialog", { name: "退出所有浏览器？" });
    await ask.getByRole("button", { name: "全部退出", exact: true }).click();
    await page.waitForURL((url) => url.pathname === "/auth");
    expect(sessions.revoked).toEqual(["s-firefox", "*"]);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);

/** Refuses every request under the page's first grant, as a restarted server does. */
async function restartServer(page: Page) {
  const state = { latest: "", stale: "", clients: 0 };
  page.on("response", async (response) => {
    const request = response.request();
    if (
      new URL(request.url()).pathname !== "/api/clients" ||
      request.method() !== "POST"
    )
      return;
    state.clients += 1;
    const grant = (await response.json().catch(() => ({}))) as {
      client_id?: string;
    };
    if (grant.client_id) state.latest = grant.client_id;
  });
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    async (route) => {
      const id = new URL(route.request().url()).searchParams.get("client_id");
      if (state.stale && id === state.stale)
        return route.fulfill({
          status: 401,
          json: { code: "client-required" },
        });
      return route.fallback();
    },
  );
  return {
    state,
    /** The server restarts: the grant in use is refused from now on. */
    restart: () => {
      state.stale = state.latest;
    },
  };
}

it("takes a new grant quietly after a restart while still signed in, and goes to the login page only when signed out", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const server = await restartServer(page);
    await page.reload();
    await page.locator(".paper-row").first().waitFor();
    await expect.poll(() => server.state.latest).not.toBe("");
    const clients = server.state.clients;
    server.restart();
    // The next read after the restart: refused, taken again, answered.
    await libraryStatus(page, "有全文");
    await expect.poll(() => page.locator(".paper-row").count()).toBe(1);
    expect(server.state.clients).toBe(clients + 1);
    expect(new URL(page.url()).pathname).toBe("/");
    expect(await page.locator(".ui-error, [role='alert']").count()).toBe(0);
    // And it keeps working under the new grant.
    await libraryStatus(page, "全部");
    await expect
      .poll(() => page.locator(".paper-row").count())
      .toBeGreaterThan(1);

    // Signed out meanwhile: /auth/status says so, the login page follows.
    const second = await restartServer(page);
    await page.reload();
    await page.locator(".paper-row").first().waitFor();
    await page.route("**/auth/status", (route) =>
      route.fulfill({ json: { required: true, authenticated: false } }),
    );
    await expect.poll(() => second.state.latest).not.toBe("");
    second.restart();
    await libraryStatus(page, "有全文");
    await page.waitForURL(/\/auth/u);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);
