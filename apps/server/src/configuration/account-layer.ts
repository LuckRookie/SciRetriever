import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  NetworkConfigurationError,
  type ConfigurationReadiness,
} from "@sciretriever/contracts";
import { RestartAdmission } from "../application/restart-admission.js";
import { acquireFileLock } from "../storage/locking.js";
import {
  AccountCredentialSectionError,
  CredentialBoundaryError,
  composeLayeredCredentialBundle,
  editCredentialBundle,
  loadAccountCredentialBundle,
  loadCredentialBundle,
  publishCredentialText,
  removeAccountCredentialCategory,
  unlinkCredentialFile,
  type CredentialBundle,
} from "./credentials.js";
import {
  ConfigurationBoundaryError,
  configurationPath,
  parseConfigurationProjection,
  parseToml,
  readConfigurationBytes,
  type OrdinaryConfiguration,
} from "./index.js";
import { validateNetworkServiceDns } from "./network.js";
import {
  ConfigurationAdminOnlyError,
  ConfigurationOwnerError,
  TypeScriptConfigurationOwner,
  type ConfigurationSection,
  type ConfigurationServicesSource,
  type TypeScriptConfigurationDiff,
  type TypeScriptConfigurationSnapshot,
  type TypeScriptCredentialEdit,
} from "./owner.js";

export type AccountServiceCategory = "parsing" | "agents";

/** Allowed account-layer sections in spec §10.1. */
export const MEMBER_ALLOWED_SECTIONS = new Set<ConfigurationSection>([
  "parsing",
  "providers",
  "models",
  "analyze",
  "proofread",
  "tags",
]);

const ACCOUNT_TOP_LEVEL_KEYS = new Set<string>([
  "parsing",
  "providers",
  "models",
  "analyze",
  "proofread",
  "tags",
]);

const ACCOUNT_PARSING_FIELDS = new Set<string>([
  "base_url",
  "connection_mode",
  "model_identity",
  "remote_upload_authorized",
  "archive_profile",
]);

const ACCOUNT_ANALYZE_FIELDS = new Set<string>(["model"]);
const ACCOUNT_PROOFREAD_FIELDS = new Set<string>(["model"]);
const ACCOUNT_TAGS_FIELDS = new Set<string>([
  "model",
  "consolidation_model",
  "backfill_model",
]);

const AGENTS_SECTIONS = new Set<ConfigurationSection>([
  "providers",
  "models",
  "analyze",
  "proofread",
  "tags",
]);

const MAX_BYTES = 1_048_576;

export class AccountConfigurationError extends Error {
  readonly code = "account-configuration-invalid" as const;
  constructor(
    readonly reason: string,
    options?: { readonly cause?: unknown },
  ) {
    super(`account-configuration-invalid: ${reason}`, options);
    this.name = "AccountConfigurationError";
  }
}

export interface AccountLayerToml {
  readonly parsing?: Record<string, unknown>;
  readonly providers?: Record<string, unknown>;
  readonly models?: Record<string, unknown>;
  readonly analyze?: { readonly model?: string | null };
  readonly proofread?: { readonly model?: string | null };
  readonly tags?: {
    readonly model?: string | null;
    readonly consolidation_model?: string | null;
    readonly backfill_model?: string | null;
  };
}

export interface SynthesizedConfigurationResult {
  readonly configuration: OrdinaryConfiguration;
  readonly revision: string;
  readonly accountRevision: string;
  readonly services: ConfigurationServicesSource;
  readonly credentials: CredentialBundle;
  readonly accountLayer: AccountLayerToml | null;
  readonly accountCredentials: CredentialBundle;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function ownerOnly(mode: number, uid: number): boolean {
  return (
    typeof process.getuid === "function" &&
    uid === process.getuid() &&
    (mode & 0o777) === 0o600
  );
}

function ownerOnlyDirectory(mode: number, uid: number): boolean {
  return (
    typeof process.getuid === "function" &&
    uid === process.getuid() &&
    (mode & 0o777) === 0o700
  );
}

function parseRevision(value: unknown): string {
  if (
    typeof value !== "string" ||
    (value !== "missing" && !/^[0-9a-f]{64}$/u.test(value))
  ) {
    throw new ConfigurationOwnerError("configuration-invalid");
  }
  return value;
}

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ConfigurationOwnerError("configuration-cancelled");
  }
}

function serviceOrigin(baseUrl: string | null): string {
  if (baseUrl === null)
    throw new ConfigurationOwnerError("configuration-invalid");
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ConfigurationOwnerError("configuration-invalid");
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new ConfigurationOwnerError("configuration-invalid");
  }
  return parsed.origin;
}

/**
 * Strictly validate parsed account-layer config.toml against spec §10.1.
 * Never includes secret values in thrown errors.
 */
