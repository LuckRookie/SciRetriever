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
  bundlePreview,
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
  effectiveDefaultModel,
  parseConfigurationProjection,
  parseToml,
  readConfigurationBytes,
  type ModelConfig,
  type OrdinaryConfiguration,
} from "./index.js";
import { validateNetworkServiceDns } from "./network.js";
import {
  ConfigurationAdminOnlyError,
  ConfigurationOwnerError,
  TypeScriptConfigurationOwner,
  type AdminDefaultModelState,
  type AvailableModelEntry,
  type ConfigurationSection,
  type ConfigurationServicesSource,
  type ModelAssignmentEntry,
  type ModelWork,
  type ParsingAssignmentState,
  type TypeScriptConfigurationDiff,
  type TypeScriptConfigurationSnapshot,
  type TypeScriptCredentialEdit,
} from "./owner.js";
import {
  readServiceProbeState,
  type ServiceProbeState,
} from "./service-probe-state.js";

export type AccountServiceCategory = "parsing" | "agents";
export type AccountServiceResetScope = AccountServiceCategory | "all";
export type AccountParsingSource = "shared" | "own";

/** Prefix for referencing an admin-shared model in account-layer config & APIs (ADR 0082 / spec §10.2). */
export const SHARED_MODEL_PREFIX = "shared:";

/**
 * Reserved deterministic internal provider prefix used ONLY inside synthesized
 * runtime configurations for shared system models (spec §10.3).
 * Never written to disk, never exposed in member HTTP responses, traces, or logs.
 */
export const INTERNAL_SHARED_PROVIDER_PREFIX = "sr-sys-shared-";

/** Allowed account-layer sections in spec §10.2. */
export const MEMBER_ALLOWED_SECTIONS = new Set<ConfigurationSection>([
  "parsing",
  "providers",
  "models",
  "defaults",
  "analyze",
  "proofread",
  "tags",
]);

const ACCOUNT_TOP_LEVEL_KEYS = new Set<string>([
  "parsing",
  "providers",
  "models",
  "defaults",
  "analyze",
  "proofread",
  "tags",
]);

const ACCOUNT_PARSING_FIELDS = new Set<string>([
  "source",
  "base_url",
  "connection_mode",
  "model_identity",
  "remote_upload_authorized",
  "archive_profile",
]);

