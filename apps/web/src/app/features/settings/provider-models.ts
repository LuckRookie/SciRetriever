import { useQuery, type QueryClient } from "@tanstack/react-query";
import {
  parseModelReasoningLevels,
  type ProviderModelEntry,
} from "@sciretriever/contracts";
import type { SelectOption } from "../../components/index.js";
import { ApiError } from "../../data/api.js";
import { useApi } from "../../data/query.js";
import { record, type JsonRecord } from "../../data/wire.js";
import { errorMessage } from "../../strings.js";

/** What the service lists, as far as the page reads it. */
interface ProviderModels {
  models: ProviderModelEntry[];
  truncated: boolean;
}

const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
function entry(value: JsonRecord): ProviderModelEntry | null {
  if (typeof value.id !== "string" || !value.id) return null;
  const levels = parseModelReasoningLevels(value.reasoning_levels);
  const context = count(value.context_window),
    output = count(value.max_output_tokens);
  return {
    id: value.id,
    ...(typeof value.display_name === "string" && value.display_name
      ? { display_name: value.display_name }
      : {}),
    ...(typeof value.image === "boolean" ? { image: value.image } : {}),
    ...(typeof value.adaptive_thinking === "boolean"
      ? { adaptive_thinking: value.adaptive_thinking }
      : {}),
    ...(levels ? { reasoning_levels: levels } : {}),
    ...(context ? { context_window: context } : {}),
    ...(output ? { max_output_tokens: output } : {}),
  };
}

const KEY = ["configuration", "provider-models"] as const;
/**
 * The models a saved service lists (`/api/configuration/provider-models`),
 * asked once a page session for its name, protocol and address: `enabled`
 * starts it, `refetch` asks again.
 */
export function useProviderModels(
  service: { name: string; api: string; url: string },
  enabled: boolean,
) {
  const api = useApi();
  const provider = service.name;
  return useQuery({
    queryKey: [...KEY, provider, service.api, service.url],
    enabled,
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }): Promise<ProviderModels> => {
      const result = record(
        (
          await api.request(
            "/api/configuration/provider-models",
            { provider },
            signal,
          )
        ).result,
        "provider models",
      );
      return {
        models: (Array.isArray(result.models) ? result.models : [])
          .map((item) => entry(record(item, "provider model")))
          .filter((item): item is ProviderModelEntry => item !== null),
        truncated: result.truncated === true,
      };
    },
  });
}

/**
 * A service saved, its key set or cleared, or the service removed: what it
 * listed before no longer holds, so the next 添加模型 asks again.
 */
export function forgetProviderModels(queries: QueryClient, provider: string) {
  queries.removeQueries({ queryKey: [...KEY, provider] });
}

const tokens = (n: number) =>
  n >= 1_000_000
    ? `${Number((n / 1_000_000).toFixed(1))}M`
    : `${Math.round(n / 1000)}K`;
/** A listed model in the name field: its name, then “上下文 200K · 输出 32K”. */
export function modelOption(m: ProviderModelEntry): SelectOption {
  const detail = [
    m.context_window ? `上下文 ${tokens(m.context_window)}` : "",
    m.max_output_tokens ? `输出 ${tokens(m.max_output_tokens)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    value: m.id,
    label: m.display_name ?? m.id,
    ...(detail ? { description: detail } : {}),
  };
}

const FAILURES: Readonly<Record<string, string>> = {
  "provider-credential-rejected": "密钥被服务商拒绝",
  "provider-permission-denied":
    "服务商拒绝了这次请求，账户可能没有这项权限（部分中转也用它表示密钥不对）",
  "model-credential-unavailable": "还没填写密钥",
  "provider-timeout": "服务商响应超时",
  "provider-unreachable": "连不上服务商",
  "provider-unavailable": "服务商暂时不可用",
  "provider-rate-limited": "服务商限制了请求频率，请稍后重新获取",
  "provider-response-too-large": "列表太大，请直接输入模型名",
};
/** Why the list did not come, in plain words; the name can still be typed. */
export function listFailure(error: unknown) {
  const known = error instanceof ApiError ? FAILURES[error.code] : undefined;
  return `未能获取模型列表：${known ?? errorMessage(error)}`;
}
