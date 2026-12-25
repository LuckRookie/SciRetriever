import type {
  ModelReasoningEffort,
  ModelReasoningLevel,
  TranslationLanguage,
} from "@sciretriever/contracts";
import type {
  AnalyzeConfig,
  ModelConfig,
  SourceMode,
  TagsConfig,
} from "../configuration/index.js";
import { LayeredConfigurationOwner } from "../configuration/account-layer.js";
import type {
  AdminDefaultModelState,
  AvailableModelEntry,
  ConfigurationServicesSource,
  ModelAssignmentEntry,
  ParsingAssignmentState,
  TypeScriptConfigurationOwner,
  TypeScriptConfigurationSnapshot,
} from "../configuration/owner.js";

interface McpPublicAvailableModel {
  readonly reference: string;
  readonly source: "shared" | "own";
  readonly provider: string;
  readonly model: string;
  readonly api?: string;
  readonly image: boolean;
  readonly stream: boolean;
  readonly reasoning: ModelReasoningEffort;
  readonly reasoning_levels?: readonly ModelReasoningLevel[];
  readonly adaptive_thinking?: boolean;
  readonly last_test: AvailableModelEntry["last_test"];
  readonly shared?: boolean;
}

interface McpPublicConfigurationSnapshot {
  readonly revision: string;
  readonly configuration: {
    readonly sources: {
      readonly metadata: {
        readonly mode: SourceMode;
        readonly providers: readonly string[];
        readonly limit?: number;
      };
      readonly acquisition: {
        readonly mode: SourceMode;
        readonly providers: readonly string[];
      };
    };
    readonly parsing: {
      readonly archive_profile: "pipeline" | "vlm-engine";
      readonly connection_mode: "loopback" | "remote" | null;
      readonly model_identity: string | null;
      readonly remote_upload_authorized: boolean;
      readonly shared: boolean;
    };
    readonly models: Readonly<Record<string, ModelConfig>>;
    readonly defaults: { readonly model: string | null };
    readonly analyze: AnalyzeConfig;
    readonly tags: TagsConfig;
    readonly proofread: {
      readonly model: string | null;
      readonly max_concurrent_pages: number;
    };
    readonly translation: {
      readonly target_language: TranslationLanguage;
      readonly max_concurrent_requests: number;
    };
    readonly browser: {
      readonly model: string | null;
      readonly enabled: boolean;
      readonly max_concurrency: number;
    };
    readonly execution: { readonly max_concurrency: number };
    readonly library: { readonly max_input_bytes: number };
  };
  readonly services?: ConfigurationServicesSource;
  readonly assignments?: readonly ModelAssignmentEntry[];
  readonly admin_default?: AdminDefaultModelState;
  readonly parsing?: ParsingAssignmentState;
  readonly available_models?: readonly McpPublicAvailableModel[];
}

function projectPublicAvailableModel(
  entry: AvailableModelEntry,
): McpPublicAvailableModel {
  return Object.freeze({
    reference: entry.reference,
    source: entry.source,
    provider: entry.provider,
    model: entry.model,
    ...(entry.source === "own" ? { api: entry.api } : {}),
    image: entry.image,
    stream: entry.stream,
    reasoning: entry.reasoning,
    ...(entry.reasoning_levels !== undefined
      ? { reasoning_levels: entry.reasoning_levels }
      : {}),
    ...(entry.adaptive_thinking !== undefined
      ? { adaptive_thinking: entry.adaptive_thinking }
      : {}),
    last_test: entry.last_test,
    ...(entry.shared !== undefined ? { shared: entry.shared } : {}),
  });
}

function projectPublicModels(
  models: Readonly<Record<string, ModelConfig>>,
): Readonly<Record<string, ModelConfig>> {
  const out: Record<string, ModelConfig> = {};
  for (const [ref, cfg] of Object.entries(models)) {
    out[ref] = Object.freeze({
      reasoning: cfg.reasoning,
      ...(cfg.reasoning_levels !== undefined
        ? { reasoning_levels: [...cfg.reasoning_levels] }
        : {}),
      ...(cfg.adaptive_thinking !== undefined
        ? { adaptive_thinking: cfg.adaptive_thinking }
        : {}),
      image: cfg.image,
      stream: cfg.stream,
      shared: cfg.shared,
    });
  }
  return Object.freeze(out);
}

