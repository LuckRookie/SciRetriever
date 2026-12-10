import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import {
  ACCOUNT_USAGE_HISTORY_MAX_MONTHS,
  type AccountMonthlyUsageEntry,
  type AccountUsageHistory,
} from "@sciretriever/contracts";
import {
  WEB_SESSION_TOUCH_WRITE_INTERVAL_MS,
  WEB_SESSION_TTL_MS,
  derivePasswordHash,
  sha256Buffer,
  type WorkbenchWebSessionInfo,
} from "./access.js";

export const ACCOUNTS_DB_FILE = "accounts.sqlite";
export const ACCOUNTS_SCHEMA_VERSION = 3;
export const ACCOUNT_SESSION_LIMIT = 20;
export const AGENT_KEY_LIMIT = 20;
export const AGENT_KEY_NAME_MAX_BYTES = 64;
export const AGENT_KEY_PREFIX = "sra_";
export const AGENT_KEY_RE = /^sra_[A-Za-z0-9_-]{43}$/u;
export const ACCOUNT_USERNAME_MAX_BYTES = 64;
export const ACCOUNT_PASSWORD_MIN_BYTES = 8;
export const ACCOUNT_PASSWORD_MAX_BYTES = 1024;
export const ADMIN_DEFAULT_USERNAME = "admin";
export const ADMIN_DEFAULT_DISPLAY_NAME = "管理员";
export const ADMIN_LEGACY_KEY_NAME = "原 web 钥匙";

export type AccountRole = "admin" | "member";
export type AccountStatus = "active" | "disabled";

export interface AccountRecord {
  readonly account_id: string;
  readonly username: string;
  readonly username_key: string;
  readonly display_name: string;
  readonly role: AccountRole;
  readonly status: AccountStatus;
  readonly library_home: string;
  readonly password_salt: Buffer;
  readonly password_hash: Buffer;
  readonly must_change_password: boolean;
  readonly created_at: string;
  readonly password_changed_at: string;
  readonly last_login_at: string | null;
}

export interface AccountSessionRecord {
  readonly session_id: string;
  readonly account_id: string;
  readonly browser: string | null;
  readonly os: string | null;
  readonly created_at: string;
  readonly last_used_at: string;
  readonly expires_at: string;
}

export interface AuthenticatedAccountSession {
  readonly session: AccountSessionRecord;
  readonly account: AccountRecord;
}

export interface AgentKeyRecord {
  readonly key_id: string;
  readonly account_id: string;
  readonly name: string;
  readonly created_at: string;
  readonly last_used_at: string | null;
}

export interface AuthenticatedAgentKey {
  readonly key: AgentKeyRecord;
  readonly account: AccountRecord;
}

export interface AccountAuditItem {
  readonly audit_id: string;
  readonly at: string;
  readonly action: string;
  readonly actor_name: string | null;
  readonly actor_username: string | null;
  readonly detail: Record<string, unknown>;
}

export interface AccountAuditPage {
  readonly items: readonly AccountAuditItem[];
  readonly next_cursor: string | null;
}

export type AccountQuotaCategory = "agents" | "parsing";

export const ACCOUNT_QUOTA_CATEGORIES: readonly AccountQuotaCategory[] = [
  "agents",
  "parsing",
] as const;

export interface AccountDefaultQuotas {
  readonly agents: number | null;
  readonly parsing: number | null;
}

export type AccountQuotaLimitSource = "account" | "default";

export interface AccountUsageCategorySummary {
  readonly category: AccountQuotaCategory;
  readonly used: number;
  readonly limit: number | null;
  readonly limit_source: AccountQuotaLimitSource;
  readonly warning: boolean;
  readonly exhausted: boolean;
}

export interface AccountUsageSummary {
  readonly month: string;
  readonly categories: readonly AccountUsageCategorySummary[];
}

export interface RecordUsageInput {
  readonly accountId: string;
  readonly month: string;
  readonly at: string;
  readonly category: AccountQuotaCategory;
  readonly amount: number;
  readonly jobId?: string | null;
  readonly literatureId?: string | null;
  readonly step?: string | null;
  readonly modelRef?: string | null;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly pages?: number | null;
}

/** Local-timezone YYYY-MM bucket for monthly quotas (spec 10-accounts.md §11.3). */
export function localYearMonth(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

/**
 * Return up to `count` local-timezone `YYYY-MM` strings ending at `now`,
 * ordered most-recent first (spec 10-accounts.md §12.2).
 */
export function recentYearMonths(
  now: Date = new Date(),
  count = ACCOUNT_USAGE_HISTORY_MAX_MONTHS,
): readonly string[] {
  const safeCount = Math.max(
    1,
    Math.min(ACCOUNT_USAGE_HISTORY_MAX_MONTHS, Math.trunc(count)),
  );
  const startYear = now.getFullYear();
  const startMonth = now.getMonth();
  const months: string[] = [];
  for (let i = 0; i < safeCount; i++) {
    months.push(localYearMonth(new Date(startYear, startMonth - i, 1)));
  }
  return months;
}

/** Convert Agents token usage with configured model weight: ceil((input + output) * weight). */
export function computeAgentsUsageAmount(
  inputTokens: number,
  outputTokens: number,
  weight = 1,
): number {
  const safeIn =
    Number.isFinite(inputTokens) && inputTokens > 0
      ? Math.trunc(inputTokens)
      : 0;
  const safeOut =
    Number.isFinite(outputTokens) && outputTokens > 0
      ? Math.trunc(outputTokens)
      : 0;
  const safeWeight = Number.isFinite(weight) && weight > 0 ? weight : 1;
  const raw = (safeIn + safeOut) * safeWeight;
  if (raw <= 0) return 0;
  return Math.ceil(Number(raw.toPrecision(15)));
}

export function summarizeUsageCategory(
  category: AccountQuotaCategory,
  used: number,
  limit: number | null,
  limitSource: AccountQuotaLimitSource = "default",
): AccountUsageCategorySummary {
  const exhausted = limit !== null && used >= limit;
  const warning = limit !== null && limit > 0 && used * 5 >= limit * 4;
  return {
    category,
    used,
    limit,
    limit_source: limitSource,
    warning,
    exhausted,
  };
}

export class AccountStoreError extends Error {
  constructor(
    readonly code:
      | "accounts-db-invalid"
      | "accounts-db-missing"
      | "accounts-schema-unsupported"
      | "account-migration-failed"
      | "account-not-found"
      | "maintenance-audit-failed",
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "AccountStoreError";
  }
}

export function accountsDbPath(home: string): string {
  return join(resolve(home), ".sciretriever", ACCOUNTS_DB_FILE);
}

export function portalRunDir(home: string): string {
  return join(resolve(home), ".sciretriever", "run");
}

export function accountSocketPath(home: string, accountId: string): string {
  return join(portalRunDir(home), `${accountId}.sock`);
}

export function normalizeUsername(
  raw: string,
): { readonly username: string; readonly usernameKey: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.length) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  const username = trimmed.normalize("NFC");
  const bytes = Buffer.byteLength(username, "utf8");
  if (bytes < 1 || bytes > ACCOUNT_USERNAME_MAX_BYTES) return null;
  return { username, usernameKey: username.toLowerCase() };
}

export function normalizeDisplayName(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().normalize("NFC");
  if (!trimmed.length) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  if (Buffer.byteLength(trimmed, "utf8") > 128) return null;
  return trimmed;
}

export function normalizeAgentKeyName(
  raw: string,
): { readonly name: string; readonly nameKey: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.length) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  const name = trimmed.normalize("NFC");
  const bytes = Buffer.byteLength(name, "utf8");
  if (bytes < 1 || bytes > AGENT_KEY_NAME_MAX_BYTES) return null;
  return { name, nameKey: name.toLowerCase() };
}

export function validatePasswordForAccount(
  password: string,
  username: string,
  usernameKey: string,
): boolean {
  if (typeof password !== "string") return false;
  const bytes = Buffer.byteLength(password, "utf8");
  if (bytes < ACCOUNT_PASSWORD_MIN_BYTES || bytes > ACCOUNT_PASSWORD_MAX_BYTES)
    return false;
  if (
    password === username ||
    password.normalize("NFC").toLowerCase() === usernameKey
  )
    return false;
  return true;
}

export function validateNewPassword(
  newPassword: string,
  username: string,
  usernameKey: string,
  currentPassword: string,
): boolean {
  if (newPassword === currentPassword) return false;
  return validatePasswordForAccount(newPassword, username, usernameKey);
}

