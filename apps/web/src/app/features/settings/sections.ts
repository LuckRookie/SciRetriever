import type { Account } from "../../data/accounts.js";

/**
 * Settings sections in three groups (page specs “设置 → 结构”): 个人, 文献库,
 * and 管理, which only an administrator sees. A service without accounts
 * has no 成员; one that is not a workspace has 外观与阅读 only.
 */
export type SettingsSection =
  | "account"
  | "appearance"
  | "models"
  | "fulltext"
  | "agents"
  | "members"
  | "acquire"
  | "network"
  | "system";
export interface SettingsGroup {
  label: string;
  items: readonly { id: SettingsSection; label: string }[];
}
export const SECTION_LABELS: Readonly<Record<SettingsSection, string>> = {
  account: "账号",
  appearance: "外观与阅读",
  models: "模型",
  fulltext: "全文处理",
  agents: "Agent 与扩展",
  members: "成员",
  acquire: "文献来源与 PDF",
  network: "网络",
  system: "系统",
};
const item = (id: SettingsSection) => ({ id, label: SECTION_LABELS[id] });

/**
 * 成员, and 向成员提供 beside each service: on a service with accounts
 * (someone is signed in by name), to its administrator.
 */
export const sharesWithMembers = (me: Account | null) =>
  !!me && me.role !== "member";

/** The groups this person sees on this kind of service. */
export function settingsGroups({
  workspace,
  me,
}: {
  workspace: boolean;
  me: Account | null;
}): SettingsGroup[] {
  const member = me?.role === "member";
  if (!workspace) return [{ label: "个人", items: [item("appearance")] }];
  return [
    { label: "个人", items: [item("account"), item("appearance")] },
    {
      label: "文献库",
      items: [item("models"), item("fulltext"), item("agents")],
    },
    ...(member
      ? []
      : [
          {
            label: "管理",
            items: [
              ...(sharesWithMembers(me) ? [item("members")] : []),
              item("acquire"),
              item("network"),
              item("system"),
            ],
          },
        ]),
  ];
}

/**
 * Where an address of an earlier section lands: sources into 获取 PDF,
 * parsing and the tag parameters into 全文处理, credentials beside their
 * services, the retired device connections into Agent 与扩展, and the old
 * 文献库文件, 运行状态 and 高级 into 系统.
 */
const FORMER: Readonly<Record<string, SettingsSection>> = {
  sources: "acquire",
  parser: "fulltext",
  archive: "fulltext",
  cred: "models",
  credentials: "models",
  devices: "agents",
  paths: "system",
  status: "system",
  advanced: "system",
};

/** The section an address opens, among those offered; the first otherwise. */
export function settingsSection(
  value: string | null | undefined,
  offered: readonly string[],
  fallback?: string,
): string {
  const id = value ? (FORMER[value] ?? value) : null;
  return id && offered.includes(id)
    ? id
    : fallback && offered.includes(fallback)
      ? fallback
      : (offered[0] ?? "appearance");
}
