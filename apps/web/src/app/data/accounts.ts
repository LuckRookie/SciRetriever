import { useQuery } from "@tanstack/react-query";
import type { ApiClient } from "./api.js";
import { useApi } from "./query.js";
import type { JsonRecord } from "./wire.js";

/**
 * Accounts (technical 10; page specs “设置 → 账号”): who is signed in on a
 * service with accounts, and the administrator's list. A single-library
 * service has no `/api/account`: `/auth/status` does not say `accounts`, the
 * page never asks, and there is no account; nothing else changes.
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
  /** This month's use, on services that report it (technical 10, 11.4). */
  usage: AccountUsage | null;
  library: {
    open: boolean;
    busy: boolean;
    failed: boolean;
    /** Why it does not open (technical 10, 10.3); never a key. */
    failureCode: string | null;
    failureReason: string | null;
  };
  /** How big the library is (technical 10, 12.1). */
  libraryStats: LibraryStats;
}
/**
 * A library's size (technical 10, 12.1): its papers as the library itself
 * counts them, and its files on disk as the portal last measured them; null
 * until first said.
 */
export interface LibraryStats {
  literatures: number | null;
  literaturesAt: string | null;
  diskBytes: number | null;
  diskAt: string | null;
  /** A measuring of the disk is queued or running. */
  measuring: boolean;
}
const text = (value: unknown) => (typeof value === "string" ? value : "");
const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
function readLibraryStats(value: unknown): LibraryStats {
  const entry = (value && typeof value === "object" ? value : {}) as JsonRecord;
  return {
    literatures: count(entry.literatures),
    literaturesAt: text(entry.literatures_at) || null,
    diskBytes: count(entry.disk_bytes),
    diskAt: text(entry.disk_at) || null,
    measuring: entry.measuring === true,
  };
}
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
  if (!api.accounts) return null;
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
        failureCode: text(library.failure_code) || null,
        failureReason: text(library.failure_reason) || null,
      },
      usage: readUsage(entry.usage),
      libraryStats: readLibraryStats(entry.library_stats),
    };
  });
}

/** One month of a member's use (technical 10, 12.2): Agents and pages parsed. */
export interface UsageMonth {
  /** `YYYY-MM`. */
  month: string;
  agents: number;
  parsing: number;
}
/** Up to 12 months, newest first, months without use included as 0. */
export interface UsageHistory {
  months: UsageMonth[];
}
export async function usageHistory(
  api: ApiClient,
  id: string,
  signal?: AbortSignal,
): Promise<UsageHistory> {
  const value = await api.read(
    `/api/accounts/${encodeURIComponent(id)}/usage-history`,
    signal,
  );
  const items = Array.isArray(value.months) ? value.months : [];
  return {
    months: items
      .map((item) => {
        const entry = (
          item && typeof item === "object" ? item : {}
        ) as JsonRecord;
        return {
          month: text(entry.month),
          agents: count(entry.agents) ?? 0,
          parsing: count(entry.parsing) ?? 0,
        };
      })
      .filter((entry) => /^\d{4}-\d{2}$/u.test(entry.month))
      .slice(0, 12),
  };
}
/** The months to list: from the earliest with any use up to now; none before it. */
export function usedMonths(history: UsageHistory): UsageMonth[] {
  let last = -1;
  history.months.forEach((entry, at) => {
    if (entry.agents > 0 || entry.parsing > 0) last = at;
  });
  return history.months.slice(0, last + 1);
}
/** 重新统计: queues measuring this library's disk use again. */
export function measureDisk(api: ApiClient, id: string) {
  return api.request(
    `/api/accounts/${encodeURIComponent(id)}/measure-disk`,
    {},
  );
}

/**
 * Where new members' libraries go (technical 10, 12.3): the data root, and
 * the room on its disk, read on each request.
 */