const ACCOUNTS_DDL = [
  `CREATE TABLE account_schema_meta(
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE account_schema_additions(
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE accounts(
    account_id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    username_key TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('admin','member')),
    status TEXT NOT NULL CHECK(status IN ('active','disabled')),
    library_home TEXT NOT NULL UNIQUE,
    password_salt BLOB NOT NULL,
    password_hash BLOB NOT NULL,
    must_change_password INTEGER NOT NULL CHECK(must_change_password IN (0,1)),
    created_at TEXT NOT NULL,
    password_changed_at TEXT NOT NULL,
    last_login_at TEXT
  ) STRICT`,
  `CREATE TABLE account_sessions(
    session_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(account_id),
    token_sha256 BLOB NOT NULL UNIQUE,
    browser TEXT,
    os TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX account_sessions_account ON account_sessions(account_id, last_used_at)`,
  `CREATE INDEX account_sessions_expires ON account_sessions(expires_at)`,
  `CREATE TABLE account_audit(
    audit_id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    actor_account_id TEXT,
    action TEXT NOT NULL,
    target_account_id TEXT,
    detail_json TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX account_audit_at ON account_audit(at)`,
] as const;

const ACCOUNTS_DDL_V2 = [
  `CREATE TABLE agent_keys(
    key_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(account_id),
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    key_sha256 BLOB NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  ) STRICT`,
  `CREATE UNIQUE INDEX agent_keys_active_name
    ON agent_keys(account_id, name_key) WHERE revoked_at IS NULL`,
  `CREATE INDEX account_audit_target_at
    ON account_audit(target_account_id, at DESC, audit_id DESC)`,
] as const;

const ACCOUNTS_DDL_V3 = [
  `CREATE TABLE account_quotas(
    account_id TEXT NOT NULL REFERENCES accounts(account_id),
    category TEXT NOT NULL CHECK(category IN ('agents','parsing')),
    monthly_limit INTEGER CHECK(monthly_limit IS NULL OR monthly_limit >= 0),
    PRIMARY KEY(account_id, category)
  ) STRICT`,
  `CREATE TABLE usage_monthly(
    account_id TEXT NOT NULL,
    month TEXT NOT NULL,
    category TEXT NOT NULL,
    amount INTEGER NOT NULL,
    PRIMARY KEY(account_id, month, category)
  ) STRICT`,
  `CREATE TABLE usage_entries(
    entry_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    at TEXT NOT NULL,
    category TEXT NOT NULL,
    amount INTEGER NOT NULL,
    job_id TEXT,
    literature_id TEXT,
    step TEXT,
    model_ref TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    pages INTEGER
  ) STRICT`,
  `CREATE INDEX usage_entries_account_at
    ON usage_entries(account_id, at DESC)`,
] as const;

export interface OpenAccountStoreOptions {
  readonly initialKey: string;
  readonly keySource: "web-key-file" | "configured-password" | "generated";
  /** Internal test seam: runs inside the migration transaction before COMMIT. */
  readonly beforeMigrationCommit?: (db: DatabaseSync) => void;
}

function mapAccountRow(row: Record<string, unknown>): AccountRecord {
  return {
    account_id: String(row.account_id),
    username: String(row.username),
    username_key: String(row.username_key),
    display_name: String(row.display_name),
    role: row.role as AccountRole,
    status: row.status as AccountStatus,
    library_home: String(row.library_home),
    password_salt: Buffer.from(row.password_salt as Uint8Array),
    password_hash: Buffer.from(row.password_hash as Uint8Array),
    must_change_password: Number(row.must_change_password) === 1,
    created_at: String(row.created_at),
    password_changed_at: String(row.password_changed_at),
    last_login_at:
      row.last_login_at === null ? null : String(row.last_login_at),
  };
}

async function removeSqliteFiles(dbPath: string): Promise<void> {
  await Promise.allSettled([
    unlink(dbPath),
    unlink(`${dbPath}-wal`),
    unlink(`${dbPath}-shm`),
  ]);
}

async function ensurePrivateFileMode(filePath: string): Promise<void> {
  if (process.platform === "win32") return;
  try {
    await chmod(filePath, 0o600);
  } catch {
    // Sidecar files (-wal/-shm) may not exist yet.
  }
}

/**
 * Portal-owned SQLite store for accounts, sessions, and audit records.
 * Never opens any literature catalog; only the portal process reads or writes this file.
 */
export class AccountStore {
  readonly dbPath: string;
  readonly schemaVersion: number;
  private readonly db: DatabaseSync;
  private readonly dummySalt = randomBytes(16);
  private readonly dummyHash = randomBytes(32);
  private readonly lastPersistedAt = new Map<string, number>();
  private readonly lastKeyPersistedAt = new Map<string, number>();
  private closed = false;

  // Prepared statements for hot paths (spec §8).
  private readonly stmtFindByUsernameKey: StatementSync;
  private readonly stmtFindById: StatementSync;
  private readonly stmtFindAdmin: StatementSync;
  private readonly stmtListAccounts: StatementSync;
  private readonly stmtCountActiveAdmins: StatementSync;
  private readonly stmtInsertAccount: StatementSync;
  private readonly stmtUpdateAccountStatus: StatementSync;
  private readonly stmtResetPassword: StatementSync;
  private readonly stmtLookupSession: StatementSync;
  private readonly stmtInsertSession: StatementSync;
  private readonly stmtTouchSession: StatementSync;
  private readonly stmtDeleteSessionById: StatementSync;
  private readonly stmtDeleteSessionForAccount: StatementSync;
  private readonly stmtDeleteExpiredForAccount: StatementSync;
  private readonly stmtCountSessionsForAccount: StatementSync;
  private readonly stmtListSessionsForAccount: StatementSync;
  private readonly stmtListSessionIdsForAccount: StatementSync;
  private readonly stmtDeleteAllSessionsForAccount: StatementSync;
  private readonly stmtDeleteOtherSessionsForAccount: StatementSync;
  private readonly stmtListExpiredSessions: StatementSync;
  private readonly stmtUpdatePassword: StatementSync;
  private readonly stmtUpdateLastLogin: StatementSync;
  private readonly stmtInsertAudit: StatementSync;
  private readonly stmtListAgentKeys: StatementSync;
  private readonly stmtCountActiveAgentKeys: StatementSync;
  private readonly stmtFindActiveAgentKeyByName: StatementSync;
  private readonly stmtInsertAgentKey: StatementSync;
  private readonly stmtRevokeAgentKey: StatementSync;
  private readonly stmtLookupAgentKey: StatementSync;
  private readonly stmtTouchAgentKey: StatementSync;
  private readonly stmtListAuditPageFirst: StatementSync;
  private readonly stmtListAuditPageAfter: StatementSync;
  private readonly stmtGetQuotaOverrides: StatementSync;
  private readonly stmtGetQuotaOverride: StatementSync;
  private readonly stmtUpsertQuota: StatementSync;
  private readonly stmtDeleteQuota: StatementSync;
  private readonly stmtGetMonthlyUsage: StatementSync;
  private readonly stmtGetMonthlyUsageOne: StatementSync;
  private readonly stmtGetUsageHistoryRange: StatementSync;
  private readonly stmtInsertUsageEntry: StatementSync;
  private readonly stmtAddMonthlyUsage: StatementSync;

