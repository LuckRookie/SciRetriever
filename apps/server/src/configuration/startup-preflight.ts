import {
  AccountConfigurationError,
  isInternalSharedProvider,
  LayeredConfigurationOwner,
  synthesizeTwoLayerConfiguration,
  type InternalSharedModelInfo,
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
  effectiveDefaultModel,
  type OrdinaryConfiguration,
} from "./index.js";
import {
  ConfigurationOwnerError,
  SYSTEM_SERVICES_SOURCE,
  type ConfigurationServicesSource,
  type ParsingAssignmentState,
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
  const roleRefs: readonly (readonly [string, string | null])[] = [
    ["分析", pick(configuration.analyze.model, false)],
    ["校订矫正", pick(configuration.proofread.model, true)],
    ["文献标签", pick(configuration.tags.model, false)],
    ["词表整理", pick(configuration.tags.consolidation_model, false)],
    ["标签回溯", pick(configuration.tags.backfill_model, false)],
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
  sharedInfo?: InternalSharedModelInfo,
): void {
  const displayProvider = sharedInfo
    ? `管理员提供的服务 ${sharedInfo.sysProvider}`
    : `模型服务 ${providerName}`;
  const displayRef = sharedInfo ? sharedInfo.displayRef : reference;
  const parsed = cleanOrigin(baseUrl);
  if (!parsed) {
    throw new ConfigurationStartupPreflightError(
      "configuration-invalid",
      `${displayProvider} 的地址无效。`,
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
      `本机${displayProvider}不应保存密钥。`,
    );
  }
  if (!parsed.local && !present) {
    throw new ConfigurationStartupPreflightError(
      "configuration-credential-missing",
      `${displayProvider}没有填密钥（${role}模型 ${displayRef} 用到它）。`,
    );
  }
}

/**
 * Verify that the synthesized configuration and credentials satisfy every
 * runtime startup requirement (bound model provider keys and remote parsing
 * bearer tokens) without reading or exposing secret values (spec §10.4).
 */
export function validateStartupConfigurationAndCredentials(input: {
  readonly configuration: OrdinaryConfiguration;
  readonly credentials: CredentialBundle;
  readonly services: ConfigurationServicesSource;
  readonly parsing?: ParsingAssignmentState;
  readonly internalToSharedModels?: ReadonlyMap<
    string,
    InternalSharedModelInfo
  >;
  readonly isIsolatedLibrary?: boolean;
  readonly systemConfiguration?: OrdinaryConfiguration;
  readonly systemCredentials?: CredentialBundle;
}): void {
  const { configuration, credentials, services } = input;
  const isMember = input.isIsolatedLibrary === true;

  // 1. Validate credentials for all bound Agents models (mirrors buildAgentBindings).
  const checkedProviders = new Set<string>();
  for (const binding of boundAgentRoles(configuration, !isMember)) {
    const key = `${binding.providerName}\0${binding.baseUrl}`;
    if (checkedProviders.has(key)) continue;
    checkedProviders.add(key);
    const sharedInfo =
      input.internalToSharedModels?.get(binding.reference) ??
      (isInternalSharedProvider(binding.providerName)
        ? {
            internalRef: binding.reference,
            internalProvider: binding.providerName,
            systemRef: binding.reference,
            displayRef: `shared:${binding.reference}`,
            sysProvider: binding.providerName,
            model: binding.reference.slice(binding.reference.indexOf("/") + 1),
          }
        : undefined);
    assertProviderCredential(
      credentials,
      binding.providerName,
      binding.baseUrl,
      binding.role,
      binding.reference,
      sharedInfo,
    );
  }

  // Browser model is always system-owned for isolated member libraries.
  if (
    isMember &&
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
  // When a member's parsing is unavailable (`source === null`, e.g. `not-shared`),
  // parsing stays unavailable without blocking startup.
  const parsingSource = input.parsing?.source;
  if (isMember && parsingSource === null) return;

  const parsing = configuration.parsing;
  if (parsing.connection_mode === "remote") {
    const enforceRemoteCreds =
      parsingSource === "own" ||
      services.parsing === "account" ||
      parsing.remote_upload_authorized;
    if (enforceRemoteCreds) {
      if (!parsing.base_url) {
        throw new ConfigurationStartupPreflightError(
          "configuration-invalid",
          "远程解析服务的地址须是 https。",
        );
      }
      const parsed = cleanOrigin(parsing.base_url);
      if (!parsed || parsed.local) {
        throw new ConfigurationStartupPreflightError(
          "configuration-invalid",
          "远程解析服务的地址不是有效的 https 地址。",
        );
      }
      if (!parsing.model_identity) {
        throw new ConfigurationStartupPreflightError(
          "configuration-invalid",
          "远程解析服务要填模型标识。",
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
          parsingSource === "shared"
            ? "管理员提供的远程解析服务没有填访问令牌。"
            : `解析服务（${parsed.origin}）没有填访问令牌。`,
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
        parsing: synthesized.parsing,
        internalToSharedModels: synthesized.internalToSharedModels,
        isIsolatedLibrary: true,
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
      isIsolatedLibrary: false,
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
        error.reason,
      );
    }
    if (error instanceof CredentialBoundaryError) {
      throw new ConfigurationStartupPreflightError(
        "configuration-credential-invalid",
        "缺少运行所需的密钥，或密钥文件有误。",
      );
    }
    if (error instanceof ConfigurationOwnerError) {
      throw new ConfigurationStartupPreflightError(
        "configuration-invalid",
        error.reason ?? "配置未通过校验。",
      );
    }
    if (error instanceof ConfigurationBoundaryError) {
      throw new ConfigurationStartupPreflightError(
        "configuration-invalid",
        "配置文件有误。",
      );
    }
    throw new ConfigurationStartupPreflightError(
      "configuration-invalid",
      "启动前校验未通过，请检查配置与密钥。",
    );
  }
}
