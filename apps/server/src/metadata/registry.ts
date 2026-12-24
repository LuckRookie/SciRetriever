import type {
  OrdinaryConfiguration,
  SourceMode,
} from "../configuration/index.js";
import type { MetadataCapability } from "../providers/contracts.js";
import {
  LITERATURE_PROVIDERS,
  METADATA_AUTO_PROVIDERS,
  METADATA_PROVIDER_NAMES,
} from "../providers/registry.js";
import type {
  MetadataLookupPort,
  AbstractPort,
  ReferenceQueryPort,
  TopicSearchPort,
} from "./ports.js";
import { MetadataService } from "./service.js";
export type { MetadataCapability } from "../providers/contracts.js";
export { METADATA_AUTO_PROVIDERS } from "../providers/registry.js";

export const METADATA_PROVIDER_ORDER = METADATA_PROVIDER_NAMES;
export interface MetadataProviderStatus {
  readonly provider_name: string;
  readonly capabilities: readonly MetadataCapability[];
  readonly production_available: boolean;
  readonly ready: boolean;
  readonly failure_code: string | null;
  /**
   * The configured provider origin an explicit read-only probe would reach.
   * Null when the registry was assembled from injected ports only, so a probe
   * never guesses an endpoint.
   */
  readonly endpoint: string | null;
}
export interface MetadataRegistry {
  readonly service: MetadataService;
  readonly statuses: readonly MetadataProviderStatus[];
  readonly topic_selection: readonly string[];
  readonly reference_selection: readonly string[];
  readonly lookup_selection: readonly string[];
}

/** Resolve source order locally; readiness and network state never rewrite it. */
export function resolveMetadataSelection(
  selection: {
    readonly mode: SourceMode;
    readonly providers: readonly string[];
  },
  capability: MetadataCapability,
  capabilities: Readonly<
    Record<string, readonly MetadataCapability[]>
  > = CAPABILITIES,
): readonly string[] {
  const values =
    selection.mode === "auto" ? METADATA_AUTO_PROVIDERS : selection.providers;
  const eligible = new Set<string>(
    METADATA_PROVIDER_ORDER.filter((provider) =>
      capabilities[provider]?.includes(capability),
    ),
  );
  return Object.freeze(values.filter((provider) => eligible.has(provider)));
}

export function configuredMetadataSelections(
  configuration: Pick<OrdinaryConfiguration, "sources">,
  capabilities: Readonly<
    Record<string, readonly MetadataCapability[]>
  > = CAPABILITIES,
  credentialedProviders: readonly string[] = [],
): {
  readonly topic: readonly string[];
  readonly reference: readonly string[];
  readonly lookup: readonly string[];
} {
  const configured = new Set(credentialedProviders);
  const auto = [
    ...METADATA_AUTO_PROVIDERS,
    ...["elsevier", "springer", "web-of-science"].filter((source) => {
      if (!configured.has(source)) return false;
      if (source !== "web-of-science") return true;
      const web = configuration.sources.metadata.web_of_science;
      return (
        !!web &&
        ["starter", "expanded"].includes(String(web.product)) &&
        typeof web.database === "string" &&
        !!web.database.trim()
      );
    }),
  ];
  const selection =
    configuration.sources.metadata.mode === "auto"
      ? { mode: "custom" as const, providers: auto }
      : configuration.sources.metadata;
  const topic = resolveMetadataSelection(
    selection,
    "topic-search",
    capabilities,
  );
  const selectedReferences = resolveMetadataSelection(
    selection,
    "reference-query",
    capabilities,
  );
  // Keep the established reference priority within the selected Auto sources.
  const credentialed = new Set(credentialedProviders);
  const reference =
    configuration.sources.metadata.mode === "auto"
      ? Object.freeze([
          ...selectedReferences.filter((name) => credentialed.has(name)),
          ...selectedReferences.filter((name) => !credentialed.has(name)),
        ])
      : selectedReferences;
  return Object.freeze({
    topic,
    reference,
    lookup: resolveMetadataSelection(selection, "lookup", capabilities),
  });
}

const CAPABILITIES: Readonly<Record<string, readonly MetadataCapability[]>> =
  Object.fromEntries(
    Object.entries(LITERATURE_PROVIDERS)
      .filter(([, value]) => value.metadata.length)
      .map(([name, value]) => [name, value.metadata]),
  );

/**
 * Assemble only explicitly supplied adapters. Missing adapters remain visible
 * as unavailable status; registry construction never guesses a provider or
 * performs a probe/network request.
 */
export function buildMetadataRegistry(
  options: {
    readonly topic_search_ports?: readonly TopicSearchPort[];
    readonly lookup_ports?: readonly MetadataLookupPort[];
    readonly reference_query_ports?: readonly ReferenceQueryPort[];
    readonly abstract_ports?: readonly AbstractPort[];
    readonly readiness?: Readonly<Record<string, string | null>>;
    readonly endpoints?: Readonly<Record<string, string | null>>;
    readonly capabilities?: Readonly<
      Record<string, readonly MetadataCapability[]>
    >;
  } = {},
): MetadataRegistry {
  const topicNames = new Set(
    (options.topic_search_ports ?? []).map((item) => item.provider_name),
  );
  const lookupNames = new Set(
    (options.lookup_ports ?? []).map((item) => item.provider_name),
  );
  const referenceNames = new Set(
    (options.reference_query_ports ?? []).map((item) => item.provider_name),
  );
  const capabilities = options.capabilities ?? CAPABILITIES;
  const statuses = METADATA_PROVIDER_ORDER.map((provider_name) => {
    const providerCapabilities = capabilities[provider_name] ?? [];
    const available = providerCapabilities.every((capability) =>
      capability === "topic-search"
        ? topicNames.has(provider_name)
        : capability === "lookup"
          ? lookupNames.has(provider_name)
          : referenceNames.has(provider_name),
    );
    const readinessFailure = options.readiness?.[provider_name] ?? null;
    return Object.freeze({
      provider_name,
      capabilities: Object.freeze([...providerCapabilities]),
      production_available: available,
      ready: available && readinessFailure === null,
      failure_code: !available
        ? "missing-production-adapter"
        : readinessFailure,
      endpoint: options.endpoints?.[provider_name] ?? null,
    });
  });
  const selection = Object.freeze({
    topic: Object.freeze(
      METADATA_AUTO_PROVIDERS.filter((provider) => topicNames.has(provider)),
    ),
    reference: Object.freeze(
      METADATA_PROVIDER_ORDER.filter((provider) =>
        referenceNames.has(provider),
      ),
    ),
  });
  return Object.freeze({
    service: new MetadataService(options),
    statuses: Object.freeze(statuses),
    topic_selection: selection.topic,
    reference_selection: selection.reference,
    lookup_selection: Object.freeze(
      METADATA_AUTO_PROVIDERS.filter((provider) => lookupNames.has(provider)),
    ),
  });
}

export const METADATA_CAPABILITIES = CAPABILITIES;
