import { randomUUID } from "node:crypto";
import {
  archiveAlignmentStep,
  archiveTranslationStep,
  type ArchiveBuildRequest,
  type ArchiveIssue,
  type ArchivePart,
  type ArchiveState,
  type ArchiveStep,
  type TranslationLanguage,
} from "@sciretriever/contracts";
import { isQuotaExhaustedError } from "../application/portal-gate.js";
import { withActivity } from "../logging/activity.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import type { DocumentTranslationService } from "../translation/document.js";
import { partTranslation } from "../translation/unit-source.js";
import type { ArchiveRuntime } from "./orchestrator.js";

const mainOf = (state: ArchiveState) =>
  state.parts.find((p) => p.part === "main");
const proofreadText = (main: ArchivePart) =>
  main.text_level === "proofread" &&
  main.format === "arranged-v2" &&
  !!main.structure_annotation_id &&
  !!main.content_version;

/**
 * Why a paper cannot be translated on request (spec 9.6.1): no full text of
 * its primary PDF, neither draft nor proofread, or archiving running on the
 * proofread one. null when it can.
 */
export function translationRefusal(
  state: ArchiveState,
): "translation-needs-text" | "archive-busy" | null {
  const main = mainOf(state);
  if (main?.text_level === "draft" && main.document_version_id) return null;
  if (!main?.document_version_id || !proofreadText(main))
    return "translation-needs-text";
  return state.running || state.lane2_running ? "archive-busy" : null;
}

/** What the current text of a paper has in a language: nothing to do when it is whole. */
export async function textTranslationDone(
  database: SqliteWorker,
  main: ArchivePart,
  language: TranslationLanguage,
  aligned: boolean,
  signal?: AbortSignal,
): Promise<"complete" | "same-language" | null> {
  const row = await partTranslation(database, main, language, signal);
  if (row?.status === "same-language") return row.status;
  return row?.status === "complete" &&
    // Only a proofread text has alignment (spec 9.9).
    (!aligned ||
      main.text_level === "draft" ||
      row.alignment_state === "complete")
    ? row.status
    : null;
}

export interface TextTranslationResult extends Record<string, unknown> {
  readonly outcome:
    | "translated"
    | "skipped"
    | "failed"
    | "translation-needs-text"
    | "archive-busy";
  readonly issues?: readonly ArchiveIssue[];
}
interface TranslationHost {
  readonly database: SqliteWorker;
  readonly runtime: Pick<ArchiveRuntime, "translate" | "align" | "checkQuota">;
  status(id: string, signal?: AbortSignal): Promise<ArchiveState>;
  beginRun(
    literature_id: string,
    asset_id: string,
    mode: ArchiveBuildRequest["mode"],
    run_id: string,
    job_id: string | null,
    lane: "lane2",
    signal?: AbortSignal,
  ): Promise<unknown>;
  step(
    runId: string,
    request: ArchiveBuildRequest,
    part: ArchivePart,
    step: ArchiveStep,
    signal?: AbortSignal,
    language?: TranslationLanguage,
  ): Promise<void>;
}
/**
 * Translate a paper's current text into a language (ADR 0072, spec 9.6.1). A
 * proofread text: only the `translate` and `align` steps, in a run of its own
 * so attempts, usage, task progress and issues are recorded as for archiving.
 * A draft (spec 9.11) is in no archive run and has no steps; its failure is
 * thrown under its own code. A whole translation is skipped.
 */