export function validateAccountLayerObject(
  raw: Record<string, unknown>,
): AccountLayerToml {
  for (const key of Object.keys(raw)) {
    if (!ACCOUNT_TOP_LEVEL_KEYS.has(key)) {
      throw new AccountConfigurationError(`disallowed section: ${key}`);
    }
  }
  let parsing: Record<string, unknown> | undefined;
  if (Object.hasOwn(raw, "parsing")) {
    if (!isRecord(raw.parsing)) {
      throw new AccountConfigurationError("section parsing must be a table");
    }
    for (const field of Object.keys(raw.parsing)) {
      if (!ACCOUNT_PARSING_FIELDS.has(field)) {
        throw new AccountConfigurationError(
          `disallowed field: parsing.${field}`,
        );
      }
    }
    // A member's own service must be remote (spec 10.1): loopback would let
    // a member point the server at services on the server itself.
    if (
      Object.hasOwn(raw.parsing, "connection_mode") &&
      raw.parsing.connection_mode !== "remote"
    ) {
      throw new AccountConfigurationError(
        "parsing.connection_mode must be remote",
      );
    }
    if (
      Object.hasOwn(raw.parsing, "base_url") &&
      raw.parsing.base_url !== null &&
      raw.parsing.base_url !== undefined
    ) {
      const url =
        typeof raw.parsing.base_url === "string"
          ? raw.parsing.base_url.trim()
          : "";
      if (!/^https:\/\//iu.test(url)) {
        throw new AccountConfigurationError("parsing.base_url must be https");
      }
    }
    if (raw.parsing.connection_mode === "remote") {
      const url =
        typeof raw.parsing.base_url === "string"
          ? raw.parsing.base_url.trim()
          : "";
      if (!/^https:\/\//iu.test(url)) {
        throw new AccountConfigurationError("parsing.base_url must be https");
      }
      if (
        typeof raw.parsing.model_identity !== "string" ||
        !raw.parsing.model_identity.trim()
      ) {
        throw new AccountConfigurationError(
          "parsing.model_identity is required for remote parsing",
        );
      }
    }
    parsing = { ...raw.parsing };
  }

  let providers: Record<string, unknown> | undefined;
  if (Object.hasOwn(raw, "providers")) {
    if (!isRecord(raw.providers)) {
      throw new AccountConfigurationError("section providers must be a table");
    }
    for (const [name, provider] of Object.entries(raw.providers)) {
      const url =
        isRecord(provider) && typeof provider.base_url === "string"
          ? provider.base_url.trim()
          : "";
      if (!/^https:\/\//iu.test(url)) {
        throw new AccountConfigurationError(
          `providers.${name}.base_url must be https`,
        );
      }
    }
    providers = { ...raw.providers };
  }

  let models: Record<string, unknown> | undefined;
  if (Object.hasOwn(raw, "models")) {
    if (!isRecord(raw.models)) {
      throw new AccountConfigurationError("section models must be a table");
    }
    models = { ...raw.models };
  }

  let analyze: { readonly model?: string | null } | undefined;
  if (Object.hasOwn(raw, "analyze")) {
    if (!isRecord(raw.analyze)) {
      throw new AccountConfigurationError("section analyze must be a table");
    }
    for (const field of Object.keys(raw.analyze)) {
      if (!ACCOUNT_ANALYZE_FIELDS.has(field)) {
        throw new AccountConfigurationError(
          `disallowed field: analyze.${field}`,
        );
      }
    }
    analyze = {
      ...(Object.hasOwn(raw.analyze, "model")
        ? { model: raw.analyze.model as string | null }
        : {}),
    };
  }

  let proofread: { readonly model?: string | null } | undefined;
  if (Object.hasOwn(raw, "proofread")) {
    if (!isRecord(raw.proofread)) {
      throw new AccountConfigurationError("section proofread must be a table");
    }
    for (const field of Object.keys(raw.proofread)) {
      if (!ACCOUNT_PROOFREAD_FIELDS.has(field)) {
        throw new AccountConfigurationError(
          `disallowed field: proofread.${field}`,
        );
      }
    }
    proofread = {
      ...(Object.hasOwn(raw.proofread, "model")
        ? { model: raw.proofread.model as string | null }
        : {}),
    };
  }

  let tags:
    | {
        readonly model?: string | null;
        readonly consolidation_model?: string | null;
        readonly backfill_model?: string | null;
      }
    | undefined;
  if (Object.hasOwn(raw, "tags")) {
    if (!isRecord(raw.tags)) {
      throw new AccountConfigurationError("section tags must be a table");
    }
    for (const field of Object.keys(raw.tags)) {
      if (!ACCOUNT_TAGS_FIELDS.has(field)) {
        throw new AccountConfigurationError(`disallowed field: tags.${field}`);
      }
    }
    tags = {
      ...(Object.hasOwn(raw.tags, "model")
        ? { model: raw.tags.model as string | null }
        : {}),
      ...(Object.hasOwn(raw.tags, "consolidation_model")
        ? {
            consolidation_model: raw.tags.consolidation_model as string | null,
          }
        : {}),
      ...(Object.hasOwn(raw.tags, "backfill_model")
        ? { backfill_model: raw.tags.backfill_model as string | null }
        : {}),
    };
  }

  const hasProviders =
    providers !== undefined && Object.keys(providers).length > 0;
  const hasAgentsFields =
    (models !== undefined && Object.keys(models).length > 0) ||
    (analyze !== undefined && Object.keys(analyze).length > 0) ||
    (proofread !== undefined && Object.keys(proofread).length > 0) ||
    (tags !== undefined && Object.keys(tags).length > 0);
  if (!hasProviders && hasAgentsFields) {
    throw new AccountConfigurationError(
      "agents configuration requires at least one account provider",
    );
  }

  return {
    ...(parsing !== undefined ? { parsing } : {}),
    ...(providers !== undefined && Object.keys(providers).length > 0
      ? { providers }
      : {}),
    ...(models !== undefined && Object.keys(models).length > 0
      ? { models }
      : {}),
    ...(analyze !== undefined && Object.keys(analyze).length > 0
      ? { analyze }
      : {}),
    ...(proofread !== undefined && Object.keys(proofread).length > 0
      ? { proofread }
      : {}),
    ...(tags !== undefined && Object.keys(tags).length > 0 ? { tags } : {}),
  };
}

export async function readAccountLayerConfig(accountHome: string): Promise<{
  readonly layer: AccountLayerToml | null;
  readonly revision: string;
  readonly exists: boolean;
}> {
  const dirPath = join(resolve(accountHome), ".sciretriever");
  try {
    await lstat(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { layer: null, revision: "missing", exists: false };
    }
    throw new AccountConfigurationError(
      "account config.toml failed file security check (permissions, symlink, or link count)",
      { cause: error },
    );
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await readConfigurationBytes(accountHome);
  } catch (error) {
    throw new AccountConfigurationError(
      "account config.toml failed file security check (permissions, symlink, or link count)",
      { cause: error },
    );
  }
  if (bytes === null) {
    return { layer: null, revision: "missing", exists: false };
  }
  let raw: Record<string, unknown>;
  try {
    raw = parseToml(bytes);
  } catch (error) {
    throw new AccountConfigurationError(
      "account config.toml has invalid TOML syntax",
      { cause: error },
    );
  }
  const layer = validateAccountLayerObject(raw);
  return {
    layer,
    revision: sha256Hex(bytes),
    exists: true,
  };
}