  private constructor(db: DatabaseSync, dbPath: string, schemaVersion: number) {
    this.db = db;
    this.dbPath = dbPath;
    this.schemaVersion = schemaVersion;
    this.stmtFindByUsernameKey = db.prepare(
      `SELECT account_id, username, username_key, display_name, role, status,
              library_home, password_salt, password_hash, must_change_password,
              created_at, password_changed_at, last_login_at
       FROM accounts WHERE username_key = ?`,
    );
    this.stmtFindById = db.prepare(
      `SELECT account_id, username, username_key, display_name, role, status,
              library_home, password_salt, password_hash, must_change_password,
              created_at, password_changed_at, last_login_at
       FROM accounts WHERE account_id = ?`,
    );
    this.stmtFindAdmin = db.prepare(
      `SELECT account_id, username, username_key, display_name, role, status,
              library_home, password_salt, password_hash, must_change_password,
              created_at, password_changed_at, last_login_at
       FROM accounts WHERE role = 'admin' ORDER BY created_at ASC, account_id ASC LIMIT 1`,
    );
    this.stmtListAccounts = db.prepare(
      `SELECT account_id, username, username_key, display_name, role, status,
              library_home, password_salt, password_hash, must_change_password,
              created_at, password_changed_at, last_login_at
       FROM accounts ORDER BY created_at ASC, account_id ASC`,
    );
    this.stmtCountActiveAdmins = db.prepare(
      `SELECT count(*) AS n FROM accounts WHERE role = 'admin' AND status = 'active'`,
    );
    this.stmtInsertAccount = db.prepare(
      `INSERT INTO accounts(
         account_id, username, username_key, display_name, role, status,
         library_home, password_salt, password_hash, must_change_password,
         created_at, password_changed_at, last_login_at
       ) VALUES(?, ?, ?, ?, ?, 'active', ?, ?, ?, 1, ?, ?, NULL)`,
    );
    this.stmtUpdateAccountStatus = db.prepare(
      `UPDATE accounts SET status = ? WHERE account_id = ?`,
    );
    this.stmtResetPassword = db.prepare(
      `UPDATE accounts
       SET password_salt = ?, password_hash = ?, must_change_password = 1, password_changed_at = ?
       WHERE account_id = ?`,
    );
    this.stmtLookupSession = db.prepare(
      `SELECT s.session_id, s.account_id, s.browser, s.os, s.created_at AS s_created_at,
              s.last_used_at AS s_last_used_at, s.expires_at AS s_expires_at,
              a.username, a.username_key, a.display_name, a.role, a.status,
              a.library_home, a.password_salt, a.password_hash, a.must_change_password,
              a.created_at, a.password_changed_at, a.last_login_at
       FROM account_sessions s
       JOIN accounts a ON a.account_id = s.account_id
       WHERE s.token_sha256 = ?`,
    );
    this.stmtInsertSession = db.prepare(
      `INSERT INTO account_sessions(
         session_id, account_id, token_sha256, browser, os, created_at, last_used_at, expires_at
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtTouchSession = db.prepare(
      `UPDATE account_sessions SET last_used_at = ?, expires_at = ? WHERE session_id = ?`,
    );
    this.stmtDeleteSessionById = db.prepare(
      `DELETE FROM account_sessions WHERE session_id = ?`,
    );
    this.stmtDeleteSessionForAccount = db.prepare(
      `DELETE FROM account_sessions WHERE account_id = ? AND session_id = ?`,
    );
    this.stmtDeleteExpiredForAccount = db.prepare(
      `DELETE FROM account_sessions WHERE account_id = ? AND expires_at <= ?`,
    );
    this.stmtCountSessionsForAccount = db.prepare(
      `SELECT count(*) AS n FROM account_sessions WHERE account_id = ?`,
    );
    this.stmtListSessionsForAccount = db.prepare(
      `SELECT session_id, account_id, browser, os, created_at, last_used_at, expires_at
       FROM account_sessions WHERE account_id = ? AND expires_at > ?`,
    );
    this.stmtListSessionIdsForAccount = db.prepare(
      `SELECT session_id FROM account_sessions WHERE account_id = ?`,
    );
    this.stmtDeleteAllSessionsForAccount = db.prepare(
      `DELETE FROM account_sessions WHERE account_id = ?`,
    );
    this.stmtDeleteOtherSessionsForAccount = db.prepare(
      `DELETE FROM account_sessions WHERE account_id = ? AND session_id != ?`,
    );
    this.stmtListExpiredSessions = db.prepare(
      `SELECT session_id, account_id FROM account_sessions WHERE expires_at <= ?`,
    );
    this.stmtUpdatePassword = db.prepare(
      `UPDATE accounts
       SET password_salt = ?, password_hash = ?, must_change_password = 0, password_changed_at = ?
       WHERE account_id = ?`,
    );
    this.stmtUpdateLastLogin = db.prepare(
      `UPDATE accounts SET last_login_at = ? WHERE account_id = ?`,
    );
    this.stmtInsertAudit = db.prepare(
      `INSERT INTO account_audit(audit_id, at, actor_account_id, action, target_account_id, detail_json)
       VALUES(?, ?, ?, ?, ?, ?)`,
    );
    this.stmtListAgentKeys = db.prepare(
      `SELECT key_id, account_id, name, created_at, last_used_at
       FROM agent_keys
       WHERE account_id = ? AND revoked_at IS NULL
       ORDER BY created_at ASC, key_id ASC`,
    );
    this.stmtCountActiveAgentKeys = db.prepare(
      `SELECT count(*) AS n FROM agent_keys WHERE account_id = ? AND revoked_at IS NULL`,
    );
    this.stmtFindActiveAgentKeyByName = db.prepare(
      `SELECT key_id FROM agent_keys WHERE account_id = ? AND name_key = ? AND revoked_at IS NULL`,
    );
    this.stmtInsertAgentKey = db.prepare(
      `INSERT INTO agent_keys(
         key_id, account_id, name, name_key, key_sha256, created_at, last_used_at, revoked_at
       ) VALUES(?, ?, ?, ?, ?, ?, NULL, NULL)`,
    );
    this.stmtRevokeAgentKey = db.prepare(
      `UPDATE agent_keys SET revoked_at = ?
       WHERE key_id = ? AND account_id = ? AND revoked_at IS NULL`,
    );
    this.stmtLookupAgentKey = db.prepare(
      `SELECT k.key_id, k.account_id, k.name, k.created_at AS k_created_at,
              k.last_used_at AS k_last_used_at, k.revoked_at,
              a.username, a.username_key, a.display_name, a.role, a.status,
              a.library_home, a.password_salt, a.password_hash, a.must_change_password,
              a.created_at, a.password_changed_at, a.last_login_at
       FROM agent_keys k
       JOIN accounts a ON a.account_id = k.account_id
       WHERE k.key_sha256 = ?`,
    );
    this.stmtTouchAgentKey = db.prepare(
      `UPDATE agent_keys SET last_used_at = ? WHERE key_id = ? AND revoked_at IS NULL`,
    );
    this.stmtListAuditPageFirst = db.prepare(
      `SELECT a.audit_id, a.at, a.action, a.detail_json,
              actor.username AS actor_username, actor.display_name AS actor_display_name
       FROM account_audit a
       LEFT JOIN accounts actor ON actor.account_id = a.actor_account_id
       WHERE a.target_account_id = ?
       ORDER BY a.at DESC, a.audit_id DESC
       LIMIT ?`,
    );
    this.stmtListAuditPageAfter = db.prepare(
      `SELECT a.audit_id, a.at, a.action, a.detail_json,
              actor.username AS actor_username, actor.display_name AS actor_display_name
       FROM account_audit a
       LEFT JOIN accounts actor ON actor.account_id = a.actor_account_id
       WHERE a.target_account_id = ?
         AND (a.at < ? OR (a.at = ? AND a.audit_id < ?))
       ORDER BY a.at DESC, a.audit_id DESC
       LIMIT ?`,
    );
    this.stmtGetQuotaOverrides = db.prepare(
      `SELECT category, monthly_limit FROM account_quotas WHERE account_id = ?`,
    );
    this.stmtGetQuotaOverride = db.prepare(
      `SELECT monthly_limit FROM account_quotas WHERE account_id = ? AND category = ?`,
    );
    this.stmtUpsertQuota = db.prepare(
      `INSERT INTO account_quotas(account_id, category, monthly_limit)
       VALUES(?, ?, ?)
       ON CONFLICT(account_id, category) DO UPDATE SET monthly_limit = excluded.monthly_limit`,
    );
    this.stmtDeleteQuota = db.prepare(
      `DELETE FROM account_quotas WHERE account_id = ? AND category = ?`,
    );
    this.stmtGetMonthlyUsage = db.prepare(
      `SELECT category, amount FROM usage_monthly WHERE account_id = ? AND month = ?`,
    );
    this.stmtGetMonthlyUsageOne = db.prepare(
      `SELECT amount FROM usage_monthly WHERE account_id = ? AND month = ? AND category = ?`,
    );
    this.stmtGetUsageHistoryRange = db.prepare(
      `SELECT month, category, amount
       FROM usage_monthly
       WHERE account_id = ? AND month >= ? AND month <= ?`,
    );
    this.stmtInsertUsageEntry = db.prepare(
      `INSERT INTO usage_entries(
         entry_id, account_id, at, category, amount,
         job_id, literature_id, step, model_ref, input_tokens, output_tokens, pages
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtAddMonthlyUsage = db.prepare(
      `INSERT INTO usage_monthly(account_id, month, category, amount)
       VALUES(?, ?, ?, ?)
       ON CONFLICT(account_id, month, category) DO UPDATE SET amount = amount + excluded.amount`,
    );
  }

  static async open(
    home: string,
    options: OpenAccountStoreOptions,
  ): Promise<AccountStore> {
    const dbPath = accountsDbPath(home);
    const dir = dirname(dbPath);
    await mkdir(dir, { recursive: true, mode: 0o700 });

    let existed = false;
    try {
      const st = await lstat(dbPath);
      existed = true;
      if (st.isSymbolicLink() || !st.isFile())
        throw new AccountStoreError(
          "accounts-db-invalid",
          `Account store ${dbPath} must be a regular file`,
        );
    } catch (error: unknown) {
      if (error instanceof AccountStoreError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new AccountStoreError(
          "accounts-db-invalid",
          `Cannot inspect account store ${dbPath}`,
          { cause: error },
        );
    }

    // Derive admin password hash before entering the synchronous write transaction
    // so migration commits atomically without blocking SQLite locks on async scrypt.
    const migrationSalt = randomBytes(16);
    const migrationHash = await derivePasswordHash(
      options.initialKey,
      migrationSalt,
    );

    let db: DatabaseSync | undefined;
    let inTransaction = false;
    let migrated = false;
    try {
      const { DatabaseSync } = await import("node:sqlite");
      db = new DatabaseSync(dbPath);
      await ensurePrivateFileMode(dbPath);
      db.exec(
        "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;",
      );
      await ensurePrivateFileMode(`${dbPath}-wal`);
      await ensurePrivateFileMode(`${dbPath}-shm`);

      db.exec("BEGIN IMMEDIATE");
      inTransaction = true;

      const hasMeta =
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_schema_meta'",
          )
          .get() !== undefined;
      let schemaVersion = ACCOUNTS_SCHEMA_VERSION;
      if (!hasMeta) {
        if (existed) {
          const anyObjects = db
            .prepare("SELECT count(*) AS n FROM sqlite_master")
            .get() as { n: number };
          if (anyObjects.n > 0)
            throw new AccountStoreError(
              "accounts-db-invalid",
              `Existing ${dbPath} is not a valid accounts database`,
            );
        }
        for (const sql of ACCOUNTS_DDL) db.exec(sql);
        for (const sql of ACCOUNTS_DDL_V2) db.exec(sql);
        for (const sql of ACCOUNTS_DDL_V3) db.exec(sql);
        const createdAt = new Date().toISOString();
        db.prepare(
          "INSERT INTO account_schema_meta(key, value) VALUES('schema_version', ?)",
        ).run(String(ACCOUNTS_SCHEMA_VERSION));
        db.prepare(
          "INSERT INTO account_schema_additions(name, applied_at) VALUES('agent-keys-v2', ?)",
        ).run(createdAt);
        db.prepare(
          "INSERT INTO account_schema_additions(name, applied_at) VALUES('quotas-usage-v3', ?)",
        ).run(createdAt);
      } else {
        const versionRow = db
          .prepare(
            "SELECT value FROM account_schema_meta WHERE key = 'schema_version'",
          )
          .get() as { value?: string } | undefined;
        const parsedVersion = Number(versionRow?.value);
        if (
          !Number.isInteger(parsedVersion) ||
          parsedVersion < 1 ||
          parsedVersion > ACCOUNTS_SCHEMA_VERSION
        )
          throw new AccountStoreError(
            "accounts-schema-unsupported",
            `Unsupported accounts schema version: ${String(versionRow?.value)}`,
          );
        schemaVersion = parsedVersion;
        if (schemaVersion < ACCOUNTS_SCHEMA_VERSION) {
          const upgradedAt = new Date().toISOString();
          if (schemaVersion < 2) {
            // Additive upgrade from Phase 1 (v1 -> v2) inside the single transaction (spec §9.1).
            for (const sql of ACCOUNTS_DDL_V2) db.exec(sql);
            db.prepare(
              "INSERT OR IGNORE INTO account_schema_additions(name, applied_at) VALUES('agent-keys-v2', ?)",
            ).run(upgradedAt);
          }
          if (schemaVersion < 3) {
            // Additive upgrade from Phase 2/3 (v2 -> v3) inside the single transaction (spec §11.3).
            for (const sql of ACCOUNTS_DDL_V3) db.exec(sql);
            db.prepare(
              "INSERT OR IGNORE INTO account_schema_additions(name, applied_at) VALUES('quotas-usage-v3', ?)",
            ).run(upgradedAt);
          }
          db.prepare(
            "UPDATE account_schema_meta SET value = ? WHERE key = 'schema_version'",
          ).run(String(ACCOUNTS_SCHEMA_VERSION));
          schemaVersion = ACCOUNTS_SCHEMA_VERSION;
        }
      }

      const countRow = db
        .prepare("SELECT count(*) AS n FROM accounts")
        .get() as { n: number };
      if (countRow.n === 0) {
        const now = new Date().toISOString();
        const adminId = randomUUID();
        db.prepare(
          `INSERT INTO accounts(
             account_id, username, username_key, display_name, role, status,
             library_home, password_salt, password_hash, must_change_password,
             created_at, password_changed_at, last_login_at
           ) VALUES(?, ?, ?, ?, 'admin', 'active', ?, ?, ?, 0, ?, ?, NULL)`,
        ).run(
          adminId,
          ADMIN_DEFAULT_USERNAME,
          ADMIN_DEFAULT_USERNAME,
          ADMIN_DEFAULT_DISPLAY_NAME,
          resolve(home),
          migrationSalt,
          migrationHash,
          now,
          now,
        );
        db.prepare(
          `INSERT INTO account_audit(audit_id, at, actor_account_id, action, target_account_id, detail_json)
           VALUES(?, ?, NULL, 'account.migrate-admin', ?, ?)`,
        ).run(
          randomUUID(),
          now,
          adminId,
          JSON.stringify({
            username: ADMIN_DEFAULT_USERNAME,
            key_source: options.keySource,
          }),
        );
        migrated = true;
        options.beforeMigrationCommit?.(db);
      }

      db.exec("COMMIT");
      inTransaction = false;
      await ensurePrivateFileMode(dbPath);
      await ensurePrivateFileMode(`${dbPath}-wal`);
      await ensurePrivateFileMode(`${dbPath}-shm`);
      return new AccountStore(db, dbPath, schemaVersion);
    } catch (error) {
      if (db && inTransaction) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Best-effort rollback before closing.
        }
      }
      if (db) {
        try {
          db.close();
        } catch {
          // Best-effort close before cleanup.
        }
      }
      // Spec §7: on migration failure, remove any half-created accounts.sqlite and refuse startup.
      if (!existed || migrated) await removeSqliteFiles(dbPath);
      if (error instanceof AccountStoreError) throw error;
      throw new AccountStoreError(
        "account-migration-failed",
        `Account store initialization/migration failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    } finally {
      migrationSalt.fill(0);
      migrationHash.fill(0);
    }
  }

  findAccountByUsername(rawUsername: string): AccountRecord | null {
    if (this.closed) return null;
    const normalized = normalizeUsername(rawUsername);
    if (!normalized) return null;
    const row = this.stmtFindByUsernameKey.get(normalized.usernameKey) as
      | Record<string, unknown>
      | undefined;
    return row ? mapAccountRow(row) : null;
  }

  findAccountById(accountId: string): AccountRecord | null {
    if (this.closed) return null;
    const row = this.stmtFindById.get(accountId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapAccountRow(row) : null;
  }

  findAdminAccount(): AccountRecord | null {
    if (this.closed) return null;
    const row = this.stmtFindAdmin.get() as Record<string, unknown> | undefined;
    return row ? mapAccountRow(row) : null;
  }

  /**
   * Constant-time password verification across missing, disabled, and wrong-password cases (spec §4.1).
   */
  async verifyAccountPassword(
    account: AccountRecord | null,
    password: string,
  ): Promise<boolean> {
    if (this.closed) return false;
    const active = account !== null && account.status === "active";
    const salt = active ? account.password_salt : this.dummySalt;
    const expected = active ? account.password_hash : this.dummyHash;
    let derived: Buffer | undefined;
    try {
      derived = await derivePasswordHash(password, salt);
      const matches =
        derived.length === expected.length &&
        timingSafeEqual(derived, expected);
      return active && matches;
    } finally {
      derived?.fill(0);
    }
  }

  lookupSession(rawToken: string):
    | {
        readonly state: "ok";
        readonly authenticated: AuthenticatedAccountSession;
      }
    | {
        readonly state: "missing" | "expired" | "disabled";
        readonly expiredSession?: {
          readonly sessionId: string;
          readonly accountId: string;
        };
      } {
    if (this.closed) return { state: "missing" };
    const tokenHash = sha256Buffer(rawToken);
    const row = this.stmtLookupSession.get(tokenHash) as
      | Record<string, unknown>
      | undefined;
    if (!row) return { state: "missing" };
    const account = mapAccountRow(row);
    const session: AccountSessionRecord = {
      session_id: String(row.session_id),
      account_id: String(row.account_id),
      browser: row.browser === null ? null : String(row.browser),
      os: row.os === null ? null : String(row.os),
      created_at: String(row.s_created_at),
      last_used_at: String(row.s_last_used_at),
      expires_at: String(row.s_expires_at),
    };
    const now = Date.now();
    if (Date.parse(session.expires_at) <= now) {
      this.stmtDeleteSessionById.run(session.session_id);
      this.lastPersistedAt.delete(session.session_id);
      return {
        state: "expired",
        expiredSession: {
          sessionId: session.session_id,
          accountId: session.account_id,
        },
      };
    }
    if (account.status !== "active") {
      return { state: "disabled" };
    }
    if (!this.lastPersistedAt.has(session.session_id)) {
      this.lastPersistedAt.set(
        session.session_id,
        Date.parse(session.last_used_at),
      );
    }
    return { state: "ok", authenticated: { session, account } };
  }

  createSession(input: {
    readonly accountId: string;
    readonly browser: string | null;
    readonly os: string | null;
    readonly now?: number;
  }):
    | { readonly ok: false; readonly code: "login-session-limit" }
    | {
        readonly ok: true;
        readonly sessionId: string;
        readonly token: string;
        readonly actor: string;
      } {
    const nowMs = input.now ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + WEB_SESSION_TTL_MS).toISOString();
    const token = randomBytes(32).toString("hex");
    const tokenHash = sha256Buffer(token);
    const sessionId = randomUUID();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.stmtDeleteExpiredForAccount.run(input.accountId, nowIso);
      const count = (
        this.stmtCountSessionsForAccount.get(input.accountId) as { n: number }
      ).n;
      if (count >= ACCOUNT_SESSION_LIMIT) {
        this.db.exec("ROLLBACK");
        return { ok: false, code: "login-session-limit" };
      }
      this.stmtInsertSession.run(
        sessionId,
        input.accountId,
        tokenHash,
        input.browser,
        input.os,
        nowIso,
        nowIso,
        expiresIso,
      );
      this.stmtUpdateLastLogin.run(nowIso, input.accountId);
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
    this.lastPersistedAt.set(sessionId, nowMs);
    return {
      ok: true,
      sessionId,
      token,
      actor: `account:${input.accountId}/web-session:${sessionId}`,
    };
  }

  /** Touch session last_used_at/expires_at at most once per WEB_SESSION_TOUCH_WRITE_INTERVAL_MS. */
  touchSessionIfDue(sessionId: string, nowMs = Date.now()): boolean {
    if (this.closed) return false;
    const last = this.lastPersistedAt.get(sessionId) ?? 0;
    if (nowMs - last < WEB_SESSION_TOUCH_WRITE_INTERVAL_MS) return false;
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + WEB_SESSION_TTL_MS).toISOString();
    this.stmtTouchSession.run(nowIso, expiresIso, sessionId);
    this.lastPersistedAt.set(sessionId, nowMs);
    return true;
  }

  deleteSession(sessionId: string): boolean {
    if (this.closed) return false;
    const result = this.stmtDeleteSessionById.run(sessionId);
    this.lastPersistedAt.delete(sessionId);
    return Number(result.changes) > 0;
  }

  listSessionsForAccount(
    accountId: string,
    currentSessionId: string,
    nowMs = Date.now(),
  ): readonly WorkbenchWebSessionInfo[] {
    if (this.closed) return [];
    const nowIso = new Date(nowMs).toISOString();
    const rows = this.stmtListSessionsForAccount.all(accountId, nowIso) as {
      session_id: string;
      browser: string | null;
      os: string | null;
      created_at: string;
      last_used_at: string;
    }[];
    return rows
      .sort((a, b) => {
        const aCurrent = a.session_id === currentSessionId ? 0 : 1;
        const bCurrent = b.session_id === currentSessionId ? 0 : 1;
        if (aCurrent !== bCurrent) return aCurrent - bCurrent;
        const diffUsed =
          Date.parse(b.last_used_at) - Date.parse(a.last_used_at);
        if (diffUsed !== 0) return diffUsed;
        const diffCreated = Date.parse(b.created_at) - Date.parse(a.created_at);
        if (diffCreated !== 0) return diffCreated;
        return a.session_id.localeCompare(b.session_id);
      })
      .map((s) => ({
        id: s.session_id,
        browser: s.browser,
        os: s.os,
        created_at: s.created_at,
        last_used_at: s.last_used_at,
        current: s.session_id === currentSessionId,
      }));
  }

  revokeSessionForAccount(
    accountId: string,
    sessionId: string,
    currentSessionId: string,
  ): { readonly found: boolean; readonly current: boolean } {
    if (this.closed) return { found: false, current: false };
    const result = this.stmtDeleteSessionForAccount.run(accountId, sessionId);
    this.lastPersistedAt.delete(sessionId);
    if (Number(result.changes) === 0) return { found: false, current: false };
    return { found: true, current: sessionId === currentSessionId };
  }

  revokeAllSessionsForAccount(accountId: string): readonly string[] {
    if (this.closed) return [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.stmtListSessionIdsForAccount.all(accountId) as {
        session_id: string;
      }[];
      this.stmtDeleteAllSessionsForAccount.run(accountId);
      this.db.exec("COMMIT");
      const ids = rows.map((r) => r.session_id);
      for (const id of ids) this.lastPersistedAt.delete(id);
      return ids;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
  }

  /**
   * Update password, clear must_change_password, revoke all other sessions for this account,
   * and write an audit entry atomically. Returns the revoked session IDs.
   */
  async changePassword(input: {
    readonly accountId: string;
    readonly currentSessionId: string;
    readonly newPassword: string;
  }): Promise<readonly string[]> {
    const salt = randomBytes(16);
    const hash = await derivePasswordHash(input.newPassword, salt);
    const nowIso = new Date().toISOString();
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const rows = this.stmtListSessionIdsForAccount.all(input.accountId) as {
          session_id: string;
        }[];
        const revokedIds = rows
          .map((r) => r.session_id)
          .filter((id) => id !== input.currentSessionId);
        this.stmtUpdatePassword.run(salt, hash, nowIso, input.accountId);
        this.stmtDeleteOtherSessionsForAccount.run(
          input.accountId,
          input.currentSessionId,
        );
        this.stmtInsertAudit.run(
          randomUUID(),
          nowIso,
          input.accountId,
          "account.change-password",
          input.accountId,
          JSON.stringify({ revoked_other_sessions: revokedIds.length }),
        );
        this.db.exec("COMMIT");
        for (const id of revokedIds) this.lastPersistedAt.delete(id);
        return revokedIds;
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure.
        }
        throw error;
      }
    } finally {
      salt.fill(0);
      hash.fill(0);
    }
  }

  sweepExpiredSessions(
    nowMs = Date.now(),
  ): readonly { readonly accountId: string; readonly sessionId: string }[] {
    if (this.closed) return [];
    const nowIso = new Date(nowMs).toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const expired = this.stmtListExpiredSessions.all(nowIso) as {
        session_id: string;
        account_id: string;
      }[];
      for (const row of expired) {
        this.stmtDeleteSessionById.run(row.session_id);
        this.lastPersistedAt.delete(row.session_id);
      }
      this.db.exec("COMMIT");
      return expired.map((row) => ({
        accountId: row.account_id,
        sessionId: row.session_id,
      }));
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
  }

  listAccounts(): readonly AccountRecord[] {
    if (this.closed) return [];
    const rows = this.stmtListAccounts.all() as Record<string, unknown>[];
    return rows.map(mapAccountRow);
  }

  async createAccount(input: {
    readonly accountId: string;
    readonly username: string;
    readonly usernameKey: string;
    readonly displayName: string;
    readonly role: AccountRole;
    readonly libraryHome: string;
    readonly initialPassword: string;
    readonly actorAccountId: string;
  }): Promise<
    | { readonly ok: true; readonly account: AccountRecord }
    | { readonly ok: false; readonly code: "account-username-exists" }
  > {
    const salt = randomBytes(16);
    const hash = await derivePasswordHash(input.initialPassword, salt);
    const nowIso = new Date().toISOString();
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const existing = this.stmtFindByUsernameKey.get(input.usernameKey);
        if (existing) {
          this.db.exec("ROLLBACK");
          return { ok: false, code: "account-username-exists" };
        }
        this.stmtInsertAccount.run(
          input.accountId,
          input.username,
          input.usernameKey,
          input.displayName,
          input.role,
          resolve(input.libraryHome),
          salt,
          hash,
          nowIso,
          nowIso,
        );
        this.stmtInsertAudit.run(
          randomUUID(),
          nowIso,
          input.actorAccountId,
          "account.create",
          input.accountId,
          JSON.stringify({
            username: input.username,
            display_name: input.displayName,
            role: input.role,
          }),
        );
        const created = this.stmtFindById.get(input.accountId) as Record<
          string,
          unknown
        >;
        this.db.exec("COMMIT");
        return { ok: true, account: mapAccountRow(created) };
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure.
        }
        throw error;
      }
    } finally {
      salt.fill(0);
      hash.fill(0);
    }
  }

  disableAccount(input: {
    readonly targetAccountId: string;
    readonly actorAccountId: string;
  }):
    | {
        readonly ok: true;
        readonly account: AccountRecord;
        readonly revokedSessionIds: readonly string[];
      }
    | {
        readonly ok: false;
        readonly code:
          | "account-not-found"
          | "cannot-disable-self"
          | "last-admin-required";
      } {
    if (this.closed) return { ok: false, code: "account-not-found" };
    if (input.targetAccountId === input.actorAccountId) {
      return { ok: false, code: "cannot-disable-self" };
    }
    const nowIso = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.stmtFindById.get(input.targetAccountId) as
        | Record<string, unknown>
        | undefined;
      if (!row) {
        this.db.exec("ROLLBACK");
        return { ok: false, code: "account-not-found" };
      }
      const target = mapAccountRow(row);
      if (target.role === "admin" && target.status === "active") {
        const activeAdmins = (this.stmtCountActiveAdmins.get() as { n: number })
          .n;
        if (activeAdmins <= 1) {
          this.db.exec("ROLLBACK");
          return { ok: false, code: "last-admin-required" };
        }
      }
      this.stmtUpdateAccountStatus.run("disabled", input.targetAccountId);
      const sessionRows = this.stmtListSessionIdsForAccount.all(
        input.targetAccountId,
      ) as { session_id: string }[];
      const revokedIds = sessionRows.map((r) => r.session_id);
      this.stmtDeleteAllSessionsForAccount.run(input.targetAccountId);
      this.stmtInsertAudit.run(
        randomUUID(),
        nowIso,
        input.actorAccountId,
        "account.disable",
        input.targetAccountId,
        JSON.stringify({ revoked_sessions: revokedIds.length }),
      );
      const updated = this.stmtFindById.get(input.targetAccountId) as Record<
        string,
        unknown
      >;
      this.db.exec("COMMIT");
      for (const id of revokedIds) this.lastPersistedAt.delete(id);
      return {
        ok: true,
        account: mapAccountRow(updated),
        revokedSessionIds: revokedIds,
      };
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
  }

  enableAccount(input: {
    readonly targetAccountId: string;
    readonly actorAccountId: string;
  }):
    | { readonly ok: true; readonly account: AccountRecord }
    | { readonly ok: false; readonly code: "account-not-found" } {
    if (this.closed) return { ok: false, code: "account-not-found" };
    const nowIso = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.stmtFindById.get(input.targetAccountId) as
        | Record<string, unknown>
        | undefined;
      if (!row) {
        this.db.exec("ROLLBACK");
        return { ok: false, code: "account-not-found" };
      }
      this.stmtUpdateAccountStatus.run("active", input.targetAccountId);
      this.stmtInsertAudit.run(
        randomUUID(),
        nowIso,
        input.actorAccountId,
        "account.enable",
        input.targetAccountId,
        JSON.stringify({}),
      );
      const updated = this.stmtFindById.get(input.targetAccountId) as Record<
        string,
        unknown
      >;
      this.db.exec("COMMIT");
      return { ok: true, account: mapAccountRow(updated) };
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
  }

  async resetAccountPassword(input: {
    readonly targetAccountId: string;
    readonly actorAccountId: string;
    readonly newPassword: string;
  }): Promise<
    | { readonly ok: true; readonly revokedSessionIds: readonly string[] }
    | {
        readonly ok: false;
        readonly code: "account-not-found" | "password-invalid";
      }
  > {
    if (this.closed) return { ok: false, code: "account-not-found" };
    const existing = this.findAccountById(input.targetAccountId);
    if (!existing) return { ok: false, code: "account-not-found" };
    if (
      !validatePasswordForAccount(
        input.newPassword,
        existing.username,
        existing.username_key,
      )
    )
      return { ok: false, code: "password-invalid" };
    const salt = randomBytes(16);
    const hash = await derivePasswordHash(input.newPassword, salt);
    const nowIso = new Date().toISOString();
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const row = this.stmtFindById.get(input.targetAccountId);
        if (!row) {
          this.db.exec("ROLLBACK");
          return { ok: false, code: "account-not-found" };
        }
        const sessionRows = this.stmtListSessionIdsForAccount.all(
          input.targetAccountId,
        ) as { session_id: string }[];
        const revokedIds = sessionRows.map((r) => r.session_id);
        this.stmtResetPassword.run(salt, hash, nowIso, input.targetAccountId);
        this.stmtDeleteAllSessionsForAccount.run(input.targetAccountId);
        this.stmtInsertAudit.run(
          randomUUID(),
          nowIso,
          input.actorAccountId,
          "account.reset-password",
          input.targetAccountId,
          JSON.stringify({ revoked_sessions: revokedIds.length }),
        );
        this.db.exec("COMMIT");
        for (const id of revokedIds) this.lastPersistedAt.delete(id);
        return { ok: true, revokedSessionIds: revokedIds };
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure.
        }
        throw error;
      }
    } finally {
      salt.fill(0);
      hash.fill(0);
    }
  }

  listAgentKeysForAccount(accountId: string): readonly AgentKeyRecord[] {
    if (this.closed) return [];
    const rows = this.stmtListAgentKeys.all(accountId) as {
      key_id: string;
      account_id: string;
      name: string;
      created_at: string;
      last_used_at: string | null;
    }[];
    return rows.map((row) => ({
      key_id: String(row.key_id),
      account_id: String(row.account_id),
      name: String(row.name),
      created_at: String(row.created_at),
      last_used_at: row.last_used_at === null ? null : String(row.last_used_at),
    }));
  }

  createAgentKey(input: {
    readonly accountId: string;
    readonly name: string;
    readonly nameKey: string;
  }):
    | {
        readonly ok: true;
        readonly key_id: string;
        readonly name: string;
        readonly key: string;
        readonly created_at: string;
      }
    | {
        readonly ok: false;
        readonly code: "agent-key-limit" | "agent-key-name-exists";
      } {
    const keyId = randomUUID();
    const key = `${AGENT_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
    const keySha256 = sha256Buffer(key);
    const nowIso = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const activeCount = (
        this.stmtCountActiveAgentKeys.get(input.accountId) as { n: number }
      ).n;
      if (activeCount >= AGENT_KEY_LIMIT) {
        this.db.exec("ROLLBACK");
        return { ok: false, code: "agent-key-limit" };
      }
      const existing = this.stmtFindActiveAgentKeyByName.get(
        input.accountId,
        input.nameKey,
      );
      if (existing) {
        this.db.exec("ROLLBACK");
        return { ok: false, code: "agent-key-name-exists" };
      }
      this.stmtInsertAgentKey.run(
        keyId,
        input.accountId,
        input.name,
        input.nameKey,
        keySha256,
        nowIso,
      );
      this.db.exec("COMMIT");
      return {
        ok: true,
        key_id: keyId,
        name: input.name,
        key,
        created_at: nowIso,
      };
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    } finally {
      keySha256.fill(0);
    }
  }

  revokeAgentKey(input: {
    readonly accountId: string;
    readonly keyId: string;
  }): { readonly found: boolean } {
    if (this.closed) return { found: false };
    const result = this.stmtRevokeAgentKey.run(
      new Date().toISOString(),
      input.keyId,
      input.accountId,
    );
    this.lastKeyPersistedAt.delete(input.keyId);
    return { found: Number(result.changes) > 0 };
  }

  lookupAgentKey(
    rawKey: string,
  ):
    | { readonly state: "ok"; readonly authenticated: AuthenticatedAgentKey }
    | { readonly state: "missing" | "revoked" | "disabled" } {
    if (this.closed) return { state: "missing" };
    if (!AGENT_KEY_RE.test(rawKey)) return { state: "missing" };
    const keyHash = sha256Buffer(rawKey);
    try {
      const row = this.stmtLookupAgentKey.get(keyHash) as
        | Record<string, unknown>
        | undefined;
      if (!row) return { state: "missing" };
      if (row.revoked_at !== null) return { state: "revoked" };
      const account = mapAccountRow(row);
      if (account.status !== "active") return { state: "disabled" };
      const key: AgentKeyRecord = {
        key_id: String(row.key_id),
        account_id: String(row.account_id),
        name: String(row.name),
        created_at: String(row.k_created_at),
        last_used_at:
          row.k_last_used_at === null ? null : String(row.k_last_used_at),
      };
      if (!this.lastKeyPersistedAt.has(key.key_id)) {
        const parsed =
          key.last_used_at !== null ? Date.parse(key.last_used_at) : 0;
        this.lastKeyPersistedAt.set(
          key.key_id,
          Number.isFinite(parsed) ? parsed : 0,
        );
      }
      return { state: "ok", authenticated: { key, account } };
    } finally {
      keyHash.fill(0);
    }
  }

  /** Touch agent key last_used_at at most once per WEB_SESSION_TOUCH_WRITE_INTERVAL_MS (spec §9.2). */
  touchAgentKeyIfDue(keyId: string, nowMs = Date.now()): boolean {
    if (this.closed) return false;
    const last = this.lastKeyPersistedAt.get(keyId) ?? 0;
    if (last > 0 && nowMs - last < WEB_SESSION_TOUCH_WRITE_INTERVAL_MS)
      return false;
    const nowIso = new Date(nowMs).toISOString();
    this.stmtTouchAgentKey.run(nowIso, keyId);
    this.lastKeyPersistedAt.set(keyId, nowMs);
    return true;
  }

  listAuditForAccount(
    accountId: string,
    options: { readonly limit?: number; readonly cursor?: string | null } = {},
  ):
    | { readonly ok: true; readonly page: AccountAuditPage }
    | { readonly ok: false; readonly code: "invalid-query" } {
    if (this.closed)
      return { ok: true, page: { items: [], next_cursor: null } };
    const limit = options.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return { ok: false, code: "invalid-query" };
    }
    let after: { readonly at: string; readonly id: string } | null = null;
    if (options.cursor !== undefined && options.cursor !== null) {
      if (
        typeof options.cursor !== "string" ||
        !/^[A-Za-z0-9_-]{1,512}$/u.test(options.cursor)
      ) {
        return { ok: false, code: "invalid-query" };
      }
      try {
        const parsed = JSON.parse(
          Buffer.from(options.cursor, "base64url").toString("utf8"),
        ) as Record<string, unknown>;
        if (
          !parsed ||
          typeof parsed !== "object" ||
          Array.isArray(parsed) ||
          Object.keys(parsed).sort().join(",") !== "at,id" ||
          typeof parsed.at !== "string" ||
          !parsed.at.length ||
          typeof parsed.id !== "string" ||
          !parsed.id.length
        ) {
          return { ok: false, code: "invalid-query" };
        }
        after = { at: parsed.at, id: parsed.id };
      } catch {
        return { ok: false, code: "invalid-query" };
      }
    }

    const rows = (
      after
        ? this.stmtListAuditPageAfter.all(
            accountId,
            after.at,
            after.at,
            after.id,
            limit + 1,
          )
        : this.stmtListAuditPageFirst.all(accountId, limit + 1)
    ) as {
      audit_id: string;
      at: string;
      action: string;
      detail_json: string;
      actor_username: string | null;
      actor_display_name: string | null;
    }[];

    const pageRows = rows.slice(0, limit);
    const items: AccountAuditItem[] = pageRows.map((row) => {
      let detail: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(String(row.detail_json));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          detail = parsed as Record<string, unknown>;
        }
      } catch {
        detail = {};
      }
      const actorUsername =
        row.actor_username === null ? null : String(row.actor_username);
      const actorDisplay =
        row.actor_display_name === null ? null : String(row.actor_display_name);
      const osUser =
        typeof detail.os_user === "string" && detail.os_user.length > 0
          ? detail.os_user
          : null;
      return {
        audit_id: String(row.audit_id),
        at: String(row.at),
        action: String(row.action),
        actor_name: actorDisplay ?? actorUsername ?? osUser,
        actor_username: actorUsername,
        detail,
      };
    });

