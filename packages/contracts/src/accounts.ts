import { ContractValidationError, parseUtcTimestamp } from "./index.js";

/** What an Agent key may do; each tier includes those before it (technical 10-accounts.md §9.1). */
export const AGENT_KEY_TIERS = [
  "read",
  "organize-intake",
  "network-process",
] as const;
export type AgentKeyTier = (typeof AGENT_KEY_TIERS)[number];
export const isAgentKeyTier = (value: unknown): value is AgentKeyTier =>
  (AGENT_KEY_TIERS as readonly unknown[]).includes(value);
/** Whether a key of tier `held` may do what needs `needs`. */
export const agentKeyTierCovers = (held: AgentKeyTier, needs: AgentKeyTier) =>
  AGENT_KEY_TIERS.indexOf(held) >= AGENT_KEY_TIERS.indexOf(needs);

/** Maximum months returned by `GET /api/accounts/<id>/usage-history` (technical 10-accounts.md §12.2). */
export const ACCOUNT_USAGE_HISTORY_MAX_MONTHS = 12;

/** Validation failure codes for `POST /api/accounts/data-root` (technical 10-accounts.md §12.3). */
export const ACCOUNTS_DATA_ROOT_ERROR_CODES = [
  "accounts-data-root-not-absolute",
  "accounts-data-root-not-writable",
  "accounts-data-root-unsupported",
] as const;
export type AccountsDataRootErrorCode =
  (typeof ACCOUNTS_DATA_ROOT_ERROR_CODES)[number];

/** Per-account library scale summary attached to `GET /api/accounts` (technical 10-accounts.md §§12.1, 12.4). */
export interface AccountLibraryStats {
  readonly literatures: number | null;
  readonly literatures_at: string | null;
  readonly disk_bytes: number | null;
  readonly disk_at: string | null;
  readonly measuring: boolean;
}

/** One month entry in `GET /api/accounts/<id>/usage-history` (technical 10-accounts.md §§12.2, 12.4). */
export interface AccountMonthlyUsageEntry {
  readonly month: string;
  readonly agents: number;
  readonly parsing: number;
}

/** Response body of `GET /api/accounts/<id>/usage-history` (most recent month first, at most 12 months). */
export interface AccountUsageHistory {
  readonly months: readonly AccountMonthlyUsageEntry[];
}

/** Response body of `POST /api/accounts/<id>/measure-disk`. */
export interface AccountMeasureDiskResult {
  readonly queued: true;
  readonly library_stats: AccountLibraryStats;
}

/** Response body of `GET /api/accounts/data-root` and `POST /api/accounts/data-root`. */
export interface AccountsDataRoot {
  readonly path: string;
  readonly total_bytes: number | null;
  readonly free_bytes: number | null;
  readonly supported: boolean;
}

/** Request body of `POST /api/accounts/data-root`. */
export interface AccountsDataRootUpdateRequest {
  readonly path: string;
}

const YEAR_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/u;

function fail(path: readonly string[]): never {
  throw new ContractValidationError(path);
}

function exactRecord(
  value: unknown,
  keys: readonly string[],
  path: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(path);
  const record = value as Record<string, unknown>;
  const actual = Object.keys(record);
  if (
    actual.length !== keys.length ||
    keys.some((key) => !Object.hasOwn(record, key))
  ) {
    fail(path);
  }
  return record;
}

function nonNegativeInteger(value: unknown, path: readonly string[]): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail(path);
  }
  return value;
}

function nullableNonNegativeInteger(
  value: unknown,
  path: readonly string[],
): number | null {
  return value === null ? null : nonNegativeInteger(value, path);
}

function nullableTimestamp(
  value: unknown,
  path: readonly string[],
): string | null {
  if (value === null) return null;
  try {
    return parseUtcTimestamp(value);
  } catch {
    fail(path);
  }
}

export function parseAccountLibraryStats(value: unknown): AccountLibraryStats {
  const r = exactRecord(
    value,
    ["literatures", "literatures_at", "disk_bytes", "disk_at", "measuring"],
    ["library_stats"],
  );
  const literatures = nullableNonNegativeInteger(r.literatures, [
    "library_stats",
    "literatures",
  ]);
  const literatures_at = nullableTimestamp(r.literatures_at, [
    "library_stats",
    "literatures_at",
  ]);
  if ((literatures === null) !== (literatures_at === null)) {
    fail(["library_stats", "literatures_at"]);
  }
  const disk_bytes = nullableNonNegativeInteger(r.disk_bytes, [
    "library_stats",
    "disk_bytes",
  ]);
  const disk_at = nullableTimestamp(r.disk_at, ["library_stats", "disk_at"]);
  if ((disk_bytes === null) !== (disk_at === null)) {
    fail(["library_stats", "disk_at"]);
  }
  if (typeof r.measuring !== "boolean") {
    fail(["library_stats", "measuring"]);
  }
  return Object.freeze({
    literatures,
    literatures_at,
    disk_bytes,
    disk_at,
    measuring: r.measuring,
  });
}

export function parseAccountMonthlyUsageEntry(
  value: unknown,
  path: readonly string[] = ["month_entry"],
): AccountMonthlyUsageEntry {
  const r = exactRecord(value, ["month", "agents", "parsing"], path);
  if (typeof r.month !== "string" || !YEAR_MONTH_RE.test(r.month)) {
    fail([...path, "month"]);
  }
  return Object.freeze({
    month: r.month,
    agents: nonNegativeInteger(r.agents, [...path, "agents"]),
    parsing: nonNegativeInteger(r.parsing, [...path, "parsing"]),
  });
}

