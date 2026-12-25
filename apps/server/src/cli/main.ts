import {
  sourceConfiguration,
  SourceConfigurationError,
  sourceDetails,
} from "../configuration/sources.js";
import {
  RestartAdmissionError,
  withoutRestartAdmission,
} from "../application/restart-admission.js";
import { fillAbstractsCommand } from "./fill-abstracts.js";
import { WebSupervisorError } from "./web-supervisor.js";
import { executeAccountsResetPassword } from "./accounts.js";
import { catalogCorruption } from "../storage/sqlite/errors.js";
import {
  sourceProbes,
  closeSourceProbes,
} from "../configuration/source-probes.js";
import { withActivity, machineActor } from "../logging/activity.js";
import {
  ContractValidationError,
  NetworkConfigurationError,
  isIntakeBibliographyFormat,
  parseDiscoveryRunId,
  parseDocumentRequest,
  parseLibraryQuery,
  parseLiteratureId,
  parseMetaLiteratureId,
  parseStrictJsonValue,
  type LibraryQuery,
} from "@sciretriever/contracts";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ProcessingTaskError } from "../application/jobs/processing.js";
import { readCliTaskInspect } from "../entry/task-read.js";
import * as applicationBootstrap from "../bootstrap/application.js";
import type {
  Application,
  ApplicationOptions,
  QueryApplication,
} from "../bootstrap/application.js";
import { ConfigurationBoundaryError } from "../configuration/index.js";
import {
  ConfigurationOwnerError,
  ConfigurationProbeError,
  ConfigurationProbeSession,
  fixedConfigurationHome,
  TypeScriptConfigurationOwner,
  type ConfigurationProbeRequest,
  type ConfigurationProbeResult,
  type ConfigurationProbeSeams,
} from "../configuration/owner.js";
import { DocumentProcessingError } from "../document/service.js";
import {
  ArtifactExportError,
  exportArtifact,
  exportBytes,
  exportStream,
} from "../entry/artifact-export.js";
import {
  BibliographyExportError,
  streamBibliographyExport,
  type BibliographyExportSelector,
} from "../entry/bibliography-export.js";
import {
  CONFIGURATION_OPERATIONS,
  executeConfiguration,
  type ConfigurationOperation,
} from "../entry/configuration-operations.js";
import { runDoctor, startupParts } from "../entry/doctor.js";
import {
  executeMaintenance,
  isMaintenanceFailure,
} from "../entry/maintenance-operations.js";
import {
  acceptPublisherNameMappings,
  type PublisherGovernanceSelector,
} from "../entry/publisher-governance.js";
import {
  executeQuery,
  isQueryFailure,
  operationRecord,
  type QueryOperation,
} from "../entry/query-operations.js";
import type { BibliographyInputFormat } from "../literature/bibliography-import.js";
import { LiteratureNotFoundError } from "../literature/query.js";
import { ArticleIdentityError } from "../parsing/article-identity.js";
import { ParsingFailure } from "../parsing/ports.js";
import { CatalogSchemaError } from "../storage/sqlite/schema-path.js";
import { WorkbenchAccessError } from "../workbench/access.js";
import { HomeInUseError, WebKeyFileError } from "../workbench/web-key.js";
import {
  AccountStoreError,
  enterAccountMaintenance,
  type MaintenanceAccountTarget,
} from "../workbench/account-store.js";
import { AccountConfigurationError } from "../configuration/account-layer.js";
import { loadAccountLibraryContext } from "../configuration/account-library.js";
import {
  MachineWorkbenchClient,
  MachineWorkbenchError,
  type WorkbenchOperation,
} from "../workbench/machine-client.js";
import { runBrowserSession } from "./browser-session.js";
import { runConfigurationCenter } from "./config-center.js";
import {
  renderConfigurationTest,
  renderStatus,
  type ConfigTheme,
} from "./config-ui.js";
import { parseWebOptions, webAccessOptions } from "./web-access.js";

export interface CliOptions {
  readonly home?: string;
  readonly stdout?: (text: string) => void;
  readonly stdoutBytes?: (bytes: Uint8Array) => void;
  readonly stderr?: (text: string) => void;
  readonly stdin?: AsyncIterable<Uint8Array>;
  readonly json?: boolean;
  /** User-controlled stop for long-running maintenance or archive commands. */
  readonly signal?: AbortSignal;
  /**
   * Explicit offline seam for the read-only configuration probe. Production
   * and ordinary callers leave it undefined so real adapters and the shared
   * Network are used instead.
   */
  readonly probeSeams?: ConfigurationProbeSeams;
  /** Internal resolved target when global `--account <username>` is supplied (spec §9.5). */
  readonly accountTarget?: MaintenanceAccountTarget;
}

export interface CliResult {
  readonly code: number;
  readonly value?: unknown;
}

class CliInputError extends Error {
  constructor(readonly nextAction?: string) {
    super("invalid command input");
    this.name = "CliInputError";
  }
}

class CliBusinessError extends Error {
  constructor() {
    super("command could not complete");
    this.name = "CliBusinessError";
  }
}

function invalidInput(): never {
  throw new CliInputError();
}

/**
 * The only production configuration identity is the fixed user home. An
 * explicitly injected `home` remains an internal isolation seam, while
 * `SCIRETRIEVER_HOME`, the working directory and legacy paths never change
 * where ordinary configuration and credentials live (ADR 0018).
 */
export function configurationHome(
  options: Pick<CliOptions, "home"> = {},
): string {
  return options.home ?? fixedConfigurationHome();
}

function output(value: unknown, options: CliOptions): CliResult {
  const text = `${JSON.stringify(value, null, options.json ? 0 : 2)}\n`;
  options.stdout?.(text);
  return { code: 0, value };
}

