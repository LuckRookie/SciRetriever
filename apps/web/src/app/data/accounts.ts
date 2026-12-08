import { useQuery } from "@tanstack/react-query";
import type { ApiClient } from "./api.js";
import { useApi } from "./query.js";
import type { JsonRecord } from "./wire.js";

/**
 * Accounts (technical 10; page specs “设置 → 账号”): who is signed in on a
 * service with accounts, and the administrator's list. A single-library
 * service has no `/api/account` (404): no account, nothing else changes.
 */
export type AccountRole = "admin" | "member";
export interface Account {
  id: string;
  username: string;
  displayName: string;
  role: AccountRole;
}
export interface ManagedAccount extends Account {
  status: "active" | "disabled";
  createdAt: string | null;
  lastLoginAt: string | null;
  library: { open: boolean; busy: boolean; failed: boolean };
}
const text = (value: unknown) => (typeof value === "string" ? value : "");
const role = (value: unknown): AccountRole =>
  value === "admin" ? "admin" : "member";
function readAccount(value: JsonRecord): Account {
  return {
    id: text(value.id),
    username: text(value.username),
    displayName: text(value.display_name),
    role: role(value.role),
  };
}
/** The signed-in account, or null on a single-library service. */
export async function account(
  api: ApiClient,
  signal?: AbortSignal,
): Promise<Account | null> {
  const response = await api.fetch("/api/account", signal ? { signal } : {});
  if (response.status === 404) return null;
  return readAccount(await api.json(response));
}
/** Settings asks once per page: the 账号 section and members' read-only configuration hang on it. */
export function useAccount() {
  const api = useApi();
  return useQuery({
    queryKey: ["account"],
    queryFn: ({ signal }) => account(api, signal),
    enabled: api.kind === "workspace",
    staleTime: Infinity,
    retry: false,
  });
}
export async function listAccounts(
  api: ApiClient,
  signal?: AbortSignal,
): Promise<ManagedAccount[]> {
  const value = await api.read("/api/accounts", signal);
  const items = Array.isArray(value.accounts) ? value.accounts : [];
  return items.map((item) => {
    const entry = (item && typeof item === "object" ? item : {}) as JsonRecord;
    const library = (
      entry.library && typeof entry.library === "object" ? entry.library : {}
    ) as JsonRecord;
    return {
      ...readAccount(entry),
      status: entry.status === "disabled" ? "disabled" : "active",
      createdAt: text(entry.created_at) || null,
      lastLoginAt: text(entry.last_login_at) || null,
      library: {
        open: library.open === true,
        busy: library.busy === true,
        failed: library.failed === true,
      },
    };
  });
}
export function createAccount(
  api: ApiClient,
  input: {
    username: string;
    displayName: string;
    role: AccountRole;
    initialPassword: string;
  },
) {
  return api.request("/api/accounts", {
    username: input.username,
    display_name: input.displayName,
    role: input.role,
    initial_password: input.initialPassword,
  });
}
export function manageAccount(
  api: ApiClient,
  id: string,
  action: "disable" | "enable" | "reopen",
) {
  return api.request(`/api/accounts/${encodeURIComponent(id)}/${action}`, {});
}
export function resetPassword(api: ApiClient, id: string, password: string) {
  return api.request(`/api/accounts/${encodeURIComponent(id)}/reset-password`, {
    new_password: password,
  });
}
/** 修改密码 in settings: the page's own grant, like any other write. */
export function changePassword(
  api: ApiClient,
  currentPassword: string,
  newPassword: string,
) {
  return api.request("/api/account/password", {
    current_password: currentPassword,
    new_password: newPassword,
  });
}
/** Why an account action was refused, in the person's words (technical 10, 6). */
export function accountFailure(code: string): string {
  switch (code) {
    case "account-username-exists":
      return "这个用户名已被使用。";
    case "account-input-invalid":
      return "用户名或显示名不符合要求。";
    case "accounts-data-root-unsupported":
      return "账号数据目录所在的文件系统不受支持，无法建立文献库。";
    case "last-admin-required":
      return "系统里至少要保留一个启用的管理员。";
    case "cannot-disable-self":
      return "不能停用自己的账号。";
    case "password-invalid":
      return "密码不符合要求：至少 8 个字节，不能与用户名相同。";
    default:
      return "";
  }
}
