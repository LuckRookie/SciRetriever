import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  AGENT_KEY_TIERS,
  agentKeyTierCovers,
  isAgentKeyTier,
  type AgentKeyTier,
} from "@sciretriever/contracts";
import { named, said } from "./read/voice.js";

/** As the settings page names them, with what each adds to the one before. */
const TIERS: Readonly<Record<AgentKeyTier, readonly [string, string]>> = {
  read: ["只读", "搜索、阅读、核对引文、看任务进度、在网页上指给使用者看"],
  "organize-intake": [
    "整理与导入",
    "整理文件夹与标签、写批注、导入文献、移到最近删除",
  ],
  "network-process": [
    "联网与加工",
    "到外面找文献、取 PDF、解析、翻译、运行算子（会联网或花钱）",
  ],
};
const WHERE = "请使用者在网页“设置 → Agent 与扩展”里改这把钥匙的档";

/** The key a request came with; the Web key of a single library has no name. */
export interface HeldKey {
  readonly tier: AgentKeyTier;
  readonly name?: string | undefined;
}
/** As the portal names the Web key, which has no name of its own. */
const WEB_KEY = "原 web 钥匙";
/** What an Agent signs with. */
export const signatureOf = ({ name }: HeldKey) => name || WEB_KEY;
export const LOCAL_KEY: HeldKey = { tier: "network-process" };

/** What the SDK hands from one request to the calls it carries. */
export const authOfKey = (tier: AgentKeyTier, actor: string): AuthInfo => ({
  token: "",
  clientId: /^account:[^/]+\/agent:(.+)$/su.exec(actor)?.[1] ?? "",
  scopes: [tier],
});
/** The key this very request came with; without a tier it goes no further. */
export function keyOfRequest({
  authInfo,
}: {
  readonly authInfo?: AuthInfo;
}): HeldKey {
  const tier = authInfo?.scopes[0];
  if (!isAgentKeyTier(tier)) throw new Error("MCP request without a key tier");
  return { tier, name: authInfo?.clientId };
}
/** A name is what someone typed: on one line, without the tool's mark. */
const which = ({ name }: HeldKey) =>
  `这把钥匙${name ? `“${named(name)}”` : ""}`;

/** Told on connecting; the skill on the Agent's computer does not renew itself. */
export function keyInstructions(
  auth: AuthInfo,
  skillVersion: string | null = null,
): string {
  const key = keyOfRequest({ authInfo: auth }),
    may = AGENT_KEY_TIERS.filter((t) => agentKeyTierCovers(key.tier, t));
  return `${which(key)}现在是“${TIERS[key.tier][0]}”档，可以：${may.map((t) => TIERS[t][1]).join("；")}。${key.tier === "network-process" ? "" : `要做别的，${WHERE}。`}档位之后可能会改，以每次调用的结果为准。${skillVersion ? skillNotice(skillVersion) : ""}`;
}
const skillNotice = (version: string) =>
  `\n文献库现在的 skill 版本是 ${version}。装了 sciretriever skill 而 SKILL.md 里写的不是这个版本（或没有版本）时，先问使用者要不要更新，他同意后运行 skill 里的 \`scripts/connection.py update\`；旧 skill 没有这个命令，按 \`<地址>/agent/install.md\` 的“只更新 skill”做。`;

/** What a key has too little for, and who can change that; nothing if it is enough. */
export const shortOfTier = (
  key: HeldKey,
  needs: AgentKeyTier,
  what = "这件事",
) =>
  agentKeyTierCovers(key.tier, needs)
    ? undefined
    : `${which(key)}是“${TIERS[key.tier][0]}”档，${what}要“${TIERS[needs][0]}”档。${WHERE}，改完再调用一次就行，不用重新连接。`;

/** Told beside advice to get, parse or go on with something, when the key is too little for that. */
export const tierNote = (key: HeldKey, advised: boolean) =>
  advised && shortOfTier(key, "network-process", "上面让做的");

/** The refusal of a call that needs more than the key has, in the tool's own form. */
export function beyondKeyTier(
  inWords: boolean,
  key: HeldKey,
  needs: AgentKeyTier,
): CallToolResult {
  const message = `没有做。${shortOfTier(key, needs)}`;
  if (inWords)
    return { isError: true, content: [{ type: "text", text: said(message) }] };
  const structuredContent = {
    protocol_version: 1,
    result: {
      failure: { code: "agent-key-tier", tier: key.tier, needs, message },
    },
  };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
  };
}