function usage(options: CliOptions): CliResult {
  const text =
    "Usage: sciretriever [--account USERNAME] <web|mcp|browser|jobs|storage|maintenance|document|config|import|export|archive|accounts|doctor> ...\n" +
    "  web [--port 4174] [--host IPv4]  # login required; writes Web key to ~/.sciretriever/web-key (uses SCIRETRIEVER_WEB_PASSWORD if set)\n" +
    "  accounts reset-password USERNAME  # reset password offline from stdin (stop web first)\n" +
    "  mcp [--maintenance] [--workbench-url http://127.0.0.1:PORT]\n" +
    "  browser session --workbench-url URL --request FILE|- [--maintenance]  # NDJSON connection\n" +
    "  jobs runtime --workbench-url URL --request FILE|- [--maintenance]  # operate in the Web owner\n" +
    "  doctor  # check local startup dependencies\n" +
    "  storage inspect|backup --path PATH|restore-check --path PATH\n" +
    "  storage retrieval-inspect|schema-inspect|schema-init --catalog PATH\n" +
    "  storage schema-apply --catalog PATH --addition NAME | storage upgrade-libraries [--check]\n" +
    "  maintenance rebuild-index|refresh-index [--full-text]|verify-index|verify-catalog|verify-projections|rebuild-library-search|index-status\n" +
    "  maintenance fill-abstracts [--limit N] [--preview]  # abstracts of papers in the pool; goes on where it stopped\n" +
    "  maintenance publisher-names (--all | --literature-id ID... | --query TEXT) [--ai] [--scan-limit N] [--cursor CURSOR] [--max-ai-requests N] [--output PATH]\n" +
    "  maintenance publisher-names-accept --report FILE|- --name NAME [--name NAME...]\n" +
    "  document parse --literature-id ID --asset-id ID --asset-sha256 SHA256 [--profiles pipeline,vlm-engine] [--force] (default: deployment profile)\n" +
    "  config [--theme auto|dark|light|mono] | config status [--json] [--theme ...] | config test ...\n" +
    "  config read|sources; config preview|publish|credential|probe|apply|apply-cancel|source-save|source-selection|source-test|source-test-all --request FILE|-\n" +
    "  import metadata [FORMAT] SOURCE (bibtex|biblatex|ris|csl-json|endnote-tagged|endnote-xml|noteexpress; recognized from .enw/.net/.txt/.xml when omitted)\n" +
    "  import pdf ID SOURCE | import supplement-pdf ID SOURCE\n" +
    "  import bibliography --request FILE|- | import lookup --request FILE|-\n" +
    "  export metadata FORMAT OUTPUT | export metadata ID | export pdf ID --path PATH\n" +
    "  archive build IDS [--mode full|legacy-vlm-markdown] [--from-step STEP] | archive status|resume ID\n" +
    "  archive translate ID --target-language LANG | archive issues|issue-count|stats|events | archive resolve --request FILE\n" +
    "  jobs list|inspect --request FILE|- | jobs show|pause|cancel|resume|retry JOB_ID\n";
  options.stdout?.(text);
  return { code: 0 };
}

async function inputBytes(
  path: string,
  options: CliOptions,
  maxBytes?: number,
): Promise<Uint8Array> {
  if (path !== "-" && maxBytes === undefined) return readFile(path);
  const input =
    path !== "-"
      ? createReadStream(path)
      : (options.stdin ?? (process.stdin as AsyncIterable<Uint8Array>));
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    options.signal?.throwIfAborted();
    size += chunk.byteLength;
    if (maxBytes !== undefined && size > maxBytes) invalidInput();
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function argument(args: readonly string[], name: string): string | null {
  const index = args.indexOf(name);
  return index < 0 ? null : (args[index + 1] ?? null);
}

function argumentsOf(args: readonly string[], name: string): readonly string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1)
    if (args[index] === name) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) invalidInput();
      values.push(value);
      index += 1;
    }
  return values;
}

function integerOption(
  args: readonly string[],
  name: string,
  fallback: number,
): number {
  const value = argument(args, name);
  if (value === null) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) invalidInput();
  return parsed;
}

function themeOption(args: readonly string[]): ConfigTheme {
  const value = argument(args, "--theme");
  if (args.includes("--theme") && value === null) invalidInput();
  if (
    value === null ||
    value === "auto" ||
    value === "dark" ||
    value === "light" ||
    value === "mono"
  )
    return value ?? "auto";
  invalidInput();
}

const PROBE_FLAGS = new Set(["--all", "--image", "--target", "--theme"]);

function probePositionals(args: readonly string[]): readonly string[] {
  const values: string[] = [];
  const rest = args.slice(2);
  for (let index = 0; index < rest.length; index += 1) {
    const item = rest[index]!;
    if (item === "--target") {
      index += 1;
      continue;
    }
    if (item.startsWith("--")) {
      if (!PROBE_FLAGS.has(item)) invalidInput();
      continue;
    }
    values.push(item);
  }
  return values;
}

/**
 * One explicit request shape shared by the interactive center and the
 * structured CLI: both must select the same owner and target before dispatch.
 */
function parseProbeRequest(args: readonly string[]): ConfigurationProbeRequest {
  const positionals = probePositionals(args);
  const all = args.includes("--all");
  const image = args.includes("--image");
  const targetFlag = argument(args, "--target");
  const head = positionals[0] ?? null;
  if (image && head !== "model") invalidInput();
  if (head === null || head === "all") {
    // A bare `config test` selects nothing; only an explicit `--all` does.
    const extra = positionals.length - (head === "all" ? 1 : 0);
    if (image || targetFlag || extra !== 0) invalidInput();
    if (head === null && !all) invalidInput();
    return { owner: "all", target: null, image: false };
  }
  if (all && head !== "search" && head !== "download") invalidInput();
  if (head === "proxy") {
    if (positionals.length !== 1 || targetFlag || image || all) invalidInput();
    return { owner: "proxy", target: null, image: false };
  }
  if (head === "provider" || head === "model") {
    const target = positionals[1] ?? targetFlag;
    if (!target || positionals.length > 2) invalidInput();
    return { owner: head, target, image };
  }
  if (head === "search" || head === "download") {
    if (positionals.length > 2) invalidInput();
    const target = positionals[1] ?? targetFlag;
    if (all) {
      if (target) invalidInput();
      return { owner: head, target: null, image: false };
    }
    if (!target) invalidInput();
    return { owner: head, target, image: false };
  }
  if (head === "parse" || head === "analyze") {
    if (positionals.length > 1 || targetFlag || all) invalidInput();
    return { owner: head, target: null, image: false };
  }
  if (head === "browser") {
    const sub = positionals[1];
    if (sub === "model") {
      if (positionals.length > 2 || targetFlag || all) invalidInput();
      return { owner: "browser-model", target: null, image: false };
    }
    if (sub === "site") {
      const target = positionals[2] ?? targetFlag;
      if (!target || all || positionals.length > 3) invalidInput();
      return { owner: "browser-site", target, image: false };
    }
  }
  invalidInput();
}

function probeLabel(selection: {
  readonly owner: string;
  readonly target: string | null;
}): string {
  const target = selection.target === null ? "" : ` ${selection.target}`;
  return `config test ${selection.owner}${target}`;
}