/**
 * Project a configuration snapshot down to an explicit public allowlist for MCP:
 * never exposes credentials, secrets, private service/proxy URLs, or server file paths.
 */
function toMcpPublicConfigurationSnapshot(
  snapshot: TypeScriptConfigurationSnapshot,
): McpPublicConfigurationSnapshot {
  const cfg = snapshot.configuration;
  return Object.freeze({
    revision: snapshot.revision,
    configuration: Object.freeze({
      sources: Object.freeze({
        metadata: Object.freeze({
          mode: cfg.sources.metadata.mode,
          providers: [...cfg.sources.metadata.providers],
          ...(cfg.sources.metadata.limit !== undefined
            ? { limit: cfg.sources.metadata.limit }
            : {}),
        }),
        acquisition: Object.freeze({
          mode: cfg.sources.acquisition.mode,
          providers: [...cfg.sources.acquisition.providers],
        }),
      }),
      parsing: Object.freeze({
        archive_profile: cfg.parsing.archive_profile,
        connection_mode: cfg.parsing.connection_mode,
        model_identity: cfg.parsing.model_identity,
        remote_upload_authorized: cfg.parsing.remote_upload_authorized,
        shared: cfg.parsing.shared,
      }),
      models: projectPublicModels(cfg.models),
      defaults: Object.freeze({ model: cfg.defaults.model }),
      analyze: Object.freeze({
        model: cfg.analyze.model,
        metadata_max_output_tokens: cfg.analyze.metadata_max_output_tokens,
        content_max_output_tokens: cfg.analyze.content_max_output_tokens,
        reference_max_output_tokens: cfg.analyze.reference_max_output_tokens,
        max_input_bytes: cfg.analyze.max_input_bytes,
        max_chunk_bytes: cfg.analyze.max_chunk_bytes,
        max_chunk_count: cfg.analyze.max_chunk_count,
        max_total_llm_requests: cfg.analyze.max_total_llm_requests,
        max_total_output_tokens: cfg.analyze.max_total_output_tokens,
      }),
      tags: Object.freeze({
        max_per_literature: cfg.tags.max_per_literature,
        candidate_k: cfg.tags.candidate_k,
        backfill_batch: cfg.tags.backfill_batch,
        model: cfg.tags.model,
        consolidation_model: cfg.tags.consolidation_model,
        backfill_model: cfg.tags.backfill_model,
      }),
      proofread: Object.freeze({
        model: cfg.proofread.model,
        max_concurrent_pages: cfg.proofread.max_concurrent_pages,
      }),
      translation: Object.freeze({
        target_language: cfg.translation.target_language,
        max_concurrent_requests: cfg.translation.max_concurrent_requests,
      }),
      browser: Object.freeze({
        model: cfg.browser.model,
        enabled: cfg.browser.enabled,
        max_concurrency: cfg.browser.max_concurrency,
      }),
      execution: Object.freeze({
        max_concurrency: cfg.execution.max_concurrency,
      }),
      library: Object.freeze({
        max_input_bytes: cfg.library.max_input_bytes,
      }),
    }),
    ...(snapshot.services !== undefined ? { services: snapshot.services } : {}),
    ...(snapshot.assignments !== undefined
      ? { assignments: snapshot.assignments }
      : {}),
    ...(snapshot.admin_default !== undefined
      ? { admin_default: snapshot.admin_default }
      : {}),
    ...(snapshot.parsing !== undefined ? { parsing: snapshot.parsing } : {}),
    ...(snapshot.available_models !== undefined
      ? {
          available_models: Object.freeze(
            snapshot.available_models.map(projectPublicAvailableModel),
          ),
        }
      : {}),
  });
}

export async function readMcpPublicConfigurationSnapshot(
  owner: TypeScriptConfigurationOwner,
  signal?: AbortSignal,
): Promise<McpPublicConfigurationSnapshot> {
  const snapshot =
    owner instanceof LayeredConfigurationOwner
      ? await owner.readPublicSnapshot(signal)
      : await owner.read(signal);
  return toMcpPublicConfigurationSnapshot(snapshot);
}
