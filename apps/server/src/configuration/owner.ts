import { connectProxyTunnel } from "../network/proxy-tunnel.js";
import { resolveDestination } from "../network/policy.js";
import { outboundEgress, selectedEgress } from "./egress.js";
import { isProxyUnavailable } from "../network/egress.js";
import {
  NetworkConfigurationError,
  parseOutboundNetworkConfiguration,
} from "@sciretriever/contracts";
import { hasProxyCredential, readProxyCredential } from "./credentials.js";
import { validateNetworkServiceDns } from "./network.js";
import { RestartAdmission } from "../application/restart-admission.js";
import { sourceFileIdentity, sourceStateChanged } from "./source-state.js";
import { acquisitionRouteState } from "./acquisition-selection.js";
import {
  type AcquisitionRouteState,
  type AcquisitionRoute,
} from "@sciretriever/contracts";
import {
  RAW_PARSE_PROFILES,
  parseConfigurationReadiness,
  type ConfigurationReadiness,
} from "@sciretriever/contracts";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  assemblePublicAcquisitionRegistry,
  type PublicAcquisitionAssemblyOptions,
} from "../acquisition/assembly.js";
import type { PublicAcquisitionRegistry } from "../acquisition/sources/public.js";
import {
  ANTHROPIC_API_VERSION_HEADER,
  credentialHeader,
  type AgentWireProtocol,
} from "../agents/common.js";
import {
  createProbeAgentRuntime,
  executeProbeImage,
  executeProbeText,
  ProbeModelError,
  resolveProbeModelTarget,
  type ProbeModelTarget,
} from "../agents/probe.js";
import {
  AgentFailure,
  type AgentCapability,
  type AgentRole,
  type AgentTransport,
} from "../agents/protocol.js";
import { resolveVerifiedCloakRuntime } from "../browser/production-host.js";
import {
  BrowserSiteProbeError,
  createProductionBrowserSiteProbe,
  PRODUCTION_BROWSER_SITE_ACCESS_KEYS,
} from "../browser/site-probe.js";
import {
  assembleMetadataRegistry,
  type MetadataAssemblyOptions,
} from "../metadata/assembly.js";
import type { MetadataRegistry } from "../metadata/registry.js";
import { NetworkBudgetCoordinator } from "../network/budget.js";
import type { ConnectionDependencies } from "../network/connection.js";
import { NetworkHttpError } from "../network/http.js";
import { NetworkPolicyError, type Resolver } from "../network/policy.js";
import {
  ProbeRequestError,
  readOnlyProbeRequest,
  systemResolver,
} from "../network/probe.js";
import {
  createMinerUHealthProbe,
  MinerUHealthError,
  type MinerUHealthProbe,
} from "../parsing/backends/mineru/health.js";
import { ParsingFailure } from "../parsing/ports.js";
import { LITERATURE_PROVIDERS } from "../providers/registry.js";
import { acquireFileLock } from "../storage/locking.js";
import {
  bundlePreview,
  CredentialBoundaryError,
  editCredentialBundle,
  issueCredentialGrant,
  issueProviderCredentialGrant,
  loadCredentialBundle,
  publishCredentialText,
  readCredential,
  readProviderCredential,
  type CredentialBundle,
  type CredentialEdit,
  type CredentialReadRequest,
} from "./credentials.js";
import {
  ConfigurationBoundaryError,
  configurationDiagnostics,
  DEFAULT_ACCOUNTS_BROWSER_SESSIONS,
  DEFAULT_ACCOUNTS_MODEL_CONCURRENCY,
  DEFAULT_ACCOUNTS_PARSING_CONCURRENCY,
  effectiveDefaultModel,
  parseToml,
  readConfigurationBytes,
  parseConfiguration,
  publishConfiguration,
  type AccountsConfig,
  type DefaultsConfig,
  type ModelConfig,
  type OrdinaryConfiguration,
} from "./index.js";
import {
  recordServiceProbeResult,
  type ServiceProbeRecord,
} from "./service-probe-state.js";

export class ConfigurationOwnerError extends Error {
  constructor(
    readonly code:
      | "configuration-invalid"
      | "configuration-conflict"
      | "configuration-cancelled",
    readonly reason?: string,
  ) {
    super(reason ?? "configuration owner operation failed");
    this.name = "ConfigurationOwnerError";
  }
}

export class ConfigurationAdminOnlyError extends Error {
  readonly code = "admin-only" as const;
  constructor(message = "administrator role required for this configuration") {
    super(message);
    this.name = "ConfigurationAdminOnlyError";
  }
}

export type ServiceConfigSource = "account" | "system";

export interface ConfigurationServicesSource {
  readonly parsing: ServiceConfigSource;
  readonly agents: ServiceConfigSource;
}

export const SYSTEM_SERVICES_SOURCE: ConfigurationServicesSource =
  Object.freeze({
    parsing: "system",
    agents: "system",
  });

export type ModelWork =
  | "analyze"
  | "proofread"
  | "tags"
  | "tag_consolidation"
  | "tag_backfill";

export type AssignmentWork = "default" | ModelWork;

export type ModelAssignmentVia =
  | "own-work"
  | "own-default"
  | "admin-work"
  | "admin-default"
  | "none";

export const MODEL_WORKS: readonly ModelWork[] = Object.freeze([
  "analyze",
  "proofread",
  "tags",
  "tag_consolidation",
  "tag_backfill",
]);

export interface ModelAssignmentEntry {
  readonly work: AssignmentWork;
  /** Public reference ("shared:<p>/<m>" for shared models, "<own>/<m>" for own models, or null). */
  readonly model: string | null;
  readonly source: "shared" | "own" | null;
  readonly via: ModelAssignmentVia;
  readonly problem: "selection-unavailable" | null;
  /** The account's saved selection (even if currently unavailable), or null when not explicitly chosen. */
  readonly selected?: string | null;
}

export interface AdminDefaultModelState {
  readonly model: string | null;
  readonly problem: "not-shared" | null;
}

export interface ParsingAssignmentState {
  readonly source: "shared" | "own" | null;
  readonly desired_source?: "shared" | "own";
  readonly problem: "not-shared" | null;
  readonly shared_available?: boolean;
  readonly shared_connection_mode?: "loopback" | "remote" | null;
  readonly shared_last_test?: ServiceProbeRecord | null;
}

export type AvailableModelEntry =
  | {
      readonly reference: string;
      readonly source: "shared";
      readonly provider: string;
      readonly model: string;
      readonly image: boolean;
      readonly stream: boolean;
      readonly reasoning: ModelConfig["reasoning"];
      readonly last_test: ServiceProbeRecord | null;
      readonly shared?: boolean;
    }
  | {
      readonly reference: string;
      readonly source: "own";
      readonly provider: string;
      readonly model: string;
      readonly api: string;
      readonly base_url: string;
      readonly credential_present: boolean;
      readonly image: boolean;
      readonly stream: boolean;
      readonly reasoning: ModelConfig["reasoning"];
      readonly last_test: ServiceProbeRecord | null;
      readonly shared?: boolean;
    };

export type ConfigurationSection =
  | "network"
  | "paths"
  | "sources"
  | "providers"
  | "models"
  | "defaults"
  | "proofread"
  | "tags"
  | "analyze"
  | "browser"
  | "parsing"
  | "accounts";

export interface TypeScriptConfigurationSnapshot {
  readonly revision: string;
  readonly configuration: OrdinaryConfiguration;
  readonly services?: ConfigurationServicesSource;
  readonly assignments?: readonly ModelAssignmentEntry[];
  readonly admin_default?: AdminDefaultModelState;
  readonly parsing?: ParsingAssignmentState;
  readonly available_models?: readonly AvailableModelEntry[];
}

export interface TypeScriptConfigurationDiff
  extends TypeScriptConfigurationSnapshot {
  readonly changed_fields: readonly string[];
}

export type TypeScriptCredentialEdit = CredentialEdit;

export const CONFIGURATION_SECTIONS: readonly ConfigurationSection[] = [
  "network",
  "paths",
  "sources",
  "providers",
  "models",
  "defaults",
  "tags",
  "proofread",
  "analyze",
  "browser",
  "parsing",
  "accounts",
] as const;

const MAX_BYTES = 1_048_576;
const SECTIONS = new Set<ConfigurationSection>(CONFIGURATION_SECTIONS);

export function isConfigurationSection(
  value: unknown,
): value is ConfigurationSection {
  return (
    typeof value === "string" && SECTIONS.has(value as ConfigurationSection)
  );
}

function invalid(): never {
  throw new ConfigurationOwnerError("configuration-invalid");
}

function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw new ConfigurationOwnerError("configuration-cancelled");
}

function revision(value: unknown): string {
  if (
    typeof value !== "string" ||
    (value !== "missing" && !/^[0-9a-f]{64}$/u.test(value))
  )
    invalid();
  return value;
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function scalar(value: unknown): string {
  if (typeof value === "string") return quote(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  invalid();
}

function inline(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(inline).join(", ")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, item]) => item !== null && item !== undefined,
    );
    return `{ ${entries
      .map(([key, item]) => `${quote(key)} = ${inline(item)}`)
      .join(", ")} }`;
  }
  return scalar(value);
}

function sourceTomlKey(parent: readonly string[], key: string): string {
  if (
    parent[0] === "sources" &&
    parent[1] === "metadata" &&
    parent.length === 2 &&
    key === "web_of_science"
  )
    return "web-of-science";
  if (
    parent[0] === "sources" &&
    parent[1] === "acquisition" &&
    parent.length === 2 &&
    key === "sci_hub"
  )
    return "sci-hub";
  return key;
}

function writeTable(
  lines: string[],
  path: readonly string[],
  value: Record<string, unknown>,
): void {
  const entries = Object.entries(value).filter(
    ([, item]) => item !== null && item !== undefined,
  );
  if (!entries.length) return;
  lines.push(
    `[${path
      .map((key, index) => quote(sourceTomlKey(path.slice(0, index), key)))
      .join(".")}]`,
  );
  for (const [key, item] of entries) {
    if (item !== null && typeof item === "object" && !Array.isArray(item))
      continue;
    lines.push(`${quote(sourceTomlKey(path, key))} = ${inline(item)}`);
  }
  lines.push("");
  for (const [key, item] of entries) {
    if (item !== null && typeof item === "object" && !Array.isArray(item))
      writeTable(lines, [...path, key], item as Record<string, unknown>);
  }
}