function buildSynthesizedPlainObject(
  systemConfig: OrdinaryConfiguration,
  accountHome: string,
  accountLayer: AccountLayerToml | null,
): {
  readonly plain: Record<string, unknown>;
  readonly services: ConfigurationServicesSource;
} {
  const lib = resolve(accountHome);
  const parsingSource =
    accountLayer !== null && accountLayer.parsing !== undefined
      ? ("account" as const)
      : ("system" as const);
  const agentsSource =
    accountLayer !== null &&
    accountLayer.providers !== undefined &&
    Object.keys(accountLayer.providers).length > 0
      ? ("account" as const)
      : ("system" as const);
  const services: ConfigurationServicesSource = Object.freeze({
    parsing: parsingSource,
    agents: agentsSource,
  });

  const parsing =
    parsingSource === "account"
      ? { ...accountLayer!.parsing }
      : { ...systemConfig.parsing };

  const providers: Record<string, unknown> =
    agentsSource === "account"
      ? { ...accountLayer!.providers }
      : { ...systemConfig.providers };

  const models: Record<string, unknown> =
    agentsSource === "account"
      ? { ...(accountLayer!.models ?? {}) }
      : { ...systemConfig.models };

  const analyze =
    agentsSource === "account"
      ? {
          ...systemConfig.analyze,
          model: accountLayer!.analyze?.model ?? null,
        }
      : { ...systemConfig.analyze };

  const proofread =
    agentsSource === "account"
      ? {
          ...systemConfig.proofread,
          model: accountLayer!.proofread?.model ?? null,
        }
      : { ...systemConfig.proofread };

  const tags =
    agentsSource === "account"
      ? {
          ...systemConfig.tags,
          model: accountLayer!.tags?.model ?? null,
          consolidation_model: accountLayer!.tags?.consolidation_model ?? null,
          backfill_model: accountLayer!.tags?.backfill_model ?? null,
        }
      : { ...systemConfig.tags };

  // Filter system via_proxy bindings that reference system-only providers or remote MinerU
  // when the account layer replaces that class, so synthesis doesn't falsely fail network validation.
  const viaProxy = {
    ...systemConfig.network.via_proxy,
    providers:
      agentsSource === "account"
        ? systemConfig.network.via_proxy.providers.filter((name) =>
            Object.hasOwn(providers, name),
          )
        : [...systemConfig.network.via_proxy.providers],
    mineru:
      parsingSource === "account"
        ? systemConfig.network.via_proxy.mineru &&
          parsing.connection_mode === "remote" &&
          typeof parsing.base_url === "string" &&
          parsing.base_url.trim().length > 0
        : systemConfig.network.via_proxy.mineru,
  };

  const sourcesMetadata: Record<string, unknown> = {
    mode: systemConfig.sources.metadata.mode,
    providers: [...systemConfig.sources.metadata.providers],
    ...(systemConfig.sources.metadata.limit !== undefined
      ? { limit: systemConfig.sources.metadata.limit }
      : {}),
    ...(systemConfig.sources.metadata.web_of_science !== null
      ? { "web-of-science": systemConfig.sources.metadata.web_of_science }
      : {}),
    ...(systemConfig.sources.metadata.crossref !== null
      ? { crossref: systemConfig.sources.metadata.crossref }
      : {}),
  };
  const sourcesAcquisition: Record<string, unknown> = {
    mode: systemConfig.sources.acquisition.mode,
    providers: [...systemConfig.sources.acquisition.providers],
    ...(systemConfig.sources.acquisition.limit !== undefined
      ? { limit: systemConfig.sources.acquisition.limit }
      : {}),
    ...(systemConfig.sources.acquisition.unpaywall !== null
      ? { unpaywall: systemConfig.sources.acquisition.unpaywall }
      : {}),
    ...(systemConfig.sources.acquisition.sci_hub !== null
      ? { "sci-hub": systemConfig.sources.acquisition.sci_hub }
      : {}),
  };

  const plain: Record<string, unknown> = {
    network: {
      proxy: systemConfig.network.proxy,
      via_proxy: viaProxy,
    },
    paths: {
      catalog_path: join(lib, ".sciretriever", "catalog.sqlite"),
      artifact_root: join(lib, ".sciretriever", "artifacts"),
    },
    sources: {
      ...(systemConfig.sources.publisher_aliases !== undefined
        ? { publisher_aliases: systemConfig.sources.publisher_aliases }
        : {}),
      metadata: sourcesMetadata,
      acquisition: sourcesAcquisition,
    },
    assets: {},
    parsing,
    providers,
    models,
    analyze,
    tags,
    proofread,
    translation: { ...systemConfig.translation },
    browser: {
      ...systemConfig.browser,
      policy_overrides: systemConfig.browser.policy_overrides.map((item) => ({
        ...item,
      })),
    },
    execution: { ...systemConfig.execution },
    library: { ...systemConfig.library },
    accounts: {
      ...systemConfig.accounts,
      model_weights: { ...systemConfig.accounts.model_weights },
    },
  };

  return { plain, services };
}

export function effectiveLayeredRevision(
  systemRevision: string,
  accountRevision: string,
): string {
  return sha256Hex(
    JSON.stringify({ system: systemRevision, account: accountRevision }),
  );
}

/**
 * Synthesize the effective runtime configuration and credential bundle from
 * system layer + account layer (spec §§10.1–10.2), then validate through the
 * standard Configuration parser.
 */
