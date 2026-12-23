import type { ApiClient } from "./api.js";
import type { JsonRecord } from "./wire.js";

/**
 * What a key may do (ADR 0085): each tier holds the one before it. A new
 * key is `read` unless told otherwise.
 */
export type KeyTier = "read" | "organize-intake" | "network-process";
export const TIERS: Readonly<Record<KeyTier, { name: string; does: string }>> =
  {
    read: { name: "只读", does: "搜索、阅读、核对引文、看任务进度。" },
    "organize-intake": {
      name: "整理与导入",
      does: "只读的全部，加上整理文件夹与标签、写批注、导入文献、移到最近删除。",
    },
    "network-process": {
      name: "联网与加工",
      does: "前两档的全部，加上到外面找文献、取 PDF、解析、翻译、运行算子，会联网或花钱。",
    },
  };
/** Null when the service does not say one, or one this page does not know. */
export const tierOf = (value: unknown): KeyTier | null =>
  typeof value === "string" && Object.hasOwn(TIERS, value)
    ? (value as KeyTier)
    : null;
const text = (value: unknown) => (typeof value === "string" ? value : "");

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
  /** Null from a service older than the tiers: nothing is shown. */
  tier: KeyTier | null;
  tierEditable: boolean;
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
      tier: tierOf(entry.tier),
      tierEditable: entry.tier_editable === true,
      createdAt: text(entry.created_at) || null,
      lastUsedAt: text(entry.last_used_at) || null,
    };
  });
}
/** The key itself comes back this once only. */
export async function createAgentKey(
  api: ApiClient,
  name: string,
  tier: KeyTier,
): Promise<{ id: string; name: string; key: string }> {
  const value = await api.request("/api/account/keys", {
    name,
    // Unsaid is `read`; a service older than the tiers takes a name alone.
    ...(tier === "read" ? {} : { tier }),
  });
  return {
    id: text(value.key_id),
    name: text(value.name),
    key: text(value.key),
  };
}
/** In effect from the key's next call. */
export function setAgentKeyTier(api: ApiClient, id: string, tier: KeyTier) {
  return api.request(`/api/account/keys/${encodeURIComponent(id)}/tier`, {
    tier,
  });
}
export function revokeAgentKey(api: ApiClient, id: string) {
  return api.request(`/api/account/keys/${encodeURIComponent(id)}/revoke`, {});
}
/** A key's name as the service takes it: 1–64 bytes, no control character. */
export const keyNameFits = (name: string) => {
  const bytes = new TextEncoder().encode(name.trim().normalize("NFC")).length;
  return bytes > 0 && bytes <= 64 && !/\p{Cc}/u.test(name.trim());
};
/**
 * What a person says to their own Agent to connect it: no key in it, the
 * Agent asks for one and the person allows it in the page.
 */
export const agentInvitation = (origin: string) =>
  `请接入我的 SciRetriever 文献库。文献库地址：${origin}。` +
  `先读安装说明 ${origin}/agent/install.md，按“网页上允许”的方式接入：` +
  "把安装程序给出的网址和核对码发给我，我在网页上允许后你再继续。";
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
/** Why a change of tier was refused: there the input is the tier, not a name. */
export const tierFailure = (code: string) =>
  code === "agent-key-input-invalid"
    ? "未能更改档位，请刷新页面后重试。"
    : agentKeyFailure(code);
