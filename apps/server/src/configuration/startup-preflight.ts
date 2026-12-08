import {
  AccountConfigurationError,
  LayeredConfigurationOwner,
  synthesizeTwoLayerConfiguration,
} from "./account-layer.js";
import {
  AccountCredentialSectionError,
  bundlePreview,
  CredentialBoundaryError,
  loadCredentialBundle,
  type CredentialBundle,
} from "./credentials.js";
import {
  ConfigurationBoundaryError,
  type OrdinaryConfiguration,
} from "./index.js";
import {
  ConfigurationOwnerError,
  SYSTEM_SERVICES_SOURCE,
  type ConfigurationServicesSource,
  type TypeScriptConfigurationOwner,
} from "./owner.js";

export type ConfigurationStartupPreflightCode =
  | "account-configuration-invalid"
  | "configuration-invalid"
  | "configuration-credential-missing"
  | "configuration-credential-invalid";

/**
 * Safe, secret-free startup/pre-apply validation error.
 * Returned to callers when applying or booting a configuration would fail
 * (e.g. missing provider API key or remote MinerU bearer token).
 */
export class ConfigurationStartupPreflightError extends Error {
  constructor(
    readonly code: ConfigurationStartupPreflightCode,
    readonly reason: string,
  ) {
    super(`${code}: ${reason}`);
    this.name = "ConfigurationStartupPreflightError";
  }
}

function cleanOrigin(
  urlValue: string,
): { origin: string; local: boolean } | null {
  let parsed: URL;
  try {
    parsed = new URL(urlValue);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }
  return { origin: parsed.origin, local: parsed.protocol === "http:" };
}

function boundAgentRoles(
  configuration: OrdinaryConfiguration,
  includeBrowser: boolean,
): readonly {
  readonly role: string;
  readonly reference: string;
  readonly providerName: string;
  readonly baseUrl: string;
}[] {
  const roleRefs: readonly (readonly [string, string | null])[] = [
    ["analysis", configuration.analyze.model],
    [
      "proofreading",
      configuration.proofread.model ?? configuration.analyze.model,
    ],
    ["tagging", configuration.tags.model ?? configuration.analyze.model],
    [
      "tag-consolidation",
      configuration.tags.consolidation_model ??
        configuration.tags.model ??
        configuration.analyze.model,
    ],
    [
      "tag-backfill",
      configuration.tags.backfill_model ??
        configuration.tags.model ??
        configuration.analyze.model,
    ],
    ...(includeBrowser && configuration.browser.enabled
      ? ([["browser", configuration.browser.model]] as const)
      : []),
  ];
  const out: {
    readonly role: string;
    readonly reference: string;
    readonly providerName: string;
    readonly baseUrl: string;
  }[] = [];
  for (const [role, reference] of roleRefs) {
    if (reference === null) continue;
    const slash = reference.indexOf("/");
    if (slash <= 0) continue;
    const providerName = reference.slice(0, slash);
    const provider = configuration.providers[providerName];
    const model = configuration.models[reference];
    if (!provider || !model) continue;
    out.push({
      role,
      reference,
      providerName,
      baseUrl: provider.base_url,
    });
  }
  return out;
}

function assertProviderCredential(
  credentials: CredentialBundle,
  providerName: string,
  baseUrl: string,
  role: string,
  reference: string,
): void {
  const parsed = cleanOrigin(baseUrl);
  if (!parsed) {
    throw new ConfigurationStartupPreflightError(
      "configuration-invalid",
      `Model provider "${providerName}" has an invalid base_url.`,
    );
  }
  const present = bundlePreview(credentials).sections.some(
    (section) =>
      section.section === `providers.${providerName}` &&
      (parsed.local || section.origin === parsed.origin) &&
      section.fields.some(
        (field) => field.field === "api_key" && field.present,
      ),
  );
  if (parsed.local && present) {
    throw new ConfigurationStartupPreflightError(
      "configuration-credential-invalid",
      `Local HTTP model provider "${providerName}" must not store an API key credential.`,
    );
  }
  if (!parsed.local && !present) {
    throw new ConfigurationStartupPreflightError(
      "configuration-credential-missing",
      `Model provider "${providerName}" (used by ${role} model "${reference}") is missing its API key.`,
    );
  }
}

/**
 * Verify that the synthesized configuration and credentials satisfy every
 * runtime startup requirement (bound model provider keys and remote parsing
 * bearer tokens) without reading or exposing secret values.
 */
