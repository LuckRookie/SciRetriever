import {
  type ModelReasoningLevel,
  type ProviderModelEntry,
  type ProviderModelListResult,
} from "@sciretriever/contracts";
import { extractRemoteErrorFromBytes } from "../agents/common.js";
import { NetworkBudgetCoordinator } from "../network/budget.js";
import { isProxyUnavailable } from "../network/egress.js";
import { NetworkHttpError } from "../network/http.js";
import { NetworkPolicyError } from "../network/policy.js";
import { ProbeRequestError, readOnlyProbeRequest } from "../network/probe.js";
import {
  bundlePreview,
  issueCredentialGrant,
  readCredential,
  type CredentialBundle,
} from "./credentials.js";
import { outboundEgress } from "./egress.js";
import {
  providerProbeRequestHeaders,
  type ConfigurationProbeSeams,
  type TypeScriptConfigurationOwner,
} from "./owner.js";

const DEFAULT_MAX_MODELS = 2000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 60_000;
const MAX_PAGES = 25;
const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_CURSOR_LENGTH = 256;
const ANTHROPIC_EFFORT_ORDER: readonly ModelReasoningLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

type ProviderModelListErrorCode =
  | "model-provider-not-configured"
  | "model-provider-endpoint-invalid"
  | "model-api-unsupported"
  | "model-credential-not-allowed"
  | "model-credential-unavailable"
  | "model-credential-origin-mismatch"
  | "proxy-unavailable"
  | "provider-request-invalid"
  | "provider-address-refused"
  | "provider-redirect-refused"
  | "provider-credential-rejected"
  | "provider-permission-denied"
  | "provider-endpoint-unknown"
  | "provider-rate-limited"
  | "provider-unavailable"
  | "provider-request-rejected"
  | "provider-timeout"
  | "provider-response-too-large"
  | "provider-unreachable"
  | "provider-protocol-invalid";

interface ProviderModelListErrorDetails {
  readonly http_status?: number;
  readonly remote_error_type?: string;
  readonly remote_error_code?: string;
  readonly remote_error_message?: string;
}

export class ProviderModelListError extends Error {
  constructor(
    readonly code: ProviderModelListErrorCode,
    readonly details?: ProviderModelListErrorDetails,
  ) {
    super(`provider model list failed: ${code}`);
    this.name = "ProviderModelListError";
  }
}

export function providerModelListHttpStatus(
  code: ProviderModelListErrorCode,
): number {
  if (code.startsWith("model-") || code === "provider-request-invalid")
    return 400;
  if (code === "provider-credential-rejected") return 401;
  if (code === "provider-permission-denied") return 403;
  if (code === "provider-rate-limited") return 429;
  if (code === "provider-timeout") return 504;
  if (code === "provider-unavailable" || code === "proxy-unavailable")
    return 503;
  return 502;
}

