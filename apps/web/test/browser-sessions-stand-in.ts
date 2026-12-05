import type { Page, Route } from "playwright";

/**
 * The signed-in browser routes of product interface 2.4 as the service will
 * have them (backend commit f35a7834, not merged yet), stood in for in front
 * of today's service: list, 退出 one, 退出所有浏览器. Signing this browser out
 * clears its cookies, as the service clears its login cookie.
 * Remove once the service has them.
 */
export interface StandInSession {
  id: string;
  browser: string | null;
  os: string | null;
  created_at: string;
  last_used_at: string;
  current: boolean;
}
export interface BrowserSessionsStandIn {
  readonly sessions: StandInSession[];
  /** Each revoke request's body, in order; `"*"` for 退出所有浏览器. */
  readonly revoked: string[];
}
/** Answers as the service does when it clears this browser's login cookie. */
async function signedOut(page: Page, route: Route, json: unknown) {
  await page.context().clearCookies();
  await route.fulfill({ json });
}
export async function standInBrowserSessions(
  page: Page,
  sessions: StandInSession[],
): Promise<BrowserSessionsStandIn> {
  const state: BrowserSessionsStandIn = {
    sessions: [...sessions],
    revoked: [],
  };
  const ordered = () => [
    ...state.sessions.filter((s) => s.current),
    ...state.sessions
      .filter((s) => !s.current)
      .sort((a, b) => b.last_used_at.localeCompare(a.last_used_at)),
  ];
  await page.route(
    (url) => url.pathname.startsWith("/api/auth/sessions"),
    async (route) => {
      const url = new URL(route.request().url());
      // Web login only, with the page's grant like every /api route.
      if (!url.searchParams.get("client_id"))
        return route.fulfill({
          status: 401,
          json: { code: "client-required" },
        });
      if (url.pathname === "/api/auth/sessions")
        return route.fulfill({ json: { sessions: ordered() } });
      if (url.pathname === "/api/auth/sessions/revoke-all") {
        state.revoked.push("*");
        const revoked = state.sessions.length;
        state.sessions.length = 0;
        return signedOut(page, route, { revoked, authenticated: false });
      }
      const { id } = route.request().postDataJSON() as { id: string };
      state.revoked.push(id);
      const at = state.sessions.findIndex((s) => s.id === id);
      if (at < 0)
        return route.fulfill({
          status: 404,
          json: { code: "auth-session-not-found" },
        });
      const [gone] = state.sessions.splice(at, 1);
      if (gone!.current)
        return signedOut(page, route, { revoked: true, current: true });
      return route.fulfill({ json: { revoked: true, current: false } });
    },
  );
  return state;
}
