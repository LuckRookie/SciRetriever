import {
  archiveLayersKeyBeforeTranslateLast,
  archiveStepForced,
  archiveStepKey,
  archiveTranslationForced,
} from "./input-key.js";
import { activityContext, withActivity } from "../logging/activity.js";
import { randomUUID } from "node:crypto";
import {
  ARCHIVE_LANE_1_STEPS,
  ARCHIVE_LANE_2_STEPS,
  ARCHIVE_STEPS,
  archiveAlignmentStep,
  archiveTranslationStep,
  parseArchiveBuildRequest,
  type ArchiveBuildRequest,
  type ArchiveState,
  type ArchivePart,
  type ArchiveStep,
  type ArchiveStepReceipt,
  type LiteratureStatus,
  type ParseDocumentReceipt,
  type TranslationLanguage,
} from "@sciretriever/contracts";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import type { ProofreadService } from "../proofread/service.js";
import type { ProofreadDocumentService } from "../document/proofread-publication.js";
import type { StructureAnnotationService } from "../document/annotations.js";
import type { ArchiveMetadataService } from "../literature/archive-metadata.js";
import type { ArchiveReferenceService } from "../literature/archive-references.js";
import type { TagService } from "../tags/service.js";
import type { LiteratureMetadataService } from "../literature/metadata-service.js";
import type { ExecutionRepository } from "../storage/execution/repository.js";
import {
  isQuotaExhaustedError,
  type QuotaCategory,
} from "../application/portal-gate.js";
export class ArchiveError extends Error {
  readonly code: string;
  constructor(code: string) {
    super("archive operation failed");
    this.name = "ArchiveError";
    this.code = code;
  }
}
export interface ArchiveRuntime {
  readonly text?: Pick<
    import("./text-pipeline.js").ArchiveTextPipeline,
    "arrange" | "proofread" | "render"
  > &
    Partial<
      Pick<import("./text-pipeline.js").ArchiveTextPipeline, "isTextCurrent">
    >;
  readonly proofread: Pick<ProofreadService, "build">;
  readonly documents: Pick<ProofreadDocumentService, "publish">;
  readonly structure: Pick<StructureAnnotationService, "build">;
  readonly metadata: Pick<ArchiveMetadataService, "build">;
  readonly references: Pick<ArchiveReferenceService, "build">;
  readonly tags: Pick<
    TagService,
    "build" | "state" | "assignment" | "consolidate"
  >;
  readonly metadataFields: Pick<LiteratureMetadataService, "read">;
  /**
   * The `translate` step (ADR 0068), the last one: the full text, then the
   * reading layers' translation part (ADR 0074 section 5). A runtime without
   * it, as in focused tests of other steps, leaves the step out.
   */
  readonly translate?: Pick<
    import("../translation/document.js").DocumentTranslationService,
    "build" | "language" | "existing"
  >;
  /**
   * The `align` step (ADR 0076, spec 9.9), right after `translate`: chunk-level
   * alignment of the stored full-text translation. A runtime without it leaves
   * the step out.
   */
  readonly align?: Pick<
    import("../translation/alignment.js").DocumentAlignmentService,
    "build" | "language" | "translationSha256"
  >;
  /**
   * The `layers` step (ADR 0069), original language only. A runtime
   * without it, as in focused tests of other steps, leaves the step out.
   */
  readonly layers?: Pick<
    import("../layers/document.js").DocumentLayersService,
    | "build"
    | "language"
    | "translationSha256"
    | "originalSha256"
    | "translationCurrent"
  >;
  readonly method_sha256: string;
  readonly archiveProfile?: "pipeline" | "vlm-engine";
  /** Optional portal quota gate called right before a step requiring a unified service starts. */
  readonly checkQuota?: (
    category: QuotaCategory,
    signal?: AbortSignal,
    work?: import("../configuration/owner.js").ModelWork,
  ) => Promise<void>;
  /**
   * Parse a part that has no raw parse for the deployment profile yet: Web, CLI
   * and MCP archiving start with parsing. Keeps the complete receipt when
   * available; only raw profile failures stop the archive chain.
   */
  readonly parse?: (
    input: {
      readonly literature_id: string;
      readonly asset_id: string;
      readonly asset_sha256: string;
      readonly profile: "pipeline" | "vlm-engine";
    },
    signal?: AbortSignal,
  ) => Promise<{
    readonly receipt: ParseDocumentReceipt | null;
    readonly failure_code: string | null;
  }>;
}
export type ArchiveStatus = ArchiveState & {
  status: LiteratureStatus;
  missing_step: string | null;
};
/**
 * Why a paper cannot be translated on request (spec 9.6.1): no primary PDF
 * with a proofread, rendered full text, or archiving already running. null
 * when it can.
 */
