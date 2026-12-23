import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  AccountDeleteResponse,
  AccountProfileUpdateResponse,
  AccountRole,
  AccountRoleUpdateResponse,
  ManagedAccountSummary,
  SelfAccountProfileUpdateResponse,
  SelfAccountSummary,
} from "@sciretriever/contracts";
import {
  normalizeDisplayName,
  normalizeUsername,
  type AccountRecord,
  type AccountStore,
} from "./account-store.js";
import type {
  PortalAccountManager,
  PortalLibraryStatus,
} from "./portal-http.js";

const BY_ID =
  "SELECT account_id, username, username_key, display_name, role, status, library_home, password_salt, password_hash, must_change_password, created_at, password_changed_at, last_login_at FROM accounts WHERE account_id = ?";
const AUDIT_SQL =
  "INSERT INTO account_audit(audit_id, at, actor_account_id, action, target_account_id, detail_json) VALUES(?, ?, ?, ?, ?, ?)";
type MapRow = (row: Record<string, unknown>) => AccountRecord;
type Reply = { readonly status: number; readonly body: unknown };
type TargetActor = {
  readonly targetAccountId: string;
  readonly actorAccountId: string;
};
const fail = <C extends string>(code: C) => ({ ok: false as const, code });
const err = (status: number, code: string): Reply => ({
  status,
  body: { code },
});
const bad = () => err(400, "account-input-invalid");
const failReply = (c: string) =>
  err(
    c === "account-not-found"
      ? 404
      : c === "confirm-username-mismatch"
        ? 400
        : 409,
    c,
  );
const ok = <T>(body: T): Reply => ({ status: 200, body });
const optField = <T>(
  b: Record<string, unknown>,
  k: string,
  fn: (s: string) => T | null,
) =>
  !Object.hasOwn(b, k) ? undefined : typeof b[k] === "string" ? fn(b[k]) : null;

export function inImmediateTx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw error;
  }
}

const getRow = (db: DatabaseSync, mapRow: MapRow, id: string) => {
  const r = db.prepare(BY_ID).get(id) as Record<string, unknown> | undefined;
  return r ? mapRow(r) : null;
};
const idsOf = (db: DatabaseSync, sql: string, id: string) =>
  (db.prepare(sql).all(id) as Record<string, string>[]).map(
    (r) => Object.values(r)[0]!,
  );
export const audit = (
  db: DatabaseSync,
  actor: string | null,
  action: string,
  target: string | null,
  detail: Record<string, unknown>,
) =>
  db
    .prepare(AUDIT_SQL)
    .run(
      randomUUID(),
      new Date().toISOString(),
      actor,
      action,
      target,
      JSON.stringify(detail),
    );

export function updateAccountProfileTx(
  db: DatabaseSync,
  mapRow: MapRow,
  i: TargetActor & {
    readonly username?: string;
    readonly usernameKey?: string;
    readonly displayName?: string;
  },
) {
  return inImmediateTx(db, () => {
    const id = i.targetAccountId,
      t = getRow(db, mapRow, id);
    if (!t) return fail("account-not-found");
    if (i.usernameKey !== undefined) {
      const sql = "SELECT account_id FROM accounts WHERE username_key = ?";
      const clash = db.prepare(sql).get(i.usernameKey) as
        | { account_id: string }
        | undefined;
      if (clash && clash.account_id !== id) return fail("username-taken");
    }
    const username = i.username ?? t.username,
      usernameKey = i.usernameKey ?? t.username_key,
      displayName = i.displayName ?? t.display_name;
    const upd =
      "UPDATE accounts SET username = ?, username_key = ?, display_name = ? WHERE account_id = ?";
    db.prepare(upd).run(username, usernameKey, displayName, id);
    audit(db, i.actorAccountId, "account.update-profile", id, {
      previous_username: t.username,
      username,
      previous_display_name: t.display_name,
      display_name: displayName,
    });
    return { ok: true as const, account: getRow(db, mapRow, id)! };
  });
}

export function setAccountRoleTx(
  db: DatabaseSync,
  mapRow: MapRow,
  i: TargetActor & { readonly role: AccountRole },
) {
  const id = i.targetAccountId;
  if (id === i.actorAccountId && i.role === "member")
    return fail("cannot-demote-self");
  return inImmediateTx(db, () => {
    const t = getRow(db, mapRow, id);
    if (!t) return fail("account-not-found");
    if (t.role === "admin" && t.status === "active" && i.role === "member") {
      const sql =
        "SELECT count(*) AS n FROM accounts WHERE role = 'admin' AND status = 'active'";
      if ((db.prepare(sql).get() as { n: number }).n <= 1)
        return fail("last-admin-required");
    }
    const changed = t.role !== i.role;
    if (changed) {
      const sql = "UPDATE accounts SET role = ? WHERE account_id = ?";
      db.prepare(sql).run(i.role, id);
      audit(db, i.actorAccountId, "account.change-role", id, {
        previous_role: t.role,
        role: i.role,
      });
    }
    return { ok: true as const, account: getRow(db, mapRow, id)!, changed };
  });
}

