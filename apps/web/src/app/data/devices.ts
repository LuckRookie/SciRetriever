import { record, type JsonRecord } from "./wire.js";

export const DEVICE_PURPOSES = ["intake", "read", "operate"] as const;
export type DevicePurpose = (typeof DEVICE_PURPOSES)[number];
export const PURPOSE_LABELS: Record<DevicePurpose, string> = {
  intake: "入库",
  read: "读取",
  operate: "操作",
};
export const PURPOSE_DESCRIPTIONS: Record<DevicePurpose, string> = {
  intake:
    "收藏网页、从 Zotero 或文件入库；只新增，不删除、不替换；只能看到本设备发起的批次。",
  read: "经 MCP 查询与阅读文献库。",
  operate:
    "经 MCP 发起获取、加工等任务，包括会联网、会花费的获取、解析与模型调用。",
};
export const DEVICE_DEFAULTS: Record<
  DeviceKind,
  { name: string; purposes: DevicePurpose[] }
> = {
  extension: { name: "浏览器扩展", purposes: ["intake"] },
  agent: { name: "Agent", purposes: ["intake", "read"] },
};

export type DeviceKind = "extension" | "agent";
export interface DeviceConnection {
  connection_id: string;
  name: string;
  /** Which dialog made it; null for connections made before kinds existed. */
  kind: DeviceKind | null;
  purposes: DevicePurpose[];
  created_at: string;
  paired_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
}
export type DeviceState = "connected" | "pending" | "revoked";
export const DEVICE_STATES: Record<DeviceState, string> = {
  connected: "已连接",
  pending: "待配对",
  revoked: "已撤销",
};
export const deviceState = (device: DeviceConnection): DeviceState =>
  device.revoked_at ? "revoked" : device.paired_at ? "connected" : "pending";

const time = (value: unknown) => (typeof value === "string" ? value : null);
export function readDevice(value: unknown): DeviceConnection {
  const item = record(value, "device connection");
  if (typeof item.connection_id !== "string" || typeof item.name !== "string")
    throw new Error("invalid device connection");
  return {
    connection_id: item.connection_id,
    name: item.name,
    kind: item.kind === "extension" || item.kind === "agent" ? item.kind : null,
    purposes: (Array.isArray(item.purposes) ? item.purposes : []).filter(
      (purpose): purpose is DevicePurpose =>
        (DEVICE_PURPOSES as readonly unknown[]).includes(purpose),
    ),
    created_at: time(item.created_at) ?? "",
    paired_at: time(item.paired_at),
    last_used_at: time(item.last_used_at),
    revoked_at: time(item.revoked_at),
  };
}
/** Connected first, then pending, then revoked; newest first within each. */
export function sortDevices(devices: DeviceConnection[]): DeviceConnection[] {
  const order: Record<DeviceState, number> = {
    connected: 0,
    pending: 1,
    revoked: 2,
  };
  return [...devices].sort(
    (a, b) =>
      order[deviceState(a)] - order[deviceState(b)] ||
      b.created_at.localeCompare(a.created_at),
  );
}

export interface Pairing {
  connection: DeviceConnection;
  expires_at: string;
  connection_code: string;
}
export function readPairing(value: JsonRecord): Pairing {
  if (
    typeof value.connection_code !== "string" ||
    typeof value.expires_at !== "string"
  )
    throw new Error("invalid pairing");
  return {
    connection: readDevice(value.connection),
    expires_at: value.expires_at,
    connection_code: value.connection_code,
  };
}
/** The page's own address with an explicit port, as the owner requires. */
export function libraryAddress(origin = location.origin): string {
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
}

/** The one install page for Agents, on GitHub (docs/agent/install.md). */
export const AGENT_INSTALL_URL =
  "https://raw.githubusercontent.com/LuckRookie/SciRetriever/master/docs/agent/install.md";

/**
 * Text the user pastes to an Agent on their own computer (page specs
 * “设备连接”): a request pointing at the install page, the library's
 * address and the one-time code. The steps live only on that page; the
 * library serves the same page at <address>/agent/install.md.
 */
export function agentBrief(code: string, address: string): string {
  return [
    `请按 ${AGENT_INSTALL_URL} 把我的 SciRetriever 文献库接到你这里，装好后告诉我。打不开 GitHub 时读 ${address}/agent/install.md，是同一份。`,
    "",
    `文献库地址：${address}`,
    `连接码：${code}（10 分钟内有效，只能用一次）`,
  ].join("\n");
}