function accountsSectionForRender(
  accounts: AccountsConfig | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!accounts) return out;
  if (accounts.data_root !== null && accounts.data_root !== undefined)
    out.data_root = accounts.data_root;
  if (
    accounts.default_agents_quota !== null &&
    accounts.default_agents_quota !== undefined
  )
    out.default_agents_quota = accounts.default_agents_quota;
  if (
    accounts.default_parsing_quota !== null &&
    accounts.default_parsing_quota !== undefined
  )
    out.default_parsing_quota = accounts.default_parsing_quota;
  if (
    accounts.model_concurrency !== undefined &&
    accounts.model_concurrency !== DEFAULT_ACCOUNTS_MODEL_CONCURRENCY
  )
    out.model_concurrency = accounts.model_concurrency;
  if (
    accounts.parsing_concurrency !== undefined &&
    accounts.parsing_concurrency !== DEFAULT_ACCOUNTS_PARSING_CONCURRENCY
  )
    out.parsing_concurrency = accounts.parsing_concurrency;
  if (
    accounts.browser_sessions !== undefined &&
    accounts.browser_sessions !== DEFAULT_ACCOUNTS_BROWSER_SESSIONS
  )
    out.browser_sessions = accounts.browser_sessions;
  if (accounts.model_weights && Object.keys(accounts.model_weights).length > 0)
    out.model_weights = accounts.model_weights;
  return out;
}

function parsingSectionForRender(
  parsing: OrdinaryConfiguration["parsing"],
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    archive_profile: parsing.archive_profile,
    base_url: parsing.base_url,
    connection_mode: parsing.connection_mode,
    model_identity: parsing.model_identity,
    remote_upload_authorized: parsing.remote_upload_authorized,
  };
  if (parsing.shared) out.shared = true;
  return out;
}

function defaultsSectionForRender(
  defaults: DefaultsConfig | undefined,
): Record<string, unknown> {
  if (!defaults || defaults.model === null || defaults.model === undefined) {
    return {};
  }
  return { model: defaults.model };
}

function modelSectionForRender(model: ModelConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {
    reasoning: model.reasoning,
    image: model.image,
    stream: model.stream,
  };
  if (model.shared) out.shared = true;
  return out;
}

function renderConfiguration(configuration: OrdinaryConfiguration): string {
  const lines: string[] = [];
  const root = configuration as unknown as Record<string, unknown>;
  for (const section of [
    "network",
    "paths",
    "sources",
    "parsing",
    "defaults",
    "tags",
    "proofread",
    "translation",
    "analyze",
    "browser",
    "execution",
    "library",
    "accounts",
  ] as const)
    writeTable(
      lines,
      [section],
      (section === "network"
        ? (root[section] ?? parseOutboundNetworkConfiguration())
        : section === "accounts"
          ? accountsSectionForRender(configuration.accounts)
          : section === "parsing"
            ? parsingSectionForRender(configuration.parsing)
            : section === "defaults"
              ? defaultsSectionForRender(configuration.defaults)
              : root[section]) as Record<string, unknown>,
    );
  for (const [provider, value] of Object.entries(configuration.providers))
    writeTable(
      lines,
      ["providers", provider],
      value as unknown as Record<string, unknown>,
    );
  for (const [model, value] of Object.entries(configuration.models))
    writeTable(lines, ["models", model], modelSectionForRender(value));
  return `${lines.join("\n").trimEnd()}\n`;
}

/** Serialize a validated ordinary configuration for the configuration owner. */
export function renderConfigurationText(
  configuration: OrdinaryConfiguration,
): string {
  return renderConfiguration(configuration);
}

function renderSections(
  configuration: OrdinaryConfiguration,
  sections: readonly ConfigurationSection[],
): string {
  const lines: string[] = [];
  const root = configuration as unknown as Record<string, unknown>;
  for (const section of sections) {
    if (section === "providers" || section === "models") continue;
    writeTable(
      lines,
      [section],
      (section === "network"
        ? (root[section] ?? parseOutboundNetworkConfiguration())
        : section === "accounts"
          ? accountsSectionForRender(configuration.accounts)
          : section === "parsing"
            ? parsingSectionForRender(configuration.parsing)
            : section === "defaults"
              ? defaultsSectionForRender(configuration.defaults)
              : root[section]) as Record<string, unknown>,
    );
  }
  if (sections.includes("providers"))
    for (const [provider, value] of Object.entries(configuration.providers))
      writeTable(
        lines,
        ["providers", provider],
        value as unknown as Record<string, unknown>,
      );
  if (sections.includes("models"))
    for (const [model, value] of Object.entries(configuration.models))
      writeTable(lines, ["models", model], modelSectionForRender(value));
  return `${lines.join("\n").trimEnd()}\n`;
}

