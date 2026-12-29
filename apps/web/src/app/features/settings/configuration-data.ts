import type {
  ConfigurationReadiness,
  ConfigurationReadinessItem,
} from "@sciretriever/contracts";
import type { JsonRecord } from "../../data/wire.js";

const NEXT: Readonly<
  Record<ConfigurationReadinessItem["next_action"], string>
> = {
  none: "",
  configure: "需要配置",
  "set-credential": "需要填写密钥",
  "select-model": "需要选择模型",
  "install-runtime": "需要安装运行环境",
  "select-profile": "需要选择浏览器资料",
  "explicit-test": "需要测试一次",
};
/** A part's state in words, with the state its colour follows. */
interface PartState {
  state: ConfigurationReadinessItem["state"] | "unknown";
  text: string;
}
/**
 * One part of the running service. The parsing service is a program of its
 * own: once configured, it is what it answers now, not what is saved.
 */
export function partState(
  item: ConfigurationReadinessItem,
  readiness: ConfigurationReadiness,
): PartState {
  if (item.owner === "parsing" && item.state === "ready")
    return !readiness.parser
      ? { state: "unknown", text: "尚未确认" }
      : readiness.parser.reachable
        ? { state: "ready", text: "正在运行" }
        : { state: "unavailable", text: "没有运行" };
  return {
    state: item.state,
    text:
      item.state === "ready"
        ? "就绪"
        : NEXT[item.next_action] ||
          (item.state === "configured"
            ? "已配置"
            : item.state === "blocked"
              ? "受阻"
              : "不可用"),
  };
}
/**
 * The parts people see, a line each. The parsing service's ways of parsing
 * (`mineru:<profile>`) are one program with one configuration: one line.
 */
export const shownParts = (readiness: ConfigurationReadiness) =>
  readiness.items.filter(
    (item) => item.owner !== "parsing" || item.target === "mineru",
  );
/** The parsing service's state, for its own row in “全文处理”. */
export function parserState(
  readiness: ConfigurationReadiness | undefined,
): PartState | null {
  const item = readiness?.items.find(
    (part) => part.owner === "parsing" && part.target === "mineru",
  );
  return readiness && item ? partState(item, readiness) : null;
}
/**
 * The running service against the saved configuration. `notes` are the
 * sentences a person acts on (a part not started, what to do), shown under
 * 运行状态; `message` is every sentence, for “复制诊断信息”.
 */