const ACCOUNT_MODEL_FIELDS = new Set<string>(["reasoning", "image", "stream"]);
const ACCOUNT_DEFAULTS_FIELDS = new Set<string>(["model"]);
const ACCOUNT_ANALYZE_FIELDS = new Set<string>(["model"]);
const ACCOUNT_PROOFREAD_FIELDS = new Set<string>(["model"]);
const ACCOUNT_TAGS_FIELDS = new Set<string>([
  "model",
  "consolidation_model",
  "backfill_model",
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
  readonly defaults?: { readonly model?: string | null };
  readonly analyze?: { readonly model?: string | null };
  readonly proofread?: { readonly model?: string | null };
  readonly tags?: {
    readonly model?: string | null;
    readonly consolidation_model?: string | null;
    readonly backfill_model?: string | null;
  };
}

export interface InternalSharedModelInfo {
  readonly internalRef: string;
  readonly internalProvider: string;
  readonly systemRef: string;
  readonly displayRef: string;
  readonly sysProvider: string;
  readonly model: string;
}

export interface ResolvedAccountServicePlan {
  readonly assignments: readonly ModelAssignmentEntry[];
  readonly admin_default: AdminDefaultModelState;
  readonly parsing: ParsingAssignmentState;
  readonly runtimeDefaultModel: string | null;
  readonly runtimeWorkModels: Readonly<Record<ModelWork, string | null>>;
  /** Map from internal runtime provider name -> system provider name. */
  readonly sharedProviders: ReadonlyMap<string, string>;
  /** Map from internal runtime model ref -> shared model mapping metadata. */
  readonly internalToSharedModels: ReadonlyMap<string, InternalSharedModelInfo>;
  /** Derived legacy `{parsing, agents}` summary for backwards-compatible consumers. */
  readonly services: ConfigurationServicesSource;
}

export interface SynthesizedConfigurationResult {
  readonly configuration: OrdinaryConfiguration;
  readonly revision: string;
  readonly accountRevision: string;
  readonly services: ConfigurationServicesSource;
  readonly assignments: readonly ModelAssignmentEntry[];
  readonly admin_default: AdminDefaultModelState;
  readonly parsing: ParsingAssignmentState;
  readonly sharedProviders: ReadonlyMap<string, string>;
  readonly internalToSharedModels: ReadonlyMap<string, InternalSharedModelInfo>;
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

function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function normalizeProviderNameBasic(value: string): string | null {
  if (!/^[a-z][a-z0-9-]{0,127}$/u.test(value)) return null;
  return value;
}

function normalizeBareModelRef(value: string): string | null {
  const normalized = value.normalize("NFC");
  const separator = normalized.indexOf("/");
  if (separator <= 0) return null;
  const provider = normalizeProviderNameBasic(normalized.slice(0, separator));
  if (!provider) return null;
  const model = normalized.slice(separator + 1);
  if (
    !model ||
    model.length > 512 ||
    hasControl(model) ||
    model.trim() !== model ||
    Buffer.byteLength(normalized, "utf8") > 641
  ) {
    return null;
  }
  return `${provider}/${model}`;
}

export function parseAccountModelSelection(raw: string):
  | {
      readonly kind: "shared";
      readonly systemRef: string;
      readonly displayRef: string;
    }
  | {
      readonly kind: "own";
      readonly ownRef: string;
      readonly displayRef: string;
    }
  | null {
  if (typeof raw !== "string") return null;
  if (raw.startsWith(SHARED_MODEL_PREFIX)) {
    const normalized = normalizeBareModelRef(
      raw.slice(SHARED_MODEL_PREFIX.length),
    );
    if (!normalized) return null;
    return {
      kind: "shared",
      systemRef: normalized,
      displayRef: `${SHARED_MODEL_PREFIX}${normalized}`,
    };
  }
  const normalized = normalizeBareModelRef(raw);
  if (!normalized) return null;
  if (normalized.startsWith(INTERNAL_SHARED_PROVIDER_PREFIX)) return null;
  return {
    kind: "own",
    ownRef: normalized,
    displayRef: normalized,
  };
}

/** Deterministic process-internal provider name for an admin-shared provider. */
export function toInternalSharedProvider(sysProvider: string): string {
  const direct = `${INTERNAL_SHARED_PROVIDER_PREFIX}${sysProvider}`;
  if (direct.length <= 128 && /^[a-z][a-z0-9-]{0,127}$/u.test(direct)) {
    return direct;
  }
  return `${INTERNAL_SHARED_PROVIDER_PREFIX}${sha256Hex(sysProvider).slice(0, 16)}`;
}

export function isInternalSharedProvider(providerName: string): boolean {
  return providerName.startsWith(INTERNAL_SHARED_PROVIDER_PREFIX);
}

function ownerOnly(mode: number, uid: number): boolean {
  return (
    process.platform === "win32" ||
    (typeof process.getuid === "function" &&
      uid === process.getuid() &&
      (mode & 0o777) === 0o600)
  );
}

function ownerOnlyDirectory(mode: number, uid: number): boolean {
  return (
    process.platform === "win32" ||
    (typeof process.getuid === "function" &&
      uid === process.getuid() &&
      (mode & 0o777) === 0o700)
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

function hasOwnParsingFields(
  parsing: Record<string, unknown> | undefined,
): boolean {
  if (!parsing) return false;
  return (
    (typeof parsing.base_url === "string" &&
      parsing.base_url.trim().length > 0) ||
    (typeof parsing.connection_mode === "string" &&
      parsing.connection_mode.trim().length > 0) ||
    (typeof parsing.model_identity === "string" &&
      parsing.model_identity.trim().length > 0)
  );
}

function desiredAccountParsingSource(
  accountLayer: AccountLayerToml | null,
): AccountParsingSource {
  const rawSource = accountLayer?.parsing?.source;
  if (rawSource === "own" || rawSource === "shared") return rawSource;
  return hasOwnParsingFields(accountLayer?.parsing) ? "own" : "shared";
}

export function deriveLegacyServices(
  assignments: readonly ModelAssignmentEntry[],
  parsing: ParsingAssignmentState,
): ConfigurationServicesSource {
  const workEntries = assignments.filter((a) => a.work !== "default");
  const scope = workEntries.some((a) => a.source !== null)
    ? workEntries
    : assignments;
  const anySharedAgent = scope.some((a) => a.source === "shared");
  const anyOwnAgent = scope.some((a) => a.source === "own");
  return Object.freeze({
    parsing: parsing.source === "own" ? "account" : "system",
    agents: !anySharedAgent && anyOwnAgent ? "account" : "system",
  });
}

/**
 * Pure ADR 0082 / spec §10.3 service resolution:
 * - Resolves the default model row (`work: "default"`) plus each of the 5 model works via
 *   the 4-step precedence:
 *   1) member's explicit choice for that work (`own-work`),
 *   2) member's `[defaults].model` (`own-default`),
 *   3) admin's explicit choice for that work (`admin-work`, if `shared = true`),
 *   4) admin's `[defaults].model` — or `[analyze].model` when omitted (`admin-default`, if `shared = true`),
 *   5) unavailable (`model: null`, `via: "none"`).
 *   Candidates that are not shared or lack required work capabilities (`image` for `proofread`)
 *   are skipped; invalid member choices in steps 1–2 record `problem: "selection-unavailable"`.
 * - Resolves parsing service (`own` vs `shared`, marking `problem: "not-shared"` when `shared` is requested but system parsing is not shared).
 * - Maps every `shared = true` system model to a deterministic process-local internal provider/model name.
 */
export function resolveAccountServiceAssignments(
  systemConfig: OrdinaryConfiguration,
  accountLayer: AccountLayerToml | null,
): ResolvedAccountServicePlan {
  const sharedProviders = new Map<string, string>();
  const internalToSharedModels = new Map<string, InternalSharedModelInfo>();
  const systemToInternalRef = new Map<string, string>();

  for (const [systemRef, modelCfg] of Object.entries(systemConfig.models)) {
    if (!modelCfg.shared) continue;
    const slash = systemRef.indexOf("/");
    if (slash <= 0) continue;
    const sysProvider = systemRef.slice(0, slash);
    const model = systemRef.slice(slash + 1);
    if (!systemConfig.providers[sysProvider]) continue;
    const internalProvider = toInternalSharedProvider(sysProvider);
    const internalRef = `${internalProvider}/${model}`;
    const displayRef = `${SHARED_MODEL_PREFIX}${systemRef}`;
    sharedProviders.set(internalProvider, sysProvider);
    systemToInternalRef.set(systemRef, internalRef);
    internalToSharedModels.set(internalRef, {
      internalRef,
      internalProvider,
      systemRef,
      displayRef,
      sysProvider,
      model,
    });
  }

  const ownModels = new Map<string, { readonly image: boolean }>();
  if (accountLayer?.models) {
    for (const [ref, cfg] of Object.entries(accountLayer.models)) {
      if (!isRecord(cfg)) continue;
      ownModels.set(ref, { image: cfg.image === true });
    }
  }

  const memberDefaultChoice = accountLayer?.defaults?.model ?? null;
  const adminDefaultRef = effectiveDefaultModel(systemConfig);

  interface WorkResolution {
    readonly entry: ModelAssignmentEntry;
    readonly runtimeRef: string | null;
  }

  function checkMemberCandidate(
    rawChoice: string | null | undefined,
    requiresImage: boolean,
  ):
    | { readonly kind: "none" }
    | {
        readonly kind: "available";
        readonly displayRef: string;
        readonly runtimeRef: string;
        readonly source: "shared" | "own";
      }
    | { readonly kind: "unavailable"; readonly selected: string } {
    if (!rawChoice) return { kind: "none" };
    const parsed = parseAccountModelSelection(rawChoice);
    if (!parsed) return { kind: "unavailable", selected: rawChoice };
    if (parsed.kind === "shared") {
      const internalRef = systemToInternalRef.get(parsed.systemRef);
      const sysModelCfg = systemConfig.models[parsed.systemRef];
      if (!internalRef || !sysModelCfg) {
        return { kind: "unavailable", selected: parsed.displayRef };
      }
      if (requiresImage && !sysModelCfg.image) {
        return { kind: "unavailable", selected: parsed.displayRef };
      }
      return {
        kind: "available",
        displayRef: parsed.displayRef,
        runtimeRef: internalRef,
        source: "shared",
      };
    }
    const ownMeta = ownModels.get(parsed.ownRef);
    if (!ownMeta) {
      return { kind: "unavailable", selected: parsed.displayRef };
    }
    if (requiresImage && !ownMeta.image) {
      return { kind: "unavailable", selected: parsed.displayRef };
    }
    return {
      kind: "available",
      displayRef: parsed.displayRef,
      runtimeRef: parsed.ownRef,
      source: "own",
    };
  }

  function checkAdminCandidate(
    systemRef: string | null,
    requiresImage: boolean,
  ): {
    readonly displayRef: string;
    readonly runtimeRef: string;
    readonly source: "shared";
  } | null {
    if (systemRef === null) return null;
    const internalRef = systemToInternalRef.get(systemRef);
    const sysModelCfg = systemConfig.models[systemRef];
    if (!internalRef || !sysModelCfg) return null;
    if (requiresImage && !sysModelCfg.image) return null;
    return {
      displayRef: `${SHARED_MODEL_PREFIX}${systemRef}`,
      runtimeRef: internalRef,
      source: "shared",
    };
  }

  function resolveDefault(): WorkResolution {
    const ownDef = checkMemberCandidate(memberDefaultChoice, false);
    if (ownDef.kind === "available") {
      return {
        entry: Object.freeze({
          work: "default",
          model: ownDef.displayRef,
          source: ownDef.source,
          via: "own-default",
          problem: null,
          selected: ownDef.displayRef,
        }),
        runtimeRef: ownDef.runtimeRef,
      };
    }
    const problem: "selection-unavailable" | null =
      ownDef.kind === "unavailable" ? "selection-unavailable" : null;
    const selected: string | null =
      ownDef.kind === "unavailable" ? ownDef.selected : null;

    const adminDef = checkAdminCandidate(adminDefaultRef, false);
    if (adminDef !== null) {
      return {
        entry: Object.freeze({
          work: "default",
          model: adminDef.displayRef,
          source: adminDef.source,
          via: "admin-default",
          problem,
          selected,
        }),
        runtimeRef: adminDef.runtimeRef,
      };
    }
    return {
      entry: Object.freeze({
        work: "default",
        model: null,
        source: null,
        via: "none",
        problem,
        selected,
      }),
      runtimeRef: null,
    };
  }

  function resolveWork(
    work: ModelWork,
    memberChoice: string | null | undefined,
    adminChoice: string | null,
  ): WorkResolution {
    const requiresImage = work === "proofread";

    // Step 1: member's explicit choice for this work.
    const step1 = checkMemberCandidate(memberChoice, requiresImage);
    if (step1.kind === "available") {
      return {
        entry: Object.freeze({
          work,
          model: step1.displayRef,
          source: step1.source,
          via: "own-work",
          problem: null,
          selected: step1.displayRef,
        }),
        runtimeRef: step1.runtimeRef,
      };
    }
    let problem: "selection-unavailable" | null =
      step1.kind === "unavailable" ? "selection-unavailable" : null;
    const selected: string | null =
      step1.kind === "unavailable" ? step1.selected : null;

    // Step 2: member's default model.
    const step2 = checkMemberCandidate(memberDefaultChoice, requiresImage);
    if (step2.kind === "available") {
      return {
        entry: Object.freeze({
          work,
          model: step2.displayRef,
          source: step2.source,
          via: "own-default",
          problem,
          selected,
        }),
        runtimeRef: step2.runtimeRef,
      };
    }
    if (step2.kind === "unavailable") {
      problem = "selection-unavailable";
    }

    // Step 3: admin's explicit choice for this work (if shared & capable).
    const step3 = checkAdminCandidate(adminChoice, requiresImage);
    if (step3 !== null) {
      return {
        entry: Object.freeze({
          work,
          model: step3.displayRef,
          source: step3.source,
          via: "admin-work",
          problem,
          selected,
        }),
        runtimeRef: step3.runtimeRef,
      };
    }

    // Step 4: admin's default model (if shared & capable).
    const step4 = checkAdminCandidate(adminDefaultRef, requiresImage);
    if (step4 !== null) {
      return {
        entry: Object.freeze({
          work,
          model: step4.displayRef,
          source: step4.source,
          via: "admin-default",
          problem,
          selected,
        }),
        runtimeRef: step4.runtimeRef,
      };
    }

    // Step 5: unavailable.
    return {
      entry: Object.freeze({
        work,
        model: null,
        source: null,
        via: "none",
        problem,
        selected,
      }),
      runtimeRef: null,
    };
  }

  const defaultRes = resolveDefault();
  const analyzeRes = resolveWork(
    "analyze",
    accountLayer?.analyze?.model,
    systemConfig.analyze.model,
  );
  const proofreadRes = resolveWork(
    "proofread",
    accountLayer?.proofread?.model,
    systemConfig.proofread.model,
  );
  const tagsRes = resolveWork(
    "tags",
    accountLayer?.tags?.model,
    systemConfig.tags.model,
  );
  const consolidationRes = resolveWork(
    "tag_consolidation",
    accountLayer?.tags?.consolidation_model,
    systemConfig.tags.consolidation_model,
  );
  const backfillRes = resolveWork(
    "tag_backfill",
    accountLayer?.tags?.backfill_model,
    systemConfig.tags.backfill_model,
  );

  const assignments: readonly ModelAssignmentEntry[] = Object.freeze([
    defaultRes.entry,
    analyzeRes.entry,
    proofreadRes.entry,
    tagsRes.entry,
    consolidationRes.entry,
    backfillRes.entry,
  ]);
  const runtimeWorkModels: Readonly<Record<ModelWork, string | null>> =
    Object.freeze({
      analyze: analyzeRes.runtimeRef,
      proofread: proofreadRes.runtimeRef,
      tags: tagsRes.runtimeRef,
      tag_consolidation: consolidationRes.runtimeRef,
      tag_backfill: backfillRes.runtimeRef,
    });

  const adminDefCandidate = checkAdminCandidate(adminDefaultRef, false);
  const admin_default: AdminDefaultModelState = Object.freeze(
    adminDefCandidate !== null
      ? { model: adminDefCandidate.displayRef, problem: null }
      : { model: null, problem: "not-shared" },
  );

  // Parsing service resolution (spec §10.3).
  const desiredSource = desiredAccountParsingSource(accountLayer);
  const sharedConnectionMode: "loopback" | "remote" | null = systemConfig
    .parsing.shared
    ? systemConfig.parsing.connection_mode
    : null;
  let parsing: ParsingAssignmentState;
  if (desiredSource === "own") {
    parsing = Object.freeze({
      source: "own",
      desired_source: "own",
      problem: null,
      shared_available: systemConfig.parsing.shared,
      shared_connection_mode: sharedConnectionMode,
    });
  } else if (systemConfig.parsing.shared) {
    parsing = Object.freeze({
      source: "shared",
      desired_source: "shared",
      problem: null,
      shared_available: true,
      shared_connection_mode: sharedConnectionMode,
    });
  } else {
    parsing = Object.freeze({
      source: null,
      desired_source: "shared",
      problem: "not-shared",
      shared_available: false,
      shared_connection_mode: null,
    });
  }

  return {
    assignments,
    admin_default,
    parsing,
    runtimeDefaultModel: defaultRes.runtimeRef,
    runtimeWorkModels,
    sharedProviders,
    internalToSharedModels,
    services: deriveLegacyServices(assignments, parsing),
  };
}

/** Build the unified selectable model list for a member (shared models without URL/secrets + own models). */
export function buildAvailableModelsForMember(
  systemConfig: OrdinaryConfiguration,
  accountLayer: AccountLayerToml | null,
  accountCredentials: CredentialBundle,
  probeState: ServiceProbeState,
): readonly AvailableModelEntry[] {
  const out: AvailableModelEntry[] = [];
  const accPreview = bundlePreview(accountCredentials);

  // 1. Admin-shared models: ONLY shared ref, provider name, capabilities, and admin's last test.
  for (const ref of Object.keys(systemConfig.models).sort()) {
    const modelCfg = systemConfig.models[ref]!;
    if (!modelCfg.shared) continue;
    const slash = ref.indexOf("/");
    if (slash <= 0) continue;
    const provider = ref.slice(0, slash);
    const model = ref.slice(slash + 1);
    if (!systemConfig.providers[provider]) continue;
    out.push(
      Object.freeze({
        reference: `${SHARED_MODEL_PREFIX}${ref}`,
        source: "shared" as const,
        provider,
        model,
        image: modelCfg.image,
        stream: modelCfg.stream,
        reasoning: modelCfg.reasoning,
        last_test: probeState.models[ref] ?? null,
      }),
    );
  }

  // 2. Member's own models: complete details with credential_present boolean only.
  const ownProviders = accountLayer?.providers ?? {};
  const ownModels = accountLayer?.models ?? {};
  for (const ref of Object.keys(ownModels).sort()) {
    const rawModel = ownModels[ref];
    if (!isRecord(rawModel)) continue;
    const slash = ref.indexOf("/");
    if (slash <= 0) continue;
    const provider = ref.slice(0, slash);
    const model = ref.slice(slash + 1);
    const rawProvider = ownProviders[provider];
    if (!isRecord(rawProvider)) continue;
    const api = typeof rawProvider.api === "string" ? rawProvider.api : "";
    const baseUrl =
      typeof rawProvider.base_url === "string" ? rawProvider.base_url : "";
    let expectedOrigin = "";
    try {
      expectedOrigin = serviceOrigin(baseUrl);
    } catch {
      expectedOrigin = "";
    }
    const credentialPresent =
      expectedOrigin.length > 0 &&
      accPreview.sections.some(
        (sec) =>
          sec.section === `providers.${provider}` &&
          sec.origin === expectedOrigin &&
          sec.fields.some((f) => f.field === "api_key" && f.present),
      );
    out.push(
      Object.freeze({
        reference: ref,
        source: "own" as const,
        provider,
        model,
        api,
        base_url: baseUrl,
        credential_present: credentialPresent,
        image: rawModel.image === true,
        stream: rawModel.stream !== false,
        reasoning:
          typeof rawModel.reasoning === "string"
            ? (rawModel.reasoning as ModelConfig["reasoning"])
            : "default",
        last_test: null,
      }),
    );
  }

  return Object.freeze(out);
}

/** Build the unified selectable model list & assignment summary for an admin read view. */
export function buildAdminReadProjection(
  systemConfig: OrdinaryConfiguration,
  systemCredentials: CredentialBundle,
  probeState: ServiceProbeState,
): {
  readonly assignments: readonly ModelAssignmentEntry[];
  readonly parsing: ParsingAssignmentState;
  readonly available_models: readonly AvailableModelEntry[];
} {
  const sysPreview = bundlePreview(systemCredentials);
  const available_models: AvailableModelEntry[] = [];
  for (const ref of Object.keys(systemConfig.models).sort()) {
    const modelCfg = systemConfig.models[ref]!;
    const slash = ref.indexOf("/");
    if (slash <= 0) continue;
    const provider = ref.slice(0, slash);
    const model = ref.slice(slash + 1);
    const providerCfg = systemConfig.providers[provider];
    if (!providerCfg) continue;
    const local = providerCfg.base_url.startsWith("http://");
    let expectedOrigin = "";
    try {
      expectedOrigin = new URL(providerCfg.base_url).origin;
    } catch {
      expectedOrigin = "";
    }
    const credentialPresent =
      !local &&
      expectedOrigin.length > 0 &&
      sysPreview.sections.some(
        (sec) =>
          sec.section === `providers.${provider}` &&
          sec.origin === expectedOrigin &&
          sec.fields.some((f) => f.field === "api_key" && f.present),
      );
    available_models.push(
      Object.freeze({
        reference: ref,
        source: "own" as const,
        provider,
        model,
        api: providerCfg.api,
        base_url: providerCfg.base_url,
        credential_present: credentialPresent,
        image: modelCfg.image,
        stream: modelCfg.stream,
        reasoning: modelCfg.reasoning,
        shared: modelCfg.shared,
        last_test: probeState.models[ref] ?? null,
      }),
    );
  }

  const adminDefault = effectiveDefaultModel(systemConfig);
  const isSystemModelCapable = (
    ref: string | null,
    requiresImage: boolean,
  ): boolean => {
    if (ref === null) return false;
    const cfg = systemConfig.models[ref];
    if (!cfg) return false;
    if (requiresImage && !cfg.image) return false;
    return true;
  };

  const defaultEntry: ModelAssignmentEntry = Object.freeze({
    work: "default",
    model: adminDefault,
    source: adminDefault ? "own" : null,
    via: adminDefault ? "own-default" : "none",
    problem: null,
    selected: systemConfig.defaults.model,
  });

  const entryFor = (
    work: ModelWork,
    explicit: string | null,
  ): ModelAssignmentEntry => {
    const requiresImage = work === "proofread";
    let problem: "selection-unavailable" | null = null;
    if (explicit !== null) {
      if (isSystemModelCapable(explicit, requiresImage)) {
        return Object.freeze({
          work,
          model: explicit,
          source: "own",
          via: "own-work",
          problem: null,
          selected: explicit,
        });
      }
      problem = "selection-unavailable";
    }
    if (adminDefault !== null) {
      if (isSystemModelCapable(adminDefault, requiresImage)) {
        return Object.freeze({
          work,
          model: adminDefault,
          source: "own",
          via: "own-default",
          problem,
          selected: explicit,
        });
      }
      problem = "selection-unavailable";
    }
    return Object.freeze({
      work,
      model: null,
      source: null,
      via: "none",
      problem,
      selected: explicit,
    });
  };

  const assignments: readonly ModelAssignmentEntry[] = Object.freeze([
    defaultEntry,
    entryFor("analyze", systemConfig.analyze.model),
    entryFor("proofread", systemConfig.proofread.model),
    entryFor("tags", systemConfig.tags.model),
    entryFor("tag_consolidation", systemConfig.tags.consolidation_model),
    entryFor("tag_backfill", systemConfig.tags.backfill_model),
  ]);

  const parsing: ParsingAssignmentState = Object.freeze({
    source: systemConfig.parsing.base_url ? "own" : null,
    problem: null,
    shared_available: systemConfig.parsing.shared,
    shared_connection_mode: systemConfig.parsing.shared
      ? systemConfig.parsing.connection_mode
      : null,
    shared_last_test: probeState.parsing,
  });

  return {
    assignments,
    parsing,
    available_models: Object.freeze(available_models),
  };
}

/**
 * Filter internal process-local shared provider entries out of `ConfigurationReadiness`
 * before returning `/api/configuration/status` to a member.
 */
export function sanitizeReadinessForMember(
  status: ConfigurationReadiness,
): ConfigurationReadiness {
  return {
    ...status,
    items: status.items.filter(
      (item) =>
        !(
          item.owner === "model-provider" &&
          isInternalSharedProvider(item.target)
        ),
    ),
    credentials: {
      ...status.credentials,
      models: status.credentials.models.filter(
        (entry) => !isInternalSharedProvider(entry.target),
      ),
    },
  };
}

/**
 * Strictly validate parsed account-layer config.toml against spec §10.2.
 * Never includes secret values in thrown errors.
 */
export function validateAccountLayerObject(
  raw: Record<string, unknown>,
): AccountLayerToml {
  for (const key of Object.keys(raw)) {
    if (!ACCOUNT_TOP_LEVEL_KEYS.has(key)) {
      throw new AccountConfigurationError(`不允许自己配置的一节：${key}`);
    }
  }
  let parsing: Record<string, unknown> | undefined;
  if (Object.hasOwn(raw, "parsing")) {
    if (!isRecord(raw.parsing)) {
      throw new AccountConfigurationError("parsing 一节格式有误");
    }
    for (const field of Object.keys(raw.parsing)) {
      if (!ACCOUNT_PARSING_FIELDS.has(field)) {
        throw new AccountConfigurationError(
          `不允许自己配置的项：parsing.${field}`,
        );
      }
    }
    if (Object.hasOwn(raw.parsing, "source")) {
      if (raw.parsing.source !== "shared" && raw.parsing.source !== "own") {
        throw new AccountConfigurationError(
          "parsing.source 只能是 shared 或 own",
        );
      }
    }
    if (
      Object.hasOwn(raw.parsing, "connection_mode") &&
      raw.parsing.connection_mode !== "remote"
    ) {
      throw new AccountConfigurationError("解析服务只能使用远程连接");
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
        throw new AccountConfigurationError(
          "解析服务的地址只能是 https 的远程服务",
        );
      }
    }
    if (raw.parsing.connection_mode === "remote") {
      const url =
        typeof raw.parsing.base_url === "string"
          ? raw.parsing.base_url.trim()
          : "";
      if (!/^https:\/\//iu.test(url)) {
        throw new AccountConfigurationError(
          "解析服务的地址只能是 https 的远程服务",
        );
      }
      if (
        typeof raw.parsing.model_identity !== "string" ||
        !raw.parsing.model_identity.trim()
      ) {
        throw new AccountConfigurationError("远程解析服务要填模型标识");
      }
    }
    parsing = { ...raw.parsing };
  }

  let providers: Record<string, unknown> | undefined;
  if (Object.hasOwn(raw, "providers")) {
    if (!isRecord(raw.providers)) {
      throw new AccountConfigurationError("providers 一节格式有误");
    }
    for (const [name, provider] of Object.entries(raw.providers)) {
      if (isInternalSharedProvider(name)) {
        throw new AccountConfigurationError(
          `不允许使用保留的模型服务名：${name}`,
        );
      }
      const url =
        isRecord(provider) && typeof provider.base_url === "string"
          ? provider.base_url.trim()
          : "";
      if (!/^https:\/\//iu.test(url)) {
        throw new AccountConfigurationError(
          `模型服务 ${name} 的地址只能是 https 的远程服务`,
        );
      }
    }
    providers = { ...raw.providers };
  }

  let models: Record<string, unknown> | undefined;
  if (Object.hasOwn(raw, "models")) {
    if (!isRecord(raw.models)) {
      throw new AccountConfigurationError("models 一节格式有误");
    }
    for (const [ref, cfg] of Object.entries(raw.models)) {
      const normalized = normalizeBareModelRef(ref);
      if (!normalized || normalized !== ref) {
        throw new AccountConfigurationError(`模型引用格式有误：${ref}`);
      }
      const providerName = ref.slice(0, ref.indexOf("/"));
      if (isInternalSharedProvider(providerName)) {
        throw new AccountConfigurationError(
          `不允许使用保留的模型服务名：${providerName}`,
        );
      }
      if (!providers || !Object.hasOwn(providers, providerName)) {
        throw new AccountConfigurationError(
          `模型 ${ref} 所属的模型服务 ${providerName} 未在你的配置中定义`,
        );
      }
      if (!isRecord(cfg)) {
        throw new AccountConfigurationError(`模型 ${ref} 配置格式有误`);
      }
      for (const field of Object.keys(cfg)) {
        if (!ACCOUNT_MODEL_FIELDS.has(field)) {
          throw new AccountConfigurationError(
            `不允许自己配置的项：models.${ref}.${field}`,
          );
        }
      }
    }
    models = { ...raw.models };
  }

  const validateSelectionField = (
    sectionName: string,
    fieldName: string,
    val: unknown,
  ): string | null => {
    if (val === undefined || val === null) return null;
    if (typeof val !== "string" || !parseAccountModelSelection(val)) {
      throw new AccountConfigurationError(
        `${sectionName}.${fieldName} 的模型引用格式有误`,
      );
    }
    return parseAccountModelSelection(val)!.displayRef;
  };

  let defaults: { readonly model?: string | null } | undefined;
  if (Object.hasOwn(raw, "defaults")) {
    if (!isRecord(raw.defaults)) {
      throw new AccountConfigurationError("defaults 一节格式有误");
    }
    for (const field of Object.keys(raw.defaults)) {
      if (!ACCOUNT_DEFAULTS_FIELDS.has(field)) {
        throw new AccountConfigurationError(
          `不允许自己配置的项：defaults.${field}`,
        );
      }
    }
    const model = validateSelectionField(
      "defaults",
      "model",
      raw.defaults.model,
    );
    if (model !== null) defaults = { model };
  }

  let analyze: { readonly model?: string | null } | undefined;
  if (Object.hasOwn(raw, "analyze")) {
    if (!isRecord(raw.analyze)) {
      throw new AccountConfigurationError("analyze 一节格式有误");
    }
    for (const field of Object.keys(raw.analyze)) {
      if (!ACCOUNT_ANALYZE_FIELDS.has(field)) {
        throw new AccountConfigurationError(
          `不允许自己配置的项：analyze.${field}`,
        );
      }
    }
    const model = validateSelectionField("analyze", "model", raw.analyze.model);
    if (model !== null) analyze = { model };
  }

  let proofread: { readonly model?: string | null } | undefined;
  if (Object.hasOwn(raw, "proofread")) {
    if (!isRecord(raw.proofread)) {
      throw new AccountConfigurationError("proofread 一节格式有误");
    }
    for (const field of Object.keys(raw.proofread)) {
      if (!ACCOUNT_PROOFREAD_FIELDS.has(field)) {
        throw new AccountConfigurationError(
          `不允许自己配置的项：proofread.${field}`,
        );
      }
    }
    const model = validateSelectionField(
      "proofread",
      "model",
      raw.proofread.model,
    );
    if (model !== null) proofread = { model };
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
      throw new AccountConfigurationError("tags 一节格式有误");
    }
    for (const field of Object.keys(raw.tags)) {
      if (!ACCOUNT_TAGS_FIELDS.has(field)) {
        throw new AccountConfigurationError(
          `不允许自己配置的项：tags.${field}`,
        );
      }
    }
    const model = validateSelectionField("tags", "model", raw.tags.model);
    const consolidation_model = validateSelectionField(
      "tags",
      "consolidation_model",
      raw.tags.consolidation_model,
    );
    const backfill_model = validateSelectionField(
      "tags",
      "backfill_model",
      raw.tags.backfill_model,
    );
    const entry: Record<string, string> = {};
    if (model !== null) entry.model = model;
    if (consolidation_model !== null)
      entry.consolidation_model = consolidation_model;
    if (backfill_model !== null) entry.backfill_model = backfill_model;
    if (Object.keys(entry).length > 0) tags = entry;
  }

  return {
    ...(parsing !== undefined && Object.keys(parsing).length > 0
      ? { parsing }
      : {}),
    ...(providers !== undefined && Object.keys(providers).length > 0
      ? { providers }
      : {}),
    ...(models !== undefined && Object.keys(models).length > 0
      ? { models }
      : {}),
    ...(defaults !== undefined ? { defaults } : {}),
    ...(analyze !== undefined ? { analyze } : {}),
    ...(proofread !== undefined ? { proofread } : {}),
    ...(tags !== undefined ? { tags } : {}),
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
      "你的配置文件 config.toml 未通过文件安全检查（权限、符号链接或硬链接数）",
      { cause: error },
    );
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await readConfigurationBytes(accountHome);
  } catch (error) {
    throw new AccountConfigurationError(
      "你的配置文件 config.toml 未通过文件安全检查（权限、符号链接或硬链接数）",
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
    throw new AccountConfigurationError("你的配置文件 config.toml 格式有误", {
      cause: error,
    });
  }
  const layer = validateAccountLayerObject(raw);
  return {
    layer,
    revision: sha256Hex(bytes),
    exists: true,
  };
}

function stripParsingSource(
  parsing: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!parsing) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsing)) {
    if (k === "source" || k === "shared") continue;
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

function buildSynthesizedPlainObject(
  systemConfig: OrdinaryConfiguration,
  accountHome: string,
  accountLayer: AccountLayerToml | null,
): {
  readonly plain: Record<string, unknown>;
  readonly plan: ResolvedAccountServicePlan;
} {
  const lib = resolve(accountHome);
  const plan = resolveAccountServiceAssignments(systemConfig, accountLayer);

  // 1. Parsing: own / shared / unavailable (null).
  let parsing: Record<string, unknown>;
  if (plan.parsing.source === "own") {
    parsing = {
      archive_profile: systemConfig.parsing.archive_profile,
      ...stripParsingSource(accountLayer?.parsing),
    };
  } else if (plan.parsing.source === "shared") {
    parsing = {
      archive_profile: systemConfig.parsing.archive_profile,
      base_url: systemConfig.parsing.base_url,
      connection_mode: systemConfig.parsing.connection_mode,
      model_identity: systemConfig.parsing.model_identity,
      remote_upload_authorized: systemConfig.parsing.remote_upload_authorized,
    };
  } else {
    parsing = {
      archive_profile: systemConfig.parsing.archive_profile,
    };
  }

  // 2. Providers & Models: member's own + process-local internal copies of shared system models.
  const providers: Record<string, unknown> = {
    ...(accountLayer?.providers ?? {}),
  };
  for (const [internalProvider, sysProvider] of plan.sharedProviders) {
    const cfg = systemConfig.providers[sysProvider];
    if (cfg) {
      providers[internalProvider] = { api: cfg.api, base_url: cfg.base_url };
    }
  }

  const models: Record<string, unknown> = {
    ...(accountLayer?.models ?? {}),
  };
  for (const info of plan.internalToSharedModels.values()) {
    const cfg = systemConfig.models[info.systemRef];
    if (cfg) {
      models[info.internalRef] = {
        reasoning: cfg.reasoning,
        image: cfg.image,
        stream: cfg.stream,
      };
    }
  }

  // 3. Default model & work assignments resolved to exact runtime model refs.
  const defaults = {
    model: plan.runtimeDefaultModel,
  };
  const analyze = {
    ...systemConfig.analyze,
    model: plan.runtimeWorkModels.analyze,
  };
  const proofread = {
    ...systemConfig.proofread,
    model: plan.runtimeWorkModels.proofread,
  };
  const tags = {
    ...systemConfig.tags,
    model: plan.runtimeWorkModels.tags,
    consolidation_model: plan.runtimeWorkModels.tag_consolidation,
    backfill_model: plan.runtimeWorkModels.tag_backfill,
  };

  // 4. Outbound proxy bindings: map shared system providers to their internal names;
  // never accidentally apply system via_proxy to a member's same-named own provider.
  const sysProxyProviders = new Set(systemConfig.network.via_proxy.providers);
  const mappedViaProxyProviders: string[] = [];
  for (const [internalProvider, sysProvider] of plan.sharedProviders) {
    if (sysProxyProviders.has(sysProvider)) {
      mappedViaProxyProviders.push(internalProvider);
    }
  }
  const viaProxy = {
    ...systemConfig.network.via_proxy,
    providers: mappedViaProxyProviders,
    mineru:
      plan.parsing.source === "shared"
        ? systemConfig.network.via_proxy.mineru
        : false,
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
    defaults,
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

  return { plain, plan };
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
 * system layer + account layer (ADR 0082 / spec §§10.1–10.3), then validate
 * through the standard Configuration parser.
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
      "你的密钥文件 credentials.toml 无法读取",
      { cause: error },
    );
  }

  const { plain, plan } = buildSynthesizedPlainObject(
    input.systemConfiguration,
    input.accountHome,
    accountLayer,
  );

  let configuration: OrdinaryConfiguration;
  try {
    configuration = parseConfigurationProjection(plain, {
      allowExternalBrowserModel: true,
    });
  } catch (error) {
    if (error instanceof NetworkConfigurationError) {
      throw new AccountConfigurationError(`网络配置有误（${error.code}）`, {
        cause: error,
      });
    }
    if (error instanceof ConfigurationBoundaryError) {
      throw new AccountConfigurationError(
        "你的配置未通过校验：字段或模型引用不正确",
        { cause: error },
      );
    }
    throw error;
  }

  const credentials = composeLayeredCredentialBundle(
    input.systemCredentials,
    accountCredentials,
    {
      parsing: plan.parsing.source,
      sharedProviders: plan.sharedProviders,
    },
  );

  return {
    configuration,
    revision: effectiveLayeredRevision(input.systemRevision, accountRevision),
    accountRevision,
    services: plan.services,
    assignments: plan.assignments,
    admin_default: plan.admin_default,
    parsing: plan.parsing,
    sharedProviders: plan.sharedProviders,
    internalToSharedModels: plan.internalToSharedModels,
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
  if (layer.parsing !== undefined && Object.keys(layer.parsing).length > 0) {
    writeTomlTable(lines, ["parsing"], layer.parsing, false);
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
  if (layer.defaults !== undefined) {
    writeTomlTable(lines, ["defaults"], layer.defaults);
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
 * Build the member-safe public configuration object (ZERO internal shared provider names,
 * ZERO system provider endpoints or credentials, ZERO system parsing endpoint).
 */
function buildMemberPublicConfiguration(
  runtimeConfig: OrdinaryConfiguration,
  accountLayer: AccountLayerToml | null,
): OrdinaryConfiguration {
  const ownProviders: Record<
    string,
    OrdinaryConfiguration["providers"][string]
  > = {};
  if (accountLayer?.providers) {
    for (const name of Object.keys(accountLayer.providers)) {
      const validated = runtimeConfig.providers[name];
      if (validated) ownProviders[name] = validated;
    }
  }
  const ownModels: Record<string, OrdinaryConfiguration["models"][string]> = {};
  if (accountLayer?.models) {
    for (const ref of Object.keys(accountLayer.models)) {
      const validated = runtimeConfig.models[ref];
      if (validated) ownModels[ref] = validated;
    }
  }

  const rawParsing = accountLayer?.parsing;
  const ownParsing: OrdinaryConfiguration["parsing"] = Object.freeze({
    archive_profile:
      rawParsing?.archive_profile === "pipeline" ||
      rawParsing?.archive_profile === "vlm-engine"
        ? rawParsing.archive_profile
        : runtimeConfig.parsing.archive_profile,
    base_url:
      typeof rawParsing?.base_url === "string" ? rawParsing.base_url : null,
    connection_mode: rawParsing?.connection_mode === "remote" ? "remote" : null,
    model_identity:
      typeof rawParsing?.model_identity === "string"
        ? rawParsing.model_identity
        : null,
    remote_upload_authorized: rawParsing?.remote_upload_authorized === true,
    shared: false,
  });

  return Object.freeze({
    ...runtimeConfig,
    network: Object.freeze({
      ...runtimeConfig.network,
      via_proxy: Object.freeze({
        ...runtimeConfig.network.via_proxy,
        providers: Object.freeze([]),
        mineru: false,
      }),
    }),
    parsing: ownParsing,
    providers: Object.freeze(ownProviders),
    models: Object.freeze(ownModels),
    defaults: Object.freeze({
      model: accountLayer?.defaults?.model ?? null,
    }),
    analyze: Object.freeze({
      ...runtimeConfig.analyze,
      model: accountLayer?.analyze?.model ?? null,
    }),
    proofread: Object.freeze({
      ...runtimeConfig.proofread,
      model: accountLayer?.proofread?.model ?? null,
    }),
    tags: Object.freeze({
      ...runtimeConfig.tags,
      model: accountLayer?.tags?.model ?? null,
      consolidation_model: accountLayer?.tags?.consolidation_model ?? null,
      backfill_model: accountLayer?.tags?.backfill_model ?? null,
    }),
    browser: Object.freeze({
      ...runtimeConfig.browser,
      model: null,
    }),
  });
}

/**
 * Two-layer configuration owner for isolated member libraries (ADR 0082 / spec §10).
 * - Internal `read()` returns the synthesized runtime configuration (for runtime binding,
 *   `sourceBindingRevision`, and handoff consistency).
 * - Public `readPublicSnapshot()` returns the member-sanitized view (own models/providers/parsing,
 *   `available_models` with shared models redacted of endpoints/secrets, `assignments`, `parsing`).
 * - Member writes target ONLY `<accountHome>/.sciretriever/{config.toml,credentials.toml}` and
 *   reject all system-only sections/fields with `ConfigurationAdminOnlyError` (`403 admin-only`).
 */
export class LayeredConfigurationOwner extends TypeScriptConfigurationOwner {
  override readonly isAccountLayered = true;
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

  async synthesizeCurrent(signal?: AbortSignal): Promise<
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
      assignments: current.assignments,
      parsing: current.parsing,
    };
  }

  /** Member-facing HTTP read snapshot (sanitized: never leaks system URLs, secrets, or internal names). */
  async readPublicSnapshot(
    signal?: AbortSignal,
  ): Promise<TypeScriptConfigurationSnapshot> {
    const [current, probeState] = await Promise.all([
      this.synthesizeCurrent(signal),
      readServiceProbeState(this.systemHome),
    ]);
    const available_models = buildAvailableModelsForMember(
      current.systemSnapshot.configuration,
      current.accountLayer,
      current.accountCredentials,
      probeState,
    );
    const parsing: ParsingAssignmentState = Object.freeze({
      ...current.parsing,
      shared_available: current.systemSnapshot.configuration.parsing.shared,
      shared_connection_mode: current.systemSnapshot.configuration.parsing
        .shared
        ? current.systemSnapshot.configuration.parsing.connection_mode
        : null,
      shared_last_test: current.systemSnapshot.configuration.parsing.shared
        ? probeState.parsing
        : null,
    });
    return {
      revision: current.revision,
      configuration: buildMemberPublicConfiguration(
        current.configuration,
        current.accountLayer,
      ),
      services: current.services,
      assignments: current.assignments,
      admin_default: current.admin_default,
      parsing,
      available_models,
    };
  }

  override async loadCredentials(
    signal?: AbortSignal,
  ): Promise<CredentialBundle> {
    const current = await this.synthesizeCurrent(signal);
    return current.credentials;
  }

  async loadOwnCredentials(signal?: AbortSignal): Promise<CredentialBundle> {
    const current = await this.synthesizeCurrent(signal);
    return current.accountCredentials;
  }

  override async status(
    signal?: AbortSignal,
    effective:
      | readonly import("@sciretriever/contracts").AcquisitionRoute[]
      | null = null,
  ): Promise<ConfigurationReadiness> {
    const raw = await super.status(signal, effective);
    return sanitizeReadinessForMember(raw);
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
        allowExternalBrowserModel: true,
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
      "defaults",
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
      assignments: current.assignments,
      parsing: current.parsing,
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

    // Reject attempts to modify system-only fields inside analyze/proofread/tags.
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

    let nextParsing = prev.parsing;
    if (sectionSet.has("parsing")) {
      const pRaw = rawCandidate.parsing;
      if (pRaw !== undefined && !isRecord(pRaw)) {
        throw new ConfigurationOwnerError("configuration-invalid");
      }
      const nextP: Record<string, unknown> = {};
      if (isRecord(pRaw)) {
        for (const [field, val] of Object.entries(pRaw)) {
          if (field === "shared") {
            if (val === true) {
              throw new ConfigurationAdminOnlyError(
                "member cannot set parsing.shared",
              );
            }
            continue;
          }
          if (!ACCOUNT_PARSING_FIELDS.has(field)) {
            throw new ConfigurationOwnerError("configuration-invalid");
          }
          if (val !== undefined && val !== null) nextP[field] = val;
        }
      }
      nextParsing = Object.keys(nextP).length > 0 ? nextP : undefined;
    }

    let nextProviders = prev.providers;
    let nextModels = prev.models;
    let nextDefaults = prev.defaults;
    let nextAnalyze = prev.analyze;
    let nextProofread = prev.proofread;
    let nextTags = prev.tags;

    if (sectionSet.has("providers")) {
      const prRaw = rawCandidate.providers;
      if (prRaw !== undefined && !isRecord(prRaw)) {
        throw new ConfigurationOwnerError("configuration-invalid");
      }
      if (isRecord(prRaw) && Object.keys(prRaw).length > 0) {
        const cleaned: Record<string, unknown> = {};
        for (const [name, cfg] of Object.entries(prRaw)) {
          if (isInternalSharedProvider(name)) {
            throw new ConfigurationAdminOnlyError(
              "cannot modify shared provider",
            );
          }
          cleaned[name] = cfg;
        }
        nextProviders = Object.keys(cleaned).length > 0 ? cleaned : undefined;
      } else {
        nextProviders = undefined;
      }
    }
    if (sectionSet.has("models")) {
      const mRaw = rawCandidate.models;
      if (mRaw !== undefined && !isRecord(mRaw)) {
        throw new ConfigurationOwnerError("configuration-invalid");
      }
      if (isRecord(mRaw) && Object.keys(mRaw).length > 0) {
        const cleaned: Record<string, unknown> = {};
        for (const [ref, cfg] of Object.entries(mRaw)) {
          if (!isRecord(cfg)) {
            throw new ConfigurationOwnerError("configuration-invalid");
          }
          if (Object.hasOwn(cfg, "shared") && cfg.shared === true) {
            throw new ConfigurationAdminOnlyError(
              "member cannot set model.shared",
            );
          }
          const copy: Record<string, unknown> = {};
          for (const [field, val] of Object.entries(cfg)) {
            if (field === "shared") continue;
            copy[field] = val;
          }
          cleaned[ref] = copy;
        }
        nextModels = Object.keys(cleaned).length > 0 ? cleaned : undefined;
      } else {
        nextModels = undefined;
      }
    }
    if (sectionSet.has("defaults")) {
      const dRaw = rawCandidate.defaults;
      if (dRaw !== undefined && !isRecord(dRaw)) {
        throw new ConfigurationOwnerError("configuration-invalid");
      }
      if (isRecord(dRaw)) {
        for (const field of Object.keys(dRaw)) {
          if (!ACCOUNT_DEFAULTS_FIELDS.has(field)) {
            throw new ConfigurationAdminOnlyError(
              `member cannot modify system field: defaults.${field}`,
            );
          }
        }
      }
      const model =
        isRecord(dRaw) && dRaw.model !== undefined && dRaw.model !== null
          ? dRaw.model
          : null;
      if (model !== null && typeof model !== "string") {
        throw new ConfigurationOwnerError("configuration-invalid");
      }
      nextDefaults = model !== null ? { model } : undefined;
    }
    if (sectionSet.has("analyze")) {
      const aRaw = rawCandidate.analyze;
      if (aRaw !== undefined && !isRecord(aRaw)) {
        throw new ConfigurationOwnerError("configuration-invalid");
      }
      const model =
        isRecord(aRaw) && aRaw.model !== undefined && aRaw.model !== null
          ? aRaw.model
          : null;
      if (model !== null && typeof model !== "string") {
        throw new ConfigurationOwnerError("configuration-invalid");
      }
      nextAnalyze = model !== null ? { model } : undefined;
    }
    if (sectionSet.has("proofread")) {
      const prfRaw = rawCandidate.proofread;
      if (prfRaw !== undefined && !isRecord(prfRaw)) {
        throw new ConfigurationOwnerError("configuration-invalid");
      }
      const model =
        isRecord(prfRaw) && prfRaw.model !== undefined && prfRaw.model !== null
          ? prfRaw.model
          : null;
      if (model !== null && typeof model !== "string") {
        throw new ConfigurationOwnerError("configuration-invalid");
      }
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
      ...(nextDefaults !== undefined ? { defaults: nextDefaults } : {}),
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
    const { plain } = buildSynthesizedPlainObject(
      current.systemSnapshot.configuration,
      this.accountHome,
      nextLayer,
    );
    let validated: OrdinaryConfiguration;
    try {
      validated = parseConfigurationProjection(plain, {
        allowExternalBrowserModel: true,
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

    // Re-serialize strictly from the account layer + validated own providers/models/parsing.
    const ownProviderEntries = Object.keys(nextLayer.providers ?? {})
      .map((name) => {
        const v = validated.providers[name];
        return v
          ? ([name, { api: v.api, base_url: v.base_url }] as const)
          : null;
      })
      .filter(
        (x): x is readonly [string, { api: string; base_url: string }] =>
          x !== null,
      );

    const ownModelEntries: [
      string,
      {
        reasoning: ModelConfig["reasoning"];
        image: boolean;
        stream: boolean;
      },
    ][] = [];
    for (const ref of Object.keys(nextLayer.models ?? {})) {
      const v = validated.models[ref];
      if (v) {
        ownModelEntries.push([
          ref,
          { reasoning: v.reasoning, image: v.image, stream: v.stream },
        ]);
      }
    }

    let normalizedParsing: Record<string, unknown> | undefined;
    if (nextLayer.parsing !== undefined) {
      const p: Record<string, unknown> = {};
      if (
        nextLayer.parsing.source === "shared" ||
        nextLayer.parsing.source === "own"
      ) {
        p.source = nextLayer.parsing.source;
      }
      if (
        typeof nextLayer.parsing.archive_profile === "string" &&
        (nextLayer.parsing.archive_profile === "pipeline" ||
          nextLayer.parsing.archive_profile === "vlm-engine")
      ) {
        p.archive_profile = nextLayer.parsing.archive_profile;
      }
      if (typeof nextLayer.parsing.base_url === "string") {
        p.base_url = nextLayer.parsing.base_url.trim();
      }
      if (nextLayer.parsing.connection_mode === "remote") {
        p.connection_mode = "remote";
      }
      if (typeof nextLayer.parsing.model_identity === "string") {
        p.model_identity = nextLayer.parsing.model_identity.trim();
      }
      if (nextLayer.parsing.remote_upload_authorized === true) {
        p.remote_upload_authorized = true;
      }
      if (Object.keys(p).length > 0) normalizedParsing = p;
    }

    const normalizedLayer: AccountLayerToml = {
      ...(normalizedParsing !== undefined
        ? { parsing: normalizedParsing }
        : {}),
      ...(ownProviderEntries.length > 0
        ? { providers: Object.fromEntries(ownProviderEntries) }
        : {}),
      ...(ownModelEntries.length > 0
        ? { models: Object.fromEntries(ownModelEntries) }
        : {}),
      ...(nextLayer.defaults !== undefined
        ? { defaults: nextLayer.defaults }
        : {}),
      ...(nextLayer.analyze !== undefined
        ? { analyze: nextLayer.analyze }
        : {}),
      ...(nextLayer.proofread !== undefined
        ? { proofread: nextLayer.proofread }
        : {}),
      ...(nextLayer.tags !== undefined ? { tags: nextLayer.tags } : {}),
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
    if (
      edit.namespace === "model" &&
      (edit.target.startsWith(SHARED_MODEL_PREFIX) ||
        isInternalSharedProvider(edit.target))
    ) {
      throw new ConfigurationAdminOnlyError(
        "cannot modify shared provider credentials",
      );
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
        let origin: string | undefined;
        if (edit.namespace === "model" && edit.kind === "set") {
          const ownProvider = current.accountLayer?.providers?.[edit.target];
          const baseUrl =
            isRecord(ownProvider) && typeof ownProvider.base_url === "string"
              ? ownProvider.base_url
              : null;
          if (!baseUrl) {
            throw new ConfigurationOwnerError("configuration-invalid");
          }
          origin = serviceOrigin(baseUrl);
        } else if (edit.namespace === "mineru" && edit.kind === "set") {
          const ownParsingUrl =
            typeof current.accountLayer?.parsing?.base_url === "string"
              ? current.accountLayer.parsing.base_url
              : null;
          if (!ownParsingUrl) {
            throw new ConfigurationAdminOnlyError(
              "configure your own remote parsing service before setting a token",
            );
          }
          origin = serviceOrigin(ownParsingUrl);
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
   * its credentials and choices (spec §10.4).
   * - `agents`: removes own providers, own models, provider credentials, and all work selections.
   * - `parsing`: removes `[parsing]` (including `source`) and `[mineru]` credential.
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
                ...(prev.defaults !== undefined
                  ? { defaults: prev.defaults }
                  : {}),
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
      const nextSnapshot = await this.readPublicSnapshot(signal);
      const nextStatus = await this.status(signal);
      return { snapshot: nextSnapshot, status: nextStatus };
    });
  }
}

/**
 * Portal-side recovery helper (spec §10.4): remove account-layer service configuration
 * and credentials directly on disk without requiring a running library worker and
 * without exposing or returning any file/secret contents.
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
              ...(parsedConfig.defaults !== undefined
                ? { defaults: parsedConfig.defaults }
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