export interface DataRoot {
  path: string;
  totalBytes: number | null;
  freeBytes: number | null;
  /** The path is on a local disk a library can live on. */
  supported: boolean;
}
export async function dataRoot(
  api: ApiClient,
  signal?: AbortSignal,
): Promise<DataRoot> {
  const value = await api.read("/api/accounts/data-root", signal);
  return {
    path: text(value.path),
    totalBytes: count(value.total_bytes),
    freeBytes: count(value.free_bytes),
    supported: value.supported !== false,
  };
}
/** Changes only where libraries made from now on go; none is moved. */
export function setDataRoot(api: ApiClient, path: string) {
  return api.request("/api/accounts/data-root", { path });
}
/** Why a data root was refused, under its field (technical 10, 12.3). */
export function dataRootFailure(code: string): string {
  switch (code) {
    case "accounts-data-root-not-absolute":
      return "不是绝对路径。";
    case "accounts-data-root-not-writable":
      return "这个位置不可写。";
    case "accounts-data-root-unsupported":
      return "不是本机磁盘。";
    default:
      return "";
  }
}
/** A size on disk: GB with one decimal, MB below 1 GB. */
export function diskText(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  const figure = (value: number) =>
    value.toLocaleString("zh-CN", {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
  return mb < 1024 ? `${figure(mb)} MB` : `${figure(mb / 1024)} GB`;
}

/**
 * This month's use of the shared services (technical 10, 11.3–11.4): per
 * kind, what was used, the limit (null: no limit), and whether 80% or all of
 * it is used; whose service each kind runs on.
 */
export type QuotaCategory = "agents" | "parsing";
export interface CategoryUsage {
  category: QuotaCategory;
  used: number;
  limit: number | null;
  warning: boolean;
  exhausted: boolean;
  /** Set for this account, or the service's default; null when not said. */
  limitSource: "account" | "default" | null;
}
export interface AccountUsage {
  month: string;
  categories: CategoryUsage[];
  /** A kind on the member's own service is not counted. */
  own: Record<QuotaCategory, boolean>;
}
/** Where a limit comes from, in the administrator's table (page specs “设置 → 账号”). */
export const LIMIT_SOURCES = {
  account: "单独设置",
  default: "默认",
} as const;
export const QUOTA_LABELS: Readonly<Record<QuotaCategory, string>> = {
  agents: "Agents",
  parsing: "文件解析",
};
function readUsage(value: unknown): AccountUsage | null {
  if (!value || typeof value !== "object") return null;
  const item = value as JsonRecord;
  const services = (
    item.services && typeof item.services === "object" ? item.services : {}
  ) as JsonRecord;
  const categories = (Array.isArray(item.categories) ? item.categories : [])
    .map((entry) => {
      const row = (
        entry && typeof entry === "object" ? entry : {}
      ) as JsonRecord;
      const category: QuotaCategory | null =
        row.category === "agents" || row.category === "parsing"
          ? row.category
          : null;
      if (!category) return null;
      return {
        category,
        used: typeof row.used === "number" ? row.used : 0,
        limit: typeof row.limit === "number" ? row.limit : null,
        warning: row.warning === true,
        exhausted: row.exhausted === true,
        limitSource:
          row.limit_source === "account" || row.limit_source === "default"
            ? row.limit_source
            : null,
      };
    })
    .filter((row): row is CategoryUsage => row !== null);
  return {
    month: text(item.month),
    categories,
    own: {
      agents: services.agents === "account",
      parsing: services.parsing === "account",
    },
  };
}
/**
 * Where a closed 用量提醒 is remembered (technical 10, 11.5): per account,
 * month, kind and line, so another account on this browser still sees its
 * own, and closing 已用 80% leaves 已用完 to show when it comes.
 */
export function quotaWarningKey(
  account: string,
  month: string,
  row: Pick<CategoryUsage, "category" | "exhausted">,
): string {
  return `quota-warning-closed:${account}:${month}:${row.category}:${row.exhausted ? "100" : "80"}`;
}
/** The 用量提醒 to show: kinds counted here at 80% or more, not closed by this account. */
export function openQuotaWarnings(
  usage: AccountUsage | null | undefined,
  account: string,
  closed: (key: string) => boolean,
): CategoryUsage[] {
  if (!usage) return [];
  return usage.categories.filter(
    (row) =>
      row.warning &&
      !usage.own[row.category] &&
      !closed(quotaWarningKey(account, usage.month, row)),
  );
}
export async function accountUsage(
  api: ApiClient,
  signal?: AbortSignal,
): Promise<AccountUsage | null> {
  if (!api.accounts) return null;
  return readUsage(await api.read("/api/account/usage", signal));
}
/** 额度 in the administrator's table: a number, null for no limit, or back to the default. */
export function setQuota(
  api: ApiClient,
  id: string,
  change:
    | Partial<Record<QuotaCategory, number | null>>
    | { reset: QuotaCategory[] },
) {
  return api.request(`/api/accounts/${encodeURIComponent(id)}/quota`, change);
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
/**
 * 恢复统一配置 for a member whose own services keep their library from
 * opening (technical 10, 10.3): removes them, keys too, and reopens it.
 */
export function resetServices(api: ApiClient, id: string) {
  return api.request(`/api/accounts/${encodeURIComponent(id)}/reset-services`, {
    category: "all",
  });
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
    case "username-taken":
      return "用户名已被使用。";
    case "account-input-invalid":
      return "用户名或显示名不符合要求。";
    case "accounts-data-root-unsupported":
      return "账号数据目录所在的文件系统不受支持，无法建立文献库。";
    case "last-admin-required":
      return "至少要保留一位启用的管理员。";
    case "cannot-disable-self":
      return "不能停用自己的账号。";
    case "cannot-demote-self":
      return "不能降低自己的身份。";
    case "account-not-disabled":
      return "停用后才能删除。";
    case "confirm-username-mismatch":
      return "输入的用户名与这个账号不一致。";
    case "password-invalid":
      return "密码不符合要求：至少 8 个字节，不能与用户名相同。";
    default:
      return "";
  }
}

/**
 * Agent keys (technical 10, 9.1–9.3): one row a key the account made; the
 * administrator also sees the key file the service has always had, which
 * cannot be revoked here.
 */
export interface AgentKey {
  id: string | null;
  kind: "agent-key" | "key-file";
  name: string;
  revocable: boolean;
  createdAt: string | null;
  lastUsedAt: string | null;
}
export async function listAgentKeys(
  api: ApiClient,
  signal?: AbortSignal,
): Promise<AgentKey[]> {
  const value = await api.read("/api/account/keys", signal);
  const items = Array.isArray(value.keys) ? value.keys : [];
  return items.map((item) => {
    const entry = (item && typeof item === "object" ? item : {}) as JsonRecord;
    const kind = entry.kind === "key-file" ? "key-file" : "agent-key";
    return {
      id: text(entry.key_id) || null,
      kind,
      name: text(entry.name),
      revocable: kind === "agent-key" && entry.revocable === true,
      createdAt: text(entry.created_at) || null,
      lastUsedAt: text(entry.last_used_at) || null,
    };
  });
}
/** The key itself comes back this once only. */
export async function createAgentKey(
  api: ApiClient,
  name: string,
): Promise<{ id: string; name: string; key: string }> {
  const value = await api.request("/api/account/keys", { name });
  return {
    id: text(value.key_id),
    name: text(value.name),
    key: text(value.key),
  };
}
export function revokeAgentKey(api: ApiClient, id: string) {
  return api.request(`/api/account/keys/${encodeURIComponent(id)}/revoke`, {});
}
/**
 * The paragraph a person hands their own Agent (technical 10, 9.4): the
 * library's address, its install instructions and the key, and which of
 * the instructions' cases to follow.
 */
export function agentHandover(origin: string, key: string): string {
  return (
    `请接入我的 SciRetriever 文献库。文献库地址：${origin}。` +
    `先读安装说明 ${origin}/agent/install.md，按安装说明里“使用者给了你一把钥匙”的情况接入：` +
    "钥匙只经标准输入交给 connection.py setup --key-stdin，不要放进命令行参数、环境变量、网址或日志，也不要回显。" +
    "连接返回 401 时停下来告诉我，由我在网页上新建一把，不要自行改用别的接入方式。" +
    `钥匙：${key}`
  );
}

/** One maintenance record about the signed-in account (technical 10, 9.5). */
export interface AuditItem {
  id: string;
  at: string;
  action: string;
  actorName: string | null;
  actorUsername: string | null;
  detail: JsonRecord;
}
export async function listAudit(
  api: ApiClient,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<{ items: AuditItem[]; nextCursor: string | null }> {
  const query = new URLSearchParams({ limit: "20" });
  if (cursor) query.set("cursor", cursor);
  const value = await api.read(`/api/account/audit?${query}`, signal);
  const items = Array.isArray(value.items) ? value.items : [];
  return {
    items: items.map((item) => {
      const entry = (
        item && typeof item === "object" ? item : {}
      ) as JsonRecord;
      return {
        id: text(entry.audit_id),
        at: text(entry.at),
        action: text(entry.action),
        actorName: text(entry.actor_name) || null,
        actorUsername: text(entry.actor_username) || null,
        detail: (entry.detail && typeof entry.detail === "object"
          ? entry.detail
          : {}) as JsonRecord,
      };
    }),
    nextCursor: text(value.next_cursor) || null,
  };
}
/**
 * 维护记录's 事项 (page specs “设置 → 账号”): every record about the
 * account, in the page's words. One the page does not know yet is
 * “账号记录”, its own name kept for the hover (`raw`).
 */
const AUDIT_TEXT: Readonly<Record<string, string>> = {
  "account.create": "管理员创建了账号",
  "account.migrate-admin": "由单用户服务迁移而来",
  "account.change-password": "你修改了密码",
  "account.reset-password": "管理员重置了密码",
  "account.disable": "管理员停用了账号",
  "account.enable": "管理员启用了账号",
  "account.reopen": "管理员重新打开了文献库",
  "account.set-quota": "管理员调整了额度",
  "account.change-role": "管理员更改了你的身份",
};
export function auditText(
  item: AuditItem,
  /** The signed-in account's user name: who did it decides the words. */
  me?: string,
): { text: string; raw?: string } {
  if (item.action === "account.service-reset")
    return {
      text:
        me && item.actorUsername === me
          ? "你恢复为统一配置"
          : "管理员把你的服务恢复为统一配置",
    };
  if (item.action === "account.update-profile") {
    const { detail } = item;
    const names = [
      detail.previous_username !== detail.username ? "用户名" : "",
      detail.previous_display_name !== detail.display_name ? "显示名" : "",
    ].filter(Boolean);
    const who = me && item.actorUsername === me ? "你" : "管理员";
    return { text: `${who}修改了${names.join("与") || "名称"}` };
  }
  if (item.action === "maintenance-enter") {
    const command = text(item.detail.command);
    return {
      text: `管理员在服务器上进入了你的文献库${command ? `：${command}` : ""}`,
    };
  }
  return Object.hasOwn(AUDIT_TEXT, item.action)
    ? { text: AUDIT_TEXT[item.action]! }
    : { text: "账号记录", raw: item.action };
}
/** Why a key action was refused, in the person's words (technical 10, 9.3). */
export function agentKeyFailure(code: string): string {
  switch (code) {
    case "agent-key-input-invalid":
      return "钥匙名字需为 1–64 个字节。";
    case "agent-key-name-exists":
      return "已有同名的钥匙，请换一个名字。";
    case "agent-key-limit":
      return "每个账号最多 20 把钥匙，请先吊销不用的。";
    case "agent-key-not-found":
      return "这把钥匙已不存在。";
    default:
      return "";
  }
}
