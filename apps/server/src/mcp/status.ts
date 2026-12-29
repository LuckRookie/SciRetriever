import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { MetadataSourcesInUse } from "@sciretriever/contracts";
import { lines, type AgentWork } from "./agent-tool.js";
import { said } from "./read/voice.js";
import { sourceName } from "./work/discover.js";

export const STATUS_TOOL: Tool = {
  name: "status",
  description:
    "Whether the library can be used, whether the service that parses PDFs answers now, and which bibliographic sources outside are asked by discover, add and get. Starts nothing.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
};
const NOT_READY = {
  "not-initialized":
    "文献库还没有建好，现在什么都查不了。请使用者先启动网页服务，在网页上完成设置。",
  unavailable: "文献库打不开，现在什么都查不了。请使用者在网页或服务器上检查。",
};
const asked = (what: string, sources: readonly string[]) =>
  sources.length
    ? `- ${what}：依次问 ${sources.map(sourceName).join("、")}。`
    : `- ${what}：没有可问的来源，请使用者在网页“设置 → 文献来源与 PDF”里配置。`;

/**
 * Whether the parsing service is there, which being configured does not say.
 * One of the wrong version or with the wrong key answers as well.
 */
const parsing = (reachable: boolean | undefined) =>
  `解析服务（get 的 full_text 和 proofread 要用）：${
    reachable === undefined
      ? "在不在运行不知道，可能没有配置。请使用者在网页“设置 → 全文处理”里看。"
      : reachable
        ? "现在有应答。它的版本或密钥不对时也会应答，任务没成就以 jobs 说的原因为准。"
        : "现在连不上，要请使用者启动它。这时开始的解析会等着，连上以后自己接着做。"
  }`;

/** The `status` tool; a library that is not ready is an answer too. */
export const tellStatus: AgentWork = async (q, _input, signal, host) => {
  const { status } = q.readiness;
  let words = status === "ready" ? "" : NOT_READY[status];
  if (!words) {
    // A service that runs says what it really uses, not what is configured by now.
    const app = host.sharedApplications ? await host.application() : undefined,
      running = app?.metadata,
      // What it cannot find out does not keep it from telling the rest.
      state = await app?.configurationStatus(signal).catch(() => {
        signal.throwIfAborted();
      }),
      sources: MetadataSourcesInUse | null = running
        ? {
            topic_search: running.topic_selection,
            lookup: running.lookup_selection,
          }
        : (q.metadataSources?.() ?? null);
    words = lines([
      `文献库可以用。${host.maintenance ? "" : "这个 MCP 是以只读方式启动的，只能查和读；要改动，请使用者在启动命令里加上 --maintenance 再连接。"}`,
      sources && "到外面问的书目来源：",
      sources && asked("按主题找（discover）", sources.topic_search),
      sources && asked("认文献、补摘要（add、get）", sources.lookup),
      app && parsing(state?.parser?.reachable),
    ]);
  }
  return { content: [{ type: "text", text: said(words) }] };
};
