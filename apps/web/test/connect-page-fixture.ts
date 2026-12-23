import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import type { authEntry } from "./auth-entry-fixture.js";

/**
 * The login entry's pages that allow a connection (`/connect/extension`,
 * `/connect/agent`) in Chromium, with a stand-in for the library's answers.
 */
export const ORIGIN = "http://localhost:4198";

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
 * in turn. Signing in through the login card is taken as given.
 */
export async function openConnectPage(
  entry: ReturnType<typeof authEntry>,
  options: {
    address: string;
    accounts: boolean;
    signedIn?: boolean;
    grant?: { status: number; code?: string };
    clients?: number[];
  },
): Promise<{ page: Page; seen: Seen[]; errors: string[] }> {
  const page = await entry.browser().newPage({
    viewport: { width: 1440, height: 900 },
  });
  let signedIn = options.signedIn ?? true;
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
            authenticated: signedIn,
          }),
        );
      case "/auth/login":
        signedIn = true;
        return route.fulfill(json(200, {}));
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
      case "/api/agent/grant":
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
      case "/connect/agent":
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
  await page.goto(`${ORIGIN}${options.address}`);
  return { page, seen, errors };
}
export const card = (page: Page) => page.locator("main.auth-main");