/** Replace only owned TOML table blocks and retain comments/unknown sections. */
function mergeConfigurationText(
  current: string,
  candidate: OrdinaryConfiguration,
  sections: readonly ConfigurationSection[],
): string {
  const owned = new Set(sections);
  const lines = current.split(/(?<=\n)/u);
  const kept: string[] = [];
  let removing = false;
  for (const line of lines) {
    const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?(?:\n)?$/u.exec(line);
    if (header) {
      const path = header[1]!.split(".")[0]!.replace(/^['"]|['"]$/gu, "");
      removing = owned.has(path as ConfigurationSection);
    }
    if (!removing || /^\s*#/u.test(line)) kept.push(line);
  }
  const prefix = kept.join("").replace(/\s*$/u, "");
  const update = renderSections(candidate, sections);
  return `${prefix}${prefix ? "\n\n" : ""}${update}`;
}

function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return (
      a.length === b.length && a.every((item, index) => same(item, b[index]))
    );
  if (
    a !== null &&
    b !== null &&
    typeof a === "object" &&
    typeof b === "object" &&
    !Array.isArray(a) &&
    !Array.isArray(b)
  ) {
    const left = Object.entries(a as Record<string, unknown>);
    const right = Object.entries(b as Record<string, unknown>);
    return (
      left.length === right.length &&
      left.every(
        ([key, value]) =>
          Object.prototype.hasOwnProperty.call(b, key) &&
          same(value, (b as Record<string, unknown>)[key]),
      )
    );
  }
  return false;
}

function changed(
  before: unknown,
  after: unknown,
  prefix: string,
  output: string[],
): void {
  if (same(before, after)) return;
  if (
    before !== null &&
    after !== null &&
    typeof before === "object" &&
    typeof after === "object" &&
    !Array.isArray(before) &&
    !Array.isArray(after)
  ) {
    const keys = new Set([
      ...Object.keys(before as Record<string, unknown>),
      ...Object.keys(after as Record<string, unknown>),
    ]);
    for (const key of [...keys].sort())
      changed(
        (before as Record<string, unknown>)[key],
        (after as Record<string, unknown>)[key],
        `${prefix}.${key}`,
        output,
      );
    return;
  }
  output.push(prefix);
}

async function ensureHome(home: string): Promise<void> {
  if (!home.startsWith("/")) invalid();
  await mkdir(join(resolve(home), ".sciretriever"), {
    recursive: true,
    mode: 0o700,
  });
}

async function readBytes(home: string): Promise<Uint8Array | null> {
  try {
    return await readConfigurationBytes(home);
  } catch {
    invalid();
  }
}

async function snapshot(
  home: string,
): Promise<TypeScriptConfigurationSnapshot> {
  await ensureHome(home);
  const bytes = await readBytes(home);
  if (bytes === null)
    return {
      revision: "missing",
      configuration: parseConfiguration(""),
    };
  const configuration = parseConfiguration(bytes);
  return {
    revision: digest(bytes),
    configuration,
  };
}

function checkSections(sections: readonly ConfigurationSection[]): void {
  if (
    sections.length === 0 ||
    new Set(sections).size !== sections.length ||
    sections.some((section) => !SECTIONS.has(section))
  )
    invalid();
}

function sectionValue(
  configuration: OrdinaryConfiguration,
  section: ConfigurationSection,
): unknown {
  return configuration[section];
}

function readiness(
  configuration: OrdinaryConfiguration,
  preview: ReturnType<typeof bundlePreview>,
): ConfigurationReadiness {
  const items: ConfigurationReadiness["items"][number][] = [];
  const add = (
    owner: ConfigurationReadiness["items"][number]["owner"],
    target: string,
    ready: boolean,
    code: string,
    next_action: ConfigurationReadiness["items"][number]["next_action"],
    state: ConfigurationReadiness["items"][number]["state"] = ready
      ? "ready"
      : "blocked",
  ) => {
    items.push({
      owner,
      target,
      state,
      code: ready ? "local-ready" : code,
      next_action: ready ? "none" : next_action,
    });
  };
  add(
    "storage",
    "catalog",
    true,
    "storage-configuration-incomplete",
    "configure",
  );
  let parserCredential = false;
  try {
    parserCredential = preview.sections.some(
      (section) =>
        section.section === "mineru" &&
        section.origin === serviceOrigin(configuration.parsing.base_url),
    );
  } catch {
    parserCredential = false;
  }
  const parserConfigured =
    configuration.parsing.base_url !== null &&
    configuration.parsing.model_identity !== null;
  add(
    "parsing",
    "mineru",
    parserConfigured &&
      (configuration.parsing.connection_mode !== "remote" || parserCredential),
    "parser-configuration-incomplete",
    parserConfigured ? "set-credential" : "configure",
  );
  for (const profile of RAW_PARSE_PROFILES) {
    add(
      "parsing",
      `mineru:${profile}`,
      parserConfigured &&
        (configuration.parsing.connection_mode !== "remote" ||
          parserCredential),
      "parser-configuration-incomplete",
      parserConfigured ? "set-credential" : "configure",
    );
  }
  const effectiveAnalyzeModel =
    configuration.analyze.model ?? effectiveDefaultModel(configuration);
  add(
    "analyze",
    "content",
    effectiveAnalyzeModel !== null,
    "analysis-configuration-incomplete",
    "configure",
  );
  add(
    "analyze",
    "reference",
    effectiveAnalyzeModel !== null,
    "analysis-configuration-incomplete",
    "configure",
  );
  if (configuration.browser.enabled)
    add(
      "browser",
      "model",
      configuration.browser.model !== null,
      "browser-model-unavailable",
      "select-model",
    );
  for (const provider of Object.keys(configuration.providers).sort()) {
    let present = false;
    try {
      const expectedOrigin = serviceOrigin(
        configuration.providers[provider]?.base_url ?? null,
      );
      present = preview.sections.some(
        (section) =>
          section.section === `providers.${provider}` &&
          section.origin === expectedOrigin,
      );
    } catch {
      present = false;
    }
    add(
      "model-provider",
      provider,
      present,
      "model-credential-unavailable",
      "set-credential",
    );
  }
  return parseConfigurationReadiness({
    version: 1,
    network_performed: false,
    browser_launched: false,
    items,
    diagnostics: configurationDiagnostics(configuration),
    credentials: {
      sources: Object.keys(LITERATURE_PROVIDERS)
        .filter((name) => LITERATURE_PROVIDERS[name]!.credentialFields.length)
        .map((provider) => ({
          target: provider,
          present: preview.sections.some(
            (section) => section.section === provider,
          ),
        })),
      models: Object.keys(configuration.providers)
        .sort()
        .map((provider) => ({
          target: provider,
          present: preview.sections.some(
            (section) =>
              section.section === `providers.${provider}` &&
              section.origin ===
                (() => {
                  try {
                    return serviceOrigin(
                      configuration.providers[provider]?.base_url ?? null,
                    );
                  } catch {
                    return "";
                  }
                })(),
          ),
        })),
      mineru: preview.sections.some(
        (section) =>
          section.section === "mineru" &&
          (() => {
            try {
              return (
                section.origin === serviceOrigin(configuration.parsing.base_url)
              );
            } catch {
              return false;
            }
          })(),
      ),
    },
  });
}

function serviceOrigin(baseUrl: string | null): string {
  if (baseUrl === null) invalid();
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    invalid();
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  )
    invalid();
  return `${parsed.origin}`;
}

function validateCredentialEdit(
  edit: unknown,
): asserts edit is TypeScriptCredentialEdit {
  if (!edit || typeof edit !== "object" || Array.isArray(edit)) invalid();
  const value = edit as Record<string, unknown>;
  if (
    !["model", "source", "mineru", "proxy"].includes(
      value.namespace as string,
    ) ||
    typeof value.target !== "string" ||
    !value.target.trim() ||
    !["keep", "remove", "set"].includes(value.kind as string)
  )
    invalid();
  const namespace = value.namespace as string;
  const kind = value.kind as string;
  const expected =
    kind === "set"
      ? namespace === "source"
        ? ["fields", "kind", "namespace", "target"]
        : ["kind", "namespace", "target", "value"]
      : ["kind", "namespace", "target"];
  if (Object.keys(value).sort().join() !== [...expected].sort().join())
    invalid();
  if (kind === "set") {
    if (namespace === "source") {
      if (
        !value.fields ||
        typeof value.fields !== "object" ||
        Array.isArray(value.fields) ||
        Object.entries(value.fields as Record<string, unknown>).some(
          ([field, item]) =>
            typeof field !== "string" || typeof item !== "string",
        )
      )
        invalid();
    } else if (typeof value.value !== "string") invalid();
  }
}

/**
 * TypeScript configuration owner. It owns ordinary configuration reads,
 * validation, section diffs, atomic publication and local readiness. Credential
 * mutation stays in this owner so configuration and credential publication
 * share one revision check and one filesystem lock.
 */
export class TypeScriptConfigurationOwner {
  readonly isAccountLayered: boolean = false;

  constructor(
    readonly home = homedir(),
    readonly networkResolver?: import("../network/policy.js").Resolver,
  ) {
    if (!home.startsWith("/")) invalid();
  }

  async admit<T>(work: () => Promise<T>): Promise<T> {
    await mkdir(join(this.home, ".sciretriever"), {
      recursive: true,
      mode: 0o700,
    });
    return new RestartAdmission(this.home).newWork(work);
  }
  async read(signal?: AbortSignal): Promise<TypeScriptConfigurationSnapshot> {
    cancelled(signal);
    return snapshot(this.home);
  }

  /** Persist missing storage paths for Web startup so every entry uses the same library. */
  async ensureStoragePaths(
    signal?: AbortSignal,
  ): Promise<TypeScriptConfigurationSnapshot> {
    const current = await this.read(signal);
    const paths = current.configuration.paths;
    if (paths.catalog_path !== null && paths.artifact_root !== null)
      return current;
    const root = join(resolve(this.home), ".sciretriever");
    return this.publishConfiguration(
      {
        ...current.configuration,
        paths: {
          catalog_path: paths.catalog_path ?? join(root, "catalog.sqlite"),
          artifact_root: paths.artifact_root ?? join(root, "artifacts"),
        },
      },
      current.revision,
      ["paths"],
      signal,
    );
  }

  validate(payload: string, signal?: AbortSignal): OrdinaryConfiguration {
    cancelled(signal);
    if (
      typeof payload !== "string" ||
      Buffer.byteLength(payload, "utf8") > MAX_BYTES
    )
      invalid();
    try {
      return parseConfiguration(payload);
    } catch (error) {
      if (error instanceof ConfigurationBoundaryError) invalid();
      throw error;
    }
  }

  async diff(
    payload: string,
    baseline: string,
    signal?: AbortSignal,
  ): Promise<TypeScriptConfigurationDiff> {
    const candidate = this.validate(payload, signal);
    await validateNetworkServiceDns(
      candidate.network,
      candidate,
      this.networkResolver,
    );
    cancelled(signal);
    const current = await snapshot(this.home);
    if (revision(baseline) !== current.revision)
      throw new ConfigurationOwnerError("configuration-conflict");
    const changedFields: string[] = [];
    for (const section of SECTIONS)
      changed(
        sectionValue(current.configuration, section),
        sectionValue(candidate, section),
        section,
        changedFields,
      );
    return {
      revision: current.revision,
      configuration: candidate,
      changed_fields: Object.freeze(changedFields.sort()),
    };
  }

  async publish(
    payload: string,
    baseline: string,
    sections: readonly ConfigurationSection[],
    signal?: AbortSignal,
    heldLock?: import("../storage/locking.js").FileLock,
  ): Promise<TypeScriptConfigurationSnapshot> {
    if (!heldLock)
      return this.admit(async () => {
        const lock = await acquireFileLock(this.home, "configuration");
        try {
          const before = await this.read(signal);
          const identity = await sourceFileIdentity(this.home, before.revision);
          const after = await this.publish(
            payload,
            baseline,
            sections,
            signal,
            lock,
          );
          if (after.revision !== before.revision) {
            const keys = [
              [
                "web-of-science",
                before.configuration.sources.metadata.web_of_science,
                after.configuration.sources.metadata.web_of_science,
              ],
              [
                "crossref",
                before.configuration.sources.metadata.crossref,
                after.configuration.sources.metadata.crossref,
              ],
              [
                "unpaywall",
                before.configuration.sources.acquisition.unpaywall,
                after.configuration.sources.acquisition.unpaywall,
              ],
              [
                "sci-hub",
                before.configuration.sources.acquisition.sci_hub,
                after.configuration.sources.acquisition.sci_hub,
              ],
            ] as const;
            await sourceStateChanged(
              this.home,
              identity,
              await sourceFileIdentity(this.home, after.revision),
              keys
                .filter(([, a, b]) => JSON.stringify(a) !== JSON.stringify(b))
                .map(([source]) => source),
            );
          }
          return after;
        } finally {
          await lock.release();
        }
      });
    const candidate = this.validate(payload, signal);
    checkSections(sections);
    const currentBytes = await readBytes(this.home);
    const current = await snapshot(this.home);
    if (revision(baseline) !== current.revision)
      throw new ConfigurationOwnerError("configuration-conflict");
    const merged = { ...current.configuration } as OrdinaryConfiguration;
    for (const section of sections) {
      if (section === "accounts") {
        // Spec §11.1: web/UI publish of `[accounts]` allows only default quotas and
        // concurrency caps; `data_root` and `model_weights` stay config-file-only.
        let rawAccounts: Record<string, unknown> | undefined;
        try {
          const parsedRaw = parseToml(payload);
          if (
            parsedRaw.accounts &&
            typeof parsedRaw.accounts === "object" &&
            !Array.isArray(parsedRaw.accounts)
          ) {
            rawAccounts = parsedRaw.accounts as Record<string, unknown>;
          }
        } catch {
          invalid();
        }
        if (
          rawAccounts &&
          Object.hasOwn(rawAccounts, "data_root") &&
          candidate.accounts.data_root !==
            current.configuration.accounts.data_root
        ) {
          throw new ConfigurationOwnerError(
            "configuration-invalid",
            "data_root 只能在配置文件中修改。",
          );
        }
        if (
          rawAccounts &&
          Object.hasOwn(rawAccounts, "model_weights") &&
          !same(
            candidate.accounts.model_weights,
            current.configuration.accounts.model_weights,
          )
        ) {
          throw new ConfigurationOwnerError(
            "configuration-invalid",
            "model_weights 只能在配置文件中修改。",
          );
        }
        (merged as unknown as Record<string, unknown>).accounts = Object.freeze(
          {
            ...candidate.accounts,
            data_root: current.configuration.accounts.data_root,
            model_weights: current.configuration.accounts.model_weights,
          },
        );
      } else {
        (merged as unknown as Record<string, unknown>)[section] = sectionValue(
          candidate,
          section,
        );
      }
    }
    // Validate the committed graph: selected exits may belong to an untouched section.
    await validateNetworkServiceDns(
      merged.network,
      merged,
      this.networkResolver,
    );
    cancelled(signal);
    const rendered =
      currentBytes === null
        ? renderConfiguration(merged)
        : mergeConfigurationText(
            new TextDecoder().decode(currentBytes),
            merged,
            sections,
          );
    const bytes = new TextEncoder().encode(rendered);
    await publishConfiguration(
      this.home,
      bytes,
      current.revision === "missing" ? null : current.revision,
      heldLock,
    );
    return snapshot(this.home);
  }

  /** Publish a typed candidate supplied by a trusted UI adapter. */
  async publishConfiguration(
    configuration: unknown,
    baseline: string,
    sections: readonly ConfigurationSection[],
    signal?: AbortSignal,
  ): Promise<TypeScriptConfigurationSnapshot> {
    if (
      sections.includes("accounts") &&
      configuration &&
      typeof configuration === "object" &&
      !Array.isArray(configuration)
    ) {
      const cfg = configuration as Record<string, unknown>;
      const rawAccounts = cfg.accounts;
      if (
        rawAccounts !== undefined &&
        rawAccounts !== null &&
        typeof rawAccounts === "object" &&
        !Array.isArray(rawAccounts)
      ) {
        const current = await this.read(signal);
        const rec = rawAccounts as Record<string, unknown>;
        if (
          Object.hasOwn(rec, "data_root") &&
          (rec.data_root ?? null) !== current.configuration.accounts.data_root
        ) {
          throw new ConfigurationOwnerError(
            "configuration-invalid",
            "data_root 只能在配置文件中修改。",
          );
        }
        if (
          Object.hasOwn(rec, "model_weights") &&
          !same(
            rec.model_weights ?? {},
            current.configuration.accounts.model_weights,
          )
        ) {
          throw new ConfigurationOwnerError(
            "configuration-invalid",
            "model_weights 只能在配置文件中修改。",
          );
        }
      }
    }
    let payload: string;
    try {
      payload = renderConfigurationText(configuration as OrdinaryConfiguration);
    } catch {
      invalid();
    }
    return this.publish(payload, baseline, sections, signal);
  }

  /**
   * Persist system-layer `[accounts] data_root` through the same file lock,
   * comment-preserving merge, validation, and atomic 0600 publish boundary as
   * other system settings (technical 10-accounts.md §12.3).
   * Callers must validate the candidate path against §12.3 rules first.
   */
  async publishAccountsDataRoot(
    dataRoot: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly changed: boolean;
    readonly previous_data_root: string | null;
    readonly snapshot: TypeScriptConfigurationSnapshot;
  }> {
    if (
      typeof dataRoot !== "string" ||
      !dataRoot.startsWith("/") ||
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f]/u.test(dataRoot)
    ) {
      invalid();
    }
    return this.admit(async () => {
      const lock = await acquireFileLock(this.home, "configuration");
      try {
        cancelled(signal);
        const currentBytes = await readBytes(this.home);
        const current = await snapshot(this.home);
        const previous = current.configuration.accounts.data_root;
        if (previous === dataRoot) {
          return {
            changed: false,
            previous_data_root: previous,
            snapshot: current,
          };
        }
        const merged: OrdinaryConfiguration = {
          ...current.configuration,
          accounts: Object.freeze({
            ...current.configuration.accounts,
            data_root: dataRoot,
          }),
        };
        const rendered =
          currentBytes === null
            ? renderConfiguration(merged)
            : mergeConfigurationText(
                new TextDecoder().decode(currentBytes),
                merged,
                ["accounts"],
              );
        const bytes = new TextEncoder().encode(rendered);
        await publishConfiguration(
          this.home,
          bytes,
          current.revision === "missing" ? null : current.revision,
          lock,
        );
        return {
          changed: true,
          previous_data_root: previous,
          snapshot: await snapshot(this.home),
        };
      } finally {
        await lock.release();
      }
    });
  }

  async loadCredentials(signal?: AbortSignal): Promise<CredentialBundle> {
    cancelled(signal);
    return loadCredentialBundle(this.home);
  }

  async status(
    signal?: AbortSignal,
    effective: readonly AcquisitionRoute[] | null = null,
  ): Promise<ConfigurationReadiness> {
    cancelled(signal);
    const current = await this.read(signal);
    const credentials = await this.loadCredentials(signal);
    const preview = bundlePreview(credentials);
    return parseConfigurationReadiness({
      ...readiness(current.configuration, preview),
      network: {
        proxy_configured: current.configuration.network.proxy !== null,
        proxy_authentication: current.configuration.network.proxy
          ? hasProxyCredential(credentials, current.configuration.network.proxy)
          : false,
        via_proxy: current.configuration.network.via_proxy,
      },
      diagnostics: configurationDiagnostics(current.configuration),
      acquisition_routes: acquisitionRouteState(
        current.configuration,
        preview,
        effective,
      ),
    });
  }

  /** Project routes from the exact read/published snapshot, independently of readiness. */
  async acquisitionRoutes(
    current: TypeScriptConfigurationSnapshot,
    signal?: AbortSignal,
    effective: readonly AcquisitionRoute[] | null = null,
  ): Promise<AcquisitionRouteState> {
    cancelled(signal);
    const credentials = await this.loadCredentials(signal);
    return acquisitionRouteState(
      current.configuration,
      bundlePreview(credentials),
      effective,
    );
  }

  /**
   * Authorize one external credential use from the current credentials file.
   * Long-lived Application snapshots must call this for each new request instead
   * of retaining a token read during bootstrap. Once a request has received its
   * value, later revocation does not rewrite or cancel that in-flight request.
   */
  async authorizeCurrentCredential(
    request: CredentialReadRequest,
    signal?: AbortSignal,
  ): Promise<string | null> {
    cancelled(signal);
    const bundle = await this.loadCredentials(signal);
    if (request.namespace === "core" && request.provider === "proxy") {
      if (
        request.field !== "basic_auth" ||
        request.operation !== "proxy-connect" ||
        !request.origin
      )
        return null;
      return readProxyCredential(bundle, request.origin);
    }
    const preview = bundlePreview(bundle);
    const section =
      request.namespace === "provider"
        ? request.provider
        : request.namespace === "model"
          ? `providers.${request.provider}`
          : "mineru";
    const match = preview.sections.find((item) => item.section === section);
    if (
      !match?.fields.some(
        (item) => item.field === request.field && item.present,
      ) ||
      (request.namespace === "provider"
        ? request.origin !== null
        : request.origin === null || match.origin !== request.origin)
    )
      return null;
    try {
      if (request.namespace === "provider") {
        const grant = issueProviderCredentialGrant(
          bundle,
          request.provider,
          request.field,
        );
        return readProviderCredential(
          bundle,
          grant,
          request.provider,
          request.field,
        );
      }
      const grant = issueCredentialGrant(
        bundle,
        request.namespace,
        request.provider,
        request.field,
        request.origin!,
        request.operation,
      );
      return readCredential(
        bundle,
        grant,
        request.provider,
        request.field,
        request.origin!,
        request.operation,
      );
    } catch (error) {
      if (error instanceof CredentialBoundaryError) return null;
      throw error;
    }
  }

  /** Check presence without exposing a credential value, including for loopback refusal. */
  async hasCurrentCredential(
    namespace: "provider" | "model" | "core",
    provider: string,
    field: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    cancelled(signal);
    const bundle = await this.loadCredentials(signal);
    const section =
      namespace === "provider"
        ? provider
        : namespace === "model"
          ? `providers.${provider}`
          : "mineru";
    return (
      bundlePreview(bundle)
        .sections.find((item) => item.section === section)
        ?.fields.some((item) => item.field === field && item.present) ?? false
    );
  }

  async credential(
    edit: TypeScriptCredentialEdit,
    baseline: string,
    signal?: AbortSignal,
  ): Promise<ConfigurationReadiness> {
    return this.admit(() => this.credentialOwned(edit, baseline, signal));
  }
  private async credentialOwned(
    edit: TypeScriptCredentialEdit,
    baseline: string,
    signal?: AbortSignal,
  ): Promise<ConfigurationReadiness> {
    cancelled(signal);
    validateCredentialEdit(edit);
    const expected = revision(baseline);
    const lock = await acquireFileLock(this.home, "configuration");
    try {
      const current = await snapshot(this.home);
      if (current.revision !== expected)
        throw new ConfigurationOwnerError("configuration-conflict");
      let origin: string | undefined;
      if (edit.namespace === "model") {
        if (edit.kind === "set") {
          const provider = current.configuration.providers[edit.target];
          if (!provider) invalid();
          origin = serviceOrigin(provider.base_url);
        }
      } else if (edit.namespace === "mineru") {
        if (edit.kind === "set")
          origin = serviceOrigin(current.configuration.parsing.base_url);
      } else if (edit.namespace === "proxy") {
        if (edit.target !== "proxy") invalid();
        if (edit.kind === "set") {
          if (!current.configuration.network.proxy)
            throw new NetworkConfigurationError("network-proxy-required");
          origin = current.configuration.network.proxy;
        }
      } else if (edit.namespace !== "source") {
        invalid();
      }
      const identity = await sourceFileIdentity(this.home, current.revision);
      const bundle = await loadCredentialBundle(this.home);
      const bytes = editCredentialBundle(bundle, edit, origin);
      if (bytes !== null) {
        await publishCredentialText(this.home, bytes);
        await sourceStateChanged(
          this.home,
          identity,
          await sourceFileIdentity(this.home, current.revision),
          edit.namespace === "source"
            ? [edit.target]
            : edit.namespace === "proxy"
              ? [
                  ...current.configuration.network.via_proxy.sources,
                  ...(current.configuration.network.via_proxy.browser
                    ? ["browser"]
                    : []),
                ]
              : [],
        );
      }
    } finally {
      await lock.release();
    }
    return this.status(signal);
  }
}