async function readConfirmationLine(
  stdin: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): Promise<string | null> {
  const pending = (async (): Promise<string> => {
    let text = "";
    for await (const chunk of stdin) {
      text += Buffer.from(chunk).toString("utf8");
      if (text.includes("\n") || text.length > 8) break;
    }
    return text;
  })();
  if (!signal) return pending;
  return new Promise<string | null>((resolve, reject) => {
    const onAbort = (): void => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Human-mode confirmation before any probe that could reach the network or
 * consume quota; `--json` is the explicit script invocation and never prompts.
 */
async function confirmConfigurationProbe(
  options: CliOptions,
  request: ConfigurationProbeRequest,
): Promise<boolean> {
  if (request.owner === "download") return true;
  const stdin = options.stdin;
  if (stdin === undefined) return false;
  const write =
    options.stderr ?? ((text: string) => process.stderr.write(text));
  write(`${probeLabel(request)}: perform one bounded read-only probe? [y/N] `);
  const answer = await readConfirmationLine(stdin, options.signal);
  if (answer === null) return false;
  return /^(?:y|yes)$/iu.test((answer.split("\n")[0] ?? "").trim());
}

function probeDiagnosis(result: ConfigurationProbeResult): string {
  const reason = result.reason === null ? "no failure" : result.reason;
  return `${probeLabel(result)}: ${result.outcome} (${reason}); next step: ${
    result.action ?? "none"
  }\n`;
}

function query(
  text: string | null,
  args: readonly string[] = [],
): LibraryQuery {
  if (
    args.some(
      (arg) => arg === "--document-type" || arg.startsWith("--document-type="),
    )
  )
    throw new CliInputError(
      "--document-type was removed; use --publication-form and --article-kind",
    );
  const identifiers = argumentsOf(args, "--identifier").map((item) => {
    const separator = item.indexOf(":");
    if (separator <= 0 || separator === item.length - 1) invalidInput();
    return {
      namespace: item.slice(0, separator),
      value: item.slice(separator + 1),
    };
  });
  const bool = args.includes("--needs-manual-pdf");
  const noBool = args.includes("--no-needs-manual-pdf");
  return parseLibraryQuery({
    text,
    ...(args.includes("--needs-metadata")
      ? { needs_metadata: true }
      : args.includes("--no-needs-metadata")
        ? { needs_metadata: false }
        : {}),
    ...(args.includes("--deleted") ? { deleted: true } : {}),
    match_in: argument(args, "--match-in"),
    title: argument(args, "--title"),
    author: argument(args, "--author"),
    author_orcids: argumentsOf(args, "--author-orcid"),
    identifiers,
    publication_year_from: argument(args, "--year-from")
      ? integerOption(args, "--year-from", 0)
      : null,
    publication_year_to: argument(args, "--year-to")
      ? integerOption(args, "--year-to", 0)
      : null,
    venue: argument(args, "--venue"),
    publisher: argument(args, "--publisher"),
    publication_forms: argumentsOf(args, "--publication-form"),
    article_kinds: argumentsOf(args, "--article-kind"),
    languages: argumentsOf(args, "--language"),
    keywords: argumentsOf(args, "--keyword"),
    subject_terms: argumentsOf(args, "--subject-term"),
    intake_batch_ids: argumentsOf(args, "--intake-batch-id"),
    ...(args.includes("--collection-scope") ||
    argument(args, "--collection-scope") !== null
      ? { collection_scope: argument(args, "--collection-scope") }
      : {}),
    version_roles: argumentsOf(args, "--version-role"),
    statuses: argumentsOf(args, "--status"),
    missing_steps: argumentsOf(args, "--missing-step"),
    needs_manual_pdf: bool ? true : noBool ? false : null,
    discovery_run_ids: argumentsOf(args, "--discovery-run-id"),
    ...(argumentsOf(args, "--tag").length
      ? {
          tags: {
            ids: argumentsOf(args, "--tag"),
            mode: argument(args, "--tag-mode") ?? "any",
          },
        }
      : {}),
  });
}

async function openCliApplication(
  options: CliOptions,
  applicationOptions?: Pick<
    ApplicationOptions,
    "autoStartIndexRefresh" | "indexRefreshIntervalMs"
  >,
): Promise<Application> {
  if (options.accountTarget) {
    const ctx = await loadAccountLibraryContext(
      options.accountTarget.systemHome,
      options.accountTarget.libraryHome,
    );
    return applicationBootstrap.createApplication(ctx.libraryHome, {
      ...applicationOptions,
      systemHome: ctx.systemHome,
      configurationOwner: ctx.owner,
      configurationSnapshot: ctx.snapshot,
      startupCredentials: ctx.credentials,
    });
  }
  return applicationBootstrap.createApplication(
    configurationHome(options),
    applicationOptions,
  );
}

async function openCliQueryApplication(
  options: CliOptions,
): Promise<QueryApplication> {
  if (options.accountTarget) {
    const ctx = await loadAccountLibraryContext(
      options.accountTarget.systemHome,
      options.accountTarget.libraryHome,
    );
    return applicationBootstrap.createQueryApplication(ctx.libraryHome, {
      configuration: ctx.snapshot.configuration,
      ...(ctx.snapshot.configuration.paths.catalog_path
        ? { catalog_path: ctx.snapshot.configuration.paths.catalog_path }
        : {}),
      ...(ctx.snapshot.configuration.paths.artifact_root
        ? { artifact_root: ctx.snapshot.configuration.paths.artifact_root }
        : {}),
    });
  }
  return applicationBootstrap.createQueryApplication(
    configurationHome(options),
  );
}

async function withApplication<T>(
  options: CliOptions,
  action: (application: Application) => Promise<T>,
  applicationOptions?: Pick<
    ApplicationOptions,
    "autoStartIndexRefresh" | "indexRefreshIntervalMs"
  >,
): Promise<T> {
  const application = await openCliApplication(options, applicationOptions);
  const work = () =>
    runAndClose(
      () => action(application),
      () => application.close(),
    );
  return application.restartAdmission
    ? application.restartAdmission.newWork(work)
    : work();
}

async function runAndClose<T>(
  action: () => Promise<T>,
  close: () => Promise<void>,
  cleanupMessage = "command and application cleanup failed",
): Promise<T> {
  let result: T;
  try {
    result = await action();
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], cleanupMessage, {
        cause: error,
      });
    }
    throw error;
  }
  await close();
  return result;
}

type ReadyQueryApplication = QueryApplication & {
  readonly query: NonNullable<QueryApplication["query"]>;
  readonly literatureArtifacts: NonNullable<
    QueryApplication["literatureArtifacts"]
  >;
};
async function withQueryApplication<T>(
  options: CliOptions,
  action: (application: ReadyQueryApplication) => Promise<T>,
): Promise<T> {
  const application = await openCliQueryApplication(options);
  return runAndClose(
    async () => {
      if (
        application.readiness.status !== "ready" ||
        !application.query ||
        !application.literatureArtifacts
      ) {
        throw new applicationBootstrap.QueryApplicationError(
          application.readiness.status === "ready"
            ? "unavailable"
            : application.readiness.status,
        );
      }
      return action(application as ReadyQueryApplication);
    },
    () => application.close(),
    "command and query application cleanup failed",
  );
}

async function runJsonQuery(
  operation: QueryOperation,
  args: readonly string[],
  options: CliOptions,
  hasRequest: boolean,
): Promise<CliResult> {
  const source = argument(args, "--request");
  if (hasRequest) {
    if (!source || args.length !== 4 || args[2] !== "--request") invalidInput();
  } else if (args.length !== 2) invalidInput();
  const bytes = source
    ? await inputBytes(source, options, 1024 * 1024 + 4096)
    : new TextEncoder().encode("{}");
  if (bytes.byteLength > 1024 * 1024 + 4096) invalidInput();
  const request = parseStrictJsonValue(bytes);
  const application = await openCliQueryApplication(options);
  const value = await runAndClose(
    () => executeQuery(application, operation, request, options.signal),
    () => application.close(),
    "query cleanup failed",
  );
  return output({ protocol_version: 1, result: value }, options);
}