    const last = pageRows.at(-1);
    const next_cursor =
      rows.length > limit && last
        ? Buffer.from(
            JSON.stringify({ at: String(last.at), id: String(last.audit_id) }),
          ).toString("base64url")
        : null;

    return { ok: true, page: { items, next_cursor } };
  }

  recordAudit(input: {
    readonly actorAccountId: string | null;
    readonly action: string;
    readonly targetAccountId: string | null;
    readonly detail: Record<string, unknown>;
  }): void {
    if (this.closed) return;
    this.stmtInsertAudit.run(
      randomUUID(),
      new Date().toISOString(),
      input.actorAccountId,
      input.action,
      input.targetAccountId,
      JSON.stringify(input.detail),
    );
  }

  getEffectiveQuota(
    accountId: string,
    category: AccountQuotaCategory,
    defaultLimit: number | null,
  ): number | null {
    const row = this.stmtGetQuotaOverride.get(accountId, category) as
      | { monthly_limit: number | null }
      | undefined;
    if (row !== undefined) {
      return row.monthly_limit === null ? null : Number(row.monthly_limit);
    }
    return defaultLimit;
  }

  getMonthlyUsageAmount(
    accountId: string,
    month: string,
    category: AccountQuotaCategory,
  ): number {
    const row = this.stmtGetMonthlyUsageOne.get(accountId, month, category) as
      | { amount: number }
      | undefined;
    return row ? Number(row.amount) : 0;
  }

  checkQuota(
    accountId: string,
    month: string,
    category: AccountQuotaCategory,
    defaultLimit: number | null,
  ): {
    readonly allowed: boolean;
    readonly used: number;
    readonly limit: number | null;
  } {
    const limit = this.getEffectiveQuota(accountId, category, defaultLimit);
    const used = this.getMonthlyUsageAmount(accountId, month, category);
    return {
      allowed: limit === null || used < limit,
      used,
      limit,
    };
  }

  getUsageSummary(
    accountId: string,
    month: string,
    defaults: AccountDefaultQuotas,
  ): AccountUsageSummary {
    const overrideRows = this.stmtGetQuotaOverrides.all(accountId) as Array<{
      category: AccountQuotaCategory;
      monthly_limit: number | null;
    }>;
    const overrides = new Map<AccountQuotaCategory, number | null>();
    for (const row of overrideRows) {
      overrides.set(
        row.category,
        row.monthly_limit === null ? null : Number(row.monthly_limit),
      );
    }
    const usageRows = this.stmtGetMonthlyUsage.all(accountId, month) as Array<{
      category: AccountQuotaCategory;
      amount: number;
    }>;
    const usedByCategory = new Map<AccountQuotaCategory, number>();
    for (const row of usageRows) {
      usedByCategory.set(row.category, Number(row.amount));
    }
    const categories = ACCOUNT_QUOTA_CATEGORIES.map((category) => {
      const hasOverride = overrides.has(category);
      const limit = hasOverride ? overrides.get(category)! : defaults[category];
      const limitSource: AccountQuotaLimitSource = hasOverride
        ? "account"
        : "default";
      const used = usedByCategory.get(category) ?? 0;
      return summarizeUsageCategory(category, used, limit, limitSource);
    });
    return { month, categories };
  }

  /**
   * Read monthly usage history directly from `usage_monthly` (spec §12.2):
   * at most 12 months, most recent first, filling missing months with 0.
   */
  getUsageHistory(
    accountId: string,
    now: Date = new Date(),
    monthsCount = ACCOUNT_USAGE_HISTORY_MAX_MONTHS,
  ): AccountUsageHistory {
    const months = recentYearMonths(now, monthsCount);
    const newest = months[0]!;
    const oldest = months[months.length - 1]!;
    const rows = this.closed
      ? []
      : (this.stmtGetUsageHistoryRange.all(accountId, oldest, newest) as Array<{
          month: string;
          category: string;
          amount: number;
        }>);
    const totals = new Map<string, { agents: number; parsing: number }>();
    for (const row of rows) {
      const m = String(row.month);
      let bucket = totals.get(m);
      if (!bucket) {
        bucket = { agents: 0, parsing: 0 };
        totals.set(m, bucket);
      }
      if (row.category === "agents") {
        bucket.agents = Number(row.amount);
      } else if (row.category === "parsing") {
        bucket.parsing = Number(row.amount);
      }
    }
    const entries: AccountMonthlyUsageEntry[] = months.map((month) => {
      const bucket = totals.get(month);
      return {
        month,
        agents: bucket?.agents ?? 0,
        parsing: bucket?.parsing ?? 0,
      };
    });
    return { months: entries };
  }

  recordUsage(input: RecordUsageInput): {
    readonly entry_id: string;
    readonly used: number;
  } {
    const entryId = randomUUID();
    const amount =
      Number.isSafeInteger(input.amount) && input.amount >= 0
        ? input.amount
        : 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.stmtInsertUsageEntry.run(
        entryId,
        input.accountId,
        input.at,
        input.category,
        amount,
        input.jobId ?? null,
        input.literatureId ?? null,
        input.step ?? null,
        input.modelRef ?? null,
        input.inputTokens ?? null,
        input.outputTokens ?? null,
        input.pages ?? null,
      );
      this.stmtAddMonthlyUsage.run(
        input.accountId,
        input.month,
        input.category,
        amount,
      );
      const updated = this.stmtGetMonthlyUsageOne.get(
        input.accountId,
        input.month,
        input.category,
      ) as { amount: number } | undefined;
      this.db.exec("COMMIT");
      return {
        entry_id: entryId,
        used: updated ? Number(updated.amount) : amount,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  setAccountQuotas(input: {
    readonly targetAccountId: string;
    readonly actorAccountId: string;
    readonly agents?: number | null;
    readonly parsing?: number | null;
    readonly reset?: readonly AccountQuotaCategory[];
  }):
    | { readonly ok: true; readonly changed: readonly AccountQuotaCategory[] }
    | { readonly ok: false; readonly code: "account-not-found" } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const target = this.stmtFindById.get(input.targetAccountId);
      if (!target) {
        this.db.exec("ROLLBACK");
        return { ok: false, code: "account-not-found" };
      }
      const changed: AccountQuotaCategory[] = [];
      const detail: Record<string, unknown> = {};
      if (input.agents !== undefined) {
        this.stmtUpsertQuota.run(input.targetAccountId, "agents", input.agents);
        changed.push("agents");
        detail.agents = input.agents;
      }
      if (input.parsing !== undefined) {
        this.stmtUpsertQuota.run(
          input.targetAccountId,
          "parsing",
          input.parsing,
        );
        changed.push("parsing");
        detail.parsing = input.parsing;
      }
      if (input.reset && input.reset.length > 0) {
        const uniqueReset = [...new Set(input.reset)];
        for (const cat of uniqueReset) {
          this.stmtDeleteQuota.run(input.targetAccountId, cat);
          if (!changed.includes(cat)) changed.push(cat);
        }
        detail.reset = uniqueReset;
      }
      this.stmtInsertAudit.run(
        randomUUID(),
        new Date().toISOString(),
        input.actorAccountId,
        "account.set-quota",
        input.targetAccountId,
        JSON.stringify(detail),
      );
      this.db.exec("COMMIT");
      return { ok: true, changed };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.lastPersistedAt.clear();
    this.lastKeyPersistedAt.clear();
    this.dummySalt.fill(0);
    this.dummyHash.fill(0);
    this.db.close();
  }
}