/**
 * The production configuration identity. Ordinary CLI invocations resolve the
 * fixed user home here; `SCIRETRIEVER_HOME`, the working directory and any
 * legacy path never change it. An explicitly injected `home` stays an internal
 * boundary and isolated-test seam only (ADR 0018).
 */
export function fixedConfigurationHome(): string {
  return homedir();
}

/* ------------------------------------------------------------------------- *
 * Explicit read-only configuration probe
 *
 * `config status` stays pure local readiness. A user-requested `config test`
 * builds this session instead: it reuses the production adapters, the shared
 * Network policy/budget and the existing credential grants, but it never
 * constructs Storage, creates Literature/jobs/facts, or launches a Browser
 * except for the one explicitly selected Browser Site probe.
 * ------------------------------------------------------------------------- */

export type ConfigurationProbeOwner =
  | "proxy"
  | "provider"
  | "model"
  | "search"
  | "download"
  | "parse"
  | "analyze"
  | "browser-model"
  | "browser-site"
  | "all";

const PROBE_OWNERS = new Set<ConfigurationProbeOwner>([
  "proxy",
  "provider",
  "model",
  "search",
  "download",
  "parse",
  "analyze",
  "browser-model",
  "browser-site",
  "all",
]);

export function isConfigurationProbeOwner(
  value: unknown,
): value is ConfigurationProbeOwner {
  return (
    typeof value === "string" &&
    PROBE_OWNERS.has(value as ConfigurationProbeOwner)
  );
}

export type ConfigurationProbeOutcome =
  | "passed"
  | "failed"
  | "blocked"
  | "unavailable"
  | "skipped";

export type ConfigurationProbeAuthentication =
  | "not-attempted"
  | "accepted"
  | "rejected";

export interface ConfigurationProbeRequest {
  readonly owner: ConfigurationProbeOwner;
  readonly target: string | null;
  readonly image: boolean;
}