async function executeWebAndMcp(
  group: "web" | "mcp",
  args: readonly string[],
  options: CliOptions,
): Promise<CliResult> {
  if (group === "web") {
    const parsed = parseWebOptions(args.slice(1));
    const port = parsed.port;
    if (options.signal?.aborted) return { code: 130 };
    const access = webAccessOptions(parsed.access);
    if (options.signal?.aborted) return { code: 130 };
    // ADR 0066: no partial program. Checked before any configuration or
    // catalog file is opened or created, so a refused start leaves nothing.
    const missing = (await startupParts()).filter((part) => !part.ready);
    if (missing.length) {
      (options.stderr ?? ((text: string) => process.stderr.write(text)))(
        [
          "无法启动：缺少以下本机部件。",
          ...missing.map(
            (part) =>
              `- ${part.name === "mupdf" ? "MuPDF" : part.name}：${part.remedy}`,
          ),
          "",
        ].join("\n"),
      );
      return { code: 4 };
    }
    const { startWebSupervisor } = await import("./web-supervisor.js");
    let running: Awaited<ReturnType<typeof startWebSupervisor>>;
    try {
      running = await startWebSupervisor({
        home: configurationHome(options),
        port,
        access,
        ...(options.signal ? { signal: options.signal } : {}),
        onReady: (ready) =>
          output(
            {
              mode: "web",
              listen: ready.listen,
              url: ready.urls[0],
              urls: ready.urls,
              key_file: ready.key_file,
              login: `Web 密钥在 ${ready.key_file}`,
            },
            options,
          ),
      });
    } catch (error) {
      if (options.signal?.aborted) return { code: 0 };
      throw error;
    }
    try {
      return { code: await running.stopped };
    } finally {
      await running.close();
    }
  }
  const origin = argument(args, "--workbench-url");
  const flags = args.slice(1).filter((v) => v !== "--maintenance");
  if (
    flags.length &&
    (flags.length !== 2 || flags[0] !== "--workbench-url" || !origin)
  )
    invalidInput();
  const { runMcpStdio } = await import("../mcp/server.js");
  await runMcpStdio(
    {
      maintenance: args.includes("--maintenance"),
      ...(origin ? { workbenchUrl: origin } : {}),
      ...(options.accountTarget
        ? {
            home: options.accountTarget.libraryHome,
            systemHome: options.accountTarget.systemHome,
          }
        : options.home
          ? { home: options.home }
          : {}),
    },
    options.signal,
  );
  return { code: 0 };
}

async function executeWorkbenchProxy(
  group: "jobs" | "browser",
  args: readonly string[],
  options: CliOptions,
): Promise<CliResult> {
  const origin = argument(args, "--workbench-url");
  const source = argument(args, "--request");
  const flags = args.slice(2).filter((v) => v !== "--maintenance");
  if (
    !origin ||
    !source ||
    flags.length !== 4 ||
    flags[0] !== "--workbench-url" ||
    flags[2] !== "--request"
  )
    invalidInput();
  if (group === "jobs") {
    const r = operationRecord(
      parseStrictJsonValue(
        await inputBytes(source, options, 1024 * 1024 + 4096),
      ),
      ["operation", "request"],
    );
    if (
      typeof r.operation !== "string" ||
      !["list", "read", "create", "control"].includes(r.operation)
    )
      invalidInput();
    const client = new MachineWorkbenchClient(
      origin,
      args.includes("--maintenance"),
    );
    const result = await runAndClose(
      () =>
        client.execute(
          `task-${r.operation}` as WorkbenchOperation,
          r.request,
          options.signal,
        ),
      () => client.close(),
      "runtime connection cleanup failed",
    );
    return output({ protocol_version: 1, result }, options);
  }
  const client = new MachineWorkbenchClient(
    origin,
    args.includes("--maintenance"),
  );
  const input =
    source === "-"
      ? (options.stdin ?? process.stdin)
      : createReadStream(
          source,
          options.signal ? { signal: options.signal } : {},
        );
  const result = await runAndClose(
    () =>
      runBrowserSession(
        client,
        input,
        options.stdout ??
          ((text) => {
            process.stdout.write(text);
          }),
        options.signal,
      ),
    () => client.close(),
    "browser connection cleanup failed",
  );
  return { code: result.failed ? 3 : 0, value: result };
}