export function translationRefusal(
  state: ArchiveState,
): "translation-needs-proofread" | "archive-busy" | null {
  const main = state.parts.find((p) => p.part === "main");
  if (
    !main ||
    main.text_level !== "proofread" ||
    main.format !== "arranged-v2" ||
    !main.document_version_id ||
    !main.structure_annotation_id ||
    !main.content_version
  )
    return "translation-needs-proofread";
  return state.running ? "archive-busy" : null;
}
export class ArchiveOrchestrator {
  constructor(
    private readonly database: SqliteWorker,
    private readonly runtime: ArchiveRuntime,
  ) {}
  private skippedStepsForFailure(
    part: ArchivePart,
    step: "parse" | ArchiveStep,
  ): readonly ArchiveStep[] {
    const applicable: ArchiveStep[] =
      part.part === "main"
        ? ARCHIVE_STEPS.filter(
            (s) =>
              (s !== "layers" || !!this.runtime.layers) &&
              (s !== "translate" || !!this.runtime.translate) &&
              (s !== "align" || !!this.runtime.align),
          )
        : ["arrange", "proofread", "render"];
    if (step === "parse") return applicable;
    if (step === "arrange" || step === "proofread" || step === "render") {
      const index = applicable.indexOf(step);
      return index < 0 ? [] : applicable.slice(index + 1);
    }
    return [];
  }
  status(id: string, signal?: AbortSignal) {
    return this.database.archive<ArchiveStatus>(
      "state",
      { literature_id: id },
      signal,
    );
  }
  hasLane2Runtime(): boolean {
    return Boolean(
      this.runtime.layers || this.runtime.translate || this.runtime.align,
    );
  }
  /**
   * Checks whether lane 1 (`arrange` through `tags`) is already complete so a
   * resumed or redone paper can enter lane 2 directly without occupying a lane
   * 1 slot (spec 6.5).
   */
  async checkLane1Complete(
    value: unknown,
    signal?: AbortSignal,
    alreadyPublishedInJob = false,
  ): Promise<
    | { readonly complete: false }
    | {
        readonly complete: true;
        readonly needsLane2: boolean;
        readonly vocabularyBefore: number;
      }
  > {
    const request = parseArchiveBuildRequest(value),
      id = request.literature_id;
    if (request.translate_only) return { complete: false };
    const state = await this.status(id, signal),
      main = state.parts.find((p) => p.part === "main");
    if (!main) return { complete: false };
    if (alreadyPublishedInJob) {
      if (!main.document_version_id || !main.structure_annotation_id)
        return { complete: false };
      return {
        complete: true,
        needsLane2: this.hasLane2Runtime(),
        vocabularyBefore: (await this.runtime.tags.state(signal)).version,
      };
    }
    if (
      request.retry_page_indexes !== null ||
      (request.from_step !== null &&
        !(ARCHIVE_LANE_2_STEPS as readonly string[]).includes(
          request.from_step,
        ))
    )
      return { complete: false };
    const profiles =
      request.mode === "full"
        ? [
            this.runtime.archiveProfile ?? "vlm-engine",
            "vlm-engine-markdown-only",
          ]
        : ["vlm-engine-markdown-only"];
    const profile = this.runtime.archiveProfile ?? "vlm-engine",
      parses = request.mode === "full" && !!this.runtime.parse;
    if (main.format !== "arranged-v2" || !main.structure_satisfied)
      return { complete: false };
    for (const part of state.parts) {
      if (parses && !part.raw_profiles.includes(profile))
        return { complete: false };
      if (!profiles.some((p) => part.raw_profiles.includes(p)))
        return { complete: false };
      if (
        state.issues.some(
          (i) =>
            i.asset_id === part.asset_id &&
            i.step === "parse" &&
            i.resolution === null,
        )
      )
        return { complete: false };
      if (
        !part.proofread_id ||
        !part.proofread_complete ||
        !part.document_version_id ||
        !part.structure_annotation_id
      )
        return { complete: false };
      const arrange = part.steps.find((s) => s.step === "arrange");
      if (arrange?.status !== "done") return { complete: false };
      const arrangeMethod = (
        arrange.output.stats as { method_sha256?: unknown } | undefined
      )?.method_sha256;
      if (
        typeof arrangeMethod === "string" &&
        arrangeMethod !== this.runtime.method_sha256
      )
        return { complete: false };
      for (const step of ["proofread", "render"] as const) {
        const prior = part.steps.find((s) => s.step === step);
        if (prior?.status !== "done") return { complete: false };
        const expected = await this.input(request, part, step, signal);
        if (prior.input_sha256 !== expected.sha256) return { complete: false };
      }
      if (
        this.runtime.text?.isTextCurrent &&
        !(await this.runtime.text.isTextCurrent(
          part.asset_id,
          request.mode,
          signal,
        ))
      )
        return { complete: false };
    }
    const excluded = [
      "correction-or-editorial",
      "perspective-or-commentary",
    ].includes(state.article_kind ?? "");
    const mainSteps: readonly ArchiveStep[] = excluded
      ? ["metadata"]
      : ["metadata", "references", "tags"];
    for (const step of mainSteps) {
      const prior = main.steps.find((s) => s.step === step);
      if (prior?.status !== "done") return { complete: false };
      const expected = await this.input(request, main, step, signal);
      if (prior.input_sha256 !== expected.sha256) return { complete: false };
    }
    return {
      complete: true,
      needsLane2: this.hasLane2Runtime(),
      vocabularyBefore: (await this.runtime.tags.state(signal)).version,
    };
  }
  async summarize(
    id: string,
    vocabularyBefore: number,
  ): Promise<Record<string, unknown>> {
    const state = await this.status(id),
      after = (await this.runtime.tags.state()).version;
    return {
      outcome:
        state.status === "READY"
          ? "ready"
          : state.status === "EXCLUDED"
            ? "excluded"
            : state.issues.some(
                  (i) => i.reason === "needs-parse" && i.part === "main",
                )
              ? "needs-parse"
              : "failed",
      literature_id: id,
      status: state.status,
      issues: state.issues.filter(
        (i) => i.resolution !== "continue" && i.resolution !== "acknowledge",
      ),
      created_tags: after > vocabularyBefore,
      vocabulary_from: vocabularyBefore,
      vocabulary_through: after,
    };
  }
  async build(
    value: unknown,
    signal?: AbortSignal,
    jobId: string | null = null,
  ): Promise<Record<string, unknown>> {
    const request = parseArchiveBuildRequest(value);
    if (request.translate_only)
      return this.translateOnly(request, request.translate_only, signal, jobId);
    const lane1 = await this.buildLane1(request, signal, jobId);
    if (lane1.kind === "done") return lane1.result;
    return this.buildLane2(
      request,
      lane1.vocabularyBefore,
      signal,
      jobId,
      lane1.runId,
    );
  }
  /**
   * Lane 1 (spec 6.5): parse (when needed) and `arrange -> proofread -> render
   * -> metadata -> references -> tags` on main, plus `parse -> arrange ->
   * proofread -> render` on supplementary parts. Only enters lane 2 when main
   * `render` succeeded (spec 6.8) and at least one lane 2 service is present.
   */
  async buildLane1(
    value: unknown,
    signal?: AbortSignal,
    jobId: string | null = null,
  ): Promise<
    | {
        readonly kind: "done";
        readonly published: boolean;
        readonly result: Record<string, unknown>;
      }
    | {
        readonly kind: "lane2";
        readonly vocabularyBefore: number;
        readonly runId: string;
      }
  > {
    const request = parseArchiveBuildRequest(value),
      id = request.literature_id;
    const initial = await this.status(id, signal),
      main = initial.parts.find((p) => p.part === "main");
    if (!main)
      return {
        kind: "done",
        published: false,
        result: { outcome: "needs-pdf", literature_id: id },
      };
    const profiles =
      request.mode === "full"
        ? [
            this.runtime.archiveProfile ?? "vlm-engine",
            "vlm-engine-markdown-only",
          ]
        : ["vlm-engine-markdown-only"];
    const profile = this.runtime.archiveProfile ?? "vlm-engine",
      parses = request.mode === "full" && !!this.runtime.parse;
    if (!parses && !profiles.some((p) => main.raw_profiles.includes(p)))
      return {
        kind: "done",
        published: false,
        result: { outcome: "needs-parse", literature_id: id },
      };
    const runId = randomUUID(),
      before = (await this.runtime.tags.state(signal)).version;
    await this.database.archive(
      "begin",
      {
        literature_id: id,
        asset_id: main.asset_id,
        mode: request.mode,
        run_id: runId,
        job_id: jobId,
      },
      signal,
    );
    let interrupted = false,
      mainRendered = false;
    try {
      for (let part of [
        main,
        ...initial.parts.filter((p) => p.part !== "main"),
      ]) {
        if (signal?.aborted) throw new ArchiveError("archive-cancelled");
        // Parsing is the first step; an existing parse for the profile is reused.
        if (parses && !part.raw_profiles.includes(profile)) {
          const started = performance.now(),
            progress = (
              status: string,
              reason: string | null,
              receipt?: ParseDocumentReceipt,
              skippedSteps: readonly ArchiveStep[] = [],
            ) =>
              this.database.archive("parse", {
                run_id: runId,
                literature_id: id,
                asset_id: part.asset_id,
                status,
                reason,
                ...(receipt ? { receipt } : {}),
                ...(skippedSteps.length ? { skipped_steps: skippedSteps } : {}),
                elapsed_ms:
                  status === "running" ? 0 : performance.now() - started,
              });
          await progress("running", null);
          const parsedResult = await withActivity(
            { operation: "archive-parse", literature_id: id },
            () =>
              this.runtime.parse!(
                {
                  literature_id: id,
                  asset_id: part.asset_id,
                  asset_sha256: part.asset_sha256,
                  profile,
                },
                signal,
              ),
          );
          const failure = parsedResult.failure_code;
          await progress(
            failure ? "failed" : "done",
            failure,
            parsedResult.receipt ?? undefined,
            failure ? this.skippedStepsForFailure(part, "parse") : [],
          );
          if (signal?.aborted) throw new ArchiveError("archive-cancelled");
          if (failure) {
            // Parts are independent (spec 6.8): main parse failure skips the
            // remaining steps of main without stopping supplementary parts.
            continue;
          }
          const parsed = (await this.status(id, signal)).parts.find(
            (p) => p.asset_id === part.asset_id,
          );
          if (parsed) part = parsed;
        }
        if (!profiles.some((p) => part.raw_profiles.includes(p))) {
          await this.database.archive("parse", {
            run_id: runId,
            literature_id: id,
            asset_id: part.asset_id,
            status: "unavailable",
            reason: "needs-parse",
            skipped_steps: this.skippedStepsForFailure(part, "parse"),
            elapsed_ms: 0,
          });
          continue;
        }
        if (
          initial.issues.some(
            (i) =>
              i.asset_id === part.asset_id &&
              i.step === "parse" &&
              i.resolution === null,
          )
        ) {
          await this.database.archive("parse", {
            literature_id: id,
            asset_id: part.asset_id,
            clear: true,
          });
        }
        // Excluded article kinds skip references and tags while keeping lane 2
        // (spec 6.8). Step failures follow the dependency table instead of
        // stopping unrelated steps.
        let excluded = false;
        for (const step of ARCHIVE_LANE_1_STEPS) {
          if (
            part.part !== "main" &&
            ["metadata", "references", "tags"].includes(step)
          )
            continue;
          if (excluded) continue;
          try {
            await withActivity(
              { operation: `archive-${step}`, literature_id: id },
              () => this.step(runId, request, part, step, signal),
            );
            if (part.part === "main" && step === "render") mainRendered = true;
            if (
              step === "metadata" &&
              ["correction-or-editorial", "perspective-or-commentary"].includes(
                (await this.status(id, signal)).article_kind ?? "",
              )
            )
              excluded = true;
          } catch (error) {
            if (signal?.aborted || isQuotaExhaustedError(error)) throw error;
            const state = await this.status(id);
            const skippedSteps = this.skippedStepsForFailure(part, step);
            if (
              !state.issues.some(
                (i) =>
                  i.asset_id === part.asset_id &&
                  i.step === step &&
                  i.resolution === null,
              )
            ) {
              const reason =
                error &&
                typeof error === "object" &&
                "code" in error &&
                typeof error.code === "string"
                  ? error.code
                  : `${step}-failed`;
              await this.save(
                runId,
                id,
                part,
                step,
                part.part === "main" ? "failed" : "unavailable",
                "",
                {},
                reason,
                0,
                true,
                skippedSteps,
              );
            }
            // Without arrange/proofread/render, dependent steps of this part
            // cannot run (spec 6.8); other parts still proceed.
            if (["arrange", "proofread", "render"].includes(step)) break;
            // Metadata failures still let references, tags and lane 2 run using
            // existing metadata, unless article_kind excludes references/tags.
            if (step === "metadata") {
              if (
                [
                  "correction-or-editorial",
                  "perspective-or-commentary",
                ].includes(state.article_kind ?? "")
              )
                excluded = true;
            }
          }
        }
      }
      if (signal?.aborted) throw new ArchiveError("archive-cancelled");
    } catch (error) {
      interrupted = true;
      throw error;
    } finally {
      await this.database.archive("finish", {
        literature_id: id,
        run_id: runId,
        interrupted,
      });
    }
    if (!mainRendered) {
      return {
        kind: "done",
        published: false,
        result: await this.summarize(id, before),
      };
    }
    if (!this.hasLane2Runtime()) {
      return {
        kind: "done",
        published: true,
        result: await this.summarize(id, before),
      };
    }
    return { kind: "lane2", vocabularyBefore: before, runId };
  }
  /**
   * Lane 2 (spec 6.5): `layers -> translate -> align` serially on the main PDF.
   * Each step failure skips nothing (spec 6.8).
   */
  async buildLane2(
    value: unknown,
    vocabularyBefore: number,
    signal?: AbortSignal,
    jobId: string | null = null,
    existingRunId?: string,
  ): Promise<Record<string, unknown>> {
    const request = parseArchiveBuildRequest(value),
      id = request.literature_id;
    if (signal?.aborted) throw new ArchiveError("archive-cancelled");
    const initial = await this.status(id, signal),
      main = initial.parts.find((p) => p.part === "main");
    if (!main) return { outcome: "needs-pdf", literature_id: id };
    if (!this.hasLane2Runtime()) return this.summarize(id, vocabularyBefore);
    const runId = existingRunId ?? randomUUID();
    await this.database.archive(
      "begin",
      {
        literature_id: id,
        asset_id: main.asset_id,
        mode: request.mode,
        run_id: runId,
        job_id: jobId,
      },
      signal,
    );
    let interrupted = false;
    try {
      for (const step of ARCHIVE_LANE_2_STEPS) {
        if (signal?.aborted) throw new ArchiveError("archive-cancelled");
        if (step === "layers" && !this.runtime.layers) continue;
        if (step === "translate" && !this.runtime.translate) continue;
        if (step === "align" && !this.runtime.align) continue;
        try {
          await withActivity(
            { operation: `archive-${step}`, literature_id: id },
            () => this.step(runId, request, main, step, signal),
          );
        } catch (error) {
          if (signal?.aborted || isQuotaExhaustedError(error)) throw error;
          const state = await this.status(id);
          if (
            !state.issues.some(
              (i) =>
                i.asset_id === main.asset_id &&
                i.step === step &&
                i.resolution === null,
            )
          ) {
            const reason =
              error &&
              typeof error === "object" &&
              "code" in error &&
              typeof error.code === "string"
                ? error.code
                : `${step}-failed`;
            await this.save(
              runId,
              id,
              main,
              step,
              "failed",
              "",
              {},
              reason,
              0,
              true,
              [],
            );
          }
          // layers, translate and align failures skip nothing (spec 6.8).
        }
      }
      if (signal?.aborted) throw new ArchiveError("archive-cancelled");
    } catch (error) {
      interrupted = true;
      throw error;
    } finally {
      await this.database.archive("finish", {
        literature_id: id,
        run_id: runId,
        interrupted,
      });
    }
    return this.summarize(id, vocabularyBefore);
  }
  /**
   * Translate one paper into a language on request (ADR 0072, spec 9.6.1):
   * only the `translate` step, on the current proofread content version, in a
   * run of its own so attempts, usage, task progress and issues are recorded
   * as for archiving. A complete (or same-language) translation is skipped.
   */
  private async translateOnly(
    request: ArchiveBuildRequest,
    language: TranslationLanguage,
    signal?: AbortSignal,
    jobId: string | null = null,
  ): Promise<Record<string, unknown>> {
    const id = request.literature_id,
      translate = this.runtime.translate;
    if (!translate) throw new ArchiveError("archive-runtime-unavailable");
    const state = await this.status(id, signal),
      main = state.parts.find((p) => p.part === "main"),
      base = { literature_id: id, target_language: language };
    const refusal = translationRefusal(state);
    if (refusal || !main) return { ...base, outcome: refusal };
    const row = await this.database.archive<
      | import("../storage/sqlite/document-translation-engine.js").DocumentTranslationRow
      | null
    >(
      "translation",
      {
        document_version_id: main.document_version_id!,
        content_version: main.content_version!,
        target_language: language,
      },
      signal,
    );
    const existing = row?.status ?? null;
    if (
      existing === "same-language" ||
      (existing === "complete" &&
        (!this.runtime.align || row?.alignment_state === "complete"))
    )
      return { ...base, outcome: "skipped", state: existing };
    const runId = randomUUID();
    await this.database.archive(
      "begin",
      {
        literature_id: id,
        asset_id: main.asset_id,
        mode: state.mode,
        run_id: runId,
        job_id: jobId,
      },
      signal,
    );
    let interrupted = false,
      failed = false;
    try {
      await withActivity(
        { operation: "archive-translate", literature_id: id },
        () => this.step(runId, request, main, "translate", signal, language),
      );
    } catch (error) {
      if (signal?.aborted || isQuotaExhaustedError(error)) {
        interrupted = true;
        await this.database.archive("finish", {
          literature_id: id,
          run_id: runId,
          interrupted,
        });
        throw error;
      }
      failed = true;
    }
    if (!interrupted && this.runtime.align) {
      try {
        await withActivity(
          { operation: "archive-align", literature_id: id },
          () => this.step(runId, request, main, "align", signal, language),
        );
      } catch (error) {
        if (signal?.aborted || isQuotaExhaustedError(error)) {
          interrupted = true;
          await this.database.archive("finish", {
            literature_id: id,
            run_id: runId,
            interrupted,
          });
          throw error;
        }
        // Alignment failure is recorded in archive_issues without failing the translation itself (spec 9.9).
      }
    }
    await this.database.archive("finish", {
      literature_id: id,
      run_id: runId,
      interrupted,
    });
    const record = archiveTranslationStep(language, translate.language),
      alignRecord = archiveAlignmentStep(language, translate.language),
      after = await this.status(id),
      mainSteps = after.parts.find((p) => p.asset_id === main.asset_id)?.steps,
      receipt = mainSteps?.find((s) => s.step === record),
      alignReceipt = mainSteps?.find((s) => s.step === alignRecord);
    return {
      ...base,
      outcome: failed ? "failed" : "translated",
      translation: receipt?.output.translation ?? null,
      ...(alignReceipt
        ? { alignment: alignReceipt.output.alignment ?? null }
        : {}),
      issues: after.issues.filter(
        (i) =>
          (i.step === record || i.step === alignRecord) &&
          i.resolution === null,
      ),
    };
  }
  private async input(
    request: ArchiveBuildRequest,
    part: ArchivePart,
    step: ArchiveStep,
    signal?: AbortSignal,
    language?: TranslationLanguage,
  ) {
    const state = await this.status(request.literature_id, signal),
      current = state.parts.find((p) => p.asset_id === part.asset_id);
    if (!current || current.part !== part.part)
      throw new ArchiveError("archive-primary-stale");
    const metadata = ["metadata", "tags"].includes(step)
      ? await this.runtime.metadataFields.read(request.literature_id, signal)
      : null;
    const assignment =
      step === "tags"
        ? await this.runtime.tags.assignment(request.literature_id, signal)
        : null;
    const layers = this.runtime.layers ?? null,
      library =
        this.runtime.translate?.language ??
        this.runtime.align?.language ??
        null,
      stepLanguage =
        step === "translate" || step === "align" ? (language ?? library) : null,
      fixed =
        current.document_version_id && current.content_version
          ? {
              document_version_id: current.document_version_id,
              content_version: current.content_version,
            }
          : null;
    const alignTranslationSha256 =
      step === "align" && fixed && stepLanguage && this.runtime.align
        ? await this.runtime.align.translationSha256(
            fixed.document_version_id,
            fixed.content_version,
            stepLanguage,
            signal,
          )
        : null;
    const key = (layersSha256: string | null) =>
      archiveStepKey(
        this.runtime.method_sha256,
        request.mode,
        current,
        step,
        metadata,
        assignment?.assignment_sha256 ?? null,
        stepLanguage,
        layersSha256,
        alignTranslationSha256,
      );
    const layersKey =
      layers && fixed
        ? {
            literature_id: request.literature_id,
            asset_id: current.asset_id,
            ...fixed,
          }
        : null;
    // Only the library language writes the layers' translation part
    // (spec 9.6.1, 10.5).
    const original =
      step === "translate" && layers && layersKey && stepLanguage === library
        ? await layers.originalSha256(layersKey, signal)
        : null;
    return {
      state,
      current,
      metadata,
      sha256: await key(original),
      /**
       * The key a done step recorded before ADR 0074 section 5 that still
       * stands for the same result, or null: layers of the same content and
       * file version, or a translation whose layers part, written by the
       * layers step then, was made from the current translation.
       */
      before: async (): Promise<string | null> =>
        step === "layers" && layers && layersKey
          ? archiveLayersKeyBeforeTranslateLast(
              current,
              layers.language,
              await layers.translationSha256(
                layersKey.document_version_id,
                layersKey.content_version,
                signal,
              ),
            )
          : step === "translate" &&
              original !== null &&
              layers &&
              layersKey &&
              (await layers.translationCurrent(layersKey, signal))
            ? key(null)
            : null,
    };
  }
  private async step(
    runId: string,
    request: ArchiveBuildRequest,
    part: ArchivePart,
    step: ArchiveStep,
    signal?: AbortSignal,
    /** The translate step's language when not the library default (ADR 0072). */
    language?: TranslationLanguage,
  ) {
    if (signal?.aborted) throw new ArchiveError("archive-cancelled");
    const id = request.literature_id,
      input = await this.input(request, part, step, signal, language),
      // An on-request translation/alignment into another language keeps its own record (spec 9.6.1, 9.9).
      record =
        step === "translate" && language && this.runtime.translate
          ? archiveTranslationStep(language, this.runtime.translate.language)
          : step === "align" && language && this.runtime.align
            ? archiveAlignmentStep(language, this.runtime.align.language)
            : step,
      prior = input.current.steps.find((s) => s.step === record),
      force = archiveStepForced(step, request.from_step);
    // Early stages validate their method/manual inputs in the existing publication services.
    if (
      !force &&
      [
        "translate",
        "align",
        "layers",
        "metadata",
        "references",
        "tags",
      ].includes(step) &&
      prior?.status === "done" &&
      (prior.input_sha256 === input.sha256 ||
        // A result recorded under the earlier key is kept and recorded
        // under the current key.
        prior.input_sha256 === (await input.before()))
    ) {
      await this.save(
        runId,
        id,
        part,
        record,
        "done",
        input.sha256,
        {
          ...prior.output,
          usage: { calls: 0, input_tokens: 0, output_tokens: 0 },
        },
        null,
        0,
        false,
      );
      return;
    }
    if (["metadata", "tags", "layers", "translate", "align"].includes(step)) {
      await this.runtime.checkQuota?.(
        "agents",
        signal,
        step === "tags" ? "tags" : "analyze",
      );
    }
    const start = performance.now();
    let output: Record<string, unknown> = {};
    await this.save(
      runId,
      id,
      part,
      record,
      "running",
      input.sha256,
      {},
      null,
      0,
      false,
    );
    try {
      if (step === "arrange" || step === "proofread" || step === "render") {
        if (!this.runtime.text)
          throw new ArchiveError("archive-runtime-unavailable");
        output =
          step === "arrange"
            ? await this.runtime.text.arrange(
                part.asset_id,
                request.mode,
                signal,
                force,
              )
            : step === "proofread"
              ? await this.runtime.text.proofread(
                  part.asset_id,
                  request.mode,
                  request.retry_page_indexes,
                  signal,
                  async (page, reused, usage, counts) => {
                    const job = activityContext().job_id;
                    if (!job) return;
                    await this.database.appendExecutionEvent({
                      event_id: `archive-page:${randomUUID()}`,
                      job_id: job,
                      sequence: -1,
                      kind: "archive-progress",
                      created_at: new Date().toISOString(),
                      payload: {
                        schema_version: 2,
                        run_id: runId,
                        attempt_id: `${runId}:${part.asset_id}:proofread`,
                        literature_id: id,
                        asset_id: part.asset_id,
                        part: part.part,
                        step: "proofread",
                        phase: reused
                          ? "reused"
                          : page.status === "accepted"
                            ? "page-accepted"
                            : page.stop
                              ? "stopped"
                              : "progress",
                        page_index: page.page_index,
                        pages: counts,
                        usage,
                        stop: page.stop,
                      },
                    });
                  },
                )
              : await this.runtime.text.render(id, part.asset_id, signal);
        if (
          step === "render" &&
          part.part === "main" &&
          !output.structure_satisfied
        )
          throw new ArchiveError("structure-unsatisfied");
      } else {
        const reference = {
          literature_id: id,
          document_version_id: input.current.document_version_id,
          annotation_id: input.current.structure_annotation_id,
        };
        if (!reference.document_version_id || !reference.annotation_id)
          throw new ArchiveError("structure-unsatisfied");
        if (step === "translate") {
          const forced = archiveTranslationForced(request.from_step);
          output = {
            ...(await this.runtime.translate!.build(
              {
                literature_id: id,
                asset_id: part.asset_id,
                document_version_id: reference.document_version_id,
                annotation_id: reference.annotation_id,
                force: forced.text,
                force_layers: forced.layers,
                ...(language ? { target_language: language } : {}),
              },
              signal,
            )),
          };
        } else if (step === "align") {
          output = {
            ...(await this.runtime.align!.build(
              {
                literature_id: id,
                asset_id: part.asset_id,
                document_version_id: reference.document_version_id,
                annotation_id: reference.annotation_id,
                force,
                ...(language ? { target_language: language } : {}),
              },
              signal,
            )),
          };
        } else if (step === "layers") {
          output = {
            ...(await this.runtime.layers!.build(
              {
                literature_id: id,
                asset_id: part.asset_id,
                document_version_id: reference.document_version_id,
                annotation_id: reference.annotation_id,
                force,
              },
              signal,
            )),
          };
        } else if (step === "metadata") {
          output = {
            ...reference,
            ...(await this.runtime.metadata.build(
              {
                ...reference,
                expected_revision: input.metadata!.metadata_revision,
              },
              signal,
            )),
          };
          if (output.status === "failed")
            throw new ArchiveError(
              String((output.missing as string[])[0] ?? "metadata-missing"),
            );
        } else if (step === "references") {
          output = {
            ...(await this.runtime.references.build(reference, signal)),
          };
          if (output.total === 0) throw new ArchiveError("references-missing");
        } else {
          output = {
            ...reference,
            ...(await this.runtime.tags.build(reference, signal)),
          };
          if (!(await this.runtime.tags.assignment(id, signal))?.items.length)
            throw new ArchiveError("tags-empty");
        }
      }
      // Record a successfully committed step even if cancellation arrived just after publication.
      const after = await this.input(request, part, step, undefined, language);
      await this.save(
        runId,
        id,
        part,
        record,
        "done",
        after.sha256,
        output,
        null,
        performance.now() - start,
        true,
      );
    } catch (error) {
      if (isQuotaExhaustedError(error)) {
        await this.save(
          runId,
          id,
          part,
          record,
          "pending",
          input.sha256,
          {},
          null,
          performance.now() - start,
          false,
        );
        throw error;
      }
      if (
        error &&
        typeof error === "object" &&
        "output" in error &&
        error.output &&
        typeof error.output === "object"
      )
        output = { ...output, ...error.output };
      const originalCode = signal?.aborted
        ? "archive-cancelled"
        : error &&
            typeof error === "object" &&
            "code" in error &&
            typeof error.code === "string"
          ? error.code
          : `${step}-failed`;
      const code = [
        "proofread-needs-parse",
        "proofread-input-missing",
      ].includes(originalCode)
        ? "needs-parse"
        : step === "references" && !signal?.aborted
          ? "references-missing"
          : step === "translate" &&
              !signal?.aborted &&
              originalCode !== "translation-incomplete" &&
              // The layers' translation part is the translate step's (ADR 0074 section 5).
              originalCode !== "layers-translation-incomplete"
            ? "translation-unavailable"
            : step === "align" &&
                !signal?.aborted &&
                originalCode !== "alignment-incomplete"
              ? "alignment-unavailable"
              : step === "layers" &&
                  !signal?.aborted &&
                  originalCode !== "layers-incomplete"
                ? "layers-unavailable"
                : originalCode;
      if (!output.stop)
        output = {
          ...output,
          stop: {
            code: signal?.aborted
              ? "cancelled"
              : error instanceof Error &&
                  error.message === "proofread-renderer-unavailable"
                ? "page-tools-unavailable"
                : step === "render"
                  ? "render-failed"
                  : "other",
            step,
            scope: "part",
            page_index: null,
            retryable: true,
            cause_code: /^[a-z][a-z0-9-]{0,80}$/u.test(originalCode)
              ? originalCode
              : `${step}-failed`,
            validation: null,
            progress: null,
          },
        };
      if (code !== originalCode)
        output = { ...output, failure_code: originalCode };
      await this.save(
        runId,
        id,
        part,
        record,
        signal?.aborted
          ? "pending"
          : part.part === "main"
            ? "failed"
            : "unavailable",
        input.sha256,
        output,
        code,
        performance.now() - start,
        true,
        signal?.aborted ? [] : this.skippedStepsForFailure(part, step),
      );
      throw error;
    }
  }
  private async save(
    run: string,
    id: string,
    part: ArchivePart,
    step: ArchiveStepReceipt["step"],
    status: ArchiveStepReceipt["status"],
    input: string,
    output: Record<string, unknown>,
    reason: string | null,
    elapsed: number,
    record: boolean,
    skippedSteps: readonly ArchiveStep[] = [],
  ) {
    const usage = output.usage as
      | Partial<import("@sciretriever/contracts").ArchiveModelUsage>
      | undefined;
    const usageComplete =
      usage !== undefined &&
      (output.usage as { usage_complete?: boolean } | undefined)
        ?.usage_complete !== false &&
      usage.input_tokens !== undefined &&
      usage.input_tokens !== null &&
      usage.output_tokens !== undefined &&
      usage.output_tokens !== null;
    return this.database.archive("step", {
      run_id: run,
      record_attempt: record,
      ...(skippedSteps.length ? { skipped_steps: skippedSteps } : {}),
      receipt: {
        literature_id: id,
        asset_id: part.asset_id,
        step,
        status,
        input_sha256: input,
        output: {
          schema_version: 2,
          run_id: run,
          attempt_id: `${run}:${part.asset_id}:${step}`,
          ...output,
          usage: {
            calls: usage?.calls ?? 0,
            compaction_calls:
              (output.usage as { compaction_calls?: number } | undefined)
                ?.compaction_calls ?? 0,
            input_tokens: usage?.input_tokens ?? null,
            output_tokens: usage?.output_tokens ?? null,
            usage_complete: usageComplete,
            elapsed_ms: Math.round(elapsed),
            ...(usage?.rate_limits?.length
              ? { rate_limits: usage.rate_limits }
              : {}),
          },
          stats: {
            ...((output.stats as object) ?? {}),
            workflow: "arranged-v2",
            method_sha256: this.runtime.method_sha256,
            usage_complete: usageComplete,
            required_pages: Array.isArray(output.pages)
              ? output.pages.filter((p) => p.status !== "not-required").length
              : null,
            status,
          },
        },
        reason,
        elapsed_ms: Math.round(elapsed),
        calls: usage?.calls ?? 0,
        input_tokens: usage?.input_tokens ?? 0,
        output_tokens: usage?.output_tokens ?? 0,
      },
    });
  }
  async finish(jobId: string, repository: ExecutionRepository) {
    // The job's vocabulary baseline is durable, so cancellation after tag creation still runs this hook.
    const events = await repository.listEvents(jobId, -1, 1000);
    const baseline = events.find((e) => e.kind === "archive-vocabulary-start")
      ?.payload as { version: number } | undefined;
    if (
      !baseline ||
      (await this.runtime.tags.state()).version <= baseline.version
    )
      return;
    if (
      !(
        await this.database.archive<{ claimed: boolean }>("hook", {
          job_id: jobId,
          state: "running",
        })
      ).claimed
    )
      return;
    const start = performance.now();
    try {
      const result = await withActivity(
        { operation: "archive-consolidate", job_id: jobId },
        () => this.runtime.tags.consolidate(),
      );
      const elapsed_ms = Math.round(performance.now() - start);
      await this.database.archive("hook", {
        job_id: jobId,
        state: "done",
        elapsed_ms,
        method_sha256: this.runtime.method_sha256,
        result: { ...result, elapsed_ms },
      });
    } catch (error) {
      const elapsed_ms = Math.round(performance.now() - start);
      const errorOutput =
        error &&
        typeof error === "object" &&
        "output" in error &&
        error.output &&
        typeof error.output === "object"
          ? (error.output as Record<string, unknown>)
          : {};
      const reason =
        error &&
        typeof error === "object" &&
        "code" in error &&
        typeof error.code === "string"
          ? error.code
          : "tag-consolidation-failed";
      await this.database.archive("hook", {
        job_id: jobId,
        state: "failed",
        elapsed_ms,
        method_sha256: this.runtime.method_sha256,
        reason,
        result: {
          code: "tag-consolidation-failed",
          ...errorOutput,
          elapsed_ms,
        },
      });
    }
  }
  async beginBatch(jobId: string, repository: ExecutionRepository) {
    if (
      (await repository.listEvents(jobId, -1, 1000)).some(
        (e) => e.event_id === `${jobId}:archive-vocabulary-start`,
      )
    )
      return;
    const version = (await this.runtime.tags.state()).version;
    await repository.appendEvent({
      event_id: `${jobId}:archive-vocabulary-start`,
      job_id: jobId,
      sequence: -1,
      kind: "archive-vocabulary-start",
      payload: { version },
      created_at: new Date().toISOString(),
    });
  }
}
