import { lstat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  loadConfiguration,
  type OrdinaryConfiguration,
} from "../configuration/index.js";
import { acquireExecutionRuntime } from "../storage/execution/runtime-owner.js";
import { CATALOG_ADDITION_REQUIRED } from "../storage/sqlite/catalog-ddl.js";
import {
  CatalogLayoutError,
  readCatalogLayout,
} from "../storage/sqlite/catalog-identity.js";
import { CURRENT_CATALOG_CONFIG } from "../storage/sqlite/catalog-layout.js";
import {
  catalogCorruption,
  throwCatalogCorruption,
} from "../storage/sqlite/errors.js";
import { CATALOG_ADDITIONS } from "../storage/sqlite/schema.js";
import {
  CatalogSchemaError,
  schemaTargetFile,
  schemaTargetPath,
} from "../storage/sqlite/schema-path.js";
import {
  acquireCatalogWriteLock,
  WriteAdmissionError,
} from "../storage/write-admission.js";
import { createLogger } from "../logging/index.js";
import { listAccountsReadOnly } from "../workbench/account-store.js";
import type { CliOptions, CliResult } from "./main.js";

const log = createLogger("upgrade-libraries");

export interface AppliedCatalogAdditionTiming {
  readonly name: string;
  readonly duration_ms: number;
}

export interface CatalogUpgradeResult {
  readonly status: "upgraded" | "up-to-date" | "not-initialized";
  readonly applied: readonly AppliedCatalogAdditionTiming[];
  readonly duration_ms: number;
}

export interface LibraryUpgradeResult {
  readonly account_id: string;
  readonly username: string | null;
  readonly status: "upgraded" | "up-to-date" | "not-initialized" | "failed";
  readonly applied: readonly AppliedCatalogAdditionTiming[];
  readonly duration_ms: number;
  readonly error: {
    readonly code: string;
    readonly reason: string;
  } | null;
}

export interface UpgradeLibrariesReport {
  readonly ok: boolean;
  readonly target_additions: readonly string[];
  readonly libraries: readonly LibraryUpgradeResult[];
}

export interface LibraryUpgradeCheckResult
  extends Pick<
    LibraryUpgradeResult,
    "account_id" | "username" | "duration_ms" | "error"
  > {
  readonly status:
    | "up-to-date"
    | "needs-upgrade"
    | "not-initialized"
    | "failed";
  readonly missing_addition: string | null;
}

export interface UpgradeLibrariesCheckReport {
  readonly ok: boolean;
  readonly needs_upgrade: boolean;
  readonly target_additions: readonly string[];
  readonly libraries: readonly LibraryUpgradeCheckResult[];
}

function resolveLibraryCatalogPath(
  systemHome: string,
  libraryHome: string,
  systemConfig?: OrdinaryConfiguration,
): string {
  const sys = resolve(systemHome);
  const lib = resolve(libraryHome);
  if (lib !== sys) return join(lib, ".sciretriever", "catalog.sqlite");
  return resolve(
    systemConfig?.paths.catalog_path ??
      join(sys, ".sciretriever", "catalog.sqlite"),
  );
}

/**
 * Confirm that `catalogPath` points to an uninitialized `<existing-safe-home>/.sciretriever/catalog.sqlite`
 * whose `.sciretriever` directory simply has not been created yet (empty deployment / fresh home).
 * Rejects missing enclosing directories (e.g. unmounted storage roots), symlinks, non-directories,
 * custom non-`.sciretriever` parents, and permission errors instead of silently skipping them.
 */