export async function synthesizeTwoLayerConfiguration(input: {
  readonly systemConfiguration: OrdinaryConfiguration;
  readonly systemRevision: string;
  readonly systemCredentials: CredentialBundle;
  readonly accountHome: string;
}): Promise<SynthesizedConfigurationResult> {
  const { layer: accountLayer, revision: accountRevision } =
    await readAccountLayerConfig(input.accountHome);
  let accountCredentials: CredentialBundle;
  try {
    accountCredentials = (await loadAccountCredentialBundle(input.accountHome))
      .bundle;
  } catch (error) {
    if (error instanceof AccountCredentialSectionError) {
      throw new AccountConfigurationError(error.reason, { cause: error });
    }
    throw new AccountConfigurationError(
      "account credentials.toml could not be loaded",
      { cause: error },
    );
  }

  const { plain, services } = buildSynthesizedPlainObject(
    input.systemConfiguration,
    input.accountHome,
    accountLayer,
  );

  let configuration: OrdinaryConfiguration;
  try {
    configuration = parseConfigurationProjection(plain, {
      allowExternalBrowserModel: services.agents === "account",
    });
  } catch (error) {
    if (error instanceof NetworkConfigurationError) {
      throw new AccountConfigurationError(
        `network validation failed: ${error.code}`,
        {
          cause: error,
        },
      );
    }
    if (error instanceof ConfigurationBoundaryError) {
      throw new AccountConfigurationError(
        "account configuration failed schema or model reference validation",
        { cause: error },
      );
    }
    throw error;
  }

  const credentials = composeLayeredCredentialBundle(
    input.systemCredentials,
    accountCredentials,
    services,
  );

  return {
    configuration,
    revision: effectiveLayeredRevision(input.systemRevision, accountRevision),
    accountRevision,
    services,
    credentials,
    accountLayer,
    accountCredentials,
  };
}

function tomlQuote(value: string): string {
  return JSON.stringify(value);
}