export function validateStartupConfigurationAndCredentials(input: {
  readonly configuration: OrdinaryConfiguration;
  readonly credentials: CredentialBundle;
  readonly services: ConfigurationServicesSource;
  readonly systemConfiguration?: OrdinaryConfiguration;
  readonly systemCredentials?: CredentialBundle;
}): void {
  const { configuration, credentials, services } = input;

  // 1. Validate credentials for all bound Agents models (mirrors buildAgentBindings).
  const checkedProviders = new Set<string>();
  for (const binding of boundAgentRoles(
    configuration,
    services.agents !== "account",
  )) {
    const key = `${binding.providerName}\0${binding.baseUrl}`;
    if (checkedProviders.has(key)) continue;
    checkedProviders.add(key);
    assertProviderCredential(
      credentials,
      binding.providerName,
      binding.baseUrl,
      binding.role,
      binding.reference,
    );
  }

  // When Agents uses the account layer, Browser model remains system-owned.
  if (
    services.agents === "account" &&
    input.systemConfiguration &&
    input.systemCredentials &&
    input.systemConfiguration.browser.enabled &&
    input.systemConfiguration.browser.model
  ) {
    const ref = input.systemConfiguration.browser.model;
    const slash = ref.indexOf("/");
    const providerName = slash > 0 ? ref.slice(0, slash) : "";
    const provider = input.systemConfiguration.providers[providerName];
    const model = input.systemConfiguration.models[ref];
    if (provider && model) {
      assertProviderCredential(
        input.systemCredentials,
        providerName,
        provider.base_url,
        "browser",
        ref,
      );
    }
  }

  // 2. Validate remote parsing completeness and bearer token.
  const parsing = configuration.parsing;
  if (parsing.connection_mode === "remote") {
    const enforceRemoteCreds =
      services.parsing === "account" || parsing.remote_upload_authorized;
    if (enforceRemoteCreds) {
      if (!parsing.base_url) {
        throw new ConfigurationStartupPreflightError(
          "configuration-invalid",
          "Remote parsing requires an HTTPS base_url.",
        );
      }
      const parsed = cleanOrigin(parsing.base_url);
      if (!parsed || parsed.local) {
        throw new ConfigurationStartupPreflightError(
          "configuration-invalid",
          "Remote parsing base_url must be a valid HTTPS URL.",
        );
      }
      if (!parsing.model_identity) {
        throw new ConfigurationStartupPreflightError(
          "configuration-invalid",
          "Remote parsing requires model_identity.",
        );
      }
      const hasToken = bundlePreview(credentials).sections.some(
        (section) =>
          section.section === "mineru" &&
          section.origin === parsed.origin &&
          section.fields.some(
            (field) => field.field === "bearer_token" && field.present,
          ),
      );
      if (!hasToken) {
        throw new ConfigurationStartupPreflightError(
          "configuration-credential-missing",
          `Remote parsing service (${parsed.origin}) is missing its bearer token.`,
        );
      }
    }
  }
}

/**
 * Full pre-apply startup check run before handoff/restart:
 * synthesizes two-layer config (for members), validates through the
 * configuration owner, and verifies all runtime-required credentials.
 */
export async function preflightConfigurationBeforeApply(
  owner: TypeScriptConfigurationOwner,
  signal?: AbortSignal,
): Promise<void> {
  try {
    if (owner instanceof LayeredConfigurationOwner) {
      const systemSnapshot = await owner.systemOwner.read(signal);
      const systemCredentials = await loadCredentialBundle(owner.systemHome);
      const synthesized = await synthesizeTwoLayerConfiguration({
        systemConfiguration: systemSnapshot.configuration,
        systemRevision: systemSnapshot.revision,
        systemCredentials,
        accountHome: owner.accountHome,
      });
      validateStartupConfigurationAndCredentials({
        configuration: synthesized.configuration,
        credentials: synthesized.credentials,
        services: synthesized.services,
        systemConfiguration: systemSnapshot.configuration,
        systemCredentials,
      });
      return;
    }

    const snapshot = await owner.read(signal);
    const credentials = await loadCredentialBundle(owner.home);
    validateStartupConfigurationAndCredentials({
      configuration: snapshot.configuration,
      credentials,
      services: SYSTEM_SERVICES_SOURCE,
    });
  } catch (error) {
    if (error instanceof ConfigurationStartupPreflightError) throw error;
    if (error instanceof AccountConfigurationError) {
      throw new ConfigurationStartupPreflightError(
        "account-configuration-invalid",
        error.reason,
      );
    }
    if (error instanceof AccountCredentialSectionError) {
      throw new ConfigurationStartupPreflightError(
        "account-configuration-invalid",
        error.message,
      );
    }
    if (error instanceof CredentialBoundaryError) {
      throw new ConfigurationStartupPreflightError(
        "configuration-credential-invalid",
        "Credentials file is invalid or unreadable.",
      );
    }
    if (error instanceof ConfigurationOwnerError) {
      throw new ConfigurationStartupPreflightError(
        "configuration-invalid",
        error.reason ?? "Configuration validation failed.",
      );
    }
    if (error instanceof ConfigurationBoundaryError) {
      throw new ConfigurationStartupPreflightError(
        "configuration-invalid",
        "Configuration file is invalid.",
      );
    }
    throw new ConfigurationStartupPreflightError(
      "configuration-invalid",
      "Configuration failed pre-apply validation.",
    );
  }
}