async function isConfirmedEmptyStateDir(catalogPath: string): Promise<boolean> {
  const parentDir = dirname(catalogPath);
  if (basename(parentDir) !== ".sciretriever") return false;
  await schemaTargetPath(parentDir);
  try {
    await lstat(parentDir);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

async function findNextMissingAddition(
  catalogPath: string,
): Promise<"not-initialized" | string | null> {
  try {
    await schemaTargetPath(catalogPath);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      (await isConfirmedEmptyStateDir(catalogPath))
    )
      return "not-initialized";
    throw error;
  }
  if (!(await schemaTargetFile(catalogPath))) return "not-initialized";
  // Defer SQLite imports so loading upgrade-libraries via web-supervisor does
  // not emit ExperimentalWarning: SQLite on unrelated CLI invocations.
  const [{ DatabaseSync }, { rethrowCatalogLayoutAsSchemaError }] =
    await Promise.all([
      import("node:sqlite"),
      import("../storage/sqlite/catalog-additions.js"),
    ]);
  const db = new DatabaseSync(catalogPath, { readOnly: true });
  try {
    const layout = readCatalogLayout(db, CURRENT_CATALOG_CONFIG);
    return layout ? null : "not-initialized";
  } catch (error) {
    throwCatalogCorruption(error);
    if (
      error instanceof CatalogLayoutError &&
      error.reason === CATALOG_ADDITION_REQUIRED &&
      error.addition
    )
      return error.addition;
    rethrowCatalogLayoutAsSchemaError(error);
    throw new CatalogSchemaError("catalog-integrity-refused", { cause: error });
  } finally {
    db.close();
  }
}

/**
 * Apply every missing declared catalog addition to one catalog in declared order.
 * Fails immediately with `WriteAdmissionError` (without waiting) if another process
 * holds the catalog's runtime lease or write lock; refuses fingerprint/layout mismatches.
 * Shared by `storage upgrade-libraries` and the portal supervisor startup fallback.
 */
export async function upgradeCatalogAdditions(
  catalogPath: string,
  signal?: AbortSignal,
  appliedOut: AppliedCatalogAdditionTiming[] = [],
): Promise<CatalogUpgradeResult> {
  const started = performance.now();
  let nextMissing = await findNextMissingAddition(catalogPath);
  if (nextMissing === "not-initialized") {
    return {
      status: "not-initialized",
      applied: appliedOut,
      duration_ms: Math.round(performance.now() - started),
    };
  }
  if (nextMissing === null) {
    return {
      status: "up-to-date",
      applied: appliedOut,
      duration_ms: Math.round(performance.now() - started),
    };
  }

  const { applyDeclaredCatalogAddition } = await import(
    "../storage/sqlite/catalog-schema.js"
  );
  const runtimeLease = await acquireExecutionRuntime(catalogPath);
  try {
    while (nextMissing !== null) {
      signal?.throwIfAborted();
      // Fail-fast non-blocking check so an occupied catalog reports write-admission
      // immediately instead of waiting on CatalogWriteAdmission's 10s waitMs.
      const writeProbe = await acquireCatalogWriteLock(catalogPath);
      await writeProbe.release();
      const stepStart = performance.now();
      await applyDeclaredCatalogAddition(catalogPath, nextMissing, signal);
      appliedOut.push({
        name: nextMissing,
        duration_ms: Math.round(performance.now() - stepStart),
      });
      const after = await findNextMissingAddition(catalogPath);
      if (after === "not-initialized")
        throw new CatalogSchemaError("catalog-not-initialized");
      if (after === nextMissing)
        throw new CatalogSchemaError(
          "catalog-addition-required",
          undefined,
          after,
        );
      nextMissing = after;
    }
  } finally {
    await runtimeLease.release();
  }
  return {
    status: "upgraded",
    applied: appliedOut,
    duration_ms: Math.round(performance.now() - started),
  };
}

/** Resolve one library's catalog path (reading config.toml only for the admin home) and upgrade it. */
async function upgradeLibraryAtHome(
  systemHome: string,
  libraryHome: string,
  signal?: AbortSignal,
): Promise<CatalogUpgradeResult> {
  const sys = resolve(systemHome);
  const lib = resolve(libraryHome);
  const systemConfig = lib === sys ? await loadConfiguration(sys) : undefined;
  return upgradeCatalogAdditions(
    resolveLibraryCatalogPath(sys, lib, systemConfig),
    signal,
  );
}

function classifyUpgradeError(error: unknown): {
  readonly code: string;
  readonly reason: string;
} {
  if (error instanceof WriteAdmissionError)
    return { code: error.code, reason: error.message };
  if (error instanceof CatalogSchemaError)
    return {
      code: error.code,
      reason: error.addition
        ? `${error.reason}: ${error.addition}`
        : error.reason,
    };
  const corruption = catalogCorruption(error);
  if (corruption)
    return { code: corruption.code, reason: corruption.maintenance_hint };
  if (error instanceof Error) {
    const code =
      "code" in error && typeof error.code === "string"
        ? error.code
        : "catalog-upgrade-failed";
    return { code, reason: error.message || "catalog upgrade failed" };
  }
  return { code: "catalog-upgrade-failed", reason: String(error) };
}

interface UpgradeTarget {
  readonly account_id: string;
  readonly username: string | null;
  readonly catalogPath: string;
}

async function collectUpgradeTargets(
  systemHome: string,
): Promise<UpgradeTarget[]> {
  const sys = resolve(systemHome);
  const empty = await isConfirmedEmptyStateDir(
    join(sys, ".sciretriever", "catalog.sqlite"),
  );
  const systemConfig = empty ? undefined : await loadConfiguration(sys);
  const adminCatalog = resolveLibraryCatalogPath(sys, sys, systemConfig);
  const accounts = empty ? null : await listAccountsReadOnly(sys);
  const targets: UpgradeTarget[] = [];
  const seen = new Set<string>();
  for (const acc of accounts ?? []) {
    const catalogPath = resolveLibraryCatalogPath(
      sys,
      acc.library_home,
      systemConfig,
    );
    if (seen.has(catalogPath)) continue;
    seen.add(catalogPath);
    targets.push({
      account_id: acc.account_id,
      username: acc.username,
      catalogPath,
    });
  }
  if (!seen.has(adminCatalog))
    targets.unshift({
      account_id: "admin",
      username: null,
      catalogPath: adminCatalog,
    });
  return targets;
}

/** Read-only check of missing catalog additions across all accounts; takes no runtime or write lock and changes no library content. */
export async function checkAllLibraries(
  systemHome: string,
): Promise<UpgradeLibrariesCheckReport> {
  const libraries: LibraryUpgradeCheckResult[] = [];
  for (const target of await collectUpgradeTargets(systemHome)) {
    const started = performance.now();
    const base = { account_id: target.account_id, username: target.username };
    try {
      const next = await findNextMissingAddition(target.catalogPath);
      const missing = next && next !== "not-initialized" ? next : null;
      const status =
        next === "not-initialized"
          ? "not-initialized"
          : missing
            ? "needs-upgrade"
            : "up-to-date";
      libraries.push({
        ...base,
        status,
        missing_addition: missing,
        duration_ms: Math.round(performance.now() - started),
        error: null,
      });
    } catch (error) {
      libraries.push({
        ...base,
        status: "failed",
        missing_addition: null,
        duration_ms: Math.round(performance.now() - started),
        error: classifyUpgradeError(error),
      });
    }
  }
  return {
    ok: libraries.every((lib) => lib.status !== "failed"),
    needs_upgrade: libraries.some((lib) => lib.status === "needs-upgrade"),
    target_additions: CATALOG_ADDITIONS.map((a) => a.name),
    libraries,
  };
}

/**
 * Upgrade the admin catalog and every account library registered in accounts.sqlite
 * (including disabled accounts). Reads only config.toml and accounts.sqlite read-only;
 * never reads credentials or secrets. Continues through all libraries when one fails.
 */
export async function upgradeAllLibraries(
  systemHome: string,
  signal?: AbortSignal,
): Promise<UpgradeLibrariesReport> {
  const targets = await collectUpgradeTargets(systemHome);

  const libraries: LibraryUpgradeResult[] = [];
  for (const target of targets) {
    const started = performance.now();
    const applied: AppliedCatalogAdditionTiming[] = [];
    try {
      const res = await upgradeCatalogAdditions(
        target.catalogPath,
        signal,
        applied,
      );
      libraries.push({
        account_id: target.account_id,
        username: target.username,
        status: res.status,
        applied: res.applied,
        duration_ms: res.duration_ms,
        error: null,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      libraries.push({
        account_id: target.account_id,
        username: target.username,
        status: "failed",
        applied,
        duration_ms: Math.round(performance.now() - started),
        error: classifyUpgradeError(error),
      });
    }
  }

  return {
    ok: libraries.every((lib) => lib.status !== "failed"),
    target_additions: CATALOG_ADDITIONS.map((a) => a.name),
    libraries,
  };
}

/** Sanitize a `startup-failed` worker IPC payload into bounded code, reason and diagnostic fields. */
function parseStartupFailureMessage(message: Record<string, unknown>): {
  readonly code: string;
  readonly reason: string;
  readonly diagCode: string;
  readonly addition: string | null;
  readonly keyFile: string | null;
} {
  const code =
    typeof message.code === "string" &&
    /^[a-z0-9][a-z0-9._-]{0,95}$/iu.test(message.code)
      ? message.code
      : "web-startup-failed";
  const reason =
    typeof message.reason === "string" && message.reason.trim().length > 0
      ? message.reason.trim().slice(0, 256)
      : "Library process failed during startup.";
  const keyFile =
    code === "web-key-file-invalid" && typeof message.key_file === "string"
      ? message.key_file
      : null;
  const addition =
    code === "catalog-addition-required" && typeof message.addition === "string"
      ? message.addition
      : null;
  const diagCode =
    keyFile || addition || code === "account-configuration-invalid"
      ? code
      : "web-startup-failed";
  return { code, reason, diagCode, addition, keyFile };
}

/**
 * Supervisor startup fallback: wait for the failed worker to exit, run the shared
 * catalog upgrade on this library, and either restart once or report failure.
 */
async function runStartupAutoUpgrade(input: {
  readonly accountId: string;
  readonly generation: number;
  readonly addition: string;
  readonly systemHome: string;
  readonly libraryHome: string;
  readonly signal: AbortSignal;
  readonly waitForExit: () => Promise<void>;
  readonly isActive: () => boolean;
  readonly onSucceeded: () => void;
  readonly onFailed: () => void;
}): Promise<void> {
  log.info("library-auto-upgrade-start", {
    account_id: input.accountId,
    generation: input.generation,
    addition: input.addition,
  });
  try {
    await input.waitForExit();
    if (!input.isActive()) return;
    const res = await upgradeLibraryAtHome(
      input.systemHome,
      input.libraryHome,
      input.signal,
    );
    if (!input.isActive()) return;
    if (res.status === "upgraded" || res.status === "up-to-date") {
      log.info("library-auto-upgrade-succeeded", {
        account_id: input.accountId,
        status: res.status,
        applied: res.applied.map((a) => a.name).join(","),
        duration_ms: res.duration_ms,
      });
      input.onSucceeded();
      return;
    }
    input.onFailed();
  } catch (error) {
    if (!input.isActive()) return;
    log.error("library-auto-upgrade-failed", {
      account_id: input.accountId,
      addition: input.addition,
      reason: error instanceof Error ? error.message : String(error),
    });
    input.onFailed();
  }
}

/**
 * Handle a worker's `startup-failed` IPC event: parse the failure, and on the
 * first `catalog-addition-required` failure for an active library, upgrade its
 * catalog using the shared upgrade function and trigger a single restart.
 * Returns the in-flight upgrade promise + abort controller when auto-upgrading,
 * or `null` when the failure was finalized immediately.
 */
export function handleWorkerStartupFailure(input: {
  readonly accountId: string;
  readonly generation: number;
  readonly systemHome: string;
  readonly libraryHome: string;
  readonly message: Record<string, unknown>;
  readonly canAutoUpgrade: boolean;
  readonly isActive: () => boolean;
  readonly waitForExit: () => Promise<void>;
  readonly onRestart: () => void;
  readonly onTerminalFailure: (info: {
    readonly code: string;
    readonly reason: string;
    readonly diagCode: string;
    readonly addition: string | null;
    readonly keyFile: string | null;
  }) => void;
}): { readonly run: Promise<void>; readonly abort: AbortController } | null {
  const parsed = parseStartupFailureMessage(input.message);
  const fail = () => {
    log.error("library-startup-failed", {
      account_id: input.accountId,
      generation: input.generation,
      failure_code: parsed.code,
      failure_reason: parsed.reason,
    });
    input.onTerminalFailure(parsed);
  };
  if (!input.canAutoUpgrade || !parsed.addition) {
    fail();
    return null;
  }
  const abort = new AbortController();
  const addition = parsed.addition;
  const run = runStartupAutoUpgrade({
    accountId: input.accountId,
    generation: input.generation,
    addition,
    systemHome: input.systemHome,
    libraryHome: input.libraryHome,
    signal: abort.signal,
    waitForExit: input.waitForExit,
    isActive: input.isActive,
    onSucceeded: input.onRestart,
    onFailed: fail,
  });
  return { run, abort };
}

export async function executeStorageSchemaCommand(
  command: string,
  args: readonly string[],
  options: CliOptions,
  systemHome: string,
  invalidInput: () => never,
): Promise<CliResult> {
  if (command === "upgrade-libraries") {
    if (args.length === 3 && args[2] === "--check") {
      const report = await checkAllLibraries(systemHome);
      options.stdout?.(
        `${JSON.stringify(report, null, options.json ? 0 : 2)}\n`,
      );
      return {
        code: report.ok && !report.needs_upgrade ? 0 : 3,
        value: report,
      };
    }
    if (args.length !== 2) invalidInput();
    return executeUpgradeLibraries(options, systemHome);
  }
  const idx = args.indexOf("--catalog");
  const cat = idx >= 0 ? args[idx + 1] : undefined;
  const schema = await import("../storage/sqlite/catalog-schema.js");
  const send = (value: unknown): CliResult => {
    options.stdout?.(`${JSON.stringify(value, null, options.json ? 0 : 2)}\n`);
    return { code: 0, value };
  };
  if (command === "schema-apply") {
    const addIdx = args.indexOf("--addition");
    const name = addIdx >= 0 ? args[addIdx + 1] : undefined;
    if (!cat?.startsWith("/") || !name || args.length !== 6) invalidInput();
    return send(
      await schema.applyDeclaredCatalogAddition(cat, name, options.signal),
    );
  }
  if (
    args.length !== 4 ||
    args[2] !== "--catalog" ||
    !cat ||
    (command !== "retrieval-inspect" && !cat.startsWith("/"))
  )
    invalidInput();
  return send(
    command === "retrieval-inspect"
      ? await schema.inspectCatalogRetrieval(cat)
      : command === "schema-inspect"
        ? await schema.inspectCatalogSchema(cat)
        : await schema.initializeCatalogSchema(cat),
  );
}

export async function executeUpgradeLibraries(
  options: CliOptions,
  systemHome: string,
): Promise<CliResult> {
  const report = await upgradeAllLibraries(systemHome, options.signal);
  options.stdout?.(`${JSON.stringify(report, null, options.json ? 0 : 2)}\n`);
  return { code: report.ok ? 0 : 3, value: report };
}