function tomlScalar(value: unknown): string {
  if (typeof value === "string") return tomlQuote(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  throw new ConfigurationOwnerError("configuration-invalid");
}

function writeTomlTable(
  lines: string[],
  path: readonly string[],
  record: Record<string, unknown>,
  allowEmptyTable = false,
): void {
  const entries = Object.entries(record).filter(
    ([, item]) => item !== null && item !== undefined,
  );
  if (!entries.length && !allowEmptyTable) return;
  lines.push(`[${path.map(tomlQuote).join(".")}]`);
  for (const [key, item] of entries) {
    lines.push(`${tomlQuote(key)} = ${tomlScalar(item)}`);
  }
  lines.push("");
}

/**
 * Render ONLY allowed account-layer sections/fields to TOML text.
 * Returns `null` when no account-layer sections remain (caller unlinks file).
 */
export function renderAccountLayerToml(layer: AccountLayerToml): string | null {
  const lines: string[] = [];
  if (layer.parsing !== undefined) {
    // Allow empty [parsing] table so an explicit account parsing section persists.
    writeTomlTable(lines, ["parsing"], layer.parsing, true);
  }
  if (layer.providers !== undefined) {
    for (const [provider, value] of Object.entries(layer.providers)) {
      if (isRecord(value)) {
        writeTomlTable(lines, ["providers", provider], value);
      }
    }
  }
  if (layer.models !== undefined) {
    for (const [modelRef, value] of Object.entries(layer.models)) {
      if (isRecord(value)) {
        writeTomlTable(lines, ["models", modelRef], value, true);
      }
    }
  }
  if (layer.analyze !== undefined) {
    writeTomlTable(lines, ["analyze"], layer.analyze);
  }
  if (layer.proofread !== undefined) {
    writeTomlTable(lines, ["proofread"], layer.proofread);
  }
  if (layer.tags !== undefined) {
    writeTomlTable(lines, ["tags"], layer.tags);
  }
  const text = lines.join("\n").trimEnd();
  return text.length > 0 ? `${text}\n` : null;
}

/** Atomically write or unlink `<accountHome>/.sciretriever/config.toml` (0700 dir, 0600 file). */
async function writeAccountLayerConfigFile(
  accountHome: string,
  text: string | null,
): Promise<void> {
  const root = resolve(accountHome);
  const directoryPath = join(root, ".sciretriever");
  const targetPath = configurationPath(root);
  if (text === null) {
    await unlink(targetPath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new ConfigurationOwnerError("configuration-invalid");
    });
    return;
  }
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength > MAX_BYTES) {
    throw new ConfigurationOwnerError("configuration-invalid");
  }
  await mkdir(directoryPath, { recursive: true, mode: 0o700 });
  let directory: Awaited<ReturnType<typeof open>> | undefined;
  let tempPath: string | undefined;
  try {
    directory = await open(
      directoryPath,
      fsConstants.O_RDONLY |
        (fsConstants.O_DIRECTORY ?? 0) |
        (fsConstants.O_NOFOLLOW ?? 0),
    );
    const dirStat = await directory.stat();
    if (
      !dirStat.isDirectory() ||
      !ownerOnlyDirectory(dirStat.mode, dirStat.uid)
    ) {
      throw new ConfigurationOwnerError("configuration-invalid");
    }
    const existing = await lstat(targetPath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (
      existing &&
      (!existing.isFile() ||
        existing.isSymbolicLink() ||
        existing.nlink !== 1 ||
        !ownerOnly(existing.mode, existing.uid))
    ) {
      throw new ConfigurationOwnerError("configuration-invalid");
    }
    tempPath = join(directoryPath, `.config-${randomUUID()}.tmp`);
    const staged = await open(
      tempPath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      await staged.write(bytes);
      await staged.sync();
    } finally {
      await staged.close();
    }
    await rename(tempPath, targetPath);
    tempPath = undefined;
    await directory.sync();
  } catch (error) {
    if (error instanceof ConfigurationOwnerError) throw error;
    throw new ConfigurationOwnerError("configuration-invalid");
  } finally {
    if (tempPath) await unlink(tempPath).catch(() => undefined);
    await directory?.close().catch(() => undefined);
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function diffObject(
  before: unknown,
  after: unknown,
  prefix: string,
  out: string[],
): void {
  if (Object.is(before, after)) return;
  if (Array.isArray(before) || Array.isArray(after)) {
    if (JSON.stringify(before) !== JSON.stringify(after)) out.push(prefix);
    return;
  }
  if (isRecord(before) && isRecord(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of [...keys].sort()) {
      diffObject(before[key], after[key], `${prefix}.${key}`, out);
    }
    return;
  }
  out.push(prefix);
}

/**
 * Two-layer configuration owner for isolated member libraries (spec §10).
 * Reads synthesize system layer + account layer; member writes target ONLY
 * `<accountHome>/.sciretriever/{config.toml,credentials.toml}` for the two
 * permitted service classes (`parsing` and `agents`), and reject all system-only
 * mutations with `ConfigurationAdminOnlyError` (`403 admin-only`).
 */
export class LayeredConfigurationOwner extends TypeScriptConfigurationOwner {
  readonly systemOwner: TypeScriptConfigurationOwner;
  readonly accountHome: string;

  constructor(
    readonly systemHome: string,
    accountHome: string,
    networkResolver?: import("../network/policy.js").Resolver,
  ) {
    super(resolve(systemHome), networkResolver);
    const resolvedAccount = resolve(accountHome);
    if (!resolvedAccount.startsWith("/")) {
      throw new ConfigurationOwnerError("configuration-invalid");
    }
    this.accountHome = resolvedAccount;
    this.systemOwner = new TypeScriptConfigurationOwner(
      resolve(systemHome),
      networkResolver,
    );
  }

  override async admit<T>(work: () => Promise<T>): Promise<T> {
    await mkdir(join(this.accountHome, ".sciretriever"), {
      recursive: true,
      mode: 0o700,
    });
    return new RestartAdmission(this.accountHome).newWork(work);
  }

  private async synthesizeCurrent(signal?: AbortSignal): Promise<
    SynthesizedConfigurationResult & {
      readonly systemSnapshot: TypeScriptConfigurationSnapshot;
      readonly systemCredentials: CredentialBundle;
    }
  > {
    checkCancelled(signal);
    const systemSnapshot = await this.systemOwner.read(signal);
    const systemCredentials = await loadCredentialBundle(this.systemHome);
    const synth = await synthesizeTwoLayerConfiguration({
      systemConfiguration: systemSnapshot.configuration,
      systemRevision: systemSnapshot.revision,
      systemCredentials,
      accountHome: this.accountHome,
    });
    return { ...synth, systemSnapshot, systemCredentials };
  }

  override async read(
    signal?: AbortSignal,
  ): Promise<TypeScriptConfigurationSnapshot> {
    const current = await this.synthesizeCurrent(signal);
    return {
      revision: current.revision,
      configuration: current.configuration,
      services: current.services,
    };
  }

  override async loadCredentials(
    signal?: AbortSignal,
  ): Promise<CredentialBundle> {
    const current = await this.synthesizeCurrent(signal);
    return current.credentials;
  }

  override async diff(
    payload: string,
    baseline: string,
    signal?: AbortSignal,
  ): Promise<TypeScriptConfigurationDiff> {
    checkCancelled(signal);
    if (
      typeof payload !== "string" ||
      Buffer.byteLength(payload, "utf8") > MAX_BYTES
    ) {
      throw new ConfigurationOwnerError("configuration-invalid");
    }
    const current = await this.synthesizeCurrent(signal);
    if (parseRevision(baseline) !== current.revision) {
      throw new ConfigurationOwnerError("configuration-conflict");
    }
    let candidate: OrdinaryConfiguration;
    try {
      candidate = parseConfigurationProjection(parseToml(payload), {
        allowExternalBrowserModel: current.services.agents === "account",
      });
    } catch {
      throw new ConfigurationOwnerError("configuration-invalid");
    }
    await validateNetworkServiceDns(
      candidate.network,
      candidate,
      this.networkResolver,
    );
    checkCancelled(signal);
    const changedFields: string[] = [];
    for (const section of [
      "network",
      "paths",
      "sources",
      "providers",
      "models",
      "tags",
      "proofread",
      "analyze",
      "browser",
      "parsing",
    ] as const) {
      diffObject(
        current.configuration[section],
        candidate[section],
        section,
        changedFields,
      );
    }
    return {
      revision: current.revision,
      configuration: candidate,
      services: current.services,
      changed_fields: Object.freeze(changedFields.sort()),
    };
  }

  private assertMemberSectionsAllowed(
    sections: readonly ConfigurationSection[],
  ): void {
    if (sections.length === 0 || new Set(sections).size !== sections.length) {
      throw new ConfigurationOwnerError("configuration-invalid");
    }
    for (const section of sections) {
      if (!MEMBER_ALLOWED_SECTIONS.has(section)) {
        throw new ConfigurationAdminOnlyError(
          `member cannot modify system section: ${section}`,
        );
      }
    }
  }

  private buildNextAccountLayerFromRaw(
    rawCandidate: Record<string, unknown>,
    sections: readonly ConfigurationSection[],
    current: Awaited<
      ReturnType<LayeredConfigurationOwner["synthesizeCurrent"]>
    >,
  ): AccountLayerToml {
    const sys = current.systemSnapshot.configuration;
    const prev: AccountLayerToml = current.accountLayer ?? {};
    const sectionSet = new Set(sections);

    // Check no system-only fields inside analyze/proofread/tags are being modified.
    if (sectionSet.has("analyze") && isRecord(rawCandidate.analyze)) {
      for (const [field, val] of Object.entries(rawCandidate.analyze)) {
        if (field === "model") continue;
        const sysVal = (sys.analyze as unknown as Record<string, unknown>)[
          field
        ];
        if (val !== undefined && !sameValue(val, sysVal)) {
          throw new ConfigurationAdminOnlyError(
            `member cannot modify system field: analyze.${field}`,
          );
        }
      }
    }
    if (sectionSet.has("proofread") && isRecord(rawCandidate.proofread)) {
      for (const [field, val] of Object.entries(rawCandidate.proofread)) {
        if (field === "model") continue;
        const sysVal = (sys.proofread as unknown as Record<string, unknown>)[
          field
        ];
        if (val !== undefined && !sameValue(val, sysVal)) {
          throw new ConfigurationAdminOnlyError(
            `member cannot modify system field: proofread.${field}`,
          );
        }
      }
    }
    if (sectionSet.has("tags") && isRecord(rawCandidate.tags)) {
      for (const [field, val] of Object.entries(rawCandidate.tags)) {
        if (ACCOUNT_TAGS_FIELDS.has(field)) continue;
        const sysVal = (sys.tags as unknown as Record<string, unknown>)[field];
        if (val !== undefined && !sameValue(val, sysVal)) {
          throw new ConfigurationAdminOnlyError(
            `member cannot modify system field: tags.${field}`,
          );
        }
      }
    }

    const editingAgents = sections.some((s) => AGENTS_SECTIONS.has(s));
    if (
      editingAgents &&
      current.services.agents === "system" &&
      !sectionSet.has("providers")
    ) {
      throw new ConfigurationAdminOnlyError(
        "configure account providers before editing Agents role bindings",
      );
    }

    let nextParsing = prev.parsing;
    if (sectionSet.has("parsing")) {
      const pRaw = rawCandidate.parsing;
      if (pRaw !== undefined && !isRecord(pRaw)) {
        throw new ConfigurationOwnerError("configuration-invalid");
      }
      const nextP: Record<string, unknown> = {};
      if (isRecord(pRaw)) {
        for (const [field, val] of Object.entries(pRaw)) {
          if (!ACCOUNT_PARSING_FIELDS.has(field)) {
            throw new ConfigurationOwnerError("configuration-invalid");
          }
          if (val !== undefined && val !== null) nextP[field] = val;
        }
      }
      nextParsing = nextP;
    }

    let nextProviders = prev.providers;
    let nextModels = prev.models;
    let nextAnalyze = prev.analyze;
    let nextProofread = prev.proofread;
    let nextTags = prev.tags;

    if (sectionSet.has("providers")) {
      const prRaw = rawCandidate.providers;
      if (prRaw !== undefined && !isRecord(prRaw)) {
        throw new ConfigurationOwnerError("configuration-invalid");
      }
      nextProviders =
        isRecord(prRaw) && Object.keys(prRaw).length > 0
          ? { ...prRaw }
          : undefined;
    }
    if (sectionSet.has("models")) {
      const mRaw = rawCandidate.models;
      if (mRaw !== undefined && !isRecord(mRaw)) {
        throw new ConfigurationOwnerError("configuration-invalid");
      }
      nextModels =
        isRecord(mRaw) && Object.keys(mRaw).length > 0
          ? { ...mRaw }
          : undefined;
    }
    if (sectionSet.has("analyze")) {
      const aRaw = rawCandidate.analyze;
      if (aRaw !== undefined && !isRecord(aRaw)) {
        throw new ConfigurationOwnerError("configuration-invalid");
      }
      const model =
        isRecord(aRaw) && aRaw.model !== undefined && aRaw.model !== null
          ? (aRaw.model as string)
          : null;
      nextAnalyze = model !== null ? { model } : undefined;
    }
    if (sectionSet.has("proofread")) {
      const prfRaw = rawCandidate.proofread;
      if (prfRaw !== undefined && !isRecord(prfRaw)) {
        throw new ConfigurationOwnerError("configuration-invalid");
      }
      const model =
        isRecord(prfRaw) && prfRaw.model !== undefined && prfRaw.model !== null
          ? (prfRaw.model as string)
          : null;
      nextProofread = model !== null ? { model } : undefined;
    }
    if (sectionSet.has("tags")) {
      const tRaw = rawCandidate.tags;
      if (tRaw !== undefined && !isRecord(tRaw)) {
        throw new ConfigurationOwnerError("configuration-invalid");
      }
      const entry: Record<string, string> = {};
      if (isRecord(tRaw)) {
        for (const field of ACCOUNT_TAGS_FIELDS) {
          const val = tRaw[field];
          if (val !== undefined && val !== null) {
            if (typeof val !== "string") {
              throw new ConfigurationOwnerError("configuration-invalid");
            }
            entry[field] = val;
          }
        }
      }
      nextTags = Object.keys(entry).length > 0 ? entry : undefined;
    }

    const candidateLayer: Record<string, unknown> = {
      ...(nextParsing !== undefined ? { parsing: nextParsing } : {}),
      ...(nextProviders !== undefined ? { providers: nextProviders } : {}),
      ...(nextModels !== undefined ? { models: nextModels } : {}),
      ...(nextAnalyze !== undefined ? { analyze: nextAnalyze } : {}),
      ...(nextProofread !== undefined ? { proofread: nextProofread } : {}),
      ...(nextTags !== undefined ? { tags: nextTags } : {}),
    };
    try {
      return validateAccountLayerObject(candidateLayer);
    } catch (error) {
      throw new ConfigurationOwnerError(
        "configuration-invalid",
        error instanceof AccountConfigurationError ? error.reason : undefined,
      );
    }
  }

  override async publish(
    payload: string,
    baseline: string,
    sections: readonly ConfigurationSection[],
    signal?: AbortSignal,
    heldLock?: import("../storage/locking.js").FileLock,
  ): Promise<TypeScriptConfigurationSnapshot> {
    this.assertMemberSectionsAllowed(sections);
    checkCancelled(signal);
    if (
      typeof payload !== "string" ||
      Buffer.byteLength(payload, "utf8") > MAX_BYTES
    ) {
      throw new ConfigurationOwnerError("configuration-invalid");
    }
    let rawCandidate: Record<string, unknown>;
    try {
      rawCandidate = parseToml(payload);
    } catch {
      throw new ConfigurationOwnerError("configuration-invalid");
    }
    return this.publishRawCandidate(
      rawCandidate,
      baseline,
      sections,
      signal,
      heldLock,
    );
  }

  override async publishConfiguration(
    configuration: unknown,
    baseline: string,
    sections: readonly ConfigurationSection[],
    signal?: AbortSignal,
  ): Promise<TypeScriptConfigurationSnapshot> {
    this.assertMemberSectionsAllowed(sections);
    if (!isRecord(configuration)) {
      throw new ConfigurationOwnerError("configuration-invalid");
    }
    return this.publishRawCandidate(configuration, baseline, sections, signal);
  }

  private async publishRawCandidate(
    rawCandidate: Record<string, unknown>,
    baseline: string,
    sections: readonly ConfigurationSection[],
    signal?: AbortSignal,
    heldLock?: import("../storage/locking.js").FileLock,
  ): Promise<TypeScriptConfigurationSnapshot> {
    if (!heldLock) {
      return this.admit(async () => {
        const lock = await acquireFileLock(this.accountHome, "configuration");
        try {
          return await this.publishRawCandidate(
            rawCandidate,
            baseline,
            sections,
            signal,
            lock,
          );
        } finally {
          await lock.release();
        }
      });
    }
    checkCancelled(signal);
    const expected = parseRevision(baseline);
    const current = await this.synthesizeCurrent(signal);
    if (current.revision !== expected) {
      throw new ConfigurationOwnerError("configuration-conflict");
    }
    const nextLayer = this.buildNextAccountLayerFromRaw(
      rawCandidate,
      sections,
      current,
    );
    const { plain, services } = buildSynthesizedPlainObject(
      current.systemSnapshot.configuration,
      this.accountHome,
      nextLayer,
    );
    let validated: OrdinaryConfiguration;
    try {
      validated = parseConfigurationProjection(plain, {
        allowExternalBrowserModel: services.agents === "account",
      });
    } catch (error) {
      if (error instanceof NetworkConfigurationError) throw error;
      throw new ConfigurationOwnerError("configuration-invalid");
    }
    await validateNetworkServiceDns(
      validated.network,
      validated,
      this.networkResolver,
    );
    checkCancelled(signal);

    // Re-serialize strictly from the validated fields so values are normalized/NFC.
    const normalizedLayer: AccountLayerToml = {
      ...(services.parsing === "account"
        ? {
            parsing: {
              archive_profile: validated.parsing.archive_profile,
              ...(validated.parsing.base_url !== null
                ? { base_url: validated.parsing.base_url }
                : {}),
              ...(validated.parsing.connection_mode !== null
                ? { connection_mode: validated.parsing.connection_mode }
                : {}),
              ...(validated.parsing.model_identity !== null
                ? { model_identity: validated.parsing.model_identity }
                : {}),
              ...(validated.parsing.remote_upload_authorized
                ? { remote_upload_authorized: true }
                : {}),
            },
          }
        : {}),
      ...(services.agents === "account"
        ? {
            providers: Object.fromEntries(
              Object.entries(validated.providers).map(([k, v]) => [
                k,
                { api: v.api, base_url: v.base_url },
              ]),
            ),
            ...(Object.keys(validated.models).length > 0
              ? {
                  models: Object.fromEntries(
                    Object.entries(validated.models).map(([k, v]) => [
                      k,
                      {
                        reasoning: v.reasoning,
                        image: v.image,
                        stream: v.stream,
                      },
                    ]),
                  ),
                }
              : {}),
            ...(validated.analyze.model !== null
              ? { analyze: { model: validated.analyze.model } }
              : {}),
            ...(validated.proofread.model !== null
              ? { proofread: { model: validated.proofread.model } }
              : {}),
            ...(validated.tags.model !== null ||
            validated.tags.consolidation_model !== null ||
            validated.tags.backfill_model !== null
              ? {
                  tags: {
                    ...(validated.tags.model !== null
                      ? { model: validated.tags.model }
                      : {}),
                    ...(validated.tags.consolidation_model !== null
                      ? {
                          consolidation_model:
                            validated.tags.consolidation_model,
                        }
                      : {}),
                    ...(validated.tags.backfill_model !== null
                      ? { backfill_model: validated.tags.backfill_model }
                      : {}),
                  },
                }
              : {}),
          }
        : {}),
    };

    const rendered = renderAccountLayerToml(normalizedLayer);
    await writeAccountLayerConfigFile(this.accountHome, rendered);
    return this.read(signal);
  }

  override async credential(
    edit: TypeScriptCredentialEdit,
    baseline: string,
    signal?: AbortSignal,
  ): Promise<ConfigurationReadiness> {
    if (
      !isRecord(edit) ||
      (edit.namespace !== "mineru" && edit.namespace !== "model")
    ) {
      throw new ConfigurationAdminOnlyError(
        "member can only modify account parsing or model provider credentials",
      );
    }
    const editRecord = edit as unknown as Record<string, unknown>;
    const kind = editRecord.kind;
    if (
      typeof editRecord.target !== "string" ||
      !editRecord.target.trim() ||
      (kind !== "keep" && kind !== "remove" && kind !== "set")
    ) {
      throw new ConfigurationOwnerError("configuration-invalid");
    }
    const expectedKeys =
      kind === "set"
        ? ["kind", "namespace", "target", "value"]
        : ["kind", "namespace", "target"];
    if (Object.keys(editRecord).sort().join() !== expectedKeys.join()) {
      throw new ConfigurationOwnerError("configuration-invalid");
    }
    if (kind === "set" && typeof editRecord.value !== "string") {
      throw new ConfigurationOwnerError("configuration-invalid");
    }
    return this.admit(async () => {
      checkCancelled(signal);
      const expected = parseRevision(baseline);
      const lock = await acquireFileLock(this.accountHome, "configuration");
      try {
        const current = await this.synthesizeCurrent(signal);
        if (current.revision !== expected) {
          throw new ConfigurationOwnerError("configuration-conflict");
        }
        if (
          edit.namespace === "mineru" &&
          current.services.parsing !== "account"
        ) {
          throw new ConfigurationAdminOnlyError(
            "parsing service uses system configuration",
          );
        }
        if (
          edit.namespace === "model" &&
          current.services.agents !== "account"
        ) {
          throw new ConfigurationAdminOnlyError(
            "agents service uses system configuration",
          );
        }
        let origin: string | undefined;
        if (edit.namespace === "model" && edit.kind === "set") {
          const provider = current.configuration.providers[edit.target];
          if (!provider) {
            throw new ConfigurationOwnerError("configuration-invalid");
          }
          origin = serviceOrigin(provider.base_url);
        } else if (edit.namespace === "mineru" && edit.kind === "set") {
          origin = serviceOrigin(current.configuration.parsing.base_url);
        }
        const bytes = editCredentialBundle(
          current.accountCredentials,
          edit,
          origin,
        );
        if (bytes !== null) {
          if (bytes.byteLength === 0) {
            await unlinkCredentialFile(this.accountHome);
          } else {
            await publishCredentialText(this.accountHome, bytes);
          }
        }
      } catch (error) {
        if (error instanceof CredentialBoundaryError) {
          throw new ConfigurationOwnerError("configuration-invalid");
        }
        throw error;
      } finally {
        await lock.release();
      }
      return this.status(signal);
    });
  }

  /**
   * Delete one account-layer service class (`parsing` or `agents`), including
   * its credentials, switching back to the unified system configuration (spec §10.3–10.4).
   */
  async resetAccountService(
    category: AccountServiceCategory,
    baseline: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly snapshot: TypeScriptConfigurationSnapshot;
    readonly status: ConfigurationReadiness;
  }> {
    if (category !== "parsing" && category !== "agents") {
      throw new ConfigurationOwnerError("configuration-invalid");
    }
    return this.admit(async () => {
      checkCancelled(signal);
      const expected = parseRevision(baseline);
      const lock = await acquireFileLock(this.accountHome, "configuration");
      try {
        const current = await this.synthesizeCurrent(signal);
        if (current.revision !== expected) {
          throw new ConfigurationOwnerError("configuration-conflict");
        }
        const prev = current.accountLayer ?? {};
        const nextLayer: AccountLayerToml =
          category === "parsing"
            ? {
                ...(prev.providers !== undefined
                  ? { providers: prev.providers }
                  : {}),
                ...(prev.models !== undefined ? { models: prev.models } : {}),
                ...(prev.analyze !== undefined
                  ? { analyze: prev.analyze }
                  : {}),
                ...(prev.proofread !== undefined
                  ? { proofread: prev.proofread }
                  : {}),
                ...(prev.tags !== undefined ? { tags: prev.tags } : {}),
              }
            : {
                ...(prev.parsing !== undefined
                  ? { parsing: prev.parsing }
                  : {}),
              };
        const nextConfigText = renderAccountLayerToml(nextLayer);
        await writeAccountLayerConfigFile(this.accountHome, nextConfigText);

        const nextCredBytes = removeAccountCredentialCategory(
          current.accountCredentials,
          category,
        );
        if (nextCredBytes === null) {
          await unlinkCredentialFile(this.accountHome);
        } else {
          await publishCredentialText(this.accountHome, nextCredBytes);
        }
      } finally {
        await lock.release();
      }
      const nextSnapshot = await this.read(signal);
      const nextStatus = await this.status(signal);
      return { snapshot: nextSnapshot, status: nextStatus };
    });
  }
}

export type AccountServiceResetScope = AccountServiceCategory | "all";

/**
 * Portal-side recovery helper: remove account-layer service configuration and
 * credentials directly on disk without requiring a running library worker and
 * without exposing or returning any file/secret contents.
 *
 * When `category === "all"`, unlinks both files directly without reading them.
 * When `category` is `"agents"` or `"parsing"`, strips only that category; if
 * a file is corrupted/unparseable, unlinks it so a broken file can never lock
 * the account out.
 */
export async function resetAccountServiceFilesOnDisk(
  libraryHome: string,
  category: AccountServiceResetScope,
  options: { readonly systemHome?: string } = {},
): Promise<void> {
  const resolvedLib = resolve(libraryHome);
  if (
    options.systemHome !== undefined &&
    resolvedLib === resolve(options.systemHome)
  ) {
    throw new Error("system-library-not-resettable");
  }
  await mkdir(join(resolvedLib, ".sciretriever"), {
    recursive: true,
    mode: 0o700,
  });
  const lock = await acquireFileLock(resolvedLib, "configuration");
  try {
    if (category === "all") {
      await unlink(configurationPath(resolvedLib)).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      });
      await unlinkCredentialFile(resolvedLib);
      return;
    }

    // Remove only the requested category from config.toml; unlink if corrupted.
    let parsedConfig: AccountLayerToml | null | "corrupted" = null;
    try {
      const read = await readAccountLayerConfig(resolvedLib);
      parsedConfig = read.layer;
    } catch {
      parsedConfig = "corrupted";
    }
    if (parsedConfig === "corrupted") {
      await unlink(configurationPath(resolvedLib)).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      });
    } else if (parsedConfig !== null) {
      const nextLayer: AccountLayerToml =
        category === "parsing"
          ? {
              ...(parsedConfig.providers !== undefined
                ? { providers: parsedConfig.providers }
                : {}),
              ...(parsedConfig.models !== undefined
                ? { models: parsedConfig.models }
                : {}),
              ...(parsedConfig.analyze !== undefined
                ? { analyze: parsedConfig.analyze }
                : {}),
              ...(parsedConfig.proofread !== undefined
                ? { proofread: parsedConfig.proofread }
                : {}),
              ...(parsedConfig.tags !== undefined
                ? { tags: parsedConfig.tags }
                : {}),
            }
          : {
              ...(parsedConfig.parsing !== undefined
                ? { parsing: parsedConfig.parsing }
                : {}),
            };
      await writeAccountLayerConfigFile(
        resolvedLib,
        renderAccountLayerToml(nextLayer),
      );
    }

    // Remove only the requested category from credentials.toml; unlink if corrupted.
    let parsedCreds:
      | { readonly bundle: CredentialBundle; readonly exists: boolean }
      | "corrupted";
    try {
      parsedCreds = await loadAccountCredentialBundle(resolvedLib);
    } catch {
      parsedCreds = "corrupted";
    }
    if (parsedCreds === "corrupted") {
      await unlinkCredentialFile(resolvedLib);
    } else if (parsedCreds.exists) {
      const nextCredBytes = removeAccountCredentialCategory(
        parsedCreds.bundle,
        category,
      );
      if (nextCredBytes === null) {
        await unlinkCredentialFile(resolvedLib);
      } else {
        await publishCredentialText(resolvedLib, nextCredBytes);
      }
    }
  } finally {
    await lock.release();
  }
}
