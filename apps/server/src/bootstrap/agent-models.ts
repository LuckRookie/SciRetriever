import {
  effectiveDefaultModel,
  type OrdinaryConfiguration,
} from "../configuration/index.js";
import type { DshAgentRuntime } from "../agents/dsh/runtime.js";
export function configuredAgentModels(configuration: OrdinaryConfiguration) {
  const values = [];
  const defaultModel = effectiveDefaultModel(configuration);
  const pick = (
    explicit: string | null,
    requiresImage: boolean,
  ): string | null => {
    const usable = (ref: string | null): string | null => {
      if (ref === null) return null;
      const cfg = configuration.models[ref];
      if (!cfg) return null;
      if (requiresImage && !cfg.image) return null;
      return ref;
    };
    return usable(explicit) ?? usable(defaultModel);
  };
  const roleModels: readonly [
    import("../agents/protocol.js").AgentRole,
    string | null,
  ][] = [
    ["analysis", pick(configuration.analyze.model, false)],
    ["proofreading", pick(configuration.proofread.model, true)],
    ["tagging", pick(configuration.tags.model, false)],
    ["tag-consolidation", pick(configuration.tags.consolidation_model, false)],
    ["tag-backfill", pick(configuration.tags.backfill_model, false)],
    [
      "browser",
      configuration.browser.enabled ? configuration.browser.model : null,
    ],
  ];
  for (const [role, reference] of roleModels) {
    if (reference === null) continue;
    const value = agentModel(configuration, role, reference);
    if (value) values.push(value);
  }
  return values;
}
/** One registered model bound to one role, or null when it is not registered. */
export function agentModel(
  configuration: OrdinaryConfiguration,
  role: import("../agents/protocol.js").AgentRole,
  reference: string,
) {
  const providerName = reference.slice(0, reference.indexOf("/"));
  const modelName = reference.slice(reference.indexOf("/") + 1);
  const provider = configuration.providers[providerName];
  const config = configuration.models[reference];
  if (!provider || !config) return null;
  return { role, reference, providerName, modelName, provider, config };
}
export function endpoint(baseUrl: string, api: string): string {
  const suffix =
    api === "openai-responses"
      ? "/responses"
      : api === "openai-chat-completions"
        ? "/chat/completions"
        : "/messages";
  const base = new URL(baseUrl);
  if (base.pathname.endsWith("/")) base.pathname = base.pathname.slice(0, -1);
  base.pathname = `${base.pathname}${suffix}`;
  base.search = "";
  base.hash = "";
  return base.toString();
}

/** Pure effective identity; no credentials, transport, parser or model construction. */
export function configuredAgentIdentity(
  configuration: OrdinaryConfiguration,
): Pick<DshAgentRuntime, "readiness" | "effectiveIdentity"> {
  const roles = configuredAgentModels(configuration);
  return {
    readiness: (role) => {
      const entry = roles.find((v) => v.role === role);
      return {
        configured: !!entry,
        missing:
          entry &&
          ["proofreading", "browser"].includes(role) &&
          !entry.config.image
            ? ["image_input"]
            : [],
      };
    },
    effectiveIdentity: (role) => {
      const entry = roles.find((v) => v.role === role);
      if (!entry) throw new Error("agent-configuration");
      return {
        provider: entry.providerName,
        model: entry.modelName,
        reasoning: entry.config.reasoning,
        stream: entry.config.stream,
        context_window_tokens: 1000000,
        max_output_tokens: 1000000,
        transport: {
          api: entry.provider.api,
          endpoint: endpoint(entry.provider.base_url, entry.provider.api),
        },
      };
    },
  };
}