/** Stable, redacted execution summary of exactly one probe dispatch. */
export interface ConfigurationProbeExecution {
  readonly owner: ConfigurationProbeOwner;
  readonly target: string | null;
  readonly code: string;
  readonly elapsed_ms: number;
  readonly next_action: string;
  readonly network: "not-requested" | "may-have-run";
  readonly may_consume_quota: boolean;
}

export interface ConfigurationProbeResult {
  readonly egress?: import("@sciretriever/contracts").NetworkEgress;
  readonly owner: ConfigurationProbeOwner;
  readonly target: string | null;
  readonly outcome: ConfigurationProbeOutcome;
  readonly method: string | null;
  readonly endpoint: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly checks: readonly string[];
  readonly reason: string | null;
  readonly action: string | null;
  readonly network_performed: boolean;
  readonly browser_launched: boolean;
  readonly authentication: ConfigurationProbeAuthentication;
  /** A probe never proves full-text or institutional entitlement. */
  readonly article_entitlement: "not-proven";
  readonly persisted: false;
  readonly limitations: readonly string[];
  readonly results: readonly ConfigurationProbeResult[];
  readonly execution: ConfigurationProbeExecution;
}

export class ConfigurationProbeError extends Error {
  constructor(
    readonly code:
      | "configuration-test-cancelled"
      | "configuration-probe-invalid",
  ) {
    super("configuration probe did not complete");
    this.name = "ConfigurationProbeError";
  }
}

/**
 * The only Browser entry point a configuration probe may use. The production
 * object graph supplies this seam only when an independently verified Browser
 * runtime/site adapter is available; otherwise the probe reports a stable
 * `unavailable` instead of pretending a site was reached.
 */
export interface ConfigurationProbeBrowserSite {
  readonly access_keys: readonly string[];
  probe(access_key: string, signal?: AbortSignal): Promise<void>;
}

/** Explicit offline seams: production leaves every one of them undefined. */
export interface ConfigurationProbeSeams {
  readonly credentials?: CredentialBundle;
  readonly network?: NetworkBudgetCoordinator;
  readonly resolver?: Resolver;
  readonly connection?: ConnectionDependencies;
  readonly metadata?: MetadataRegistry;
  readonly metadata_assembly?: MetadataAssemblyOptions;
  readonly acquisition?: PublicAcquisitionRegistry;
  readonly acquisition_assembly?: PublicAcquisitionAssemblyOptions;
  readonly parser_health?: MinerUHealthProbe;
  readonly agent_transport?: (target: ProbeModelTarget) => AgentTransport;
  readonly browser_site?: ConfigurationProbeBrowserSite | null;
  /** Deferred runtime resolution; only an authorized Site request may invoke it. */
  readonly browser_site_factory?: () => Promise<ConfigurationProbeBrowserSite | null>;
  readonly now?: () => number;
}

interface ProbeDraft {
  readonly egress?: import("@sciretriever/contracts").NetworkEgress;
  readonly outcome: ConfigurationProbeOutcome;
  readonly reason: string | null;
  readonly action: string | null;
  readonly method?: string | null;
  readonly endpoint?: string | null;
  readonly provider?: string | null;
  readonly model?: string | null;
  readonly checks?: readonly string[];
  readonly network_performed?: boolean;
  readonly may_consume_quota?: boolean;
  readonly authentication?: ConfigurationProbeAuthentication;
  readonly browser_launched?: boolean;
  readonly limitations?: readonly string[];
  readonly results?: readonly ConfigurationProbeResult[];
}

function draft(
  outcome: ConfigurationProbeOutcome,
  reason: string | null,
  action: string | null,
  extra: Omit<ProbeDraft, "outcome" | "reason" | "action"> = {},
): ProbeDraft {
  return { outcome, reason, action, ...extra };
}

function passedDraft(
  extra: Omit<ProbeDraft, "outcome" | "reason" | "action">,
): ProbeDraft {
  return draft("passed", null, null, extra);
}

function aggregateOutcome(
  items: readonly ConfigurationProbeResult[],
): ConfigurationProbeOutcome {
  if (items.some((item) => item.outcome === "failed")) return "failed";
  if (items.some((item) => item.outcome === "blocked")) return "blocked";
  if (items.some((item) => item.outcome === "skipped")) return "skipped";
  if (items.some((item) => item.outcome === "passed")) return "passed";
  return "unavailable";
}

function authenticationOf(
  results: readonly ConfigurationProbeResult[],
): ConfigurationProbeAuthentication {
  if (results.some((item) => item.authentication === "rejected"))
    return "rejected";
  if (results.some((item) => item.authentication === "accepted"))
    return "accepted";
  return "not-attempted";
}

function modelDirectoryCount(body: Uint8Array): number | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return null;
  }
  if (Array.isArray(value)) return value.length;
  if (value !== null && typeof value === "object") {
    const data = (value as { readonly data?: unknown }).data;
    if (Array.isArray(data)) return data.length;
  }
  return null;
}

/** Provider `api` value -> the wire protocol its adapter speaks. */
function probeProtocol(api: string): AgentWireProtocol | null {
  if (api === "openai-responses") return "openai-responses";
  if (api === "openai-chat-completions") return "openai-chat";
  if (api === "anthropic-messages") return "anthropic";
  return null;
}

/**
 * The provider-directory request headers for one configured Provider. The
 * credential header is derived from the configured protocol through the same
 * mapping the production adapter uses, so an Anthropic Provider is never probed
 * with the OpenAI bearer header (and vice versa). `null` means the configured
 * `api` has no directory probe and must report a stable refusal instead.
 */
export function providerProbeRequestHeaders(
  api: string,
  credential: string | null,
): {
  readonly headers: readonly (readonly [string, string])[];
  readonly credential_headers: readonly (readonly [string, string])[];
} | null {
  const protocol = probeProtocol(api);
  if (protocol === null) return null;
  return {
    headers: [
      ["accept", "application/json"],
      ...(protocol === "anthropic" ? [ANTHROPIC_API_VERSION_HEADER] : []),
    ],
    credential_headers:
      credential === null ? [] : [credentialHeader(protocol, credential)],
  };
}

function modelsEndpoint(baseUrl: string): string {
  const base = new URL(baseUrl);
  const path = base.pathname.replace(/\/+$/u, "");
  return `${base.origin}${path}/models`;
}

function modelErrorAction(code: ProbeModelError["code"]): string {
  if (code === "model-credential-unavailable") return "set-credential";
  if (code === "model-credential-not-allowed")
    return "remove-provider-credential";
  if (code === "model-api-unsupported") return "fix-provider-api";
  return "configure-model";
}

/**
 * One operation-scoped probe session for the TUI and structured CLI. It answers
 * one question only: can the configuration and credentials read at creation
 * complete one bounded, minimal, read-only handshake? Callers that stay open
 * across configuration edits create a fresh session for each later probe. A
 * probe already running keeps its admitted snapshot until that operation ends.
 */
export class ConfigurationProbeSession {
  private browserSitePromise:
    | Promise<ConfigurationProbeBrowserSite | null>
    | undefined;
  private constructor(
    private readonly configuration: OrdinaryConfiguration,
    private readonly credentials: CredentialBundle,
    private readonly network: NetworkBudgetCoordinator,
    private readonly ownsNetwork: boolean,
    private readonly metadata: MetadataRegistry,
    private readonly acquisition: PublicAcquisitionRegistry,
    private readonly seams: ConfigurationProbeSeams,
    private readonly owner: TypeScriptConfigurationOwner,
  ) {}

  static async create(
    owner: TypeScriptConfigurationOwner,
    seams: ConfigurationProbeSeams = {},
  ): Promise<ConfigurationProbeSession> {
    const snapshot = await owner.read();
    const credentials = seams.credentials ?? (await owner.loadCredentials());
    const network = seams.network ?? new NetworkBudgetCoordinator();
    const shared = {
      currentCredential: owner.authorizeCurrentCredential.bind(owner),
      ...(seams.resolver ? { resolver: seams.resolver } : {}),
      ...(seams.connection ? { connection: seams.connection } : {}),
    };
    const metadata =
      seams.metadata ??
      assembleMetadataRegistry(snapshot.configuration, credentials, network, {
        ...shared,
        ...(seams.metadata_assembly ?? {}),
      });
    const acquisition =
      seams.acquisition ??
      assemblePublicAcquisitionRegistry(snapshot.configuration, network, {
        ...shared,
        ...(seams.acquisition_assembly ?? {}),
        credentials,
      });
    const effectiveSeams: ConfigurationProbeSeams = {
      ...seams,
      ...(seams.browser_site === undefined
        ? {
            browser_site_factory:
              seams.browser_site_factory ??
              (async () => {
                if (
                  !snapshot.configuration.browser.enabled ||
                  snapshot.configuration.browser.profile === null
                )
                  return null;
                const runtime = await resolveVerifiedCloakRuntime(
                  process.env.SCIRETRIEVER_CLOAK_BUNDLE,
                );
                return runtime
                  ? createProductionBrowserSiteProbe(
                      runtime,
                      join(owner.home, "profile"),
                      outboundEgress(
                        snapshot.configuration.network,
                        { kind: "browser" },
                        credentials,
                        owner.authorizeCurrentCredential.bind(owner),
                      ),
                    )
                  : null;
              }),
          }
        : {}),
    };
    return new ConfigurationProbeSession(
      snapshot.configuration,
      credentials,
      network,
      seams.network === undefined,
      metadata,
      acquisition,
      effectiveSeams,
      owner,
    );
  }

  close(): void {
    if (this.ownsNetwork) this.network.close();
  }

