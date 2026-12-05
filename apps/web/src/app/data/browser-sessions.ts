import { ApiError, type ApiClient } from "./api.js";
import { shortTime } from "../strings.js";

/**
 * The browsers signed in to this service (web guide “启动与数据库绑定”,
 * product interface 2.4 “已登录浏览器管理路由”): web login only, the
 * current one first and the rest by last use.
 */
export interface BrowserSession {
  readonly id: string;
  readonly browser: string | null;
  readonly os: string | null;
  readonly created_at: string;
  readonly last_used_at: string;
  readonly current: boolean;
}
const text = (v: unknown) => (typeof v === "string" && v ? v : null);
function readSession(value: unknown): BrowserSession | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string") return null;
  return {
    id: v.id,
    browser: text(v.browser),
    os: text(v.os),
    created_at: String(v.created_at ?? ""),
    last_used_at: String(v.last_used_at ?? ""),
    current: v.current === true,
  };
}
export async function readBrowserSessions(
  api: ApiClient,
  signal?: AbortSignal,
): Promise<BrowserSession[]> {
  const value = await api.read("/api/auth/sessions", signal);
  return (Array.isArray(value.sessions) ? value.sessions : [])
    .map(readSession)
    .filter((s): s is BrowserSession => s !== null);
}
/**
 * 退出 one browser. Signing this one out leaves for the login page; one
 * already gone counts as signed out.
 */
export async function signOutBrowser(
  api: ApiClient,
  id: string,
): Promise<void> {
  try {
    const value = await api.request("/api/auth/sessions/revoke", { id });
    if (value.current === true) api.signedOut();
  } catch (error) {
    if (error instanceof ApiError && error.code === "auth-session-not-found")
      return;
    throw error;
  }
}
/** 退出所有浏览器, this one too: then the login page. */
export async function signOutEveryBrowser(api: ApiClient): Promise<void> {
  await api.request("/api/auth/sessions/revoke-all", {});
  api.signedOut();
}
/** “Chrome · macOS”; neither known: “未知浏览器”. */
export const browserName = (session: BrowserSession) =>
  [session.browser, session.os].filter(Boolean).join(" · ") || "未知浏览器";
/**
 * When a browser signed in or was last used, counted back from now: “今天
 * 10:12”, “昨天 09:30”, “3 天前”; a month and more by design core rule 6.
 */
export function sinceTime(value: string, now: Date = new Date()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  const day = (d: Date) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(now) - day(date)) / 86_400_000);
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (days <= 0) return `今天 ${clock}`;
  if (days === 1) return `昨天 ${clock}`;
  if (days < 30) return `${days} 天前`;
  return shortTime(date, now);
}
