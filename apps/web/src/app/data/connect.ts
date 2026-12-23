import type {
  AgentGrantErrorCode,
  AgentGrantRequest,
  ExtensionGrantErrorCode,
  ExtensionGrantRequest,
  ExtensionGrantResponse,
} from "@sciretriever/contracts";
import type { Account } from "./accounts.js";
import { keyNameFits } from "./agent-keys.js";

/**
 * Allowing the browser extension or an Agent in the library's page
 * (technical 10 §9.6; page specs “允许浏览器扩展”“允许 Agent 连接”). The
 * page is the login entry's, so it uses the browser's fetch, not the
 * workbench's client; the grant is a write, with a workbench client and its
 * CSRF token as every write (§4.3).
 */
export const CONNECT_EXTENSION_PATH = "/connect/extension";
export const CONNECT_AGENT_PATH = "/connect/agent";

/**
 * 核对码: the request number's first 30 bits, five to a character, shown
 * here and by the Agent, for the person to see they are the same request.
 * Null for what is not a request number.
 */
export function checkCode(request: string): string | null {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(request)) return null;
  const digits =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const letters = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  // A Base64url character holds six bits: the first five are the thirty.
  let bits = 0;
  for (const digit of request.slice(0, 5))
    bits = bits * 64 + digits.indexOf(digit);
  const code = [25, 20, 15, 10, 5, 0]
    .map((shift) => letters[(bits >> shift) & 31])
    .join("");
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}

/**
 * The name the address offers, from outside: one a key can have and with
 * nothing unseen in it (control and direction marks), or “Agent”.
 */
export function agentName(offered: string | null): string {
  const name = offered?.trim() ?? "";
  return keyNameFits(name) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)
    ? name
    : "Agent";
}

/**
 * What allowing came to: granted, the request no longer good (used, or not
 * one that could have been made), or no room for another key.
 */
export type GrantOutcome = "granted" | "used" | "limit";
type GrantErrorCode = ExtensionGrantErrorCode | AgentGrantErrorCode;
const OUTCOMES: Readonly<Record<GrantErrorCode, GrantOutcome>> = {
  "extension-request-used": "used",
  "extension-grant-invalid": "used",
  "agent-request-used": "used",
  "agent-grant-invalid": "used",
  "agent-key-limit": "limit",
};

/** The signed-in account, said in the question on a service with accounts. */
export type SignedIn = Pick<Account, "displayName" | "username">;
export async function signedIn(signal: AbortSignal): Promise<SignedIn | null> {
  const response = await fetch("/api/account", { signal });
  if (!response.ok) return null;
  const value: unknown = await response.json().catch(() => null);
  const item =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  return typeof item.display_name === "string" &&
    typeof item.username === "string"
    ? { displayName: item.display_name, username: item.username }
    : null;
}

const codeOf = async (response: Response) => {
  const value: unknown = await response.json().catch(() => null);
  const code =
    value && typeof value === "object" && "code" in value
      ? String(value.code)
      : "";
  return isGrantError(code) ? OUTCOMES[code] : null;
};
const isGrantError = (code: string): code is GrantErrorCode =>
  Object.hasOwn(OUTCOMES, code);
const FAILED = "暂时无法允许，请稍后重试。";
/** The browser's fetch, a network failure said in the person's words. */
async function send(
  path: string,
  init: RequestInit & { signal: AbortSignal },
): Promise<Response> {
  try {
    return await fetch(path, init);
  } catch (error) {
    if (init.signal.aborted) throw error;
    throw new Error("无法连接服务器，请检查网络后重试。", { cause: error });
  }
}

/**
 * A workbench client for this one write. The workbench's page sets the
 * cookie a client needs; when this page was served without it, that page
 * is asked once for it, as the workbench itself does after a restart.
 */
async function client(
  signal: AbortSignal,
): Promise<{ id: string; csrf: string }> {
  const ask = () =>
    send("/api/clients", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workbench-Init": "1" },
      body: "{}",
      signal,
    });
  let response = await ask();
  if (response.status === 401) {
    await send("/", { headers: { Accept: "text/html" }, signal });
    response = await ask();
  }
  const value: unknown = response.ok ? await response.json() : null;
  if (
    !value ||
    typeof value !== "object" ||
    !("client_id" in value) ||
    !("csrf" in value) ||
    typeof value.client_id !== "string" ||
    typeof value.csrf !== "string"
  )
    throw new Error(FAILED);
  return { id: value.client_id, csrf: value.csrf };
}

export const grantAgent = (grant: AgentGrantRequest, signal: AbortSignal) =>
  allow("/api/agent/grant", grant, signal);
export const grantExtension = (
  grant: ExtensionGrantRequest,
  signal: AbortSignal,
) => allow("/api/extension/grant", grant, signal);

async function allow(
  path: string,
  grant: AgentGrantRequest | ExtensionGrantRequest,
  signal: AbortSignal,
): Promise<GrantOutcome> {
  const { id, csrf } = await client(signal);
  const query = `?client_id=${encodeURIComponent(id)}`;
  const headers = {
    "Content-Type": "application/json",
    "X-Workbench-Csrf": csrf,
  };
  const response = await send(`${path}${query}`, {
    method: "POST",
    headers,
    body: JSON.stringify(grant),
    signal,
  });
  // The client was for this write only.
  void fetch(`/api/clients/disconnect${query}`, {
    method: "POST",
    headers,
    body: "{}",
    keepalive: true,
  }).catch(() => undefined);
  if (response.ok) {
    const value: unknown = await response.json().catch(() => null);
    if (
      value &&
      typeof value === "object" &&
      (value as Partial<ExtensionGrantResponse>).granted === true
    )
      return "granted";
    throw new Error(FAILED);
  }
  const outcome = await codeOf(response);
  if (!outcome) throw new Error(FAILED);
  return outcome;
}
