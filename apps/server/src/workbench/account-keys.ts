import type { DatabaseSync } from "node:sqlite";
import {
  AGENT_KEY_TIERS,
  isAgentKeyTier,
  type AgentKeyTier,
} from "@sciretriever/contracts";
import { audit, inImmediateTx } from "./account-lifecycle.js";
import {
  ADMIN_LEGACY_KEY_NAME,
  normalizeAgentKeyName,
  type AccountStore,
} from "./account-store.js";

type Reply = { readonly status: number; readonly body: unknown };
const ok = (body: unknown, status = 200): Reply => ({ status, body });
const refuse = (status: number, code: string): Reply => ok({ code }, status);

/** What a key made before there were tiers may do: all it could. */
const EARLIER_TIER: AgentKeyTier = "network-process";
const TIER_ADDITION = "agent-key-tier";

/**
 * Adds the tier to a store of any version, inside its opening transaction, and
 * says whether it did. The schema version stays: a service from before knows
 * every version up to its own only, and the column has a default for the keys
 * it makes.
 */
export function addAgentKeyTier(db: DatabaseSync): boolean {
  if (
    db
      .prepare("SELECT 1 FROM account_schema_additions WHERE name = ?")
      .get(TIER_ADDITION)
  )
    return false;
  db.exec(
    `ALTER TABLE agent_keys ADD COLUMN tier TEXT NOT NULL DEFAULT '${EARLIER_TIER}'
       CHECK(tier IN (${AGENT_KEY_TIERS.map((t) => `'${t}'`).join(",")}))`,
  );
  db.prepare(
    "INSERT INTO account_schema_additions(name, applied_at) VALUES(?, ?)",
  ).run(TIER_ADDITION, new Date().toISOString());
  return true;
}

/** Changes the tier of one of the account's own keys, on record; false when it has no such key. */
export function setAgentKeyTierTx(
  db: DatabaseSync,
  accountId: string,
  keyId: string,
  tier: AgentKeyTier,
): boolean {
  return inImmediateTx(db, () => {
    const key = db
      .prepare(
        "SELECT name, tier FROM agent_keys WHERE key_id = ? AND account_id = ? AND revoked_at IS NULL",
      )
      .get(keyId, accountId);
    if (!key) return false;
    if (key.tier === tier) return true;
    db.prepare("UPDATE agent_keys SET tier = ? WHERE key_id = ?").run(
      tier,
      keyId,
    );
    audit(db, accountId, "agent-key.tier", accountId, {
      key_id: keyId,
      key_name: key.name,
      from: key.tier,
      to: tier,
    });
    return true;
  });
}

/** GET `/api/account/keys`. The Web key's row is the primary administrator's only. */
export function listAccountKeys(
  store: AccountStore,
  accountId: string,
  adminKeyFile: string,
): Reply {
  const keys = store.listAgentKeysForAccount(accountId).map((item) => ({
    key_id: item.key_id,
    kind: "agent-key",
    name: item.name,
    tier: item.tier,
    tier_editable: true,
    revocable: true,
    created_at: item.created_at,
    last_used_at: item.last_used_at,
  }));
  const webKey = {
    key_id: null,
    kind: "key-file",
    name: ADMIN_LEGACY_KEY_NAME,
    key_file: adminKeyFile,
    tier: "network-process",
    tier_editable: false,
    revocable: false,
    created_at: null,
    last_used_at: null,
  };
  return ok({
    keys:
      store.findAdminAccount()?.account_id === accountId
        ? [webKey, ...keys]
        : keys,
  });
}

/** POST `/api/account/keys`, `…/<key_id>/tier` and `…/<key_id>/revoke`, for a signed-in person. */
export function changeAccountKeys(
  store: AccountStore,
  accountId: string,
  pathname: string,
  body: Record<string, unknown>,
  onRevoked: (keyId: string) => void,
): Reply {
  const { name, tier = "read", ...rest } = body;
  if (pathname === "/api/account/keys") {
    const normalized =
      typeof name === "string" ? normalizeAgentKeyName(name) : null;
    if (Object.keys(rest).length || !normalized || !isAgentKeyTier(tier))
      return refuse(400, "agent-key-input-invalid");
    const created = store.createAgentKey({ accountId, ...normalized, tier });
    if (!created.ok) return refuse(409, created.code);
    return ok(
      {
        key_id: created.key_id,
        name: created.name,
        tier,
        key: created.key,
        created_at: created.created_at,
      },
      201,
    );
  }
  const [, keyId, change] =
    /^\/api\/account\/keys\/([0-9a-f-]{36})\/([a-z]+)$/u.exec(pathname) ?? [];
  if (!keyId) return refuse(404, "endpoint-not-found");
  if (change === "tier") {
    if (Object.keys(body).length !== 1 || !isAgentKeyTier(body.tier))
      return refuse(400, "agent-key-input-invalid");
    return store.setAgentKeyTier(accountId, keyId, body.tier)
      ? ok({ key_id: keyId, tier: body.tier })
      : refuse(404, "agent-key-not-found");
  }
  if (change !== "revoke") return refuse(404, "endpoint-not-found");
  if (Object.keys(body).length) return refuse(400, "invalid-command");
  if (!store.revokeAgentKey({ accountId, keyId }).found)
    return refuse(404, "agent-key-not-found");
  onRevoked(keyId);
  return ok({ revoked: true, key_id: keyId });
}