export async function translateText(
  host: TranslationHost,
  request: ArchiveBuildRequest,
  language: TranslationLanguage,
  signal: AbortSignal | undefined,
  jobId: string | null,
): Promise<TextTranslationResult> {
  const id = request.literature_id,
    { database, runtime } = host,
    translate = runtime.translate!,
    state = await host.status(id, signal),
    main = mainOf(state),
    base = { literature_id: id, target_language: language },
    refusal = translationRefusal(state);
  if (refusal || !main)
    return { ...base, outcome: refusal ?? "translation-needs-text" };
  const done = await textTranslationDone(
    database,
    main,
    language,
    !!runtime.align,
    signal,
  );
  if (done) return { ...base, outcome: "skipped", state: done };
  if (main.text_level === "draft") {
    await runtime.checkQuota?.("agents", signal, "analyze");
    const { translation } = await translate.translateText(
      {
        literature_id: id,
        asset_id: main.asset_id,
        document_version_id: main.document_version_id!,
        annotation_id: null,
        force: false,
        target_language: language,
      },
      signal,
    );
    return { ...base, outcome: "translated", translation, issues: [] };
  }
  const runId = randomUUID();
  await host.beginRun(
    id,
    main.asset_id,
    state.mode,
    runId,
    jobId,
    "lane2",
    signal,
  );
  let interrupted = false,
    failed = false;
  try {
    for (const step of ["translate", "align"] as const) {
      if (step === "align" && !runtime.align) continue;
      try {
        await withActivity(
          { operation: `archive-${step}`, literature_id: id },
          () => host.step(runId, request, main, step, signal, language),
        );
      } catch (error) {
        if (signal?.aborted || isQuotaExhaustedError(error)) {
          interrupted = true;
          throw error;
        }
        // Alignment failure is recorded in archive_issues without failing the translation itself (spec 9.9).
        if (step === "translate") failed = true;
      }
    }
  } finally {
    await database.archive("finish", {
      literature_id: id,
      run_id: runId,
      interrupted,
    });
  }
  const record = archiveTranslationStep(language, translate.language),
    alignRecord = archiveAlignmentStep(language, translate.language),
    after = await host.status(id),
    steps = after.parts.find((p) => p.asset_id === main.asset_id)?.steps,
    receipt = steps?.find((s) => s.step === record),
    alignReceipt = steps?.find((s) => s.step === alignRecord);
  return {
    ...base,
    outcome: failed ? "failed" : "translated",
    translation: receipt?.output.translation ?? null,
    ...(alignReceipt
      ? { alignment: alignReceipt.output.alignment ?? null }
      : {}),
    issues: after.issues.filter(
      (i) =>
        (i.step === record || i.step === alignRecord) && i.resolution === null,
    ),
  };
}

/**
 * The draft of a paper being archived, translated while its text is arranged
 * and proofread (spec 9.11), so that there is a translation to read
 * meanwhile. Its failure is not the archive's: the `translate` step
 * translates what is missing.
 */
export class DraftTranslation {
  private readonly stop = new AbortController();
  private readonly running: Promise<unknown>;
  constructor(
    private readonly translate: Pick<
      DocumentTranslationService,
      "translateText" | "carryOver"
    > | null,
    private readonly literature_id: string,
    /** Null when there is no draft to translate. */
    draft: ArchivePart | null,
    checkQuota: ArchiveRuntime["checkQuota"],
    private readonly signal?: AbortSignal,
  ) {
    this.running = (async () => {
      if (!translate || !draft) return;
      await checkQuota?.("agents", signal, "analyze");
      await translate.translateText(
        {
          literature_id,
          asset_id: draft.asset_id,
          document_version_id: draft.document_version_id!,
          annotation_id: null,
          force: false,
          stop: this.stop.signal,
        },
        signal,
      );
    })().catch(() => undefined);
  }
  /**
   * The proofread text is there: no more of the draft is asked for, and what
   * is translated is kept for the paragraphs that did not change.
   */
  async carryOver({
    asset_id,
    document_version_id,
    structure_annotation_id: annotation_id,
  }: ArchivePart): Promise<void> {
    await this.end();
    if (!this.translate || !document_version_id || !annotation_id) return;
    await this.translate
      .carryOver(
        {
          literature_id: this.literature_id,
          asset_id,
          document_version_id,
          annotation_id,
        },
        this.signal,
      )
      .catch(() => undefined);
  }
  async end(): Promise<void> {
    this.stop.abort();
    await this.running;
  }
}
