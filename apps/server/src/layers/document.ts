import { createHash } from "node:crypto";
import { lane2CacheKey } from "../translation/usage.js";
import { withActivity } from "../logging/activity.js";
import {
  LAYERS_FILE_SCHEMA_VERSION,
  LAYERS_MIN_CODE_POINTS,
  LAYERS_PRIMARY_MIN,
  READING_LAYERS_PROMPT_VERSION,
  READING_LAYERS_SECTION_PROMPT_VERSION,
  READING_LAYERS_TRANSLATION_PROMPT_VERSION,
  SENTENCE_SPLIT_RULE,
  archiveContentVersion,
  type DocumentLayersFile,
  type DocumentTranslationFile,
  type LayersDigest,
  type LayersNotApplicableReason,
  type LayersTranslatedDataRow,
  type LayersTranslatedLine,
  type LayersTranslatedPoint,
  type LayersTranslationPart,
  type TranslationLanguage,
} from "@sciretriever/contracts";
import { remoteRetryDelayMs } from "../archive/text-session.js";
import { withLane2ModelSlot } from "../archive/lane2-parallel.js";
import {
  LEGACY_ARRANGED_DOCUMENT_BUILDER,
  isArrangedBuilder,
} from "../archive/render.js";
import { SqliteDocumentStorage } from "../document/storage.js";
import { SqliteArchiveTextStorage } from "../storage/archive-text.js";
import type { FileStore } from "../storage/files/store.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import { SqliteAnnotationStorage } from "../storage/structure-annotations.js";
import { type DocumentTranslationStore } from "../translation/document.js";
import { documentUnits } from "../translation/unit-source.js";
import {
  TranslationError,
  waitForTranslationRetry,
  type RemoteRetryBackoff,
  type TranslationService,
} from "../translation/service.js";
import {
  addUsage,
  halves,
  packLayersSections,
  recordUnansweredSlices,
  sectionLineInputParts,
  sectionsInputParts,
  translationSectionsInput,
  type PackedSectionSlice,
  type Usage,
} from "./batch.js";
import {
  DocumentLayersStore,
  layersTranslationComplete,
  layersTranslationCurrent,
} from "./store.js";
import {
  LayersAnswerError,
  checkDocumentAnswer,
  checkLineAnswer,
  checkSectionsAnswer,
  checkTranslationDocumentAnswer,
  checkTranslationSectionAnswer,
  checkTranslationSectionsAnswer,
  documentInput,
  emptyDropped,
  layersPlan,
  numberedPoints,
  sectionLineTranslationInput,
  translationDocumentInput,
  translationSectionInput,
  type CheckedDocument,
  type Dropped,
  type LayersGroup,
  type LayersNote,
  type LayersParagraph,
  type LayersPlan,
  type LayersStructure,
  type MissingAnnotatableUnit,
  type TranslatedParagraph,
} from "./check.js";
import {
  LAYERS_DOCUMENT_SCHEMA,
  LAYERS_DOCUMENT_SYSTEM,
  LAYERS_SECTION_LINE_SCHEMA,
  LAYERS_SECTION_LINE_SYSTEM,
  LAYERS_SECTION_SCHEMA,
  LAYERS_SECTION_SYSTEM,
  LAYERS_TRANSLATION_DOCUMENT_SCHEMA,
  LAYERS_TRANSLATION_SECTION_SCHEMA,
  layersTranslationDocumentSystem,
  layersTranslationSectionLineSystem,
  layersTranslationSectionSystem,
} from "./prompt.js";

const sha = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
const LAYERS_TRANSLATION_REPAIR_MAX_ROUNDS = 2;

type Structure = LayersStructure;
export {
  DocumentLayersStore,
  layersTranslationComplete,
  layersTranslationCurrent,
};
export {
  LayersAnswerError,
  checkDocumentAnswer,
  checkSectionAnswer,
  figureCaption,
  layersPlan,
  unitSentences,
  type LayersPlan,
} from "./check.js";

export class LayersStepError extends Error {
  constructor(
    readonly code:
      | "layers-incomplete"
      | "layers-unavailable"
      | "layers-translation-incomplete",
    readonly output: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "LayersStepError";
  }
}

export interface LayersStepInput {
  readonly literature_id: string;
  readonly asset_id: string;
  readonly document_version_id: string;
  readonly annotation_id: string;
  /**
   * `build`: `from_step: layers`, redo the original. `translate`: redo the
   * translation part although it was made from the current translation.
   */
  readonly force: boolean;
}
/** The model is not configured: no call can be made (spec 10.3). */
class ModelUnavailable extends Error {
  constructor(options: ErrorOptions) {
    super("translation-model-unavailable", options);
  }
}
/** The calls of one build: usage, the model that answered, answers received. */
interface Calls {
  readonly usage: Usage;
  model: string | null;
  answered: number;
}
type Reply = Awaited<ReturnType<TranslationService["structured"]>>;
type Part = { readonly index: number; readonly of: number } | null;
type Line = { statement: string; label: string | null };
type PartDropped = LayersTranslationPart["dropped"] extends infer D
  ? { -readonly [K in keyof D]: number }
  : never;
interface TranslationBatchSlice {
  readonly group: LayersGroup;
  readonly heading: string | null;
  readonly paragraphs: readonly TranslatedParagraph[];
  readonly part: Part;
  readonly originalLine: string | null;
  readonly needsLine: boolean;
}

interface MissingAnnotatableSummary {
  readonly unanswered: number;
  readonly empty: number;
  readonly overlong: number;
  readonly no_evidence: number;
  readonly units: readonly Omit<MissingAnnotatableUnit, "start_utf8">[];
  readonly units_truncated: boolean;
}
/** What the original calls made (spec 10.3), before the file is written. */
interface Original {
  readonly notes: readonly LayersNote[];
  readonly lines: ReadonlyMap<string | null, Line>;
  readonly document: CheckedDocument | null;
  readonly dropped: Dropped;
  readonly missing_annotatable: MissingAnnotatableSummary;
  readonly annotated: number;
  readonly primary: number;
  readonly summary_missing: boolean;
  readonly failed: boolean;
  readonly unavailable: boolean;
}

/**
 * The archive step `layers` (ADR 0073, spec 10.3, 10.4): the original-language
 * version only. Its translation part (10.5) is written by the `translate`
 * step through `translate` (ADR 0074 section 5).
 */