  async run(
    request: ConfigurationProbeRequest,
    options: { readonly authorized: boolean; readonly signal?: AbortSignal },
  ): Promise<ConfigurationProbeResult> {
    return this.owner.admit(() => this.runOwned(request, options));
  }
  private async runOwned(
    request: ConfigurationProbeRequest,
    options: { readonly authorized: boolean; readonly signal?: AbortSignal },
  ): Promise<ConfigurationProbeResult> {
    const started = this.now();
    const { owner, target, image } = request;
    if (
      !isConfigurationProbeOwner(owner) ||
      (target !== null && typeof target !== "string") ||
      typeof image !== "boolean"
    )
      throw new ConfigurationProbeError("configuration-probe-invalid");
    let value: ProbeDraft;
    if (owner === "proxy") {
      if (target !== null || image)
        throw new ConfigurationProbeError("configuration-probe-invalid");
      value = await this.probeProxy(options);
    } else if (owner === "provider") {
      if (target === null)
        throw new ConfigurationProbeError("configuration-probe-invalid");
      value = await this.probeProvider(target, options);
    } else if (owner === "model") {
      if (target === null)
        throw new ConfigurationProbeError("configuration-probe-invalid");
      value = await this.probeAgentModel("model", target, image, options);
    } else if (owner === "analyze") {
      value = await this.probeAgentModel("analyze", null, false, options);
    } else if (owner === "browser-model") {
      value = await this.probeAgentModel("browser-model", null, true, options);
    } else if (owner === "search") {
      value =
        target === null
          ? await this.probeSearchAll(options)
          : await this.probeSearch(target, options);
    } else if (owner === "download") {
      value =
        target === null ? this.probeDownloadAll() : this.probeDownload(target);
    } else if (owner === "parse") {
      value = await this.probeParse(options);
    } else if (owner === "browser-site") {
      if (target === null)
        throw new ConfigurationProbeError("configuration-probe-invalid");
      value = await this.probeBrowserSite(target, options);
    } else if (owner === "all") {
      value = await this.probeAll(options);
    } else {
      throw new ConfigurationProbeError("configuration-probe-invalid");
    }
    this.checkCancelled(options.signal);
    const finalized = this.finalize(owner, target, value, started);
    if (!this.owner.isAccountLayered) {
      const tested_at = new Date().toISOString();
      const modelsUpdate: Record<string, ServiceProbeRecord> = {};
      let parsingUpdate: ServiceProbeRecord | undefined;
      const effectiveAnalyzeRef =
        this.configuration.analyze.model ??
        effectiveDefaultModel(this.configuration);
      if (owner === "model" && target) {
        modelsUpdate[target] = { outcome: finalized.outcome, tested_at };
      } else if (owner === "analyze" && effectiveAnalyzeRef) {
        modelsUpdate[effectiveAnalyzeRef] = {
          outcome: finalized.outcome,
          tested_at,
        };
      } else if (owner === "parse") {
        parsingUpdate = { outcome: finalized.outcome, tested_at };
      } else if (owner === "all" && finalized.results) {
        for (const item of finalized.results) {
          if (item.owner === "parse") {
            parsingUpdate = { outcome: item.outcome, tested_at };
          } else if (item.owner === "analyze" && effectiveAnalyzeRef) {
            modelsUpdate[effectiveAnalyzeRef] = {
              outcome: item.outcome,
              tested_at,
            };
          }
        }
      }
      if (Object.keys(modelsUpdate).length > 0 || parsingUpdate) {
        await recordServiceProbeResult(this.owner.home, {
          ...(Object.keys(modelsUpdate).length > 0
            ? { models: modelsUpdate }
            : {}),
          ...(parsingUpdate ? { parsing: parsingUpdate } : {}),
        }).catch(() => undefined);
      }
    }
    return finalized;
  }

  private async probeProxy(options: {
    readonly authorized: boolean;
    readonly signal?: AbortSignal;
  }): Promise<ProbeDraft> {
    const described = {
      egress: "proxy" as const,
      method: "CONNECT",
      endpoint: "https://api.crossref.org:443",
    };
    if (!this.configuration.network.proxy)
      return draft(
        "blocked",
        "network-proxy-required",
        "configure-proxy",
        described,
      );
    if (!options.authorized)
      return draft(
        "blocked",
        "probe-not-authorized",
        "confirm-or-use-json",
        described,
      );
    let permit:
      | Awaited<ReturnType<NetworkBudgetCoordinator["acquire"]>>
      | undefined;
    try {
      const destination = await resolveDestination(
        "https://api.crossref.org/",
        this.seams.resolver ?? systemResolver(),
        {
          allowed_schemes: ["https"],
          allowed_classes: ["public"],
          allowed_ports: [{ scheme: "https", port: 443 }],
        },
      );
      permit = await this.network.acquire(
        "configuration-proxy-test",
        destination.url.hostname,
        {
          maxConcurrency: 1,
          maxHostConcurrency: 1,
          maxResponseBytes: 16384,
          maxRedirects: 0,
          maxRetries: 0,
        },
        {
          ...(options.signal ? { signal: options.signal } : {}),
          timeoutMs: 30000,
        },
      );
      const route = outboundEgress(
        this.configuration.network,
        { kind: "proxy-test" },
        this.credentials,
        this.owner.authorizeCurrentCredential.bind(this.owner),
      );
      const socket = await connectProxyTunnel(
        route.proxy!,
        destination.url.hostname,
        destination.url.port,
        30000,
        options.signal,
        this.seams.connection?.connect,
      );
      socket.destroy();
      return passedDraft({
        ...described,
        network_performed: true,
        checks: ["http-connect"],
      });
    } catch (error) {
      this.checkCancelled(options.signal);
      return draft(
        "failed",
        isProxyUnavailable(error)
          ? "proxy-unavailable"
          : "proxy-test-target-unavailable",
        "check-proxy",
        { ...described, network_performed: true },
      );
    } finally {
      permit?.release();
    }
  }

  private now(): number {
    return this.seams.now ? this.seams.now() : Date.now();
  }

  private checkCancelled(signal?: AbortSignal): void {
    if (signal?.aborted)
      throw new ConfigurationProbeError("configuration-test-cancelled");
  }

  private finalize(
    owner: ConfigurationProbeOwner,
    target: string | null,
    value: ProbeDraft,
    started: number,
  ): ConfigurationProbeResult {
    const results = value.results ?? [];
    const networkPerformed = results.length
      ? results.some((item) => item.network_performed)
      : value.network_performed === true;
    const browserLaunched = results.length
      ? results.some((item) => item.browser_launched)
      : value.browser_launched === true;
    const mayConsumeQuota = results.length
      ? results.some((item) => item.execution.may_consume_quota)
      : value.may_consume_quota === true;
    const elapsed = this.now() - started;
    return Object.freeze({
      owner,
      target,
      ...(owner === "all" ||
      (target === null && (owner === "search" || owner === "download"))
        ? {}
        : {
            egress:
              value.egress ??
              selectedEgress(
                this.configuration.network,
                owner === "search" || owner === "download"
                  ? { kind: "source", id: target ?? "" }
                  : owner === "parse"
                    ? { kind: "mineru" }
                    : owner === "browser-site"
                      ? { kind: "browser" }
                      : {
                          kind: "provider",
                          id: value.provider ?? target ?? "",
                        },
              ),
          }),
      outcome: value.outcome,
      method: value.method ?? null,
      endpoint: value.endpoint ?? null,
      provider: value.provider ?? null,
      model: value.model ?? null,
      checks: Object.freeze([...(value.checks ?? [])]),
      reason: value.reason,
      action: value.action,
      network_performed: networkPerformed,
      browser_launched: browserLaunched,
      authentication:
        value.authentication ??
        (results.length ? authenticationOf(results) : "not-attempted"),
      article_entitlement: "not-proven" as const,
      persisted: false as const,
      limitations: Object.freeze([...(value.limitations ?? [])]),
      results: Object.freeze([...results]),
      execution: Object.freeze({
        owner,
        target,
        code: value.reason ?? "probe-passed",
        elapsed_ms: elapsed > 0 ? elapsed : 0,
        next_action: value.action ?? "none",
        network: networkPerformed ? "may-have-run" : "not-requested",
        may_consume_quota: mayConsumeQuota,
      }),
    });
  }

  private item(
    owner: ConfigurationProbeOwner,
    target: string | null,
    value: ProbeDraft,
    started: number,
  ): ConfigurationProbeResult {
    return this.finalize(owner, target, value, started);
  }

  /* ---------------------------- provider ---------------------------- */

