import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { authEntry } from "./auth-entry-fixture.js";
import { loginDestination } from "../src/app/data/auth.js";

/**
 * “允许浏览器扩展” (page specs; technical 10 §9.6) on the login entry's own
 * build, in Chromium, with a stand-in for the library's answers: the page
 * asks who is signed in, takes a workbench client, and allows the
 * extension's request once.
 */
const ORIGIN = "http://localhost:4198";
const REQUEST = "R".repeat(43);
const ADDRESS = `/connect/extension?request=${REQUEST}&browser=Microsoft%20Edge`;
const entry = authEntry();

interface Seen {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}
const json = (status: number, value: unknown) => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(value),
});
/**
 * Opens `address` on a library that is a service with accounts or not,
 * signed in or not; `grant` answers the grant, `clients` the client grants
 * in turn.
 */
async function open(options: {
  address?: string;
  accounts: boolean;
  signedIn?: boolean;
  grant?: { status: number; code?: string };
  clients?: number[];
}): Promise<{ page: Page; seen: Seen[]; errors: string[] }> {
  const page = await entry.browser().newPage({
    viewport: { width: 1440, height: 900 },
  });
  const seen: Seen[] = [],
    errors: string[] = [];
  const clients = [...(options.clients ?? [201])];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route(`${ORIGIN}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = request.headers();
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/"))
      seen.push({
        method: request.method(),
        path: `${url.pathname}${url.search}`,
        body: headers["content-type"]?.includes("json")
          ? request.postDataJSON()
          : null,
        headers,
      });
    switch (url.pathname) {
      case "/auth/status":
        return route.fulfill(
          json(200, {
            required: true,
            accounts: options.accounts,
            authenticated: options.signedIn ?? true,
          }),
        );
      case "/api/account":
        return route.fulfill(
          json(200, {
            id: "a1",
            username: "zhangsan",
            display_name: "张三",
            role: "member",
          }),
        );
      case "/api/clients":
        return route.fulfill(
          (clients.shift() ?? 201) === 401
            ? json(401, { code: "authentication-required" })
            : json(201, { client_id: "client-1", csrf: "csrf-1", view: {} }),
        );
      case "/api/clients/disconnect":
        return route.fulfill(json(200, {}));
      case "/api/extension/grant": {
        const grant = options.grant ?? { status: 200 };
        return route.fulfill(
          json(
            grant.status,
            grant.code
              ? { code: grant.code }
              : {
                  granted: true,
                  key_name: null,
                  expires_at: "2026-12-15T10:10:00.000Z",
                },
          ),
        );
      }
      case "/":
      case "/auth":
      case "/connect/extension":
        return route.fulfill({
          status: 200,
          contentType: "text/html",
          body: await readFile(join(entry.directory(), "auth.html")),
        });
      default:
        return route.fulfill({
          status: 200,
          contentType: url.pathname.endsWith(".css")
            ? "text/css"
            : url.pathname.endsWith(".woff2")
              ? "font/woff2"
              : "text/javascript",
          body: await readFile(join(entry.directory(), url.pathname.slice(1))),
        });
    }
  });
  await page.goto(`${ORIGIN}${options.address ?? ADDRESS}`);
  return { page, seen, errors };
}
const card = (page: Page) => page.locator("main.auth-main");
const shots = process.env.SCIRETRIEVER_CONNECT_SHOTS;

it("returns from the login page to the allow page with its address as it was", () => {
  expect(loginDestination(`?next=${encodeURIComponent(ADDRESS)}`, ORIGIN)).toBe(
    ADDRESS,
  );
  expect(
    loginDestination(`?next=${encodeURIComponent("/connect/other")}`, ORIGIN),
  ).toBe("/");
});

it("allows the extension on a single library: the key file's key, a workbench client taken for the write, and done=1 in the address", async () => {
  // This page was served without the workbench's cookie: the workbench
  // page is asked for it once, then the client.
  const { page, seen, errors } = await open({
    accounts: false,
    clients: [401, 201],
  });
  try {
    await page.getByRole("heading", { name: "允许浏览器扩展" }).waitFor();
    await card(page)
      .getByText(
        "让 Microsoft Edge 上的 SciRetriever 扩展把网页收进这个文献库？",
      )
      .waitFor();
    await card(page)
      .getByText(
        "扩展会得到这个文献库的密钥，能整理与导入文献、取 PDF、解析和加工，会联网或花钱。",
      )
      .waitFor();
    expect(await page.title()).toBe("允许浏览器扩展 · SciRetriever");
    if (shots) {
      await mkdir(shots, { recursive: true });
      await page.screenshot({ path: join(shots, "allow-single.png") });
    }
    expect(seen.map((r) => r.path)).toEqual(["/auth/status"]);
    await page.getByRole("button", { name: "允许", exact: true }).click();
    await card(page).getByText("已连接，可以回到原来的页面。").waitFor();
    const url = new URL(page.url());
    expect(url.pathname + url.search).toBe(`${ADDRESS}&done=1`);
    const grant = seen.find((r) => r.path.startsWith("/api/extension/grant"))!;
    expect(grant.path).toBe("/api/extension/grant?client_id=client-1");
    expect(grant.body).toEqual({ request: REQUEST, browser: "Microsoft Edge" });
    expect(grant.headers["x-workbench-csrf"]).toBe("csrf-1");
    expect(grant.headers.origin).toBe(ORIGIN);
    expect(
      seen
        .filter((r) => r.path === "/api/clients")
        .map((r) => r.headers["x-workbench-init"]),
    ).toEqual(["1", "1"]);
    await expect
      .poll(() => seen.map((r) => r.path))
      .toContain("/api/clients/disconnect?client_id=client-1");
    // Opened again with done=1, it is already settled: nothing is asked.
    await page.reload();
    await card(page).getByText("已连接，可以回到原来的页面。").waitFor();
    expect(seen.filter((r) => r.path === "/auth/status")).toHaveLength(1);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 60_000);

it("names the account on a service with accounts, and 不允许 sends nothing", async () => {
  const { page, seen, errors } = await open({ accounts: true });
  try {
    await card(page)
      .getByText(
        "让 Microsoft Edge 上的 SciRetriever 扩展以 张三（zhangsan）的身份把网页收进你的文献库？",
      )
      .waitFor();
    await card(page)
      .getByText(
        "扩展会得到一把“联网与加工”的钥匙，能整理与导入文献、取 PDF、解析和加工，会联网或花钱；它列在“设置 → Agent 接入”里，可以随时收回。",
      )
      .waitFor();
    if (shots)
      await page.screenshot({ path: join(shots, "allow-accounts.png") });
    await page.getByRole("button", { name: "不允许", exact: true }).click();
    await card(page).getByText("已拒绝，可以关闭这一页。").waitFor();
    expect(await page.getByRole("button").count()).toBe(0);
    expect(seen.some((r) => r.path.startsWith("/api/extension/"))).toBe(false);
    expect(new URL(page.url()).searchParams.get("done")).toBeNull();
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 60_000);

it("says the request has expired when it was used already, or when the address has none", async () => {
  const used = await open({
    accounts: true,
    grant: { status: 409, code: "extension-request-used" },
  });
  try {
    await used.page.getByRole("button", { name: "允许", exact: true }).click();
    await card(used.page)
      .getByText("这个连接请求已失效，请回到扩展重新按“连接”。")
      .waitFor();
    expect(new URL(used.page.url()).searchParams.get("done")).toBeNull();
  } finally {
    await used.page.close();
  }
  const none = await open({
    accounts: true,
    address: "/connect/extension?browser=Chrome",
  });
  try {
    await card(none.page)
      .getByText("这个连接请求已失效，请回到扩展重新按“连接”。")
      .waitFor();
    expect(none.seen).toEqual([]);
  } finally {
    await none.page.close();
  }
}, 60_000);

it("says the account's 20 Agent keys are all in use, with a way to Agent 接入", async () => {
  const { page, errors } = await open({
    accounts: true,
    grant: { status: 409, code: "agent-key-limit" },
  });
  try {
    await page.getByRole("button", { name: "允许", exact: true }).click();
    await card(page)
      .getByText(
        "你的 Agent 钥匙已满 20 把，请先在“设置 → Agent 接入”吊销不用的。",
      )
      .waitFor();
    if (shots) await page.screenshot({ path: join(shots, "allow-full.png") });
    await page.getByRole("button", { name: "打开 Agent 接入" }).click();
    await page.waitForURL(
      (url) =>
        url.pathname === "/" &&
        url.searchParams.get("view") === "set" &&
        url.searchParams.get("setting") === "agents",
    );
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 60_000);

it("sends a visitor who is not signed in to the login page first, keeping the address to return to", async () => {
  const { page } = await open({ accounts: true, signedIn: false });
  try {
    await page.waitForURL((url) => url.pathname === "/auth");
    expect(new URL(page.url()).searchParams.get("next")).toBe(ADDRESS);
    await page.getByRole("heading", { name: "打开文献库" }).waitFor();
  } finally {
    await page.close();
  }
}, 60_000);
