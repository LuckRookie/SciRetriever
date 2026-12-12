import { expect } from "vitest";
import { portalLogin } from "./workbench-auth-fixture.js";

export interface PortalClient {
  readonly authCookie: string;
  readonly cookie: string;
  readonly grant: { readonly client_id: string; readonly csrf: string };
  readonly call: (
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ) => Promise<Response>;
}

/**
 * Attach one independent workbench tab client grant to a running portal using
 * an already authenticated cookie. Each call allocates its own cookie jar and
 * client grant without sharing mutable state across callers.
 */
export async function attachPortalClient(
  origin: string,
  authCookie: string,
): Promise<PortalClient> {
  const root = await fetch(origin, { headers: { Cookie: authCookie } });
  expect(root.status).toBe(200);
  const wbCookie = root.headers
    .getSetCookie()
    .map((s) => s.split(";")[0]!)
    .join("; ");
  const cookie = `${authCookie}; ${wbCookie}`;
  const init = await fetch(`${origin}/api/clients`, {
    method: "POST",
    headers: {
      Origin: origin,
      Cookie: cookie,
      "X-Workbench-Init": "1",
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  expect(init.status).toBe(201);
  const grant = (await init.json()) as { client_id: string; csrf: string };
  const call: PortalClient["call"] = (path, body, extraHeaders = {}) => {
    const sep = path.includes("?") ? "&" : "?";
    return fetch(`${origin}${path}${sep}client_id=${grant.client_id}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Origin: origin,
        Cookie: cookie,
        ...(body === undefined
          ? {}
          : {
              "Content-Type": "application/json",
              "X-Workbench-Csrf": grant.csrf,
            }),
        ...extraHeaders,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };
  return { authCookie, cookie, grant, call };
}

/**
 * Sign in a newly created member account with its initial password and complete
 * the mandatory first-login password change, returning the authenticated cookie.
 */
export async function loginAndChangeInitialPassword(
  origin: string,
  username: string,
  initialPassword: string,
  nextPassword: string,
): Promise<string> {
  const authCookie = await portalLogin(origin, username, initialPassword);
  const res = await fetch(`${origin}/api/account/password`, {
    method: "POST",
    headers: {
      Origin: origin,
      Cookie: authCookie,
      "X-Workbench-Init": "1",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      current_password: initialPassword,
      new_password: nextPassword,
    }),
  });
  expect(res.status).toBe(200);
  return authCookie;
}