export class DocumentLayersService {
  constructor(
    private readonly options: {
      readonly database: SqliteWorker;
      readonly files: FileStore;
      readonly store: DocumentLayersStore;
      readonly translations: DocumentTranslationStore;
      readonly model: Pick<TranslationService, "structured">;
      readonly metadata: (
        literatureId: string,
        signal?: AbortSignal,
      ) => Promise<{
        readonly title: string | null;
        readonly language?: string | null;
      }>;
    },
  ) {}
  get language() {
    return this.options.translations.language;
  }
  /**
   * The current translation file of a content version: the input key the
   * `layers` step recorded before ADR 0074 section 5 named it
   * (`archiveLayersKeyBeforeTranslateLast`).
   */
  async translationSha256(
    document_version_id: string,
    content_version: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    return (
      (
        await this.options.translations.row(
          document_version_id,
          content_version,
          this.language,
          signal,
        )
      )?.sha256 ?? null
    );
  }
  /** The current original-language layers, as the `translate` step's input key sees them. */
  originalSha256(
    key: Parameters<DocumentLayersStore["originalSha256"]>[0],
    signal?: AbortSignal,
  ): Promise<string | null> {
    return this.options.store.originalSha256(key, signal);
  }
  /** Whether `translate` has nothing to write into these layers (spec 10.5). */
  async translationCurrent(
    key: Parameters<DocumentLayersStore["originalSha256"]>[0],
    signal?: AbortSignal,
  ): Promise<boolean> {
    const row = await this.options.store.row(key, signal);
    const translationRow = await this.options.translations.row(
      key.document_version_id,
      key.content_version,
      this.language,
      signal,
    );
    if (!layersTranslationCurrent(row, translationRow, this.language))
      return false;
    if (
      row?.status !== "complete" ||
      !translationRow ||
      translationRow.status === "same-language"
    )
      return true;
    try {
      const [file, stored] = await Promise.all([
        this.options.store.load(row, signal),
        this.options.translations.load(translationRow, signal),
      ]);
      return layersTranslationComplete(
        file,
        stored,
        translationRow.sha256,
        this.language,
      );
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  }
  build(input: LayersStepInput, signal?: AbortSignal) {
    return withActivity(
      { operation: "layers", literature_id: input.literature_id },
      () => this.buildOriginal(input, signal),
    );
  }
  private async buildOriginal(input: LayersStepInput, signal?: AbortSignal) {
    const { store } = this.options;
    const { plan, key, structure, result, usage } = await this.prepare(
      input,
      signal,
    );
    // Not applicable (spec 10.1): long documents first, then short papers.
    const reason: LayersNotApplicableReason | null = structure.long_document
      ? "long-document"
      : plan.body_code_points < LAYERS_MIN_CODE_POINTS
        ? "too-short"
        : null;
    if (reason) {
      await store.publishNotApplicable(key, reason, signal);
      return result({
        status: "not-applicable",
        reason,
        redone: "all",
        points: 0,
        sha256: null,
      });
    }
    const counts = (f: DocumentLayersFile) => ({
      annotatable: plan.annotatable,
      points: f.points.length,
      sections: f.sections.length,
      primary: f.points.filter((p) => p.primary).length,
      dropped: f.dropped,
    });
    // Complete layers of this content version and file version are kept,
    // with their translation part (the translate step's, spec 10.5).
    const existing = input.force ? null : await store.row(key, signal);
    if (existing?.status === "complete") {
      let file: DocumentLayersFile | null = null;
      try {
        file = await store.load(existing, signal);
      } catch {
        signal?.throwIfAborted();
      }
      if (file)
        return result({
          status: "complete",
          reason: null,
          redone: "none",
          ...counts(file),
          sha256: existing.sha256,
        });
    }
    const redone = "all";
    const calls: Calls = { usage, model: null, answered: 0 };
    const failure = (made: Original | null) =>
      result({
        status: "failed",
        reason: null,
        redone,
        annotatable: plan.annotatable,
        annotated: made?.annotated ?? 0,
        points: made?.notes.length ?? 0,
        primary: made?.primary ?? 0,
        summary_missing: made?.summary_missing ?? true,
        ...(made
          ? {
              dropped: made.dropped,
              missing_annotatable: made.missing_annotatable,
            }
          : {}),
        sha256: null,
      });
    let made: Original;
    try {
      made = await this.original(input.literature_id, plan, calls, signal);
    } catch (error) {
      if (error instanceof ModelUnavailable)
        throw new LayersStepError(
          "layers-unavailable",
          {
            ...failure(null),
            failure_code: "translation-model-unavailable",
          },
          { cause: error.cause },
        );
      throw error;
    }
    if (made.unavailable)
      throw new LayersStepError("layers-unavailable", failure(made));
    if (made.failed)
      throw new LayersStepError("layers-incomplete", failure(made));
    // Only the original language: the translate step writes the
    // translation part afterwards (ADR 0074 section 5).
    const file: DocumentLayersFile = {
      schema_version: LAYERS_FILE_SCHEMA_VERSION,
      literature_id: input.literature_id,
      asset_id: input.asset_id,
      document_version_id: key.document_version_id,
      annotation_id: key.annotation_id,
      content_version: key.content_version,
      sentence_rule: SENTENCE_SPLIT_RULE,
      digest: made.document!.digest,
      sections: plan.groups.flatMap((g) => {
        const line = made.lines.get(g.section_id);
        return line ? [{ section_id: g.section_id, ...line }] : [];
      }),
      points: numberedPoints(made.notes, made.document),
      data: made.document!.data,
      model: calls.model ?? "unknown",
      prompt_version: READING_LAYERS_PROMPT_VERSION,
      dropped: made.dropped,
      translation: null,
    };
    const row = await store.publish(file, signal);
    return result({
      status: "complete",
      reason: null,
      redone,
      ...counts(file),
      sha256: row.sha256,
    });
  }
  /**
   * The translation part of the current original-language layers (spec
   * 10.5), written by the `translate` step after the full text is translated
   * (ADR 0074 section 5). Nothing to write without complete layers of the
   * current file version, without a translation in the library language, or
   * for a paper already in that language. A part made from the current
   * translation file is kept unless `force`. A part where nothing could be
   * written is `layers-translation-incomplete`; the layers stay published.
   */
  translate(input: LayersStepInput, signal?: AbortSignal) {
    return withActivity(
      { operation: "translate", literature_id: input.literature_id },
      () => this.buildTranslation(input, signal),
    );
  }
  private async buildTranslation(input: LayersStepInput, signal?: AbortSignal) {
    const { store, translations } = this.options;
    const language = translations.language;
    const usage: Usage = { calls: 0, input_tokens: 0, output_tokens: 0 };
    const result = (layers: Record<string, unknown>) => ({
      layers,
      usage: {
        ...usage,
        usage_complete:
          usage.input_tokens !== null && usage.output_tokens !== null,
      },
    });
    const notNeeded = () =>
      result({ status: "not-needed", target_language: null });
    const content_version = await archiveContentVersion(
      input.document_version_id,
      input.annotation_id,
    );
    const key = {
      literature_id: input.literature_id,
      asset_id: input.asset_id,
      document_version_id: input.document_version_id,
      content_version,
    };
    const row = await store.row(key, signal);
    if (row?.status !== "complete") return notNeeded();
    let file: DocumentLayersFile;
    try {
      file = await store.load(row, signal);
    } catch {
      signal?.throwIfAborted();
      return notNeeded();
    }
    // The part needs the current translation of this content version in
    // another language than the paper's (spec 10.5).
    const translationRow = await translations.row(
      input.document_version_id,
      content_version,
      language,
      signal,
    );
    if (!translationRow || translationRow.status === "same-language")
      return notNeeded();
    let translationFile: DocumentTranslationFile;
    try {
      translationFile = await translations.load(translationRow, signal);
    } catch {
      signal?.throwIfAborted();
      return notNeeded();
    }
    if (
      !input.force &&
      layersTranslationComplete(
        file,
        translationFile,
        translationRow.sha256,
        language,
      )
    )
      return result({ status: "done", target_language: language });
    const prior =
      !input.force &&
      file.translation &&
      file.translation.target_language === language &&
      file.translation.translation_sha256 === translationRow.sha256
        ? file.translation
        : null;
    const { plan, markdown } = await this.prepare(input, signal);
    const made = await this.translationPart(
      input.literature_id,
      file,
      plan,
      translationFile,
      translationRow.sha256,
      markdown,
      usage,
      prior,
      signal,
    );
    await store.publish({ ...file, translation: made.part }, signal);
    const output = result(made.summary);
    if (made.summary.status === "incomplete")
      throw new LayersStepError("layers-translation-incomplete", output);
    return output;
  }
  /** The fixed version, its proofread text and annotation, and the plan of its layers. */
  private async prepare(input: LayersStepInput, signal?: AbortSignal) {
    const { database, files } = this.options;
    const fixed = await new SqliteDocumentStorage(
      database,
      files,
    ).withVerifiedDocument(
      input.document_version_id,
      async (version, markdown, structure) => ({
        version,
        markdown,
        structure,
      }),
      signal,
    );
    const { version, markdown } = fixed;
    const structure = fixed.structure as unknown as Structure;
    const unavailable = () =>
      new LayersStepError("layers-unavailable", {
        failure_code: "layers-not-archived",
      });
    if (
      version.schema_version !== 2 ||
      !isArrangedBuilder(version.builder_version) ||
      version.builder_version === LEGACY_ARRANGED_DOCUMENT_BUILDER ||
      version.source_material_ref.literature_id !== input.literature_id ||
      version.source_material_ref.asset_id !== input.asset_id
    )
      throw unavailable();
    const text = await new SqliteArchiveTextStorage(database, files).load(
      version.proofread_id,
      signal,
    );
    const annotation = await new SqliteAnnotationStorage(database, files).byId(
      input.annotation_id,
      signal,
    );
    if (
      !text?.bundle.arrangement ||
      !annotation ||
      annotation.document_version_id !== version.document_version_id
    )
      throw unavailable();
    const content_version = await archiveContentVersion(
      version.document_version_id,
      annotation.annotation_id,
    );
    const key = {
      literature_id: input.literature_id,
      asset_id: input.asset_id,
      document_version_id: version.document_version_id,
      annotation_id: annotation.annotation_id,
      content_version,
    };
    const usage: Usage = { calls: 0, input_tokens: 0, output_tokens: 0 };
    const roles = new Map(
      annotation.segment_roles.map((s) => [s.segment_id, String(s.role)]),
    );
    const { units } = documentUnits(
      text.bundle,
      structure as never,
      markdown,
      roles,
    );
    const metadata = await this.options.metadata(input.literature_id, signal);
    const bibliographicLanguage =
      metadata.language !== undefined
        ? metadata.language
        : ((await database.getLiterature(input.literature_id))?.metadata
            .language ?? null);
    const plan = layersPlan(
      units,
      structure,
      markdown,
      roles,
      metadata.title,
      bibliographicLanguage,
    );
    const base = {
      document_version_id: version.document_version_id,
      annotation_id: annotation.annotation_id,
      content_version,
    };
    const stats = {
      pages: text.bundle.page_count,
      units: plan.paragraphs.size,
      annotatable: plan.annotatable,
      sections: plan.groups.length,
      figures: plan.figures.size,
      body_code_points: plan.body_code_points,
    };
    const result = (layers: Record<string, unknown>) => ({
      ...base,
      layers,
      usage: {
        ...usage,
        usage_complete:
          usage.input_tokens !== null && usage.output_tokens !== null,
      },
      stats: { ...stats, requested: usage.calls > 0 },
    });
    return { plan, key, structure, markdown, usage, result };
  }
  /** One request; `ModelUnavailable` when no model can be asked at all. */
  private async call(
    request: {
      readonly system: string;
      readonly user_prefix?: string;
      readonly user: string;
      readonly media_type: "text/plain" | "application/json";
      readonly schema: Record<string, unknown>;
      readonly version: string;
      readonly language?: TranslationLanguage;
      readonly cache_key?: string;
    },
    calls: Calls,
    signal?: AbortSignal,
  ): Promise<Reply> {
    let reply: Reply;
    const { version, language, ...rest } = request;
    const input_sha256 = sha(
      JSON.stringify([
        version,
        language ?? null,
        (rest.user_prefix ?? "") + rest.user,
      ]),
    );
    try {
      reply = await withLane2ModelSlot(
        () => this.options.model.structured({ ...rest, input_sha256 }, signal),
        signal,
      );
    } catch (error) {
      if (
        error instanceof TranslationError &&
        error.code === "translation-model-unavailable"
      )
        throw new ModelUnavailable({ cause: error });
      throw error;
    }
    addUsage(calls.usage, reply.usage);
    calls.model = reply.model;
    if (reply.kind !== "failed") calls.answered++;
    return reply;
  }
  /** A section line from the notes of a section asked in parts: up to `attempts` tries. */
  private async line(
    user: string,
    version: string,
    language: TranslationLanguage | undefined,
    dropped: { sections: number; labels: number },
    calls: Calls,
    signal?: AbortSignal,
    originalLine: string | null = null,
    attempts = 2,
    onRetryableFailure?: (backoff: RemoteRetryBackoff) => void,
    options?: { readonly user_prefix?: string; readonly cache_key?: string },
  ): Promise<Line | null> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const reply = await this.call(
        {
          system: language
            ? layersTranslationSectionLineSystem(language)
            : LAYERS_SECTION_LINE_SYSTEM,
          ...(options?.user_prefix ? { user_prefix: options.user_prefix } : {}),
          user,
          media_type: "text/plain",
          schema: LAYERS_SECTION_LINE_SCHEMA,
          version,
          ...(language ? { language } : {}),
          ...(options?.cache_key ? { cache_key: options.cache_key } : {}),
        },
        calls,
        signal,
      );
      if (reply.kind !== "answer") {
        if (reply.kind === "failed" && reply.retryable_remote) {
          if (attempt + 1 < attempts)
            await waitForTranslationRetry(reply.retryable_remote, signal);
          else onRetryableFailure?.(reply.retryable_remote);
        }
        continue;
      }
      try {
        return checkLineAnswer(reply.value, dropped, originalLine);
      } catch (error) {
        if (!(error instanceof LayersAnswerError)) throw error;
      }
    }
    dropped.sections++;
    return null;
  }
  /**
   * One run of a packed section batch (spec 10.3): an invalid answer is asked
   * once more; a cut-off one splits the batch in halves by section first, or
   * halves a single section's paragraphs into parts. A run that gets no valid
   * answer leaves its paragraphs without notes and counts dropped sections.
   */
  private async sectionsRun(
    literatureId: string,
    plan: LayersPlan,
    batch: readonly PackedSectionSlice<LayersParagraph>[],
    retries: number,
    dropped: Dropped,
    calls: Calls,
    signal?: AbortSignal,
  ): Promise<{
    notes: LayersNote[];
    missing: MissingAnnotatableUnit[];
    lines: Map<string | null, Line>;
    splitSections: Set<string | null>;
  }> {
    const run = (
      nextBatch: readonly PackedSectionSlice<LayersParagraph>[],
      nextRetries: number,
    ) =>
      this.sectionsRun(
        literatureId,
        plan,
        nextBatch,
        nextRetries,
        dropped,
        calls,
        signal,
      );
    const slices = batch.map((s) => ({
      group: s.group,
      paragraphs: s.items,
      part: s.part,
    }));
    const parts = sectionsInputParts(plan, slices);
    const reply = await this.call(
      {
        system: LAYERS_SECTION_SYSTEM,
        user_prefix: parts.prefix,
        user: parts.dynamic,
        media_type: "text/plain",
        schema: LAYERS_SECTION_SCHEMA,
        version: READING_LAYERS_SECTION_PROMPT_VERSION,
        cache_key: lane2CacheKey(literatureId, "layers-section"),
      },
      calls,
      signal,
    );
    if (reply.kind === "answer") {
      try {
        const checked = checkSectionsAnswer(
          reply.value,
          batch.map((s) => ({
            group: s.group,
            paragraphs: s.items,
            part: s.part !== null,
          })),
          dropped,
        );
        const notes = [...checked.notes],
          missing = [...checked.missing],
          lines = new Map(checked.lines),
          splitSections = new Set<string | null>();
        if (checked.underfilled.length) {
          const redo = checked.underfilled.map((i) => batch[i]!);
          if (retries > 0) {
            const rerun = await run(redo, retries - 1);
            notes.push(...rerun.notes);
            missing.push(...rerun.missing);
            for (const [k, v] of rerun.lines) lines.set(k, v);
            for (const s of rerun.splitSections) splitSections.add(s);
          } else {
            recordUnansweredSlices(redo, dropped, missing);
          }
        }
        return { notes, missing, lines, splitSections };
      } catch (error) {
        if (!(error instanceof LayersAnswerError)) throw error;
      }
    } else if (reply.kind === "truncated") {
      if (batch.length > 1) {
        const runs = await Promise.all(
          halves(batch).map((half) => run(half, 1)),
        );
        const lines = new Map<string | null, Line>();
        const splitSections = new Set<string | null>();
        for (const r of runs) {
          for (const [k, v] of r.lines) lines.set(k, v);
          for (const s of r.splitSections) splitSections.add(s);
        }
        return {
          notes: runs.flatMap((r) => r.notes),
          missing: runs.flatMap((r) => r.missing),
          lines,
          splitSections,
        };
      }
      const only = batch[0]!;
      if (only.items.length > 1) {
        const runs = await Promise.all(
          halves(only.items).map((half, i) =>
            run(
              [
                {
                  group: only.group,
                  items: half,
                  part: only.part ?? { index: i + 1, of: 2 },
                },
              ],
              1,
            ),
          ),
        );
        return {
          notes: runs.flatMap((r) => r.notes),
          missing: runs.flatMap((r) => r.missing),
          lines: new Map(),
          splitSections: new Set([only.group.section_id]),
        };
      }
    }
    if (retries > 0) {
      if (reply.kind === "failed" && reply.retryable_remote)
        await waitForTranslationRetry(reply.retryable_remote, signal);
      return run(batch, retries - 1);
    }
    const missing: MissingAnnotatableUnit[] = [];
    recordUnansweredSlices(batch, dropped, missing);
    return {
      notes: [],
      missing,
      lines: new Map(),
      splitSections: new Set(),
    };
  }
  private async originalSplitLines(
    literatureId: string,
    plan: LayersPlan,
    splitGroups: readonly LayersGroup[],
    notes: readonly LayersNote[],
    lines: Map<string | null, Line>,
    dropped: Dropped,
    calls: Calls,
    signal?: AbortSignal,
  ): Promise<void> {
    const notesBySection = new Map<string | null, LayersNote[]>();
    for (const n of notes) {
      const list = notesBySection.get(n.paragraph.section_id) ?? [];
      if (!notesBySection.has(n.paragraph.section_id))
        notesBySection.set(n.paragraph.section_id, list);
      list.push(n);
    }
    await Promise.all(
      splitGroups.map(async (group) => {
        const sectionNotes = notesBySection.get(group.section_id) ?? [];
        if (!sectionNotes.length) return;
        const parts = sectionLineInputParts(
          plan,
          group,
          sectionNotes.map((n) => ({
            short: n.paragraph.short,
            statement: n.statement,
          })),
        );
        const line = await this.line(
          parts.dynamic,
          READING_LAYERS_SECTION_PROMPT_VERSION,
          undefined,
          dropped,
          calls,
          signal,
          null,
          2,
          undefined,
          {
            ...(parts.prefix ? { user_prefix: parts.prefix } : {}),
            cache_key: lane2CacheKey(literatureId, "layers-section-line"),
          },
        );
        if (line) lines.set(group.section_id, line);
      }),
    );
  }
  /**
   * The original version (spec 10.3): adjacent small sections packed into
   * batches up to 12,000 code points / 40 units in parallel, then the
   * whole-document call over titles, lines and notes. The document call is
   * not made when the notes already cover less than two thirds.
   */
  private async original(
    literatureId: string,
    plan: LayersPlan,
    calls: Calls,
    signal?: AbortSignal,
  ): Promise<Original> {
    const dropped = emptyDropped();
    const batches = packLayersSections(
      plan.groups.map((group) => ({ group, items: group.paragraphs })),
      (p) => p.source,
    );
    const preSplit = new Set<string | null>(
      plan.groups
        .filter((g) => g.paragraphs.length > 0 && g.parts.length > 1)
        .map((g) => g.section_id),
    );
    const runs = await Promise.all(
      batches.map((batch) =>
        this.sectionsRun(literatureId, plan, batch, 1, dropped, calls, signal),
      ),
    );
    const notes = runs
      .flatMap((r) => r.notes)
      .sort((a, b) => a.paragraph.start_utf8 - b.paragraph.start_utf8);
    const missing = runs
      .flatMap((r) => r.missing)
      .sort((a, b) => a.start_utf8 - b.start_utf8);
    const lines = new Map<string | null, Line>();
    const splitSections = new Set<string | null>(preSplit);
    for (const r of runs) {
      for (const [k, v] of r.lines) lines.set(k, v);
      for (const s of r.splitSections) splitSections.add(s);
    }
    const splitGroups = plan.groups.filter((g) =>
      splitSections.has(g.section_id),
    );
    if (splitGroups.length)
      await this.originalSplitLines(
        literatureId,
        plan,
        splitGroups,
        notes,
        lines,
        dropped,
        calls,
        signal,
      );
    const missing_annotatable: MissingAnnotatableSummary = {
      unanswered: missing.filter((m) => m.reason === "unanswered").length,
      empty: missing.filter((m) => m.reason === "empty").length,
      overlong: missing.filter((m) => m.reason === "overlong").length,
      no_evidence: missing.filter((m) => m.reason === "no-evidence").length,
      units: missing
        .slice(0, 50)
        .map(({ unit_id, short, section_id, reason }) => ({
          unit_id,
          short,
          section_id,
          reason,
        })),
      units_truncated: missing.length > 50,
    };
    const annotated = notes.filter((n) => n.paragraph.annotatable).length;
    const covered = annotated * 3 >= plan.annotatable * 2 && notes.length > 0;
    const outcome = (
      document: CheckedDocument | null,
      unavailable: boolean,
    ): Original => {
      const primary = document?.primary.size ?? 0;
      const summary_missing = document?.summary_missing ?? true;
      return {
        notes,
        lines,
        document,
        dropped,
        missing_annotatable,
        annotated,
        primary,
        summary_missing,
        failed: !covered || summary_missing || primary < LAYERS_PRIMARY_MIN,
        unavailable,
      };
    };
    // No section call got any answer at all: the model is not reachable.
    if (!calls.answered) return outcome(null, true);
    if (!covered) return outcome(null, false);
    const numbers = new Map(notes.map((n, i) => [n.paragraph.short, i + 1]));
    const see = new Map(notes.map((n, i) => [i + 1, n.see.length ? 1 : 0]));
    const user = documentInput(
      plan,
      lines,
      new Map(notes.map((n) => [n.paragraph.unit_id, n])),
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const reply = await this.call(
        {
          system: LAYERS_DOCUMENT_SYSTEM,
          user,
          media_type: "text/plain",
          schema: LAYERS_DOCUMENT_SCHEMA,
          version: READING_LAYERS_PROMPT_VERSION,
          cache_key: lane2CacheKey(literatureId, "layers-document"),
        },
        calls,
        signal,
      );
      if (reply.kind !== "answer") {
        if (
          attempt + 1 < 2 &&
          reply.kind === "failed" &&
          reply.retryable_remote
        )
          await waitForTranslationRetry(reply.retryable_remote, signal);
        continue;
      }
      try {
        return outcome(
          checkDocumentAnswer(reply.value, plan, numbers, see, dropped),
          false,
        );
      } catch (error) {
        if (!(error instanceof LayersAnswerError)) throw error;
      }
    }
    // The sections were answered: a digest that fails twice is incomplete.
    return outcome(null, false);
  }
  private async translateSectionBatch(
    batch: readonly TranslationBatchSlice[],
    retries: number,
    ctx: {
      readonly plan: LayersPlan;
      readonly markdown: Uint8Array;
      readonly glossary: DocumentTranslationFile["glossary"];
      readonly system: string;
      readonly language: TranslationLanguage;
      readonly cacheKey: string;
      readonly dropped: PartDropped;
      readonly notes: Map<string, LayersTranslatedPoint>;
      readonly lines: Map<string | null, LayersTranslatedLine>;
      readonly pointBackoff: Map<string, number>;
      readonly sectionBackoff: Map<string | null, number>;
      readonly ask: (
        request: Parameters<DocumentLayersService["call"]>[0],
      ) => Promise<Reply | null>;
      readonly signal: AbortSignal | undefined;
    },
  ): Promise<{ splitSections: Set<string | null> }> {
    const requestSlices = batch.map((s) => ({
      group: s.group,
      heading: s.heading,
      paragraphs: s.paragraphs,
      part: s.part ?? (s.needsLine ? null : { index: 1, of: 1 }),
      originalLine: s.needsLine && s.part === null ? s.originalLine : null,
    }));
    const reply = await ctx.ask({
      system: ctx.system,
      user: translationSectionsInput(
        ctx.plan,
        requestSlices,
        ctx.markdown,
        ctx.glossary,
      ),
      media_type: "application/json",
      schema: LAYERS_TRANSLATION_SECTION_SCHEMA,
      version: READING_LAYERS_TRANSLATION_PROMPT_VERSION,
      language: ctx.language,
      cache_key: ctx.cacheKey,
    });
    if (reply?.kind === "answer") {
      try {
        const checked = checkTranslationSectionsAnswer(
          reply.value,
          requestSlices.map((s) => ({
            group: s.group,
            paragraphs: s.paragraphs,
            part: s.part !== null,
            originalLine: s.originalLine,
          })),
          ctx.dropped,
        );
        for (const [unit, point] of checked.points) ctx.notes.set(unit, point);
        for (const [secId, line] of checked.lines) ctx.lines.set(secId, line);
        if (checked.underfilled.length) {
          const redo = checked.underfilled.map((i) => batch[i]!);
          if (retries > 0)
            return this.translateSectionBatch(redo, retries - 1, ctx);
          for (const slice of redo) {
            ctx.dropped.points += slice.paragraphs.length;
            if (slice.needsLine && slice.part === null) ctx.dropped.sections++;
          }
        }
        return { splitSections: new Set() };
      } catch (error) {
        if (!(error instanceof LayersAnswerError)) throw error;
      }
    } else if (reply?.kind === "truncated") {
      if (batch.length > 1) {
        const runs = await Promise.all(
          halves(batch).map((half) => this.translateSectionBatch(half, 1, ctx)),
        );
        const splitSections = new Set<string | null>();
        for (const r of runs)
          for (const s of r.splitSections) splitSections.add(s);
        return { splitSections };
      }
      const only = batch[0]!;
      if (only.paragraphs.length > 1) {
        await Promise.all(
          halves(only.paragraphs).map((half, i) =>
            this.translateSectionBatch(
              [
                {
                  ...only,
                  paragraphs: half,
                  part: only.part ?? { index: i + 1, of: 2 },
                  needsLine: false,
                },
              ],
              1,
              ctx,
            ),
          ),
        );
        return { splitSections: new Set([only.group.section_id]) };
      }
    }
    if (reply && retries > 0) {
      if (reply.kind === "failed" && reply.retryable_remote)
        await waitForTranslationRetry(reply.retryable_remote, ctx.signal);
      return this.translateSectionBatch(batch, retries - 1, ctx);
    }
    for (const slice of batch) {
      if (reply?.kind === "failed" && reply.retryable_remote) {
        const until =
          Date.now() +
          remoteRetryDelayMs(reply.retryable_remote.retry_after_ms);
        for (const t of slice.paragraphs)
          ctx.pointBackoff.set(t.paragraph.unit_id, until);
        if (slice.needsLine && slice.part === null)
          ctx.sectionBackoff.set(slice.group.section_id, until);
      }
      ctx.dropped.points += slice.paragraphs.length;
      if (slice.needsLine && slice.part === null) ctx.dropped.sections++;
    }
    return { splitSections: new Set() };
  }
  /**
   * The translation part (spec 10.5): adjacent small sections packed into
   * multi-section calls up to 12,000 code points / 40 units, then the digest
   * from section headings and lines only. Kinds, the trunk, relations and data
   * values stay the original's. Evidence is aligned by a quote located in
   * the unit's stored translation.
   */
  private async translationPart(
    literatureId: string,
    file: DocumentLayersFile,
    plan: LayersPlan,
    stored: DocumentTranslationFile,
    storedSha256: string,
    markdown: Uint8Array,
    usage: Usage,
    prior: LayersTranslationPart | null,
    signal?: AbortSignal,
  ): Promise<{
    part: LayersTranslationPart | null;
    summary: Record<string, unknown>;
  }> {
    const language = stored.target_language;
    const glossary = stored.glossary;
    const calls: Calls = { usage, model: null, answered: 0 };
    const dropped: PartDropped = {
      points: 0,
      sections: 0,
      reasons: 0,
      labels: 0,
      key_terms: 0,
      evidence: 0,
      places: 0,
      data_values: 0,
    };
    const unitText = new Map(
      stored.units
        .filter((u) => u.translation !== null)
        .map((u) => [u.unit_id, u.translation!]),
    );
    const pointOf = new Map(file.points.map((p) => [p.unit_id, p]));
    const sectionOf = new Map(file.sections.map((s) => [s.section_id, s]));
    const notes = new Map<string, LayersTranslatedPoint>();
    const lines = new Map<string | null, LayersTranslatedLine>();
    const headings = new Map<string | null, string | null>();
    if (prior) {
      file.points.forEach((p, i) => {
        const prev = prior.points[i];
        if (prev && unitText.has(p.unit_id)) notes.set(p.unit_id, prev);
      });
      file.sections.forEach((s, i) => {
        const prev = prior.sections[i];
        if (prev) lines.set(s.section_id, prev);
      });
    }
    let summaryObj: LayersTranslationPart["digest"]["summary"] = prior?.digest
      .summary.text
      ? prior.digest.summary
      : { text: null, key_terms: [] };
    const limitTexts: (string | null)[] = file.digest.limits.map(
      (_, i) => prior?.digest.limits[i] ?? null,
    );
    const dataRows: LayersTranslatedDataRow[] = file.data.map(
      (_, i) => prior?.data[i] ?? { quantity: null, value: null },
    );
    let unavailable = false;
    const ask = async (
      request: Parameters<DocumentLayersService["call"]>[0],
    ): Promise<Reply | null> => {
      if (unavailable) return null;
      try {
        return await this.call(request, calls, signal);
      } catch (error) {
        if (!(error instanceof ModelUnavailable)) throw error;
        unavailable = true;
        return null;
      }
    };
    const pointBackoff = new Map<string, number>();
    const sectionBackoff = new Map<string | null, number>();
    const digestBackoff = new Map<string, number>();
    const waitUntilReady = async (until: number | undefined) => {
      if (!until) return;
      const remaining = until - Date.now();
      if (remaining > 0) await waitForTranslationRetry(remaining, signal);
    };
    const system = layersTranslationSectionSystem(language);
    const documentSystem = layersTranslationDocumentSystem(language);
    const trSectionCacheKey = lane2CacheKey(
      literatureId,
      "layers-translation-section",
    );
    const trLineCacheKey = lane2CacheKey(
      literatureId,
      "layers-translation-section-line",
    );
    const trDocCacheKey = lane2CacheKey(
      literatureId,
      "layers-translation-document",
    );
    const runBatch = (
      batch: readonly TranslationBatchSlice[],
      retries: number,
    ) =>
      this.translateSectionBatch(batch, retries, {
        plan,
        markdown,
        glossary,
        system,
        language,
        cacheKey: trSectionCacheKey,
        dropped,
        notes,
        lines,
        pointBackoff,
        sectionBackoff,
        ask,
        signal,
      });
    const translateLine = async (
      user: string,
      originalLine: string | null,
      attempts = 2,
      onRetryableFailure?: (backoff: RemoteRetryBackoff) => void,
    ) => {
      if (unavailable) return null;
      try {
        return await this.line(
          user,
          READING_LAYERS_TRANSLATION_PROMPT_VERSION,
          language,
          dropped,
          calls,
          signal,
          originalLine,
          attempts,
          onRetryableFailure,
          { cache_key: trLineCacheKey },
        );
      } catch (error) {
        if (!(error instanceof ModelUnavailable)) throw error;
        unavailable = true;
        return null;
      }
    };
    const groupAsked = new Map<string | null, TranslatedParagraph[]>();
    const allAsked: TranslatedParagraph[] = [];
    for (const group of plan.groups) {
      const heading = group.heading
        ? (unitText.get(group.heading.segment_id) ?? group.heading.line)
        : null;
      headings.set(group.section_id, heading);
      // A paragraph without a note, or missing in the stored translation, has none here.
      const asked: TranslatedParagraph[] = group.paragraphs.flatMap((p) => {
        const point = pointOf.get(p.unit_id),
          translation = unitText.get(p.unit_id);
        if (!point || !translation) return [];
        return [
          {
            paragraph: p,
            point,
            translation,
            evidence: point.evidence.flatMap((e, i) =>
              e.kind === "sentence" ? [i] : [],
            ),
          },
        ];
      });
      groupAsked.set(group.section_id, asked);
      allAsked.push(...asked);
    }
    const lineInputFor = (group: LayersGroup) => {
      const originalLine = sectionOf.get(group.section_id);
      if (!originalLine) return null;
      const heading = headings.get(group.section_id) ?? null;
      const written = (groupAsked.get(group.section_id) ?? []).flatMap((t) => {
        const n = notes.get(t.paragraph.unit_id);
        return n ? [{ short: t.paragraph.short, statement: n.statement }] : [];
      });
      return written.length
        ? sectionLineInputParts(
            plan,
            group,
            written,
            heading,
            originalLine.statement,
            glossary,
          ).dynamic
        : sectionLineTranslationInput(
            plan,
            heading,
            originalLine.statement,
            group.paragraphs.flatMap((p) => {
              const text = unitText.get(p.unit_id);
              return text ? [{ short: p.short, text }] : [];
            }),
            glossary,
            [
              group.heading?.line ?? "",
              ...group.paragraphs.map((p) => p.source),
            ],
          );
    };
    const lineOnlyGroups: LayersGroup[] = [];
    const sectionEntries: {
      readonly group: LayersGroup;
      readonly items: readonly TranslatedParagraph[];
    }[] = [];
    for (const group of plan.groups) {
      const asked = groupAsked.get(group.section_id) ?? [];
      const missingAsked = asked.filter((t) => !notes.has(t.paragraph.unit_id));
      const originalLine = sectionOf.get(group.section_id) ?? null;
      const needsLine = originalLine !== null && !lines.has(group.section_id);
      if (!missingAsked.length) {
        if (needsLine) lineOnlyGroups.push(group);
        continue;
      }
      sectionEntries.push({ group, items: missingAsked });
    }
    const packedBatches = packLayersSections(
      sectionEntries,
      (t) => t.translation,
    );
    const splitTranslationSections = new Set<string | null>();
    for (const batch of packedBatches) {
      for (const slice of batch) {
        if (slice.part !== null)
          splitTranslationSections.add(slice.group.section_id);
      }
    }
    const batchTasks = packedBatches.map((batch) =>
      runBatch(
        batch.map((slice) => {
          const originalLine =
            sectionOf.get(slice.group.section_id)?.statement ?? null;
          const needsLine =
            originalLine !== null && !lines.has(slice.group.section_id);
          return {
            group: slice.group,
            heading: headings.get(slice.group.section_id) ?? null,
            paragraphs: slice.items,
            part: slice.part,
            originalLine,
            needsLine,
          };
        }),
        1,
      ),
    );
    const lineOnlyTasks = lineOnlyGroups.map(async (group) => {
      const originalLine = sectionOf.get(group.section_id)!;
      const user = lineInputFor(group);
      const line = user
        ? await translateLine(user, originalLine.statement, 2, (b) => {
            sectionBackoff.set(
              group.section_id,
              Date.now() + remoteRetryDelayMs(b.retry_after_ms),
            );
          })
        : null;
      if (line) lines.set(group.section_id, line);
    });
    const [batchRuns] = await Promise.all([
      Promise.all(batchTasks),
      Promise.all(lineOnlyTasks),
    ]);
    for (const r of batchRuns)
      for (const s of r.splitSections) splitTranslationSections.add(s);
    if (splitTranslationSections.size) {
      await Promise.all(
        plan.groups
          .filter(
            (g) =>
              splitTranslationSections.has(g.section_id) &&
              sectionOf.has(g.section_id) &&
              !lines.has(g.section_id),
          )
          .map(async (group) => {
            const originalLine = sectionOf.get(group.section_id)!;
            const user = lineInputFor(group);
            const line = user
              ? await translateLine(user, originalLine.statement, 2, (b) => {
                  sectionBackoff.set(
                    group.section_id,
                    Date.now() + remoteRetryDelayMs(b.retry_after_ms),
                  );
                })
              : null;
            if (line) lines.set(group.section_id, line);
          }),
      );
    }
    const sectionSummaries = () =>
      plan.groups.flatMap((g) => {
        const heading = headings.get(g.section_id) ?? null;
        const line = lines.get(g.section_id)?.statement ?? null;
        const hasWritten = g.paragraphs.some((p) => notes.has(p.unit_id));
        return hasWritten || line ? [{ heading, line }] : [];
      });
    const emptyDigest: LayersDigest = {
      summary: { text: "", units: [], key_terms: [] },
      keywords: [],
      limits: [],
      advice: {
        text: null,
        not_given: null,
        units: [],
        key_terms: [],
        places: [],
      },
    };
    const askDocumentItem = async (
      slice: {
        readonly digest: LayersDigest;
        readonly data: readonly DocumentLayersFile["data"][number][];
      },
      attempts: number,
      onRetryableFailure?: (backoff: RemoteRetryBackoff) => void,
    ) => {
      const user = translationDocumentInput(
        plan,
        slice,
        sectionSummaries(),
        glossary,
      );
      for (let attempt = 0; attempt < attempts; attempt++) {
        const reply = await ask({
          system: documentSystem,
          user,
          media_type: "application/json",
          schema: LAYERS_TRANSLATION_DOCUMENT_SCHEMA,
          version: READING_LAYERS_TRANSLATION_PROMPT_VERSION,
          language,
          cache_key: trDocCacheKey,
        });
        if (reply?.kind !== "answer") {
          if (reply?.kind === "failed" && reply.retryable_remote) {
            if (attempt + 1 < attempts)
              await waitForTranslationRetry(reply.retryable_remote, signal);
            else onRetryableFailure?.(reply.retryable_remote);
          }
          continue;
        }
        try {
          return checkTranslationDocumentAnswer(reply.value, slice, dropped);
        } catch (error) {
          if (!(error instanceof LayersAnswerError)) throw error;
        }
      }
      return null;
    };
    const repairMissingDigestItems = async (countRepaired: boolean) => {
      let fixed = 0;
      const tasks: Promise<void>[] = [];
      const wholeUntil = digestBackoff.get("all");
      digestBackoff.delete("all");
      const itemDelay = (key: string) => {
        const specific = digestBackoff.get(key);
        digestBackoff.delete(key);
        return Math.max(specific ?? 0, wholeUntil ?? 0);
      };
      if (summaryObj.text === null) {
        const until = itemDelay("summary");
        tasks.push(
          (async () => {
            await waitUntilReady(until);
            const out = await askDocumentItem(
              {
                digest: { ...emptyDigest, summary: file.digest.summary },
                data: [],
              },
              1,
              (b) => {
                digestBackoff.set(
                  "summary",
                  Date.now() + remoteRetryDelayMs(b.retry_after_ms),
                );
              },
            );
            if (out?.digest.summary.text) {
              summaryObj = out.digest.summary;
              if (countRepaired) fixed++;
            }
          })(),
        );
      }
      file.digest.limits.forEach((limit, i) => {
        if (limitTexts[i] !== null) return;
        const key = `limit:${i}`;
        const until = itemDelay(key);
        tasks.push(
          (async () => {
            await waitUntilReady(until);
            const out = await askDocumentItem(
              { digest: { ...emptyDigest, limits: [limit] }, data: [] },
              1,
              (b) => {
                digestBackoff.set(
                  key,
                  Date.now() + remoteRetryDelayMs(b.retry_after_ms),
                );
              },
            );
            if (out?.digest.limits[0]) {
              limitTexts[i] = out.digest.limits[0];
              if (countRepaired) fixed++;
            }
          })(),
        );
      });
      file.data.forEach((row, i) => {
        if (dataRows[i]!.quantity !== null) return;
        const key = `data:${i}`;
        const until = itemDelay(key);
        tasks.push(
          (async () => {
            await waitUntilReady(until);
            const out = await askDocumentItem(
              { digest: emptyDigest, data: [row] },
              1,
              (b) => {
                digestBackoff.set(
                  key,
                  Date.now() + remoteRetryDelayMs(b.retry_after_ms),
                );
              },
            );
            const item = out?.data[0];
            if (item) {
              const cur = dataRows[i]!;
              const nextQty = cur.quantity ?? item.quantity;
              dataRows[i] = {
                quantity: nextQty,
                value: cur.value ?? item.value,
              };
              if (cur.quantity === null && nextQty !== null && countRepaired)
                fixed++;
            }
          })(),
        );
      });
      await Promise.all(tasks);
      return fixed;
    };
    if (!prior) {
      const document = await askDocumentItem(file, 2, (b) => {
        digestBackoff.set(
          "all",
          Date.now() + remoteRetryDelayMs(b.retry_after_ms),
        );
      });
      if (document) {
        if (document.digest.summary.text) summaryObj = document.digest.summary;
        document.digest.limits.forEach((t, i) => {
          if (t !== null) limitTexts[i] = t;
        });
        document.data.forEach((d, i) => {
          const cur = dataRows[i]!;
          dataRows[i] = {
            quantity: cur.quantity ?? d.quantity,
            value: cur.value ?? d.value,
          };
        });
      }
    } else if (
      summaryObj.text === null ||
      limitTexts.some((t) => t === null) ||
      dataRows.some((d) => d.quantity === null)
    ) {
      await repairMissingDigestItems(false);
    }
    let repairRounds = 0,
      repaired = 0;
    for (
      let round = 0;
      round < LAYERS_TRANSLATION_REPAIR_MAX_ROUNDS && !unavailable;
      round++
    ) {
      const missingPoints = allAsked.filter(
        (t) => !notes.has(t.paragraph.unit_id),
      );
      const missingSections = plan.groups.filter(
        (g) => sectionOf.has(g.section_id) && !lines.has(g.section_id),
      );
      const missingDigest =
        summaryObj.text === null ||
        limitTexts.some((t) => t === null) ||
        dataRows.some((d) => d.quantity === null);
      if (!missingPoints.length && !missingSections.length && !missingDigest)
        break;
      repairRounds++;
      await Promise.all([
        ...missingPoints.map(async (t) => {
          const until = pointBackoff.get(t.paragraph.unit_id);
          pointBackoff.delete(t.paragraph.unit_id);
          await waitUntilReady(until);
          const heading = headings.get(t.paragraph.section_id) ?? null;
          const reply = await ask({
            system,
            user: translationSectionInput(
              plan,
              heading,
              [t],
              markdown,
              {
                index: 1,
                of: 1,
              },
              null,
              glossary,
            ),
            media_type: "application/json",
            schema: LAYERS_TRANSLATION_SECTION_SCHEMA,
            version: READING_LAYERS_TRANSLATION_PROMPT_VERSION,
            language,
            cache_key: trSectionCacheKey,
          });
          if (reply?.kind !== "answer") {
            if (reply?.kind === "failed" && reply.retryable_remote) {
              pointBackoff.set(
                t.paragraph.unit_id,
                Date.now() +
                  remoteRetryDelayMs(reply.retryable_remote.retry_after_ms),
              );
            }
            return;
          }
          try {
            const checked = checkTranslationSectionAnswer(
              reply.value,
              [t],
              true,
              dropped,
            );
            const point = checked.points.get(t.paragraph.unit_id);
            if (point) {
              notes.set(t.paragraph.unit_id, point);
              repaired++;
            }
          } catch (error) {
            if (!(error instanceof LayersAnswerError)) throw error;
          }
        }),
        ...missingSections.map(async (group) => {
          const originalLine = sectionOf.get(group.section_id);
          const user = lineInputFor(group);
          if (!originalLine || !user) return;
          const until = sectionBackoff.get(group.section_id);
          sectionBackoff.delete(group.section_id);
          await waitUntilReady(until);
          const line = await translateLine(
            user,
            originalLine.statement,
            1,
            (b) => {
              sectionBackoff.set(
                group.section_id,
                Date.now() + remoteRetryDelayMs(b.retry_after_ms),
              );
            },
          );
          if (line) {
            lines.set(group.section_id, line);
            repaired++;
          }
        }),
      ]);
      if (missingDigest && !unavailable)
        repaired += await repairMissingDigestItems(true);
    }
    const digest: LayersTranslationPart["digest"] = {
      summary: summaryObj,
      keywords: file.digest.keywords.map(() => null),
      limits: limitTexts,
      advice: {
        text: null,
        key_terms: [],
        places: file.digest.advice.places.map(() => null),
      },
    };
    const data = dataRows;
    const points = file.points.map((p) => notes.get(p.unit_id) ?? null);
    const sections = file.sections.map((s) => lines.get(s.section_id) ?? null);
    // The advice is no longer translated (spec 10.5): not a digest text here.
    // A data row's translated value falls back to the original and never counts as missing.
    const digestTexts = [
      digest.summary.text,
      ...digest.limits,
      ...data.map((d) => d.quantity),
    ];
    const translatedDataValues = data.filter((d) => d.value !== null).length;
    const expectedPoints = file.points.filter((p) =>
      unitText.has(p.unit_id),
    ).length;
    const translatedPoints = points.filter((p) => p !== null).length,
      missingPoints = expectedPoints - translatedPoints,
      translatedSections = sections.filter((s) => s !== null).length,
      missingSections = file.sections.length - translatedSections,
      translatedDigest = digestTexts.filter((t) => t !== null).length,
      missingDigest = digestTexts.length - translatedDigest,
      translatedTotal =
        translatedPoints + translatedSections + translatedDigest,
      missingTotal = missingPoints + missingSections + missingDigest;
    const evidence = file.points.reduce(
      (n, p) => n + p.evidence.filter((e) => e.kind === "sentence").length,
      0,
    );
    const aligned = points.reduce(
      (n, p) => n + (p?.evidence.filter((e) => e !== null).length ?? 0),
      0,
    );
    const partModel = calls.model ?? prior?.model ?? null;
    const hasAny = translatedTotal > 0 && partModel !== null;
    const done = missingTotal === 0 && hasAny;
    const summary = {
      status: done ? "done" : "incomplete",
      target_language: language,
      translation_sha256: storedSha256,
      points: file.points.length,
      expected_points: expectedPoints,
      translated_points: translatedPoints,
      missing_points: missingPoints,
      sections: file.sections.length,
      translated_sections: translatedSections,
      missing_sections: missingSections,
      digest: digestTexts.length,
      translated_digest: translatedDigest,
      missing_digest: missingDigest,
      translated_data_values: translatedDataValues,
      translated: translatedTotal,
      missing: missingTotal,
      repair_rounds: repairRounds,
      repaired,
      evidence,
      aligned,
      dropped,
    };
    // Keep any already-written items published so resume fills only what is missing (spec 10.5).
    if (!hasAny) return { part: null, summary };
    return {
      part: {
        target_language: language,
        translation_sha256: storedSha256,
        model: partModel,
        prompt_version: READING_LAYERS_TRANSLATION_PROMPT_VERSION,
        digest,
        sections,
        points,
        data,
        dropped,
      },
      summary,
    };
  }
}
