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

/**
 * Text the user pastes to an Agent on their own computer (page specs
 * “设备连接”): with it the Agent installs the skill and the MCP by itself.
 */
export function agentBrief(code: string, address: string): string {
  return [
    "请把我的 SciRetriever 文献库装到你这里，装好后告诉我。",
    "",
    `文献库地址：${address}`,
    `连接码：${code}（10 分钟内有效，只能用一次）`,
    "",
    `1. 换令牌，存进私有文件：连接码的格式是 sr-connect1:<编码后的地址>:<配对码>。向 ${address}/api/v1/device-connections/exchange 发 POST，带请求头 Content-Type: application/json，正文 {"pairing_code":"<配对码>"}，不经代理（例如 curl 加 --noproxy '*'）。配对码不要放进命令行参数：用程序发请求，或用 curl --data @- 从标准输入传正文。回复里只取两样：result.token 是令牌，只出现这一次；result.connection.purposes 是这次连接的用途。其余部分不显示，令牌也不要打印，直接写进只有我能读的文件：在 ~/.config/sciretriever/（目录权限 700）写 address（权限 600，文献库地址，不带换行）、purposes（权限 600，用途用逗号分隔，例如 intake,read）和 curl.conf（权限 600，三行：header = "Authorization: Bearer <令牌>"、header = "X-Sciretriever-Protocol-Version: 1"、noproxy = "*"；默认保留 noproxy 这一行，只有在文献库只能经代理访问时才去掉）。之后的请求都用 curl --config ~/.config/sciretriever/curl.conf 带上它们。`,
    `2. 安装 skill：用这份 curl.conf 下载 ${address}/api/v1/intake/skill（zip，先解压到一个临时目录，里面是 sciretriever/ 目录），按其中 connect.md 的“安装 skill”放到你存放 skill 的目录，放好后临时目录可以删掉，然后读 SKILL.md。装不了 skill 时读 ${address}/api/v1/intake/agent-guide。`,
    `3. 接上 MCP：按 connect.md 的“接上 MCP”，把 ${address}/mcp 加进你自己的 MCP 客户端。请求头里的令牌从上面的私有文件读，不写进命令行，也不写进共享的配置文件。`,
    "4. 确认连通：调一次 MCP 的 status（新加的 MCP 要开新会话才出现时，先用客户端自己的检查确认连通，见 connect.md），然后向我回报 skill 装在哪里、MCP 是否可用、这次连接有哪些用途。不要回报令牌。",
    "5. 连不上时告诉我所连的地址，提醒我检查端口映射。",
    "",
    "之后我会直接告诉你要做什么，例如把我 Zotero 里的某个分类导进来，按 skill 去做。",
  ].join("\n");
}