  private async probeProvider(
    target: string,
    options: { readonly authorized: boolean; readonly signal?: AbortSignal },
  ): Promise<ProbeDraft> {
    this.checkCancelled(options.signal);
    const provider = this.configuration.providers[target];
    if (!provider)
      return draft(
        "blocked",
        "model-provider-not-configured",
        "configure-provider",
        {
          provider: target,
        },
      );
    let endpoint: string;
    let origin: string;
    let local: boolean;
    try {
      endpoint = modelsEndpoint(provider.base_url);
      const base = new URL(provider.base_url);
      origin = base.origin;
      local = base.protocol === "http:";
    } catch {
      return draft(
        "blocked",
        "model-provider-endpoint-invalid",
        "fix-provider-base-url",
        {
          provider: target,
        },
      );
    }
    const protocol = probeProtocol(provider.api);
    if (protocol === null)
      return draft("blocked", "model-api-unsupported", "fix-provider-api", {
        provider: target,
      });
    const described = {
      method: "GET",
      endpoint,
      provider: target,
      checks: [`api-${provider.api}`],
    } as const;
    let credential: string | null = null;
    if (local) {
      const presented = bundlePreview(this.credentials).sections.some(
        (section) =>
          section.section === `providers.${target}` &&
          section.fields.some((field) => field.present),
      );
      if (presented)
        return draft(
          "blocked",
          "model-credential-not-allowed",
          "remove-provider-credential",
          described,
        );
    } else {
      const sections = bundlePreview(this.credentials).sections.filter(
        (section) => section.section === `providers.${target}`,
      );
      if (!sections.length)
        return draft(
          "blocked",
          "model-credential-unavailable",
          "set-credential",
          described,
        );
      const match = sections.find(
        (section) =>
          section.origin === origin &&
          section.fields.some(
            (field) => field.field === "api_key" && field.present,
          ),
      );
      if (!match)
        return draft(
          "blocked",
          sections.some((section) => section.origin === origin)
            ? "model-credential-unavailable"
            : "model-credential-origin-mismatch",
          "set-credential",
          described,
        );
    }
    if (!options.authorized)
      return draft(
        "blocked",
        "probe-not-authorized",
        "confirm-or-use-json",
        described,
      );
    try {
      credential = issueCredentialGrantFor(
        this.credentials,
        target,
        origin,
        local,
      );
    } catch {
      return draft(
        "blocked",
        "model-credential-unavailable",
        "set-credential",
        described,
      );
    }
    const requestHeaders = providerProbeRequestHeaders(
      provider.api,
      credential,
    )!;
    let response;
    try {
      response = await readOnlyProbeRequest({
        url: endpoint,
        egress: outboundEgress(
          this.configuration.network,
          { kind: "provider", id: target },
          this.credentials,
          this.owner.authorizeCurrentCredential.bind(this.owner),
        ),
        headers: requestHeaders.headers,
        ...(requestHeaders.credential_headers.length
          ? { credential_headers: requestHeaders.credential_headers }
          : {}),
        coordinator: this.network,
        ...(this.seams.resolver ? { resolver: this.seams.resolver } : {}),
        ...(this.seams.connection ? { connection: this.seams.connection } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        maxResponseBytes: 524_288,
      });
    } catch (error) {
      this.checkCancelled(options.signal);
      if (isProxyUnavailable(error))
        return draft("failed", "proxy-unavailable", "check-proxy", {
          ...described,
          network_performed: true,
        });
      if (error instanceof ProbeRequestError)
        return draft(
          "failed",
          "provider-request-invalid",
          "fix-provider-base-url",
          described,
        );
      if (error instanceof NetworkPolicyError)
        return draft(
          "failed",
          "provider-address-refused",
          "fix-provider-base-url",
          described,
        );
      if (error instanceof NetworkHttpError)
        return draft(
          "failed",
          "provider-unreachable",
          "check-network-or-endpoint",
          described,
        );
      throw error;
    }
    this.checkCancelled(options.signal);
    if ([301, 302, 303, 307, 308].includes(response.status))
      return draft(
        "failed",
        "provider-redirect-refused",
        "fix-provider-base-url",
        {
          ...described,
          network_performed: true,
        },
      );
    if (response.status === 401 || response.status === 403)
      return draft("failed", "provider-credential-rejected", "set-credential", {
        ...described,
        network_performed: true,
        authentication: "rejected",
      });
    if (response.status === 404)
      return draft(
        "failed",
        "provider-endpoint-unknown",
        "fix-provider-base-url",
        {
          ...described,
          network_performed: true,
        },
      );
    if (response.status === 429)
      return draft("failed", "provider-rate-limited", "retry-later", {
        ...described,
        network_performed: true,
      });
    if (response.status >= 500)
      return draft("failed", "provider-unavailable", "retry-later", {
        ...described,
        network_performed: true,
      });
    if (response.status !== 200)
      return draft(
        "failed",
        "provider-request-rejected",
        "check-provider-declaration",
        {
          ...described,
          network_performed: true,
        },
      );
    const count = modelDirectoryCount(response.body);
    return passedDraft({
      ...described,
      checks: [
        `api-${provider.api}`,
        "model-directory-read",
        ...(count === null
          ? ["directory-shape-unexpected"]
          : [`model-count-${count}`]),
      ],
      network_performed: true,
      may_consume_quota: false,
      authentication: "accepted",
    });
  }

  /* ------------------------------ models ---------------------------- */

  private async probeAgentModel(
    owner: "model" | "analyze" | "browser-model",
    reference: string | null,
    image: boolean,
    options: { readonly authorized: boolean; readonly signal?: AbortSignal },
  ): Promise<ProbeDraft> {
    this.checkCancelled(options.signal);
    if (owner === "browser-model") {
      if (!this.configuration.browser.enabled)
        return draft("skipped", "browser-disabled", "enable-browser");
      if (this.configuration.browser.model === null)
        return draft(
          "blocked",
          "browser-model-unavailable",
          "select-browser-model",
        );
    }
    const resolved =
      reference ??
      (owner === "analyze"
        ? (this.configuration.analyze.model ??
          effectiveDefaultModel(this.configuration))
        : this.configuration.browser.model);
    if (resolved === null)
      return draft(
        "blocked",
        owner === "analyze"
          ? "analysis-configuration-incomplete"
          : "browser-model-unavailable",
        owner === "analyze" ? "configure-analysis" : "select-browser-model",
      );
    let target: ProbeModelTarget;
    try {
      target = resolveProbeModelTarget(
        this.configuration,
        this.credentials,
        resolved,
      );
    } catch (error) {
      if (error instanceof ProbeModelError)
        return draft("blocked", error.code, modelErrorAction(error.code));
      throw error;
    }
    if (image && !target.image)
      return draft(
        "blocked",
        owner === "browser-model"
          ? "browser-model-image-unsupported"
          : "model-image-unsupported",
        "choose-image-model",
      );
    const role: AgentRole = image ? "browser" : "analysis";
    const capabilities: readonly AgentCapability[] = image
      ? ["image_input", "tool_decision"]
      : ["structured_text"];
    const described = {
      method: "POST",
      endpoint: target.endpoint,
      provider: target.provider_name,
      model: target.model_name,
    } as const;
    if (!options.authorized)
      return draft(
        "blocked",
        "probe-not-authorized",
        "confirm-or-use-json",
        described,
      );
    const runtime = createProbeAgentRuntime(target, {
      coordinator: this.network,
      egress: outboundEgress(
        this.configuration.network,
        { kind: "provider", id: target.provider_name },
        this.credentials,
        this.owner.authorizeCurrentCredential.bind(this.owner),
      ),
      role,
      capabilities,
      ...(this.seams.resolver ? { resolver: this.seams.resolver } : {}),
      ...(this.seams.connection ? { connection: this.seams.connection } : {}),
      ...(this.seams.agent_transport
        ? { transport: this.seams.agent_transport(target) }
        : {}),
    });
    try {
      if (image) await executeProbeImage(runtime, role, options.signal);
      else await executeProbeText(runtime, role, options.signal);
      this.checkCancelled(options.signal);
      return passedDraft({
        ...described,
        checks: image
          ? ["synthetic-image", "closed-stop-tool", "tool-decision"]
          : ["strict-schema-text", "closed-response"],
        network_performed: true,
        may_consume_quota: true,
        authentication: "accepted",
      });
    } catch (error) {
      this.checkCancelled(options.signal);
      return this.agentFailure(error, described);
    } finally {
      await runtime.close();
    }
  }

  private agentFailure(
    error: unknown,
    described: {
      readonly method: string;
      readonly endpoint: string;
      readonly provider: string;
      readonly model: string;
    },
  ): ProbeDraft {
    if (isProxyUnavailable(error))
      return draft("failed", "proxy-unavailable", "check-proxy", {
        ...described,
        network_performed: true,
      });
    const code = error instanceof AgentFailure ? error.code : "agent-internal";
    if (code === "agent-auth")
      return draft(
        "failed",
        "model-authentication-rejected",
        "set-credential",
        {
          ...described,
          network_performed: true,
          authentication: "rejected",
        },
      );
    if (code === "agent-quota")
      return draft("failed", "model-quota-limited", "retry-later", {
        ...described,
        network_performed: true,
        may_consume_quota: true,
      });
    if (code === "agent-remote")
      return draft("failed", "model-provider-unavailable", "retry-later", {
        ...described,
        network_performed: true,
      });
    if (code === "agent-model-mismatch")
      return draft(
        "failed",
        "model-identity-mismatch",
        "check-model-declaration",
        {
          ...described,
          network_performed: true,
        },
      );
    if (
      [
        "agent-truncated",
        "agent-protocol",
        "agent-response",
        "agent-probe-response",
        "agent-refusal",
        "agent-tool",
      ].includes(code)
    )
      return draft(
        "failed",
        "model-response-invalid",
        "check-model-declaration",
        {
          ...described,
          network_performed: true,
        },
      );
    if (
      [
        "agent-input",
        "agent-request-limit",
        "agent-credentials",
        "agent-configuration",
      ].includes(code)
    )
      return draft(
        "failed",
        "model-request-invalid",
        "check-provider-declaration",
        described,
      );
    if (code === "agent-capability")
      return draft(
        "failed",
        "model-capability-unsupported",
        "choose-capable-model",
        described,
      );
    if (code === "agent-cancelled" || code === "agent-closed")
      return draft("failed", "model-probe-cancelled", "retry-later", described);
    if (code === "agent-request")
      return draft(
        "failed",
        "model-request-rejected",
        "check-model-declaration",
        {
          ...described,
          network_performed: true,
        },
      );
    if (code === "agent-timeout")
      return draft("failed", "model-timeout", "retry-later", {
        ...described,
        network_performed: true,
      });
    if (code === "agent-network")
      return draft("failed", "model-network-failed", "retry-later", described);
    return draft("failed", "model-probe-failed", "retry-later", described);
  }

  /* ------------------------------ search ---------------------------- */

  private async probeSearch(
    source: string,
    options: { readonly authorized: boolean; readonly signal?: AbortSignal },
  ): Promise<ProbeDraft> {
    this.checkCancelled(options.signal);
    const status = this.metadata.statuses.find(
      (item) => item.provider_name === source,
    );
    if (!status)
      return draft(
        "blocked",
        "metadata-source-not-configured",
        "configure-source",
        {
          provider: source,
        },
      );
    const described = {
      method: "GET",
      endpoint: status.endpoint,
      provider: source,
    } as const;
    if (!status.capabilities.includes("topic-search"))
      return draft(
        "unavailable",
        "metadata-capability-unavailable",
        "choose-search-source",
        described,
      );
    if (!status.production_available)
      return draft(
        "unavailable",
        "metadata-source-unavailable",
        "configure-source",
        described,
      );
    if (!status.ready)
      return draft(
        "skipped",
        status.failure_code ?? "metadata-source-unavailable",
        status.failure_code === "credential-missing"
          ? "set-credential"
          : "configure-source",
        described,
      );
    if (!options.authorized)
      return draft(
        "blocked",
        "probe-not-authorized",
        "confirm-or-use-json",
        described,
      );
    try {
      const invocation = await this.metadata.service.searchTopicProvider(
        source,
        {
          query: "sciretriever configuration probe",
          year_from: null,
          year_to: null,
        },
        1,
        options.signal,
      );
      this.checkCancelled(options.signal);
      if (invocation.outcome === "FAILED")
        return draft(
          "failed",
          invocation.failure?.code ?? "metadata-probe-failed",
          invocation.failure?.action ?? "retry-request",
          { ...described, network_performed: true },
        );
      return passedDraft({
        ...described,
        checks: ["official-read-only-request"],
        network_performed: true,
        may_consume_quota: bundlePreview(this.credentials).sections.some(
          (section) => section.section === source,
        ),
        authentication: "accepted",
      });
    } catch (error) {
      this.checkCancelled(options.signal);
      if (error instanceof ConfigurationProbeError) throw error;
      return draft("failed", "metadata-probe-failed", "retry-request", {
        ...described,
        network_performed: true,
      });
    }
  }

  private async probeSearchAll(options: {
    readonly authorized: boolean;
    readonly signal?: AbortSignal;
  }): Promise<ProbeDraft> {
    const sources = this.metadata.topic_selection;
    if (!sources.length)
      return draft(
        "unavailable",
        "metadata-source-not-enabled",
        "configure-search-source",
      );
    const results: ConfigurationProbeResult[] = [];
    for (const source of sources) {
      this.checkCancelled(options.signal);
      const started = this.now();
      results.push(
        this.item(
          "search",
          source,
          await this.probeSearch(source, options),
          started,
        ),
      );
    }
    const outcome = aggregateOutcome(results);
    const first = results.find((item) => item.outcome !== "passed");
    return draft(
      outcome,
      outcome === "passed"
        ? null
        : (first?.reason ?? "metadata-probe-incomplete"),
      outcome === "passed" ? null : (first?.action ?? "review-configuration"),
      {
        checks: results.map(
          (item) => `${item.target ?? "all"}:${item.outcome}`,
        ),
        results,
      },
    );
  }

  /* ----------------------------- download --------------------------- */

  private probeDownload(target: string): ProbeDraft {
    const status = this.acquisition.statuses.find(
      (item) => item.source_name === target,
    );
    if (!status)
      return draft(
        "blocked",
        "acquisition-source-not-configured",
        "configure-source",
        {
          provider: target,
        },
      );
    if (!status.ready)
      return draft(
        "blocked",
        status.failure_code ?? "acquisition-source-unavailable",
        "configure-source",
        { provider: target },
      );
    // There is no safe Literature-independent Acquisition probe: report the
    // capability gap instead of borrowing a metadata request or a PDF download.
    return draft(
      "unavailable",
      "acquisition-probe-unavailable",
      "use-complete-pdf",
      { provider: target, limitations: ["article-entitlement-not-proven"] },
    );
  }

  private probeDownloadAll(): ProbeDraft {
    const started = this.now();
    const results = this.acquisition.statuses.map((status) =>
      this.item(
        "download",
        status.source_name,
        this.probeDownload(status.source_name),
        started,
      ),
    );
    if (!results.length)
      return draft(
        "unavailable",
        "acquisition-source-not-enabled",
        "configure-source",
      );
    const outcome = aggregateOutcome(results);
    const first = results.find((item) => item.outcome !== "passed");
    return draft(
      outcome,
      outcome === "passed"
        ? null
        : (first?.reason ?? "acquisition-probe-incomplete"),
      outcome === "passed" ? null : (first?.action ?? "review-configuration"),
      {
        checks: results.map(
          (item) => `${item.target ?? "all"}:${item.outcome}`,
        ),
        results,
        limitations: ["article-entitlement-not-proven"],
      },
    );
  }

  /* ------------------------------ parse ----------------------------- */

  private async probeParse(options: {
    readonly authorized: boolean;
    readonly signal?: AbortSignal;
  }): Promise<ProbeDraft> {
    this.checkCancelled(options.signal);
    const parsing = this.configuration.parsing;
    if (
      parsing.base_url === null ||
      parsing.model_identity === null ||
      parsing.connection_mode === null
    )
      return draft(
        "blocked",
        "parser-configuration-incomplete",
        "configure-parser",
      );
    const described = {
      provider: "mineru",
      model: parsing.model_identity,
    } as const;
    let probe: MinerUHealthProbe;
    if (this.seams.parser_health) probe = this.seams.parser_health;
    else {
      try {
        probe = createMinerUHealthProbe({
          egress: outboundEgress(
            this.configuration.network,
            { kind: "mineru" },
            this.credentials,
            this.owner.authorizeCurrentCredential.bind(this.owner),
          ),
          base_url: parsing.base_url,
          connection_mode: parsing.connection_mode,
          credentials: this.credentials,
          coordinator: this.network,
          ...(this.seams.resolver ? { resolver: this.seams.resolver } : {}),
          ...(this.seams.connection
            ? { connection: this.seams.connection }
            : {}),
        });
      } catch (error) {
        if (error instanceof MinerUHealthError)
          return draft("blocked", error.code, "set-credential", described);
        if (error instanceof ParsingFailure)
          return draft(
            "blocked",
            "parser-configuration-incomplete",
            "configure-parser",
            described,
          );
        throw error;
      }
    }
    const describedFull = {
      method: "GET",
      endpoint: probe.endpoint,
      ...described,
    } as const;
    if (!options.authorized)
      return draft(
        "blocked",
        "probe-not-authorized",
        "confirm-or-use-json",
        describedFull,
      );
    try {
      const report = await probe.health(options.signal);
      this.checkCancelled(options.signal);
      return passedDraft({
        ...describedFull,
        checks: [
          "parser-healthy",
          "parser-release-3.4.4",
          "parser-protocol-2",
          ...(report.profile === null ? [] : ["parser-profile-declared"]),
        ],
        network_performed: true,
        may_consume_quota: false,
        authentication:
          parsing.connection_mode === "remote" ? "accepted" : "not-attempted",
      });
    } catch (error) {
      this.checkCancelled(options.signal);
      if (isProxyUnavailable(error))
        return draft("failed", "proxy-unavailable", "check-proxy", {
          ...describedFull,
          network_performed: true,
        });
      if (!(error instanceof MinerUHealthError)) throw error;
      const actions: Readonly<Record<string, string>> = {
        "parser-unhealthy": "check-parser-service",
        "parser-release-mismatch": "install-supported-parser-release",
        "parser-protocol-mismatch": "install-supported-parser-release",
        "parser-response-invalid": "check-parser-service",
        "parser-unreachable": "check-network-or-endpoint",
        "parser-redirect-refused": "fix-parser-base-url",
        "parser-credential-rejected": "set-credential",
        "parser-credential-unavailable": "set-credential",
      };
      const blocked =
        error.code === "parser-credential-unavailable" ? "blocked" : "failed";
      return draft(
        blocked,
        error.code,
        actions[error.code] ?? "check-parser-service",
        {
          ...describedFull,
          network_performed: error.code !== "parser-credential-unavailable",
          authentication:
            error.code === "parser-credential-rejected"
              ? "rejected"
              : "not-attempted",
        },
      );
    }
  }

  /* --------------------------- browser site ------------------------- */

  private async probeBrowserSite(
    accessKey: string,
    options: { readonly authorized: boolean; readonly signal?: AbortSignal },
  ): Promise<ProbeDraft> {
    this.checkCancelled(options.signal);
    const described = {
      provider: "browser",
      model: this.configuration.browser.model,
    } as const;
    if (!this.configuration.browser.enabled)
      return draft("skipped", "browser-disabled", "enable-browser", described);
    const accessKeys =
      this.seams.browser_site?.access_keys ??
      PRODUCTION_BROWSER_SITE_ACCESS_KEYS;
    if (!accessKeys.includes(accessKey))
      return draft(
        "unavailable",
        "browser-site-unsupported-target",
        "choose-approved-access-key",
        described,
      );
    if (!options.authorized)
      return draft(
        "blocked",
        "probe-not-authorized",
        "confirm-or-use-json",
        described,
      );
    const site =
      this.seams.browser_site ??
      (this.browserSitePromise ??=
        this.seams.browser_site_factory?.() ?? Promise.resolve(null));
    const resolvedSite = await site;
    if (resolvedSite === null)
      return draft(
        "unavailable",
        "browser-site-probe-unavailable",
        "browser-production-route-unavailable",
        described,
      );
    try {
      await resolvedSite.probe(accessKey, options.signal);
      this.checkCancelled(options.signal);
      return passedDraft({
        ...described,
        checks: ["headed-browser", "minimal-target-navigation"],
        network_performed: true,
        may_consume_quota: false,
        browser_launched: true,
      });
    } catch (error) {
      this.checkCancelled(options.signal);
      if (error instanceof ConfigurationProbeError) throw error;
      return draft(
        "failed",
        isProxyUnavailable(error)
          ? "proxy-unavailable"
          : "browser-site-unreachable",
        isProxyUnavailable(error) ? "check-proxy" : "retry-later",
        {
          ...described,
          network_performed:
            error instanceof BrowserSiteProbeError
              ? error.network_performed
              : true,
          browser_launched:
            error instanceof BrowserSiteProbeError
              ? error.browser_launched
              : true,
        },
      );
    }
  }

  /* ------------------------------- all ------------------------------ */

  private async probeAll(options: {
    readonly authorized: boolean;
    readonly signal?: AbortSignal;
  }): Promise<ProbeDraft> {
    const items: ConfigurationProbeResult[] = [];
    let started = this.now();
    items.push(
      this.item("search", null, await this.probeSearchAll(options), started),
    );
    started = this.now();
    items.push(this.item("download", null, this.probeDownloadAll(), started));
    started = this.now();
    items.push(
      this.item("parse", null, await this.probeParse(options), started),
    );
    started = this.now();
    items.push(
      this.item(
        "analyze",
        this.configuration.analyze.model ??
          effectiveDefaultModel(this.configuration),
        await this.probeAgentModel("analyze", null, false, options),
        started,
      ),
    );
    if (this.configuration.browser.enabled) {
      started = this.now();
      items.push(
        this.item(
          "browser-model",
          this.configuration.browser.model,
          await this.probeAgentModel("browser-model", null, true, options),
          started,
        ),
      );
    }
    // A Download probe cannot run, and the Browser Site probe is never implicit.
    const countable = items.filter((item) => item.owner !== "download");
    const outcome = aggregateOutcome(countable);
    const first = countable.find((item) => item.outcome !== "passed");
    const limitations = ["model-directory-not-probed"];
    if (this.configuration.browser.enabled)
      limitations.push("browser-site-requires-explicit-target");
    if (
      items.some(
        (item) => item.owner === "download" && item.outcome === "unavailable",
      )
    )
      limitations.push("download-probe-unavailable");
    return draft(
      outcome,
      outcome === "passed"
        ? null
        : (first?.reason ?? "configuration-test-incomplete"),
      outcome === "passed" ? null : (first?.action ?? "review-configuration"),
      {
        checks: items.map((item) => `${item.owner}:${item.outcome}`),
        results: items,
        limitations,
      },
    );
  }
}

/** The one admitted model-directory credential path. */
function issueCredentialGrantFor(
  credentials: CredentialBundle,
  provider: string,
  origin: string,
  local: boolean,
): string | null {
  if (local) return null;
  const grant = issueCredentialGrant(
    credentials,
    "model",
    provider,
    "api_key",
    origin,
    "model-directory",
  );
  return readCredential(
    credentials,
    grant,
    provider,
    "api_key",
    origin,
    "model-directory",
  );
}