interface ListProviderModelsOptions {
  readonly signal?: AbortSignal;
  readonly seams?: ConfigurationProbeSeams;
  readonly timeoutMs?: number;
  readonly totalTimeoutMs?: number;
  readonly maxModels?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function modelsEndpoint(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (url.pathname.endsWith("/")) url.pathname = url.pathname.slice(0, -1);
  url.pathname = `${url.pathname}/models`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function resolveProviderCredential(
  credentials: CredentialBundle,
  providerName: string,
  origin: string,
  local: boolean,
): string | null {
  const sections = bundlePreview(credentials).sections.filter(
    (section) => section.section === `providers.${providerName}`,
  );
  if (local) {
    const presented = sections.some((section) =>
      section.fields.some((field) => field.present),
    );
    if (presented)
      throw new ProviderModelListError("model-credential-not-allowed");
    return null;
  }
  if (!sections.length)
    throw new ProviderModelListError("model-credential-unavailable");
  const match = sections.find(
    (section) =>
      section.origin === origin &&
      section.fields.some(
        (field) => field.field === "api_key" && field.present,
      ),
  );
  if (!match)
    throw new ProviderModelListError(
      sections.some((section) => section.origin === origin)
        ? "model-credential-unavailable"
        : "model-credential-origin-mismatch",
    );
  try {
    const grant = issueCredentialGrant(
      credentials,
      "model",
      providerName,
      "api_key",
      origin,
      "model-directory",
    );
    return readCredential(
      credentials,
      grant,
      providerName,
      "api_key",
      origin,
      "model-directory",
    );
  } catch {
    throw new ProviderModelListError("model-credential-unavailable");
  }
}

function parseAnthropicAdaptiveThinking(
  capabilities: Record<string, unknown>,
): boolean | undefined {
  const thinking = isRecord(capabilities.thinking)
    ? capabilities.thinking
    : null;
  const adaptive =
    thinking && isRecord(thinking.types) && isRecord(thinking.types.adaptive)
      ? thinking.types.adaptive
      : null;
  if (adaptive && typeof adaptive.supported === "boolean")
    return adaptive.supported;
  if (thinking?.supported === false) return false;
  return undefined;
}

function parseAnthropicReasoningLevels(
  capabilities: Record<string, unknown>,
): readonly ModelReasoningLevel[] | undefined {
  const effort = isRecord(capabilities.effort) ? capabilities.effort : null;
  if (effort?.supported === false) return [];
  if (!effort) return undefined;
  let sawLevelFlag = false;
  const levels: ModelReasoningLevel[] = [];
  for (const level of ANTHROPIC_EFFORT_ORDER) {
    const entry = effort[level];
    if (isRecord(entry) && typeof entry.supported === "boolean") {
      sawLevelFlag = true;
      if (entry.supported) levels.push(level);
    }
  }
  return sawLevelFlag ? Object.freeze(levels) : undefined;
}

function normalizeEntry(
  raw: unknown,
  isAnthropic: boolean,
): ProviderModelEntry | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  const id = raw.id.trim();
  const displayName =
    typeof raw.display_name === "string" && raw.display_name.trim()
      ? raw.display_name.trim()
      : undefined;
  const contextWindow = positiveInt(
    isAnthropic ? raw.max_input_tokens : raw.context_window,
  );
  const maxOutputTokens = positiveInt(
    isAnthropic ? raw.max_tokens : raw.max_output_tokens,
  );
  let image: boolean | undefined;
  let adaptiveThinking: boolean | undefined;
  let reasoningLevels: readonly ModelReasoningLevel[] | undefined;
  if (isAnthropic && isRecord(raw.capabilities)) {
    const imgCap = raw.capabilities.image_input;
    if (isRecord(imgCap) && typeof imgCap.supported === "boolean")
      image = imgCap.supported;
    adaptiveThinking = parseAnthropicAdaptiveThinking(raw.capabilities);
    reasoningLevels = parseAnthropicReasoningLevels(raw.capabilities);
  }
  return Object.freeze({
    id,
    ...(displayName !== undefined ? { display_name: displayName } : {}),
    ...(image !== undefined ? { image } : {}),
    ...(adaptiveThinking !== undefined
      ? { adaptive_thinking: adaptiveThinking }
      : {}),
    ...(reasoningLevels !== undefined
      ? { reasoning_levels: reasoningLevels }
      : {}),
    ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
    ...(maxOutputTokens !== undefined
      ? { max_output_tokens: maxOutputTokens }
      : {}),
  });
}

function parsePageJson(body: Uint8Array): Record<string, unknown> {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || !Array.isArray(parsed.data))
      throw new ProviderModelListError("provider-protocol-invalid");
    return parsed;
  } catch (error) {
    if (error instanceof ProviderModelListError) throw error;
    throw new ProviderModelListError("provider-protocol-invalid");
  }
}

function mapHttpStatusError(
  status: number,
  body: Uint8Array,
  credential: string | null,
): never {
  if ([301, 302, 303, 307, 308].includes(status))
    throw new ProviderModelListError("provider-redirect-refused");
  if (status === 401)
    throw new ProviderModelListError("provider-credential-rejected");
  if (status === 403)
    throw new ProviderModelListError("provider-permission-denied", {
      http_status: 403,
      ...extractRemoteErrorFromBytes(
        body,
        credential ? [credential] : undefined,
      ),
    });
  if (status === 404)
    throw new ProviderModelListError("provider-endpoint-unknown");
  if (status === 429) throw new ProviderModelListError("provider-rate-limited");
  if (status >= 500) throw new ProviderModelListError("provider-unavailable");
  throw new ProviderModelListError("provider-request-rejected");
}