export function parseAccountUsageHistory(value: unknown): AccountUsageHistory {
  const r = exactRecord(value, ["months"], ["usage_history"]);
  if (
    !Array.isArray(r.months) ||
    r.months.length > ACCOUNT_USAGE_HISTORY_MAX_MONTHS
  ) {
    fail(["usage_history", "months"]);
  }
  const months: AccountMonthlyUsageEntry[] = [];
  for (let i = 0; i < r.months.length; i++) {
    const entry = parseAccountMonthlyUsageEntry(r.months[i], [
      "usage_history",
      "months",
      String(i),
    ]);
    if (i > 0 && entry.month >= months[i - 1]!.month) {
      fail(["usage_history", "months", String(i), "month"]);
    }
    months.push(entry);
  }
  return Object.freeze({
    months: Object.freeze(months),
  });
}

export function parseAccountMeasureDiskResult(
  value: unknown,
): AccountMeasureDiskResult {
  const r = exactRecord(value, ["queued", "library_stats"], ["measure_disk"]);
  if (r.queued !== true) {
    fail(["measure_disk", "queued"]);
  }
  return Object.freeze({
    queued: true,
    library_stats: parseAccountLibraryStats(r.library_stats),
  });
}

export function parseAccountsDataRoot(value: unknown): AccountsDataRoot {
  const r = exactRecord(
    value,
    ["path", "total_bytes", "free_bytes", "supported"],
    ["data_root"],
  );
  if (
    typeof r.path !== "string" ||
    !r.path.length ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/u.test(r.path)
  ) {
    fail(["data_root", "path"]);
  }
  const total_bytes = nullableNonNegativeInteger(r.total_bytes, [
    "data_root",
    "total_bytes",
  ]);
  const free_bytes = nullableNonNegativeInteger(r.free_bytes, [
    "data_root",
    "free_bytes",
  ]);
  if ((total_bytes === null) !== (free_bytes === null)) {
    fail(["data_root", "free_bytes"]);
  }
  if (total_bytes !== null && free_bytes !== null && free_bytes > total_bytes) {
    fail(["data_root", "free_bytes"]);
  }
  if (typeof r.supported !== "boolean") {
    fail(["data_root", "supported"]);
  }
  return Object.freeze({
    path: r.path,
    total_bytes,
    free_bytes,
    supported: r.supported,
  });
}

export function parseAccountsDataRootUpdateRequest(
  value: unknown,
): AccountsDataRootUpdateRequest {
  const r = exactRecord(value, ["path"], ["data_root_update"]);
  if (
    typeof r.path !== "string" ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/u.test(r.path)
  ) {
    fail(["data_root_update", "path"]);
  }
  return Object.freeze({ path: r.path });
}

export type AccountRole = "admin" | "member";
export type AccountStatus = "active" | "disabled";
export interface AccountLibrarySummary {
  readonly open: boolean;
  readonly busy: boolean;
  readonly failed: boolean;
  readonly failure_code?: string | null;
  readonly failure_reason?: string | null;
}
export interface SelfAccountSummary {
  readonly id: string;
  readonly username: string;
  readonly display_name: string;
  readonly role: AccountRole;
  readonly must_change_password: boolean;
}
export interface ManagedAccountSummary {
  readonly id: string;
  readonly username: string;
  readonly display_name: string;
  readonly role: AccountRole;
  readonly status: AccountStatus;
  readonly created_at: string;
  readonly last_login_at: string | null;
  readonly library: AccountLibrarySummary;
}
export interface AccountProfileUpdateRequest {
  readonly username?: string;
  readonly display_name?: string;
}
export interface AccountProfileUpdateResponse {
  readonly account: ManagedAccountSummary;
}
export interface SelfAccountProfileUpdateRequest {
  readonly display_name: string;
}
export interface SelfAccountProfileUpdateResponse {
  readonly account: SelfAccountSummary;
}
export interface AccountRoleUpdateRequest {
  readonly role: AccountRole;
}
export interface AccountRoleUpdateResponse {
  readonly account: ManagedAccountSummary;
  readonly library_restarted: boolean;
}
export interface AccountDeleteRequest {
  readonly confirm_username: string;
}
export interface AccountDeleteResponse {
  readonly deleted: true;
  readonly id: string;
  readonly username: string;
  readonly library_home: string;
}
/** Request body of `POST /api/extension/grant` (technical 10-accounts.md §9.6). */
export interface ExtensionGrantRequest {
  readonly request: string;
  readonly browser?: string;
}
/** Response body of `POST /api/extension/grant`. */
export interface ExtensionGrantResponse {
  readonly granted: true;
  readonly key_name: string | null;
  readonly expires_at: string;
}
export type ExtensionGrantErrorCode =
  | "extension-grant-invalid"
  | "extension-request-used"
  | "agent-key-limit";
/**
 * Request body of `POST /api/agent/grant` (technical 10-accounts.md §9.6); a
 * single-library service takes `request` alone.
 */
export interface AgentGrantRequest {
  readonly request: string;
  readonly name?: string;
  readonly tier?: AgentKeyTier;
}
/** Response body of `POST /api/agent/grant`; no name or tier from a single-library service. */
export interface AgentGrantResponse {
  readonly granted: true;
  readonly key_name: string | null;
  readonly tier: AgentKeyTier | null;
  readonly expires_at: string;
}
export type AgentGrantErrorCode =
  | "agent-grant-invalid"
  | "agent-request-used"
  | "agent-key-limit";
export type ExtensionConnectClaimErrorCode =
  | "extension-request-unknown"
  | "login-rate-limited"
  | "intake-input-invalid";