export function runtimeStatus(value: JsonRecord) {
  const messages: string[] = [],
    notes: string[] = [];
  const runtimeCapabilities =
    value.runtime_capabilities &&
    typeof value.runtime_capabilities === "object" &&
    !Array.isArray(value.runtime_capabilities)
      ? (value.runtime_capabilities as JsonRecord)
      : null;
  const parserRuntime =
    runtimeCapabilities?.parsing &&
    typeof runtimeCapabilities.parsing === "object" &&
    !Array.isArray(runtimeCapabilities.parsing)
      ? (runtimeCapabilities.parsing as JsonRecord)
      : null;
  const parserNeedsRestart =
    parserRuntime?.assembled === false &&
    parserRuntime.unavailable_reason === "startup-credential-missing";
  const reassemblySourceNames = (
    items: unknown,
    nameField: "provider_name" | "source_name",
  ): string[] =>
    Array.isArray(items)
      ? items.flatMap((value) => {
          if (!value || typeof value !== "object" || Array.isArray(value))
            return [];
          const item = value as JsonRecord;
          if (
            item.selected !== true ||
            item.assembled !== false ||
            (item.failure_code !== "credential-missing" &&
              item.failure_code !== "missing-credential")
          )
            return [];
          const name = item[nameField];
          return typeof name === "string" ? [name] : [];
        })
      : [];
  const unavailableSources = [
    ...reassemblySourceNames(runtimeCapabilities?.metadata, "provider_name"),
    ...reassemblySourceNames(runtimeCapabilities?.acquisition, "source_name"),
  ];
  const sourceNeedsRestart = unavailableSources.length > 0;
  const ordinaryConfigurationPending =
    value.ordinary_configuration_restart_required === true ||
    value.application_restart_reason === "ordinary-configuration" ||
    value.runtime_configuration_current === false;
  if (ordinaryConfigurationPending)
    messages.push(
      "配置已保存；当前服务的浏览器与任务运行仍使用启动时的配置，应用后生效。连接测试读取已保存的配置。",
    );
  else if (value.runtime_configuration_current === true)
    messages.push(
      "当前配置与服务启动时的配置一致。每次连接测试均读取最新配置和凭据。",
    );
  if (parserNeedsRestart)
    notes.push(
      "服务启动时缺少 MinerU 凭据，解析服务未启用；补上凭据、配置生效后启用。",
    );
  else if (parserRuntime?.assembled === false)
    notes.push(
      parserRuntime.unavailable_reason === "catalog-upgrade-required"
        ? "当前文献库尚不支持双模式解析。请备份后使用 CLI 的 storage schema-upgrade 升级文献库，并重启服务。"
        : parserRuntime.unavailable_reason === "configuration-incomplete"
          ? "服务启动时解析服务未启用；请补全解析配置后重新检查。"
          : "当前解析服务未启用；请检查解析配置与服务状态。",
    );
  if (sourceNeedsRestart)
    notes.push(
      `服务启动时缺少所选来源（${unavailableSources.join("、")}）的凭据，来源未启用；补上凭据、配置生效后启用。`,
    );
  else if (runtimeCapabilities === null)
    messages.push("当前服务的运行状态无法确认。连接测试仍读取已保存的配置。");
  if (value.credential_effective_at === "next-external-request")
    messages.push(
      "凭据已保存；已启用功能的下一次外部请求将按当前文件重新核验，已在传输中的请求不受影响。",
    );
  messages.push(...notes);
  if (!messages.length)
    messages.push(
      "连接测试每次重新读取配置和凭据；当前服务的运行状态无法确认。",
    );
  const state =
    value.application_restart_required === true
      ? "restart-required"
      : value.application_restart_required === false
        ? "current"
        : "unknown";
  return { message: messages.join(" "), notes, state };
}
export const MODEL_APIS = [
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "openai-chat-completions", label: "OpenAI Chat Completions" },
  { value: "anthropic-messages", label: "Anthropic Messages" },
] as const;

/**
 * 常见服务: a new model service's name, protocol and address, filled in
 * when chosen and still editable; the label adds a Chinese name.
 */
export const MODEL_SERVICE_PRESETS: readonly {
  name: string;
  label?: string;
  api: (typeof MODEL_APIS)[number]["value"];
  url: string;
}[] = [
  {
    name: "openai",
    api: "openai-responses",
    url: "https://api.openai.com/v1",
  },
  {
    name: "anthropic",
    api: "anthropic-messages",
    url: "https://api.anthropic.com/v1",
  },
  {
    name: "deepseek",
    api: "openai-chat-completions",
    url: "https://api.deepseek.com/v1",
  },
  {
    name: "openrouter",
    api: "openai-chat-completions",
    url: "https://openrouter.ai/api/v1",
  },
  {
    name: "gemini",
    api: "openai-chat-completions",
    url: "https://generativelanguage.googleapis.com/v1beta/openai",
  },
  {
    name: "dashscope",
    label: "dashscope（阿里云百炼）",
    api: "openai-chat-completions",
    url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  },
  {
    name: "siliconflow",
    label: "siliconflow（硅基流动）",
    api: "openai-chat-completions",
    url: "https://api.siliconflow.cn/v1",
  },
  {
    name: "moonshot",
    api: "openai-chat-completions",
    url: "https://api.moonshot.cn/v1",
  },
  {
    name: "zhipu",
    label: "zhipu（智谱）",
    api: "openai-chat-completions",
    url: "https://open.bigmodel.cn/api/paas/v4",
  },
];

export const MODEL_REASONING = [
  "default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