async function fetchModelPage(
  endpoint: string,
  query: readonly (readonly [string, string])[] | undefined,
  egress: ReturnType<typeof outboundEgress>,
  requestHeaders: NonNullable<ReturnType<typeof providerProbeRequestHeaders>>,
  credential: string | null,
  coordinator: NetworkBudgetCoordinator,
  timeoutMs: number,
  options: ListProviderModelsOptions,
): Promise<Record<string, unknown>> {
  let response;
  try {
    response = await readOnlyProbeRequest({
      url: endpoint,
      ...(query?.length ? { query } : {}),
      egress,
      headers: requestHeaders.headers,
      ...(requestHeaders.credential_headers.length
        ? { credential_headers: requestHeaders.credential_headers }
        : {}),
      coordinator,
      timeoutMs,
      maxResponseBytes: MAX_RESPONSE_BYTES,
      ...(options.seams?.resolver ? { resolver: options.seams.resolver } : {}),
      ...(options.seams?.connection
        ? { connection: options.seams.connection }
        : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (isProxyUnavailable(error))
      throw new ProviderModelListError("proxy-unavailable");
    if (error instanceof ProbeRequestError)
      throw new ProviderModelListError("provider-request-invalid");
    if (error instanceof NetworkPolicyError)
      throw new ProviderModelListError("provider-address-refused");
    if (error instanceof NetworkHttpError) {
      if (error.reason === "timeout")
        throw new ProviderModelListError("provider-timeout");
      if (error.reason === "response-limit")
        throw new ProviderModelListError("provider-response-too-large");
      throw new ProviderModelListError("provider-unreachable");
    }
    throw new ProviderModelListError("provider-unreachable");
  }
  if (response.status !== 200)
    mapHttpStatusError(response.status, response.body, credential);
  return parsePageJson(response.body);
}

/**
 * Read-only provider model directory fetch reusing the probe outbound egress,
 * credential authorization, proxy policy, restart admission, and member permission checks.
 */
export function listProviderModels(
  owner: TypeScriptConfigurationOwner,
  providerName: string,
  options: ListProviderModelsOptions = {},
): Promise<ProviderModelListResult> {
  return owner.admit(() =>
    listProviderModelsOwned(owner, providerName, options),
  );
}

async function listProviderModelsOwned(
  owner: TypeScriptConfigurationOwner,
  providerName: string,
  options: ListProviderModelsOptions,
): Promise<ProviderModelListResult> {
  if (typeof providerName !== "string" || !providerName.trim())
    throw new ProviderModelListError("provider-request-invalid");
  const target = providerName.trim();
  await owner.assertProbeAllowed?.(
    { owner: "provider", target, image: false },
    options.signal,
  );
  const snapshot = await owner.read(options.signal);
  const credentials =
    options.seams?.credentials ?? (await owner.loadCredentials(options.signal));
  const provider = snapshot.configuration.providers[target];
  if (!provider)
    throw new ProviderModelListError("model-provider-not-configured");
  const isAnthropic = provider.api === "anthropic-messages";
  if (
    !isAnthropic &&
    provider.api !== "openai-responses" &&
    provider.api !== "openai-chat-completions"
  )
    throw new ProviderModelListError("model-api-unsupported");

  let endpoint: string;
  let origin: string;
  let local: boolean;
  try {
    endpoint = modelsEndpoint(provider.base_url);
    const base = new URL(provider.base_url);
    origin = base.origin;
    local = base.protocol === "http:";
  } catch {
    throw new ProviderModelListError("model-provider-endpoint-invalid");
  }

  const credential = resolveProviderCredential(
    credentials,
    target,
    origin,
    local,
  );
  const requestHeaders = providerProbeRequestHeaders(provider.api, credential);
  if (!requestHeaders)
    throw new ProviderModelListError("model-api-unsupported");

  const maxModels = Math.max(
    1,
    Math.min(options.maxModels ?? DEFAULT_MAX_MODELS, 10_000),
  );
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  const deadline = Date.now() + totalTimeoutMs;
  const ownsNetwork = options.seams?.network === undefined;
  const coordinator = options.seams?.network ?? new NetworkBudgetCoordinator();
  const egress = outboundEgress(
    snapshot.configuration.network,
    { kind: "provider", id: target },
    credentials,
    owner.authorizeCurrentCredential.bind(owner),
  );

  const models: ProviderModelEntry[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let truncated = false;
  let afterId: string | null = null;

  try {
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0)
        throw new ProviderModelListError("provider-timeout");
      const pageTimeoutMs = Math.max(1, Math.min(timeoutMs, remainingMs));
      const query: readonly (readonly [string, string])[] | undefined =
        isAnthropic
          ? afterId
            ? [
                ["limit", "100"],
                ["after_id", afterId],
              ]
            : [["limit", "100"]]
          : undefined;
      const parsed = await fetchModelPage(
        endpoint,
        query,
        egress,
        requestHeaders,
        credential,
        coordinator,
        pageTimeoutMs,
        options,
      );
      const rawItems = parsed.data as readonly unknown[];
      let lastPageId: string | null = null;
      for (const item of rawItems) {
        const entry = normalizeEntry(item, isAnthropic);
        if (!entry) continue;
        lastPageId = entry.id;
        if (seenIds.has(entry.id)) continue;
        if (models.length >= maxModels) {
          truncated = true;
          break;
        }
        seenIds.add(entry.id);
        models.push(entry);
      }
      if (!isAnthropic || truncated) {
        if (isAnthropic && parsed.has_more === true) truncated = true;
        break;
      }
      if (parsed.has_more !== true) break;
      const nextCursor =
        typeof parsed.last_id === "string" && parsed.last_id.trim()
          ? parsed.last_id.trim()
          : lastPageId;
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      if (
        nextCursor.length > MAX_CURSOR_LENGTH ||
        /[\p{Cc}\p{Cf}]/u.test(nextCursor) ||
        page + 1 >= MAX_PAGES
      ) {
        truncated = true;
        break;
      }
      seenCursors.add(nextCursor);
      afterId = nextCursor;
    }
    return Object.freeze({
      provider: target,
      api: provider.api,
      endpoint,
      models: Object.freeze(models),
      truncated,
      total_returned: models.length,
    });
  } finally {
    if (ownsNetwork) coordinator.close();
  }
}
