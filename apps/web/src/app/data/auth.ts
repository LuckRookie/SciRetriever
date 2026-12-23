import { CONNECT_AGENT_PATH, CONNECT_EXTENSION_PATH } from "./connect.js";

/**
 * Authentication transport is shared by the independent login entry. After
 * signing in it returns to the workbench, or to a page allowing the browser
 * extension or an Agent (technical 10 §9.6), with its address as it was.
 */
const DESTINATIONS = ["/", CONNECT_EXTENSION_PATH, CONNECT_AGENT_PATH];
export function loginDestination(search: string, origin: string): string {
  try {
    const next = new URL(
      new URLSearchParams(search).get("next") ?? "/",
      origin,
    );
    return next.origin === origin && DESTINATIONS.includes(next.pathname)
      ? `${next.pathname}${next.search}`
      : "/";
  } catch {
    return "/";
  }
}
/**
 * What `/auth/status` says (accounts 4.1): signed in or not; `accounts` on a
 * service with accounts, whose login takes a user name; and whether the
 * signed-in account must set a new password first (4.2).
 */
export interface LoginStatus {
  authenticated: boolean;
  accounts: boolean;
  mustChangePassword: boolean;
}
export async function loginStatus(signal: AbortSignal): Promise<LoginStatus> {
  const response = await fetch("/auth/status", { signal });
  if (!response.ok) throw new Error("暂时无法确认登录状态。");
  const value: unknown = await response.json();
  const item =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  return {
    authenticated: item.authenticated === true,
    accounts: item.accounts === true,
    mustChangePassword: item.must_change_password === true,
  };
}
/** The login's credentials: a user name with accounts, the password alone without. */
export interface Credentials {
  username?: string;
  password: string;
}
/** Login-route preconditions (accounts 4.1, 4.2): same origin, init header, JSON. */
async function post(
  path: string,
  body: unknown,
  signal: AbortSignal,
): Promise<Response> {
  try {
    return await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workbench-Init": "1" },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error("无法连接服务器，请检查网络后重试。", { cause: error });
  }
}
/** Signs in; resolves to whether a new password must be set before anything else. */
export async function signIn(
  credentials: Credentials,
  signal: AbortSignal,
): Promise<{ mustChangePassword: boolean }> {
  const accounts = credentials.username !== undefined;
  const response = await post(
    "/auth/login",
    accounts
      ? { username: credentials.username, password: credentials.password }
      : { password: credentials.password },
    signal,
  );
  if (response.status === 401)
    throw new Error(
      accounts ? "用户名或密码不正确。" : "密码或 API key 不正确，请重新输入。",
    );
  if (response.status === 429)
    throw new Error("登录尝试过于频繁或会话已满，请稍后重试。");
  if (!response.ok) throw new Error("暂时无法登录，请刷新页面后重试。");
  const value: unknown = await response.json().catch(() => null);
  return {
    mustChangePassword:
      !!value &&
      typeof value === "object" &&
      (value as Record<string, unknown>).must_change_password === true,
  };
}
/**
 * Why a signed-in account's library cannot open (page specs “登录”;
 * accounts 10.3): the portal's safe code and reason, read without the
 * library. `failed` is false while it is merely closed or starting.
 */
export interface LibraryProblem {
  failed: boolean;
  code: string | null;
  reason: string | null;
}
export async function libraryProblem(
  signal: AbortSignal,
): Promise<LibraryProblem> {
  const response = await fetch("/api/account", { signal });
  const value: unknown = response.ok
    ? await response.json().catch(() => null)
    : null;
  const library =
    value && typeof value === "object"
      ? (value as Record<string, unknown>).library
      : null;
  const item =
    library && typeof library === "object"
      ? (library as Record<string, unknown>)
      : {};
  const text = (field: unknown) =>
    typeof field === "string" && field ? field : null;
  return {
    failed: item.failed === true,
    code: text(item.failure_code),
    reason: text(item.failure_reason),
  };
}
/** Codes of a library that does not open because of the member's own services. */
export const OWN_SERVICE_FAILURES: ReadonlySet<string> = new Set([
  "account-configuration-invalid",
  "configuration-credential-missing",
]);
/**
 * 恢复为统一配置 from the sign-in page (accounts 10.3): removes the member's
 * own services, keys too, without the library, which cannot open.
 */
export async function resetOwnServices(signal: AbortSignal): Promise<void> {
  const response = await post(
    "/api/account/services/reset",
    { category: "all" },
    signal,
  );
  if (!response.ok) throw new Error("暂时无法恢复，请稍后重试或联系管理员。");
}
/** 退出登录 from the sign-in page. */
export async function signOut(signal: AbortSignal): Promise<void> {
  const response = await post("/auth/logout", {}, signal);
  if (!response.ok) throw new Error("暂时无法退出登录，请稍后重试。");
}
/** The rule under every new-password form (page specs “登录”, accounts 4.3). */
export const PASSWORD_RULE = "至少 8 个字节，不能与用户名或当前密码相同";
/** Why a new password was refused, in the person's words. */
export function passwordFailure(code: string): string {
  switch (code) {
    case "current-password-invalid":
      return "当前密码不正确。";
    case "password-invalid":
      return `新密码不符合要求：${PASSWORD_RULE}。`;
    case "login-rate-limited":
      return "尝试过于频繁，请稍后重试。";
    default:
      return "暂时无法修改密码，请稍后重试。";
  }
}
/**
 * The new password asked for right after signing in (accounts 4.2): the
 * workbench has no grant yet, so it goes with the login's preconditions.
 */
export async function setFirstPassword(
  currentPassword: string,
  newPassword: string,
  signal: AbortSignal,
): Promise<void> {
  const response = await post(
    "/api/account/password",
    { current_password: currentPassword, new_password: newPassword },
    signal,
  );
  if (response.ok) return;
  const value: unknown = await response.json().catch(() => null);
  const code =
    value && typeof value === "object" && "code" in value
      ? String((value as Record<string, unknown>).code)
      : "";
  throw new Error(passwordFailure(code));
}