async function executeConfig(
  command: string | undefined,
  args: readonly string[],
  options: CliOptions,
): Promise<CliResult> {
  if (
    CONFIGURATION_OPERATIONS.includes(command as ConfigurationOperation) &&
    command !== "status"
  ) {
    const source = argument(args, "--request");
    const noInput =
      command === "read" ||
      command === "sources" ||
      (command === "apply" && !source);
    if (
      noInput
        ? args.length !== 2
        : !source || args.length !== 4 || args[2] !== "--request"
    )
      invalidInput();
    const bytes = source
      ? await inputBytes(source, options, 1024 * 1024 + 4096)
      : Buffer.from("{}");
    if (bytes.byteLength > 1024 * 1024 + 4096) invalidInput();
    const owner = new TypeScriptConfigurationOwner(configurationHome(options));
    const sources = sourceConfiguration(owner);
    const abort = () => {
      void closeSourceProbes(sources).catch(() => undefined);
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    try {
      const result = await executeConfiguration(
        owner,
        command as ConfigurationOperation,
        parseStrictJsonValue(bytes),
        options.signal,
        options.probeSeams,
      );
      if (command?.startsWith("source-")) await sourceProbes(sources).settle();
      return output({ protocol_version: 1, result }, options);
    } finally {
      options.signal?.removeEventListener("abort", abort);
      await closeSourceProbes(sources);
    }
  }
  if (command === "status") {
    const owner = new TypeScriptConfigurationOwner(configurationHome(options));
    const status = await owner.status();
    if (options.json) return output(status, options);
    const snapshot = await owner.read();
    options.stdout?.(
      `${renderStatus(snapshot.configuration, status, themeOption(args))}\n`,
    );
    return { code: 0, value: status };
  }
  if (command === undefined || command === "--theme") {
    return {
      code: await runConfigurationCenter(
        new TypeScriptConfigurationOwner(configurationHome(options)),
        {
          ...options,
          theme: themeOption(args),
          probeSeams: options.probeSeams,
        },
      ),
    };
  }
  if (command === "test") {
    const request = parseProbeRequest(args);
    const owner = new TypeScriptConfigurationOwner(configurationHome(options));
    // `--json` is an explicit script invocation; a human invocation confirms
    // before any probe that could reach the network or consume quota.
    const authorized =
      options.json === true
        ? true
        : await confirmConfigurationProbe(options, request);
    if (options.signal?.aborted)
      throw new ConfigurationProbeError("configuration-test-cancelled");
    const session = await ConfigurationProbeSession.create(
      owner,
      options.probeSeams ?? {},
    );
    try {
      const result = await session.run(request, {
        authorized,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (options.json) {
        // Machine mode: stdout carries only the stable probe result.
        options.stdout?.(`${JSON.stringify(result)}\n`);
      } else if (authorized) {
        // Plain result goes to stdout; the confirmation prompt and the
        // diagnosis line are interaction output and stay on stderr.
        const readiness = await owner.status();
        options.stdout?.(
          `${renderConfigurationTest(
            { ...result, readiness },
            themeOption(args),
          )}\n`,
        );
        options.stderr?.(probeDiagnosis(result));
      } else {
        options.stderr?.(probeDiagnosis(result));
      }
      return {
        code: result.outcome === "passed" ? 0 : 3,
        value: result,
      };
    } finally {
      session.close();
    }
  }
  invalidInput();
}

async function executeStorage(
  command: string | undefined,
  args: readonly string[],
  options: CliOptions,
): Promise<CliResult> {
  if (
    command === "upgrade-libraries" ||
    command === "retrieval-inspect" ||
    command === "schema-apply" ||
    command === "schema-inspect" ||
    command === "schema-init"
  ) {
    const { executeStorageSchemaCommand } = await import(
      "./upgrade-libraries.js"
    );
    return executeStorageSchemaCommand(
      command,
      args,
      options,
      configurationHome(options),
      invalidInput,
    );
  }
  if (command === "inspect")
    return output(
      await withApplication(options, (app) =>
        app.database.inspectExecutionRuntime(),
      ),
      options,
    );
  if (command === "backup" || command === "restore-check") {
    const path = argument(args, "--path");
    if (!path?.startsWith("/")) invalidInput();
    if (command === "backup") {
      // Backup never upgrades: the catalog is copied in the state it is in.
      await withApplication(options, (app) => app.database.backup(path));
      return output({ path, backed_up: true }, options);
    }
    return output(
      await withApplication(options, (app) => app.database.restoreCheck(path)),
      options,
    );
  }
  invalidInput();
}

async function executePublisherMaintenance(
  command: "publisher-names" | "publisher-names-accept",
  args: readonly string[],
  options: CliOptions,
): Promise<CliResult> {
  if (command === "publisher-names") {
    const flags = new Set(["--all", "--ai"]);
    const valued = new Set([
      "--literature-id",
      "--query",
      "--scan-limit",
      "--cursor",
      "--max-ai-requests",
      "--output",
    ]);
    for (let index = 2; index < args.length; index += 1) {
      const option = args[index]!;
      if (flags.has(option)) continue;
      if (
        !valued.has(option) ||
        !args[index + 1] ||
        args[index + 1]!.startsWith("--")
      )
        invalidInput();
      index += 1;
    }
    const ids = argumentsOf(args, "--literature-id");
    const text = argument(args, "--query");
    if (
      Number(args.includes("--all")) +
        Number(ids.length > 0) +
        Number(text !== null) !==
      1
    )
      invalidInput();
    const selector: PublisherGovernanceSelector = ids.length
      ? { kind: "literatures", literature_ids: ids.map(parseLiteratureId) }
      : text !== null
        ? { kind: "query", query: query(text) }
        : { kind: "all" };
    const report = await withApplication(options, (app) =>
      app.publisherGovernance.report(
        {
          selector,
          ai: args.includes("--ai"),
          scan_limit: integerOption(args, "--scan-limit", 10_000),
          max_ai_requests: integerOption(args, "--max-ai-requests", 20),
          cursor: argument(args, "--cursor"),
        },
        options.signal,
      ),
    );
    const path = argument(args, "--output");
    if (path !== null)
      await exportBytes(
        new TextEncoder().encode(`${JSON.stringify(report, null, 2)}\n`),
        path,
      );
    return output(report, options);
  }
  for (let index = 2; index < args.length; index += 2) {
    if (
      !["--report", "--name"].includes(args[index]!) ||
      !args[index + 1] ||
      args[index + 1]!.startsWith("--")
    )
      invalidInput();
  }
  const paths = argumentsOf(args, "--report");
  const names = argumentsOf(args, "--name");
  if (paths.length !== 1 || !names.length) invalidInput();
  const bytes = await inputBytes(paths[0]!, options);
  if (bytes.byteLength > 16_777_216) invalidInput();
  let report: unknown;
  try {
    report = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    invalidInput();
  }
  return output(
    await acceptPublisherNameMappings(
      new TypeScriptConfigurationOwner(configurationHome(options)),
      report,
      names,
      options.signal,
    ),
    options,
  );
}

async function executeMaintenanceGroup(
  group: "maintenance" | "document" | "doctor",
  command: string | undefined,
  args: readonly string[],
  options: CliOptions,
): Promise<CliResult> {
  if (group === "doctor") {
    if (command !== undefined) invalidInput();
    const owner = new TypeScriptConfigurationOwner(configurationHome(options));
    const snapshot = await owner.read(options.signal);
    return output(
      await runDoctor({ browser: snapshot.configuration.browser }),
      options,
    );
  }
  if (group === "document") {
    if (command !== "parse") invalidInput();
    const literatureId = argument(args, "--literature-id");
    const assetId = argument(args, "--asset-id");
    const assetSha = argument(args, "--asset-sha256");
    if (args.includes("--profiles") && argument(args, "--profiles") === null)
      invalidInput();
    const profiles = argument(args, "--profiles")?.split(",");
    if (
      !literatureId ||
      !assetId ||
      !assetSha ||
      args.includes("--mode") ||
      args.includes("--expected-default-revision")
    )
      invalidInput();
    return output(
      await withApplication(options, async (app) => {
        const request = parseDocumentRequest({
          literature_id: literatureId,
          asset_id: assetId,
          asset_sha256: assetSha,
          ...(profiles ? { profiles } : {}),
          force: args.includes("--force"),
        });
        await app.database.collectLiteratures(
          [request.literature_id],
          options.signal,
        );
        return app.documentProcessing.parseDocuments(request, options.signal);
      }),
      options,
    );
  }
  if (command === "index-status")
    return runJsonQuery("index-status", args, options, false);
  if (command === "publisher-names" || command === "publisher-names-accept")
    return executePublisherMaintenance(command, args, options);
  if (
    [
      "rebuild-index",
      "refresh-index",
      "verify-index",
      "verify-catalog",
      "verify-projections",
    ].includes(command ?? "")
  ) {
    const fullText = command === "refresh-index" && args[2] === "--full-text";
    if (args.length !== (fullText ? 3 : 2)) invalidInput();
    const value = await withApplication(
      options,
      async (app) => {
        const { maintenance: run } = app,
          { signal } = options,
          value = await (command === "refresh-index"
            ? run?.refreshIndex?.(signal, fullText)
            : command === "verify-projections"
              ? run?.verifyProjections?.(signal)
              : command === "verify-index"
                ? run?.verifyIndex(signal)
                : command === "verify-catalog"
                  ? run?.verifyCatalog(signal)
                  : run?.rebuildIndex(signal));
        if (!value) throw new Error("maintenance runtime is unavailable");
        return value;
      },
      command === "refresh-index"
        ? undefined
        : { autoStartIndexRefresh: false, indexRefreshIntervalMs: null },
    );
    const result = output(value, options);
    return command === "refresh-index" &&
      "status" in value &&
      value.status === "failed"
      ? { ...result, code: 3 }
      : result;
  }
  const run =
    command === "fill-abstracts"
      ? fillAbstractsCommand(args.slice(2), options.signal)
      : command === "rebuild-library-search" && args.length === 2
        ? (app: Application) =>
            app.database.reprojectLibrarySearch(options.signal)
        : null;
  return output(
    await withApplication<unknown>(options, run ?? invalidInput()),
    options,
  );
}

async function executeImport(
  command: string | undefined,
  args: readonly string[],
  options: CliOptions,
): Promise<CliResult> {
  if (command === "bibliography" || command === "lookup") {
    const source = argument(args, "--request");
    if (!source || args.length !== 4 || args[2] !== "--request") invalidInput();
    const bytes = await inputBytes(source, options, 1024 * 1024 + 4096);
    if (bytes.byteLength > 1024 * 1024 + 4096) invalidInput();
    const request = parseStrictJsonValue(bytes);
    const operation =
      command === "bibliography" ? "import-bibliography" : "import-lookup";
    const result = await withApplication(options, (app) =>
      executeMaintenance(app, operation, request, options.signal),
    );
    return output({ protocol_version: 1, result }, options);
  }
  if (command === "metadata") {
    const legacyFormat = args[2] as BibliographyInputFormat | undefined;
    const legacySource = args[3];
    const named = argument(args, "--format");
    const path = named ? args[2] : (legacySource ?? args[2]);
    // `import metadata PATH` alone: the format is recognized (6.4.14).
    const format = (named ??
      (legacySource === undefined
        ? null
        : legacyFormat)) as BibliographyInputFormat | null;
    if (
      !path ||
      (format !== null && !isIntakeBibliographyFormat(format)) ||
      (format === null && path === "-")
    )
      invalidInput();
    const bytes = await inputBytes(path, options);
    const value = await withApplication(options, async (app) =>
      app.importSessions.importBibliography(
        bytes,
        format,
        path === "-" ? null : (path.split("/").at(-1) ?? format),
        "cli",
      ),
    );
    return output(value, options);
  }
  if (command === "supplement-pdf") {
    const literatureId = parseLiteratureId(args[2]);
    const path = args[3] ?? argument(args, "--path");
    if (!path) invalidInput();
    const value = await withApplication(options, async (app) => {
      const source =
        path === "-"
          ? (options.stdin ?? process.stdin)
          : (async function* () {
              const file = createReadStream(path);
              try {
                for await (const chunk of file) yield chunk as Uint8Array;
              } finally {
                file.destroy();
              }
            })();
      return app.importSessions.supplementPdf(
        literatureId,
        source,
        { kind: "local", origin: "cli" },
        options.signal,
        undefined,
        undefined,
        {
          file_name: path === "-" ? "document.pdf" : path.split("/").at(-1)!,
        },
      );
    });
    return output(value, options);
  }
  if (command === "pdf") {
    const literatureId = args[2];
    const path = args[3] ?? argument(args, "--path");
    if (!literatureId || !path) invalidInput();
    const value = await withApplication(options, async (app) => {
      if (!app.maintenance)
        throw new Error("maintenance runtime is unavailable");
      const source =
        path === "-"
          ? (options.stdin ?? process.stdin)
          : (async function* () {
              const file = createReadStream(path);
              try {
                for await (const chunk of file) yield chunk as Uint8Array;
              } finally {
                file.destroy();
              }
            })();
      return app.maintenance.ingestPdfStream(
        {
          literature_id: literatureId,
          chunks: source,
          file_name: path === "-" ? "document.pdf" : path.split("/").at(-1)!,
        },
        options.signal,
      );
    });
    return output(value, options);
  }
  invalidInput();
}

async function executeExport(
  command: string | undefined,
  args: readonly string[],
  options: CliOptions,
): Promise<CliResult> {
  if (command === "metadata") {
    if (
      ["bibtex", "biblatex", "ris", "csl-json"].includes(args[2] ?? "") &&
      args[3]
    ) {
      // Export writes the four formats it always did.
      const format = args[2] as "bibtex" | "biblatex" | "ris" | "csl-json";
      const target = args[3];
      if (target !== "-" && !target.startsWith("/")) invalidInput();
      if (target === "-" && options.json) invalidInput();
      const selected = argumentsOf(args, "--literature-id");
      const discoveryRun = argument(args, "--discovery-run-id");
      const metaIds = argumentsOf(args, "--meta-literature-id");
      const selector: BibliographyExportSelector = selected.length
        ? {
            kind: "literatures",
            literature_ids: selected.map(parseLiteratureId),
          }
        : discoveryRun
          ? {
              kind: "discovery-run",
              discovery_run_id: parseDiscoveryRunId(discoveryRun),
            }
          : metaIds.length
            ? {
                kind: "meta-literatures",
                meta_literature_ids: metaIds.map(parseMetaLiteratureId),
              }
            : {
                kind: "query",
                query: query(argument(args, "--query"), args),
              };
      if (target === "-") {
        await withQueryApplication(options, (app) =>
          streamBibliographyExport(app.query, selector, format, (chunk) => {
            options.stdoutBytes?.(chunk);
          }),
        );
        return { code: 0 };
      }
      const exported = await withQueryApplication(options, (app) =>
        exportStream(
          (write) =>
            streamBibliographyExport(app.query, selector, format, write),
          target,
          {
            overwrite: args.includes("--overwrite"),
          },
        ),
      );
      return output(
        {
          format,
          exported: exported.exported_count,
          path: target,
        },
        options,
      );
    }
    const id = args[2];
    if (!id) invalidInput();
    const detail = await withQueryApplication(options, (app) =>
      app.query.detail(id),
    );
    return output(
      {
        literature: detail.literature,
        metadata_sha256: detail.metadata_sha256,
      },
      options,
    );
  }
  if (command === "pdf") {
    const id = args[2];
    const path = argument(args, "--path") ?? args[3];
    if (!id || !path) invalidInput();
    if (path === "-" && options.json) invalidInput();
    if (path === "-") {
      await withQueryApplication(options, async (app) => {
        const detail = await app.query.detail(id);
        const artifact = detail.primary_pdf?.asset;
        if (!artifact) throw new CliBusinessError();
        const chunks: Buffer[] = [];
        await app.literatureArtifacts.withArtifact(artifact, async (stream) => {
          for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        });
        options.stdoutBytes?.(Buffer.concat(chunks));
      });
      return { code: 0 };
    }
    await withQueryApplication(options, async (app) => {
      const detail = await app.query.detail(id);
      const artifact = detail.primary_pdf?.asset;
      if (!artifact) throw new CliBusinessError();
      await exportArtifact(app.literatureArtifacts, artifact, path, {
        overwrite: args.includes("--overwrite"),
      });
    });
    return output({ literature_id: id, exported: command, path }, options);
  }
  invalidInput();
}

const ARCHIVE_COMMANDS = new Set([
  "build",
  "status",
  "resume",
  "translate",
  "issues",
  "issue-count",
  "stats",
  "events",
  "resolve",
]);

async function executeArchive(
  command: string | undefined,
  args: readonly string[],
  options: CliOptions,
): Promise<CliResult> {
  if (!command || !ARCHIVE_COMMANDS.has(command)) invalidInput();
  const file = argument(args, "--request");
  const request: unknown = file
    ? parseStrictJsonValue(await inputBytes(file, options, 262144))
    : command === "status" || command === "resume"
      ? { literature_id: args[2] }
      : command === "issues"
        ? {
            ...(argument(args, "--reason")
              ? { reason: argument(args, "--reason") }
              : {}),
            ...(argument(args, "--part")
              ? { part: argument(args, "--part") }
              : {}),
            offset: integerOption(args, "--offset", 0),
            limit: integerOption(args, "--limit", 50),
          }
        : command === "stats" || command === "issue-count"
          ? {}
          : command === "events"
            ? {
                after: integerOption(args, "--after", 0),
                limit: integerOption(args, "--limit", 100),
              }
            : command === "build" && args[2] && !args[2].startsWith("--")
              ? {
                  schema_version: 2,
                  selector: {
                    kind: "literatures",
                    literature_ids: args[2].split(","),
                  },
                  mode: argument(args, "--mode") ?? "full",
                  from_step: argument(args, "--from-step") ?? null,
                  idempotency_key:
                    argument(args, "--idempotency-key") ??
                    `archive-${randomUUID()}`,
                }
              : command === "translate" && args[2] && !args[2].startsWith("--")
                ? {
                    literature_id: args[2],
                    target_language:
                      argument(args, "--target-language") ?? invalidInput(),
                  }
                : invalidInput();
  const envelope = { operation: command, request };
  if (["build", "resume", "resolve", "translate"].includes(command))
    return output(
      await withApplication(options, async (app) => {
        const result =
          command === "translate"
            ? await executeMaintenance(
                app,
                "document-translate",
                request,
                options.signal,
              )
            : await executeMaintenance(
                app,
                "archive",
                envelope,
                options.signal,
              );
        const job = (result as { job?: { job_id: string } })?.job;
        if (job && app.processingTasks) {
          await app.processingTasks.run(job.job_id, options.signal);
          return app.processingTasks.read(job.job_id);
        }
        return result;
      }),
      options,
    );
  const queryApp = await openCliQueryApplication(options);
  try {
    return output(
      await executeQuery(queryApp, "archive", envelope, options.signal),
      options,
    );
  } finally {
    await queryApp.close();
  }
}

async function executeJobs(
  command: string | undefined,
  args: readonly string[],
  options: CliOptions,
): Promise<CliResult> {
  if (command === "list") return runJsonQuery("task-list", args, options, true);
  if (command === "inspect") {
    const source = argument(args, "--request");
    if (!source || args.length !== 4 || args[2] !== "--request") invalidInput();
    const bytes = await inputBytes(source, options, 1024 * 1024 + 4096);
    if (bytes.byteLength > 1024 * 1024 + 4096) invalidInput();
    const request = parseStrictJsonValue(bytes);
    const value = await withQueryApplication(options, (app) =>
      readCliTaskInspect(app, request),
    );
    return output({ protocol_version: 1, result: value }, options);
  }
  if (command === "show") {
    const jobId = args[2];
    if (!jobId) invalidInput();
    return output(
      await withQueryApplication(options, async (app) => {
        if (!app.taskRead)
          throw new ProcessingTaskError("processing-unavailable");
        return app.taskRead(jobId);
      }),
      options,
    );
  }
  if (["pause", "cancel", "resume", "retry"].includes(command ?? "")) {
    const jobId = args[2];
    if (!jobId) invalidInput();
    return output(
      await withApplication(options, async (app) => {
        if (!app.processingTasks)
          throw new ProcessingTaskError("processing-unavailable");
        return app.processingTasks.control(
          jobId,
          command as "pause" | "cancel" | "resume" | "retry",
        );
      }),
      options,
    );
  }
  invalidInput();
}

async function execute(
  args: readonly string[],
  options: CliOptions,
): Promise<CliResult> {
  if (!args.length || args[0] === "--help" || args[0] === "-h")
    return usage(options);
  const [group, command] = args;
  if (group === "web" || group === "mcp")
    return executeWebAndMcp(group, args, options);
  if (
    (group === "jobs" && command === "runtime") ||
    (group === "browser" && command === "session")
  )
    return executeWorkbenchProxy(group, args, options);
  if (group === "config") return executeConfig(command, args, options);
  if (group === "storage") return executeStorage(command, args, options);
  if (group === "maintenance" || group === "doctor" || group === "document")
    return executeMaintenanceGroup(group, command, args, options);
  if (group === "import") return executeImport(command, args, options);
  if (group === "export") return executeExport(command, args, options);
  if (group === "archive") return executeArchive(command, args, options);
  if (group === "jobs") return executeJobs(command, args, options);
  if (group === "accounts")
    return executeAccountsResetPassword(args, options, invalidInput);
  invalidInput();
}

const SINGLE_WORD_COMMANDS = new Set(["mcp", "web", "doctor"]);

function extractGlobalAccountArg(args: readonly string[]): {
  readonly account: string | null;
  readonly rest: readonly string[];
} {
  let account: string | null = null;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") {
      rest.push(...args.slice(i));
      break;
    }
    if (token === "--account" || token.startsWith("--account=")) {
      if (account !== null) invalidInput();
      const value =
        token === "--account" ? args[++i] : token.slice("--account=".length);
      if (!value || value.startsWith("-")) invalidInput();
      account = value;
      continue;
    }
    rest.push(token);
  }
  return { account, rest };
}

/** Command name only for maintenance audit detail (spec §9.5: never includes argument values). */
function maintenanceCommandName(args: readonly string[]): string {
  const group = args[0];
  if (!group || !/^[a-z][a-z0-9-]{0,31}$/u.test(group)) return "unknown";
  if (SINGLE_WORD_COMMANDS.has(group)) return group;
  const sub = args[1];
  if (!sub || !/^[a-z][a-z0-9-]{0,31}$/u.test(sub)) return group;
  return `${group} ${sub}`;
}

function rejectUnsupportedEnvHome(options: CliOptions): CliResult | null {
  const envHome = process.env.SCIRETRIEVER_HOME?.trim();
  if (!envHome || resolve(envHome) === resolve(configurationHome(options)))
    return null;
  options.stderr?.(
    `${JSON.stringify({ code: "unsupported-sciretriever-home", message: "SCIRETRIEVER_HOME 不受支持（ADR 0025）；隔离实例请设 HOME=<临时目录>。" })}\n`,
  );
  return { code: 2 };
}

const rejectsGlobalAccount = (rest: readonly string[]) =>
  rest[0] === "web" ||
  rest[0] === "accounts" ||
  (rest[0] === "storage" && rest[1] === "upgrade-libraries");

export async function runCli(
  args: readonly string[],
  options: CliOptions = {},
): Promise<CliResult> {
  const effective: CliOptions = {
    ...options,
    json: options.json ?? args.includes("--json"),
  };
  const rejectedEnv = rejectUnsupportedEnvHome(effective);
  if (rejectedEnv) return rejectedEnv;
  try {
    const strippedJson = args.filter((argument) => argument !== "--json");
    const { account, rest } = extractGlobalAccountArg(strippedJson);
    let runtimeOptions: CliOptions = effective;
    if (account !== null) {
      if (!rest.length || rest[0] === "--help" || rest[0] === "-h") {
        return usage(effective);
      }
      if (rejectsGlobalAccount(rest)) invalidInput();
      const accountTarget = await enterAccountMaintenance({
        systemHome: configurationHome(effective),
        username: account,
        command: maintenanceCommandName(rest),
      });
      runtimeOptions = { ...effective, accountTarget };
    }
    return await withoutRestartAdmission(() =>
      withActivity({ actor: machineActor("cli") }, () =>
        execute(rest, runtimeOptions),
      ),
    );
  } catch (error) {
    const corruption = catalogCorruption(error);
    if (corruption) {
      effective.stderr?.(
        `${JSON.stringify({ code: corruption.code, maintenance_hint: corruption.maintenance_hint, technical_details: { sqlite_code: corruption.sqlite_code } })}\n`,
      );
      return { code: 3 };
    }
    const interrupted =
      error instanceof Error &&
      (error.name === "AbortError" ||
        (error instanceof MachineWorkbenchError &&
          error.code === "operation-cancelled") ||
        ((isQueryFailure(error) || isMaintenanceFailure(error)) &&
          error.code.endsWith("-cancelled")) ||
        ("code" in error && error.code === "queue-interrupted"));
    const probeCancelled =
      error instanceof ConfigurationProbeError &&
      error.code === "configuration-test-cancelled";
    const probeInvalid =
      error instanceof ConfigurationProbeError &&
      error.code === "configuration-probe-invalid";
    const input =
      error instanceof CliInputError ||
      error instanceof WorkbenchAccessError ||
      error instanceof ContractValidationError ||
      error instanceof TypeError ||
      (error instanceof SourceConfigurationError &&
        error.code === "source-configuration-invalid") ||
      probeInvalid;
    const configuration =
      error instanceof NetworkConfigurationError ||
      error instanceof ConfigurationOwnerError ||
      error instanceof ConfigurationBoundaryError ||
      error instanceof AccountConfigurationError ||
      error instanceof WebKeyFileError ||
      error instanceof AccountStoreError;
    const business =
      error instanceof SourceConfigurationError ||
      error instanceof RestartAdmissionError ||
      error instanceof WebSupervisorError ||
      error instanceof HomeInUseError ||
      error instanceof MachineWorkbenchError ||
      isQueryFailure(error) ||
      isMaintenanceFailure(error) ||
      error instanceof CliBusinessError ||
      error instanceof applicationBootstrap.QueryApplicationError ||
      error instanceof ArtifactExportError ||
      error instanceof BibliographyExportError ||
      error instanceof LiteratureNotFoundError;
    const document =
      error instanceof DocumentProcessingError ||
      error instanceof ParsingFailure ||
      error instanceof ArticleIdentityError ||
      error instanceof ProcessingTaskError;
    const catalog = error instanceof CatalogSchemaError;
    const code =
      interrupted || probeCancelled
        ? 130
        : input
          ? 2
          : configuration
            ? 4
            : business || catalog || document
              ? 3
              : 70;
    const failure =
      error instanceof NetworkConfigurationError ||
      error instanceof WorkbenchAccessError ||
      error instanceof WebKeyFileError ||
      error instanceof HomeInUseError ||
      error instanceof AccountStoreError ||
      error instanceof AccountConfigurationError ||
      error instanceof SourceConfigurationError ||
      error instanceof RestartAdmissionError ||
      error instanceof WebSupervisorError ||
      isQueryFailure(error) ||
      isMaintenanceFailure(error) ||
      error instanceof MachineWorkbenchError ||
      error instanceof DocumentProcessingError ||
      error instanceof ParsingFailure ||
      error instanceof ArticleIdentityError ||
      error instanceof ProcessingTaskError ||
      error instanceof applicationBootstrap.QueryApplicationError
        ? error.code
        : error instanceof LiteratureNotFoundError &&
            !args.includes("--request")
          ? "business-failed"
          : probeCancelled
            ? "configuration-test-cancelled"
            : interrupted
              ? "operation-interrupted"
              : input
                ? "invalid-command-input"
                : configuration
                  ? "configuration-failed"
                  : catalog
                    ? error.code
                    : business
                      ? "business-failed"
                      : "internal-failed";
    const body: Record<string, unknown> = { code: failure };
    if (error instanceof SourceConfigurationError) {
      body.problem = {
        display: "error",
        technical_details: sourceDetails(error.code),
      };
      if (error.current_revision)
        body.current_revision = error.current_revision;
    }
    if (error instanceof CliInputError && error.nextAction)
      body.next_action = error.nextAction;
    if (error instanceof WebKeyFileError)
      Object.assign(body, { key_file: error.keyFile, reason: error.reason });
    if (error instanceof WebSupervisorError && error.reason)
      body.reason = error.reason;
    if (args[0] === "web") {
      body.next_action =
        error instanceof WebKeyFileError
          ? `Web 密钥文件无效（${error.keyFile}，${error.reason}）；请删掉这个文件后重新启动服务。`
          : error instanceof HomeInUseError
            ? "另一个 SciRetriever 实例正在使用这个 home；请先停掉已有实例，或用 HOME=<临时目录> 隔离启动。"
            : error instanceof WebSupervisorError &&
                error.code === "socket-dir-invalid"
              ? "Check ownership, symlink status and 0700 permissions of the private runtime socket directory before restarting Web."
              : error instanceof WorkbenchAccessError
                ? error.code === "web-password-required"
                  ? "Set SCIRETRIEVER_WEB_PASSWORD to at least 12 characters, or unset it to use or generate web-key."
                  : "Use web --port 4174. Optional --host accepts an IPv4 listening address. --origin is no longer needed or supported."
                : configuration ||
                    (error instanceof WebSupervisorError &&
                      (error.code === "configuration-invalid" ||
                        error.code === "configuration-credential-invalid" ||
                        error.code === "account-configuration-invalid"))
                  ? "Check sciretriever config status and the configured catalog/artifact paths."
                  : catalog
                    ? "Check the configured catalog parent directory and inspect any existing catalog with sciretriever storage schema-inspect; only the current catalog layout is supported."
                    : "Check the local port, build assets and configuration before restarting Web.";
    }
    if (
      isQueryFailure(error) &&
      "details" in error &&
      error.details &&
      typeof error.details === "object"
    )
      Object.assign(body, error.details);
    if (error instanceof CatalogSchemaError) {
      body.reason = error.reason;
      if (error.addition) body.addition = error.addition;
    }
    effective.stderr?.(`${JSON.stringify(body)}\n`);
    return { code };
  }
}

async function isMainModule(): Promise<boolean> {
  if (!process.argv[1]) return false;
  try {
    return (
      (await realpath(process.argv[1])) ===
      (await realpath(fileURLToPath(import.meta.url)))
    );
  } catch {
    return false;
  }
}

/** Keep the handlers installed until the command has finished closing its application. */
export async function runWithCliSignals<T>(
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const stop = () => {
    if (controller.signal.aborted)
      process.stderr.write("Stop already requested. Finishing shutdown.\n");
    else controller.abort();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    return await run(controller.signal);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (await isMainModule()) {
  const result = await runWithCliSignals((signal) =>
    runCli(process.argv.slice(2), {
      stdout: (text) => process.stdout.write(text),
      stdoutBytes: (bytes) => process.stdout.write(bytes),
      stderr: (text) => process.stderr.write(text),
      stdin: process.stdin,
      signal,
    }),
  );
  process.exitCode = result.code;
}