export interface MaintenanceAccountTarget {
  readonly accountId: string;
  readonly username: string;
  readonly role: AccountRole;
  readonly libraryHome: string;
  readonly systemHome: string;
}

function currentOsUsername(): string {
  try {
    const name = userInfo().username;
    if (typeof name === "string" && name.trim().length > 0) return name;
  } catch {
    // Fallback when NSS/passwd entry is absent in minimal environments.
  }
  return process.env.USER || process.env.LOGNAME || "unknown";
}

/**
 * Resolve an account by username from the existing accounts.sqlite and append a
 * `maintenance-enter` audit entry (spec §9.5).
 * This is the sole non-portal writer to accounts.sqlite and only appends audit rows.
 * Never creates or migrates accounts.sqlite; refuses to proceed if lookup or audit fails.
 */
export async function enterAccountMaintenance(input: {
  readonly systemHome: string;
  readonly username: string;
  readonly command: string;
  readonly osUser?: string;
}): Promise<MaintenanceAccountTarget> {
  const normalized = normalizeUsername(input.username);
  if (!normalized) {
    throw new AccountStoreError(
      "account-not-found",
      `Account not found: ${input.username}`,
    );
  }
  const sysHome = resolve(input.systemHome);
  const dbPath = accountsDbPath(sysHome);
  try {
    const st = await lstat(dbPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new AccountStoreError(
        "accounts-db-invalid",
        `Account store ${dbPath} must be a regular file`,
      );
    }
  } catch (error: unknown) {
    if (error instanceof AccountStoreError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AccountStoreError(
        "accounts-db-missing",
        `Account store ${dbPath} does not exist`,
      );
    }
    throw new AccountStoreError(
      "accounts-db-invalid",
      `Cannot inspect account store ${dbPath}`,
      { cause: error },
    );
  }

  const { DatabaseSync } = await import("node:sqlite");
  let db: DatabaseSync | undefined;
  let inTransaction = false;
  try {
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    const versionRow = db
      .prepare(
        "SELECT value FROM account_schema_meta WHERE key = 'schema_version'",
      )
      .get() as { value?: string } | undefined;
    const parsedVersion = Number(versionRow?.value);
    if (
      !Number.isInteger(parsedVersion) ||
      parsedVersion < 1 ||
      parsedVersion > ACCOUNTS_SCHEMA_VERSION
    ) {
      throw new AccountStoreError(
        "accounts-schema-unsupported",
        `Unsupported accounts schema version: ${String(versionRow?.value)}`,
      );
    }
    const row = db
      .prepare(
        "SELECT account_id, username, role, library_home FROM accounts WHERE username_key = ?",
      )
      .get(normalized.usernameKey) as
      | {
          account_id: string;
          username: string;
          role: AccountRole;
          library_home: string;
        }
      | undefined;
    if (!row) {
      throw new AccountStoreError(
        "account-not-found",
        `Account not found: ${normalized.username}`,
      );
    }

    const osUser = input.osUser ?? currentOsUsername();
    db.exec("BEGIN IMMEDIATE");
    inTransaction = true;
    db.prepare(
      `INSERT INTO account_audit(audit_id, at, actor_account_id, action, target_account_id, detail_json)
       VALUES(?, ?, NULL, 'maintenance-enter', ?, ?)`,
    ).run(
      randomUUID(),
      new Date().toISOString(),
      String(row.account_id),
      JSON.stringify({ command: input.command, os_user: osUser }),
    );
    db.exec("COMMIT");
    inTransaction = false;

    return {
      accountId: String(row.account_id),
      username: String(row.username),
      role: row.role,
      libraryHome: resolve(String(row.library_home)),
      systemHome: sysHome,
    };
  } catch (error) {
    if (db && inTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Best-effort rollback.
      }
    }
    if (error instanceof AccountStoreError) throw error;
    throw new AccountStoreError(
      "maintenance-audit-failed",
      `Failed to record maintenance audit entry: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  } finally {
    try {
      db?.close();
    } catch {
      // Best-effort close.
    }
  }
}