export function deleteAccountTx(
  db: DatabaseSync,
  mapRow: MapRow,
  i: TargetActor & { readonly confirmUsernameKey: string | null },
) {
  const id = i.targetAccountId;
  if (id === i.actorAccountId) return fail("cannot-delete-self");
  return inImmediateTx(db, () => {
    const t = getRow(db, mapRow, id);
    if (!t) return fail("account-not-found");
    if (t.status !== "disabled") return fail("account-not-disabled");
    if (!i.confirmUsernameKey || i.confirmUsernameKey !== t.username_key)
      return fail("confirm-username-mismatch");
    const sSql = "SELECT session_id FROM account_sessions WHERE account_id = ?",
      kSql = "SELECT key_id FROM agent_keys WHERE account_id = ?";
    const revokedSessionIds = idsOf(db, sSql, id),
      revokedKeyIds = idsOf(db, kSql, id);
    // Clear FK-referencing rows; usage_monthly, usage_entries, account_audit stay preserved.
    const tables = [
      "account_sessions",
      "agent_keys",
      "account_quotas",
      "accounts",
    ];
    for (const tbl of tables)
      db.prepare(`DELETE FROM ${tbl} WHERE account_id = ?`).run(id);
    const detail = {
      username: t.username,
      display_name: t.display_name,
      role: t.role,
      library_home: t.library_home,
    };
    audit(db, i.actorAccountId, "account.delete", id, detail);
    return { ok: true as const, account: t, revokedSessionIds, revokedKeyIds };
  });
}

export function handleSelfAccountProfile(
  actor: AccountRecord,
  body: Record<string, unknown>,
  store: AccountStore,
  selfPayload: (a: AccountRecord) => SelfAccountSummary,
): Reply {
  if (Object.hasOwn(body, "username"))
    return actor.role === "admin" ? bad() : err(403, "admin-only");
  const dn = optField(body, "display_name", normalizeDisplayName);
  if (Object.keys(body).length !== 1 || !dn) return bad();
  const r = store.updateAccountProfile({
    targetAccountId: actor.account_id,
    actorAccountId: actor.account_id,
    displayName: dn,
  });
  return r.ok
    ? ok<SelfAccountProfileUpdateResponse>({ account: selfPayload(r.account) })
    : failReply(r.code);
}

export async function handleManagedAccountMutation(ctx: {
  readonly action: "profile" | "role" | "delete";
  readonly targetAccountId: string;
  readonly actor: AccountRecord;
  readonly body: Record<string, unknown>;
  readonly store: AccountStore;
  readonly accounts: PortalAccountManager;
  readonly managedPayload: (
    a: AccountRecord,
    l: PortalLibraryStatus,
  ) => ManagedAccountSummary;
  readonly revokeSession: (accountId: string, sessionId: string) => void;
  readonly revokeAgentKey: (keyId: string) => void;
  readonly revokeAccount: (accountId: string) => void;
}): Promise<Reply> {
  const { action, targetAccountId: id, actor, body, store, accounts } = ctx;
  const keys = Object.keys(body),
    ta = { targetAccountId: id, actorAccountId: actor.account_id };
  if (action === "profile") {
    const u = optField(body, "username", normalizeUsername),
      dn = optField(body, "display_name", normalizeDisplayName);
    const okKeys =
      keys.length > 0 &&
      keys.every((k) => k === "username" || k === "display_name");
    if (!okKeys || u === null || dn === null) return bad();
    const r = store.updateAccountProfile({
      ...ta,
      ...(u ? { username: u.username, usernameKey: u.usernameKey } : {}),
      ...(dn !== undefined ? { displayName: dn } : {}),
    });
    if (!r.ok) return failReply(r.code);
    const lib = await accounts.getLibraryStatus(id);
    return ok<AccountProfileUpdateResponse>({
      account: ctx.managedPayload(r.account, lib),
    });
  }
  if (action === "role") {
    const role: AccountRole | null =
      body.role === "admin" || body.role === "member" ? body.role : null;
    if (keys.length !== 1 || !role) return bad();
    const r = store.setAccountRole({ ...ta, role });
    if (!r.ok) return failReply(r.code);
    const dropRole = {
      drop: true,
      reason: "web-account-role-changed",
    } as const;
    const restarted = r.changed
      ? Boolean(await accounts.closeLibraryNow(id, dropRole))
      : false;
    const lib = await accounts.getLibraryStatus(id);
    return ok<AccountRoleUpdateResponse>({
      account: ctx.managedPayload(r.account, lib),
      library_restarted: restarted,
    });
  }
  if (keys.length !== 1 || typeof body.confirm_username !== "string")
    return bad();
  const confirmUsernameKey =
    normalizeUsername(body.confirm_username)?.usernameKey ?? null;
  const r = store.deleteAccount({ ...ta, confirmUsernameKey });
  if (!r.ok) return failReply(r.code);
  for (const sid of r.revokedSessionIds) ctx.revokeSession(id, sid);
  for (const kid of r.revokedKeyIds) ctx.revokeAgentKey(kid);
  ctx.revokeAccount(id);
  const dropDel = { drop: true, reason: "web-account-deleted" } as const;
  await accounts.closeLibraryNow(id, dropDel);
  accounts.removeLibraryStats?.(id);
  return ok<AccountDeleteResponse>({
    deleted: true,
    id: r.account.account_id,
    username: r.account.username,
    library_home: r.account.library_home,
  });
}
