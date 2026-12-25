import { createHash } from "node:crypto";
import { withActivity } from "../logging/activity.js";
import {
  TRANSLATION_BATCH_MAX_CODE_POINTS,
  TRANSLATION_BATCH_MAX_UNITS,
  TRANSLATION_LANGUAGES,
  archiveContentVersion,
  canonicalJsonBytes,
  isTranslationLanguage,
  parseArtifactRef,
  parseDocumentAlignmentFile,
  parseDocumentTranslationFile,
  type DocumentAlignmentFile,
  type DocumentAlignmentState,
  type DocumentRef,
  type DocumentTranslationFile,
  type DocumentTranslationState,
  type DocumentTranslationUnit,
  type TranslationLanguage,
} from "@sciretriever/contracts";
import { artifactReference } from "../storage/artifact-layout.js";
import type { FileStore } from "../storage/files/store.js";
import type { DocumentTranslationRow } from "../storage/sqlite/document-translation-engine.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import type { SqliteAnnotationStorage } from "../storage/structure-annotations.js";
import { paperGlossary } from "./glossary.js";
import { LiveTranslation, TranslationProgress } from "./progress.js";
import {
  combineTranslationUsage,
  countGlossaryMissedUnits,
  emptyTranslationUsage,
  scanMathSpans,
  type FormulaMismatchDiagnostic,
  type TranslationRejectionCounts,
  type TranslationService,
  type UnitTranslationUsage,
} from "./service.js";
import { UnitBatches } from "./unit-batches.js";
import {
  loadTranslationText,
  translationBasis,
  writtenAlike,
  type SourceUnit,
  type TranslationText,
} from "./unit-source.js";

const decoder = new TextDecoder("utf-8", { fatal: true });

const LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  english: "en",
  eng: "en",
  chinese: "zh",
  zho: "zh",
  chi: "zh",
  中文: "zh",
  japanese: "ja",
  jpn: "ja",
  korean: "ko",
  kor: "ko",
  german: "de",
  deu: "de",
  ger: "de",
  deutsch: "de",
  french: "fr",
  fra: "fr",
  fre: "fr",
  spanish: "es",
  spa: "es",
  russian: "ru",
  rus: "ru",
};
/** The primary language of a bibliographic value, or null when unrecognized. */
export function primaryLanguage(value: string | null): string | null {
  const v = value?.trim().toLowerCase();
  if (!v) return null;
  const head = v.split(/[-_\s]/u)[0]!;
  return (
    LANGUAGE_ALIASES[v] ??
    LANGUAGE_ALIASES[head] ??
    (/^[a-z]{2}$/u.test(head) ? head : null)
  );
}
type Script = "latin" | "cyrillic" | "han" | "kana" | "hangul" | "other";
function script(char: string): Script | null {
  if (/\p{Script=Han}/u.test(char)) return "han";
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(char)) return "kana";
  if (/\p{Script=Hangul}/u.test(char)) return "hangul";
  if (/\p{Script=Latin}/u.test(char)) return "latin";
  if (/\p{Script=Cyrillic}/u.test(char)) return "cyrillic";
  if (/\p{L}/u.test(char)) return "other";
  return null;
}
/** The writing system of a target language, as the text of units is counted. */
function writing(language: TranslationLanguage): string {
  return language.startsWith("zh")
    ? "chinese"
    : language === "ja"
      ? "japanese"
      : language === "ko"
        ? "hangul"
        : language === "ru"
          ? "cyrillic"
          : "latin";
}
/** Majority writing system of the units, formulas left out (spec 9.3 step 2). */
export function majorityWriting(texts: readonly string[]): string | null {
  const counts = new Map<Script, number>();
  for (const text of texts) {
    let at = 0;
    const plain: string[] = [];
    for (const [start, end] of scanMathSpans(text)) {
      plain.push(text.slice(at, start));
      at = end;
    }
    plain.push(text.slice(at));
    for (const char of plain.join(" ")) {
      const s = script(char);
      if (s) counts.set(s, (counts.get(s) ?? 0) + 1);
    }
  }
  const han = counts.get("han") ?? 0,
    kana = counts.get("kana") ?? 0;
  // Japanese writes Han with kana; a tenth of kana tells it from Chinese.
  const cjk = han + kana;
  const merged = new Map<string, number>();
  for (const [s, n] of counts)
    if (s !== "han" && s !== "kana")
      merged.set(s === "hangul" ? "hangul" : s, n);
  if (cjk) merged.set(kana >= cjk * 0.1 ? "japanese" : "chinese", cjk);
  let best: string | null = null,
    most = 0;
  for (const [s, n] of merged)
    if (n > most) {
      best = s;
      most = n;
    }
  return best;
}
/** Spec 9.3: the bibliographic language first, then the majority writing system. */
export function alreadyInLanguage(
  target: TranslationLanguage,
  bibliographic: string | null,
  texts: readonly string[],
): boolean {
  const language = primaryLanguage(bibliographic);
  if (language) return language === target.split("-")[0];
  const found = majorityWriting(texts);
  return found !== null && found === writing(target);
}

export class TranslationStepError extends Error {
  constructor(
    readonly code:
      | "translation-incomplete"
      | "translation-unavailable"
      | "layers-translation-incomplete",
    readonly output: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "TranslationStepError";
  }
}

/** Catalog registration and immutable files of stored translations. */
export class DocumentTranslationStore {
  constructor(
    private readonly database: SqliteWorker,
    private readonly files: FileStore,
    /** `[translation].target_language` of this deployment. */
    readonly language: TranslationLanguage,
    /** The translations being made in this process, which its readers share. */
    readonly translating = new TranslationProgress(),
  ) {}
  row(
    document_version_id: string,
    content_version: string,
    target_language: TranslationLanguage = this.language,
    signal?: AbortSignal,
  ) {
    return this.database.archive<DocumentTranslationRow | null>(
      "translation",
      { document_version_id, content_version, target_language },
      signal,
    );
  }
  /**
   * Languages this content version has a translation in (complete, partial
   * or same-language), sorted by code (ADR 0072).
   */
  async languages(
    document_version_id: string,
    content_version: string,
    signal?: AbortSignal,
  ): Promise<TranslationLanguage[]> {
    return (
      await this.database.archive<string[]>(
        "translation-languages",
        { document_version_id, content_version },
        signal,
      )
    ).filter(isTranslationLanguage);
  }
  async latest(
    literature_id: string,
    target_language: TranslationLanguage = this.language,
    signal?: AbortSignal,
  ) {
    try {
      return await this.database.archive<DocumentTranslationRow | null>(
        "translation-latest",
        { literature_id, target_language },
        signal,
      );
    } catch {
      // A withdrawn literature has no translation to offer.
      return null;
    }
  }
  async load(
    row: DocumentTranslationRow,
    signal?: AbortSignal,
  ): Promise<DocumentTranslationFile> {
    const ref = parseArtifactRef({
      sha256: row.sha256,
      byte_size: row.byte_size,
      media_type: row.media_type,
    });
    const bytes = await this.files.withVerified(
      row.artifact_reference,
      ref,
      async (chunks) => {
        const all: Uint8Array[] = [];
        for await (const b of chunks) {
          signal?.throwIfAborted();
          all.push(b);
        }
        return Buffer.concat(all);
      },
      { maxBytes: row.byte_size, ...(signal ? { signal } : {}) },
    );
    const file = parseDocumentTranslationFile(
      JSON.parse(decoder.decode(bytes)),
    );
    if (
      file.literature_id !== row.literature_id ||
      file.asset_id !== row.asset_id ||
      file.content_version !== row.content_version ||
      file.document_version_id !== row.document_version_id ||
      file.target_language !== row.target_language ||
      file.status !== row.status ||
      file.units.length !== row.unit_count
    )
      throw new Error("translation-integrity");
    return file;
  }
  /** Write the file, then register it; one row per combination, replaced. */
  async publish(
    file: DocumentTranslationFile,
    /** `annotation_id` of the row: a draft's is its content sha256 (spec 9.11). */
    basis: string,
    signal?: AbortSignal,
  ): Promise<DocumentTranslationRow> {
    const bytes = canonicalJsonBytes(parseDocumentTranslationFile(file));
    const ref = parseArtifactRef({
      sha256: createHash("sha256").update(bytes).digest("hex"),
      byte_size: bytes.length,
      media_type: "application/json",
    });
    return this.files.withWrite(async () => {
      signal?.throwIfAborted();
      const reference =
        (await this.database.locateArtifact(ref))?.reference ??
        artifactReference("document-translation", ref);
      const stage = await this.files.stage({ maxBytes: bytes.length });
      try {
        await stage.write(bytes);
        const saved = await this.files.publish(stage, reference);
        if (saved.sha256 !== ref.sha256)
          throw new Error("translation-integrity");
      } finally {
        await stage.discard();
      }
      const translated = file.units.filter(
        (u) => u.translation !== null,
      ).length;
      return this.database.archive<DocumentTranslationRow>(
        "translation-publish",
        {
          row: {
            literature_id: file.literature_id,
            asset_id: file.asset_id,
            content_version: file.content_version,
            target_language: file.target_language,
            document_version_id: file.document_version_id,
            annotation_id: basis,
            artifact_reference: reference,
            sha256: ref.sha256,
            byte_size: ref.byte_size,
            media_type: "application/json",
            unit_count: file.units.length,
            translated_count: translated,
            status: file.status,
          },
        },
        signal,
      );
    }, signal);
  }
  /**
   * The translation of a fixed version in the configured language (spec 9.6):
   * a proofread version without annotation has none; a version whose own
   * content version has no translation, while another one has, is `stale`.
   * One being made in this process is `partial` and read as far as it is
   * (`live`, spec 9.11).
   */
  async lookup(
    document: DocumentRef,
    annotation_id: string | null,
    signal?: AbortSignal,
    language: TranslationLanguage = this.language,
  ): Promise<{
    readonly state: DocumentTranslationState;
    readonly row: DocumentTranslationRow | null;
    readonly live: LiveTranslation | null;
  }> {
    const { document_version_id } = document,
      basis = translationBasis(document, annotation_id);
    if (!basis) return { state: "none", row: null, live: null };
    const content_version = await archiveContentVersion(
        document_version_id,
        basis,
      ),
      // Looked for first: a translation is stored before it stops being live.
      live = this.translating.find(
        document_version_id,
        content_version,
        language,
      ),
      row = await this.row(
        document_version_id,
        content_version,
        language,
        signal,
      );
    if (live) return { state: "partial", row, live };
    if (row) return { state: row.status, row, live };
    const other = await this.latest(
      document.source_material_ref.literature_id,
      language,
      signal,
    );
    return { state: other ? "stale" : "none", row: null, live };
  }
  /** What a lookup found, to read; null when there is no translation. */
  async read(
    { row, live }: Awaited<ReturnType<DocumentTranslationStore["lookup"]>>,
    signal?: AbortSignal,
  ): Promise<DocumentTranslationFile | null> {
    return live ? live.file() : row && this.load(row, signal);
  }
  /** The most recent stored translation row of the literature in a language with an alignment file. */
  async latestAlignment(
    literature_id: string,
    target_language: TranslationLanguage = this.language,
    signal?: AbortSignal,
  ): Promise<DocumentTranslationRow | null> {
    try {
      return await this.database.archive<DocumentTranslationRow | null>(
        "alignment-latest",
        { literature_id, target_language },
        signal,
      );
    } catch {
      return null;
    }
  }
  /** Read and verify the stored alignment file registered on a translation row, or null. */
  async loadAlignment(
    row: DocumentTranslationRow,
    signal?: AbortSignal,
  ): Promise<DocumentAlignmentFile | null> {
    if (!row.alignment_sha256) return null;
    if (!row.alignment_reference || row.alignment_byte_size === null)
      throw new Error("alignment-integrity");
    const ref = parseArtifactRef({
      sha256: row.alignment_sha256,
      byte_size: row.alignment_byte_size,
      media_type: "application/json",
    });
    const bytes = await this.files.withVerified(
      row.alignment_reference,
      ref,
      async (chunks) => {
        const all: Uint8Array[] = [];
        for await (const b of chunks) {
          signal?.throwIfAborted();
          all.push(b);
        }
        return Buffer.concat(all);
      },
      { maxBytes: row.alignment_byte_size, ...(signal ? { signal } : {}) },
    );
    const file = parseDocumentAlignmentFile(JSON.parse(decoder.decode(bytes)));
    if (
      file.literature_id !== row.literature_id ||
      file.asset_id !== row.asset_id ||
      file.content_version !== row.content_version ||
      file.document_version_id !== row.document_version_id ||
      file.target_language !== row.target_language ||
      file.translation_sha256 !== row.sha256
    )
      throw new Error("alignment-integrity");
    return file;
  }
  /** Write an immutable alignment file and register its sha256 and state on the translation row. */
  async publishAlignment(
    file: DocumentAlignmentFile,
    state: DocumentAlignmentState,
    signal?: AbortSignal,
  ): Promise<DocumentTranslationRow> {
    const bytes = canonicalJsonBytes(parseDocumentAlignmentFile(file));
    const ref = parseArtifactRef({
      sha256: createHash("sha256").update(bytes).digest("hex"),
      byte_size: bytes.length,
      media_type: "application/json",
    });
    return this.files.withWrite(async () => {
      signal?.throwIfAborted();
      const reference =
        (await this.database.locateArtifact(ref))?.reference ??
        artifactReference("document-alignment", ref);
      const stage = await this.files.stage({ maxBytes: bytes.length });
      try {
        await stage.write(bytes);
        const saved = await this.files.publish(stage, reference);
        if (saved.sha256 !== ref.sha256) throw new Error("alignment-integrity");
      } finally {
        await stage.discard();
      }
      return this.database.archive<DocumentTranslationRow>(
        "alignment-publish",
        {
          row: {
            literature_id: file.literature_id,
            asset_id: file.asset_id,
            content_version: file.content_version,
            target_language: file.target_language,
            document_version_id: file.document_version_id,
            translation_sha256: file.translation_sha256,
            alignment_sha256: ref.sha256,
            alignment_state: state,
            artifact_reference: reference,
            byte_size: ref.byte_size,
            media_type: "application/json",
          },
        },
        signal,
      );
    }, signal);
  }
}

/** The stored translation of a fixed version's current content in a language, with its file. */
export async function currentDocumentTranslation(
  store: DocumentTranslationStore,
  annotations: Pick<SqliteAnnotationStorage, "current">,
  document: DocumentRef,
  language: TranslationLanguage = store.language,
  signal?: AbortSignal,
): Promise<{
  readonly row: DocumentTranslationRow;
  readonly file: DocumentTranslationFile;
} | null> {
  const annotation =
      document.schema_version === 2
        ? await annotations.current(document.document_version_id, signal)
        : null,
    found = await store.lookup(
      document,
      annotation?.annotation_id ?? null,
      signal,
      language,
    );
  // Only a stored translation of a proofread text is searched (spec 9.7).
  return found.row && annotation
    ? { row: found.row, file: await store.load(found.row, signal) }
    : null;
}
export interface TranslateStepInput {
  readonly literature_id: string;
  readonly asset_id: string;
  readonly document_version_id: string;
  /** null for a draft, which has none (spec 9.11). */
  readonly annotation_id: string | null;
  /** `from_step: translate`: translate every unit again, cache included. */
  readonly force: boolean;
  /**
   * `from_step: translate` or `layers`: write the reading layers'
   * translation part again (spec 9.3, 10.3). Absent is `force`.
   */
  readonly force_layers?: boolean;
  /** The language to translate into; absent is the library default (ADR 0072). */
  readonly target_language?: TranslationLanguage;
  readonly onTextReady?: () => void;
  /** Once aborted, no further batch is asked; what is done is published. */
  readonly stop?: AbortSignal;
}
type StepUsage = UnitTranslationUsage;
const sumUsage = (a: StepUsage, b: StepUsage) => {
  const summed = combineTranslationUsage(a, b);
  return {
    ...summed,
    usage_complete:
      summed.input_tokens !== null && summed.output_tokens !== null,
  };
};
const untranslated = (u: SourceUnit): DocumentTranslationUnit => ({
  unit_id: u.unit_id,
  segment_ids: u.segment_ids,
  source_sha256: u.source_sha256,
  translation: null,
  model: null,
  prompt_version: null,
});
/** What one run did, for the step's receipt; a run without requests did nothing. */
const IDLE = {
  reused: 0,
  requested: 0,
  batches: 0,
  truncated: 0,
  repair_rounds: 0,
  repaired: 0,
  rejections: {
    formula_mismatch: 0,
    truncated: 0,
    unmatched_unit: 0,
    empty_answer: 0,
    other: 0,
  } as TranslationRejectionCounts,
  formula_mismatches: [] as readonly FormulaMismatchDiagnostic[],
  usage: emptyTranslationUsage(),
  glossary: { terms: 0, used_layers: false, failed: false, missed_units: 0 },
};
function translationReceipt(
  text: TranslationText,
  target_language: TranslationLanguage,
  status: DocumentTranslationFile["status"],
  out: readonly DocumentTranslationUnit[],
  sha256: string | null,
  run: typeof IDLE,
) {
  const translated = out.filter((u) => u.translation !== null).length,
    { usage, ...did } = run;
  return {
    document_version_id: text.document.document_version_id,
    annotation_id: text.annotation_id,
    content_version: text.content_version,
    target_language,
    translation: {
      status,
      units: out.length,
      translated,
      missing: status === "same-language" ? 0 : out.length - translated,
      ...did,
      sha256,
    },
    usage: {
      ...usage,
      usage_complete:
        usage.input_tokens !== null && usage.output_tokens !== null,
    },
    stats: {
      pages: text.page_count,
      units: out.length,
      translated,
      reused: run.reused,
      requested_units: run.requested,
      batches: run.batches,
      unmatched_units: text.unmatched,
      truncated_units: run.truncated,
      repair_rounds: run.repair_rounds,
      repaired_units: run.repaired,
      rejections: run.rejections,
      formula_mismatches: run.formula_mismatches,
      same_language: status === "same-language",
      glossary_terms: run.glossary.terms,
      glossary_used_layers: run.glossary.used_layers,
      glossary_failed: run.glossary.failed,
      glossary_missed_units: run.glossary.missed_units,
    },
  };
}

/**
 * The archive step `translate` (ADR 0068, ADR 0074 section 5, spec 9.3): the
 * full text, then the reading layers' translation part (spec 10.5). It also
 * translates a paper's text as it is, a draft included (ADR 0089, spec 9.11).
 */
export class DocumentTranslationService {
  constructor(
    private readonly options: {
      readonly database: SqliteWorker;
      readonly files: FileStore;
      readonly store: DocumentTranslationStore;
      readonly translation: Pick<TranslationService, "translateUnits"> &
        Partial<Pick<TranslationService, "extractGlossary">>;
      /**
       * Writes the reading layers' translation part in the library language
       * after the full text. Absent, as in focused tests, the step translates
       * the full text only.
       */
      readonly layers?: Pick<
        import("../layers/document.js").DocumentLayersService,
        "translate"
      >;
      /** `[translation].max_concurrent_requests`: requests in flight at once. */
      readonly concurrency: number;
      readonly metadata: (
        literatureId: string,
        signal?: AbortSignal,
      ) => Promise<{
        readonly title: string | null;
        readonly language: string | null;
        readonly abstract?: string | null;
      }>;
      readonly limits?: {
        readonly code_points: number;
        readonly units: number;
      };
    },
  ) {}
  get language() {
    return this.options.store.language;
  }
  get concurrency() {
    return this.options.concurrency;
  }
  /** What is done of the paper's running translation; null when none runs here. */
  progress(literature_id: string, language: TranslationLanguage) {
    return this.options.store.translating.ofPaper(literature_id, language);
  }
  async existing(
    document_version_id: string,
    content_version: string,
    language: TranslationLanguage,
    signal?: AbortSignal,
  ): Promise<DocumentTranslationFile["status"] | null> {
    const row = await this.options.store.row(
      document_version_id,
      content_version,
      language,
      signal,
    );
    return row?.status ?? null;
  }
  /**
   * The step: the full text first (spec 9.3), then, in the library language,
   * the translation part of the current original-language reading layers
   * (spec 10.5). An on-request translation into another language (spec
   * 9.6.1) has no layers part. A full text left partial still gets its part
   * from the units translated; the full text's problem is the step's.
   */
  build(input: TranslateStepInput, signal?: AbortSignal) {
    return withActivity(
      { operation: "translate", literature_id: input.literature_id },
      () => this.buildTracked(input, signal),
    );
  }
  /** Only the full text of a fixed version, of either text level (spec 9.11). */
  translateText(input: TranslateStepInput, signal?: AbortSignal) {
    return withActivity(
      { operation: "translate", literature_id: input.literature_id },
      () => this.text(input, signal),
    );
  }
  private async buildTracked(input: TranslateStepInput, signal?: AbortSignal) {
    const { layers, store } = this.options,
      language = input.target_language ?? store.language,
      { annotation_id } = input;
    if (!layers || !annotation_id || language !== store.language) {
      const done = await this.text(input, signal);
      input.onTextReady?.();
      return done;
    }
    let text: Record<string, unknown>,
      failure: TranslationStepError | null = null;
    try {
      text = await this.text(input, signal);
    } catch (error) {
      if (
        !(error instanceof TranslationStepError) ||
        error.code !== "translation-incomplete"
      )
        throw error;
      failure = error;
      text = error.output;
    }
    input.onTextReady?.();
    let part: { layers: Record<string, unknown>; usage: StepUsage },
      incomplete = false;
    try {
      part = await layers.translate(
        { ...input, annotation_id, force: input.force_layers ?? input.force },
        signal,
      );
    } catch (error) {
      const out = (error as { output?: unknown }).output;
      if (
        !(error instanceof Error) ||
        (error as { code?: unknown }).code !==
          "layers-translation-incomplete" ||
        !out ||
        typeof out !== "object"
      )
        throw error;
      part = out as typeof part;
      incomplete = true;
    }
    const output = {
      ...text,
      layers: part.layers,
      usage: sumUsage(text.usage as StepUsage, part.usage),
    };
    if (failure)
      throw new TranslationStepError(failure.code, output, {
        cause: failure.cause,
      });
    if (incomplete)
      throw new TranslationStepError("layers-translation-incomplete", output);
    return output;
  }
  /**
   * A new text of a paper keeps the translation of what did not change (spec
   * 9.11): published at once, in every language the paper had one in, so that
   * a reader is never left without. A text translated already is left alone.
   */
  async carryOver(
    input: Omit<TranslateStepInput, "force">,
    signal?: AbortSignal,
  ): Promise<void> {
    const { database, files, store } = this.options;
    let text: TranslationText | null = null;
    for (const { code: language } of TRANSLATION_LANGUAGES) {
      if (!(await store.latest(input.literature_id, language, signal)))
        continue;
      text ??= await loadTranslationText(database, files, input, signal);
      if (!text) return;
      const { document, content_version, units } = text,
        { document_version_id } = document;
      await store.translating.exclusive(
        document_version_id,
        language,
        signal,
        async () => {
          if (
            await store.row(
              document_version_id,
              content_version,
              language,
              signal,
            )
          )
            return;
          const { done, glossary } = await this.earlier(
            text!,
            language,
            signal,
          );
          if (!done.size) return;
          await store.publish(
            {
              ...translationHead(text!, language),
              status: done.size === units.length ? "complete" : "partial",
              ...(glossary ? { glossary } : {}),
              units: units.map((u) => done.get(u.unit_id) ?? untranslated(u)),
            },
            text!.basis,
            signal,
          );
        },
      );
    }
  }
  /** The full-text translation (spec 9.3), one at a time for a text and language. */
  private text(input: TranslateStepInput, signal?: AbortSignal) {
    const { store } = this.options,
      language = input.target_language ?? store.language;
    return store.translating.exclusive(
      input.document_version_id,
      language,
      signal,
      () => this.textAlone(input, language, signal),
    );
  }
  private async textAlone(
    input: TranslateStepInput,
    language: TranslationLanguage,
    signal?: AbortSignal,
  ) {
    const { database, files, store } = this.options,
      text = await loadTranslationText(database, files, input, signal);
    if (!text)
      throw new TranslationStepError("translation-unavailable", {
        failure_code: "translation-not-archived",
      });
    const { units } = text,
      stored = await this.stored(text, language, signal),
      metadata = await this.options.metadata(input.literature_id, signal);
    // A complete (or same-language) translation of this content version is
    // kept untouched: the step runs again when only the reading layers
    // changed (spec 9.3), and only `from_step: translate` translates again.
    if (!input.force && stored && stored.file.status !== "partial") {
      const { status, units: kept, glossary } = stored.file,
        same = status === "same-language";
      return translationReceipt(
        text,
        language,
        status,
        kept,
        stored.row.sha256,
        {
          ...IDLE,
          reused: same ? 0 : kept.length,
          glossary: {
            ...IDLE.glossary,
            terms: glossary?.length ?? 0,
            missed_units: same ? 0 : missedTerms(units, kept, glossary),
          },
        },
      );
    }
    const head = translationHead(text, language);
    if (
      alreadyInLanguage(
        language,
        metadata.language,
        units.map((u) => u.source),
      )
    ) {
      const out = units.map(untranslated),
        row = await store.publish(
          { ...head, status: "same-language", units: out },
          text.basis,
          signal,
        );
      return translationReceipt(
        text,
        language,
        "same-language",
        out,
        row.sha256,
        IDLE,
      );
    }
    // Reuse: the latest translation in this language, matched by source text,
    // and its glossary so incremental and repair runs keep the same terms.
    const { done, glossary } = input.force
      ? {
          done: new Map<string, DocumentTranslationUnit>(),
          glossary: undefined,
        }
      : await this.earlier(text, language, signal);
    // What a reader has now stays readable while it is made again.
    const shown = new Map(stored?.file.units.map((u) => [u.unit_id, u])),
      live = new LiveTranslation(
        head,
        units.map(
          (u) => done.get(u.unit_id) ?? shown.get(u.unit_id) ?? untranslated(u),
        ),
        done.keys(),
      ),
      end = store.translating.begin(live);
    try {
      return await this.translate(
        { input, text, metadata, language, done, earlier: glossary, live },
        signal,
      );
    } finally {
      end();
    }
  }
  /** Ask the model for what is not `done` yet, and store all of it once. */
  private async translate(
    run: {
      readonly input: TranslateStepInput;
      readonly text: TranslationText;
      readonly metadata: {
        readonly title: string | null;
        readonly abstract?: string | null;
      };
      readonly language: TranslationLanguage;
      readonly done: Map<string, DocumentTranslationUnit>;
      readonly earlier: DocumentTranslationFile["glossary"];
      readonly live: LiveTranslation;
    },
    signal?: AbortSignal,
  ) {
    const { input, text, metadata, language, done, earlier, live } = run,
      { units } = text,
      reused = done.size,
      wanted = units.filter((u) => !done.has(u.unit_id)),
      made =
        wanted.length && earlier === undefined
          ? await paperGlossary(
              this.options,
              text,
              metadata,
              language,
              input.force,
              signal,
            )
          : null,
      glossary = made?.glossary ?? earlier,
      batches = new UnitBatches(this.options.translation, {
        literature_id: input.literature_id,
        language,
        title: metadata.title,
        sections: text.sections,
        glossary,
        force: input.force,
        concurrency: this.options.concurrency,
        limits: this.options.limits ?? {
          code_points: TRANSLATION_BATCH_MAX_CODE_POINTS,
          units: TRANSLATION_BATCH_MAX_UNITS,
        },
        onUnit: (unit) => {
          done.set(unit.unit_id, unit);
          live.put(unit);
        },
        signal,
        stop: input.stop,
      });
    batches.unavailable = made?.unavailable ?? null;
    await batches.run(wanted);
    const out = units.map((u) => done.get(u.unit_id) ?? untranslated(u)),
      status = done.size === units.length ? "complete" : "partial",
      // Finished units are published even when others are missing (spec 9.3).
      row =
        done.size || !units.length
          ? await this.options.store.publish(
              {
                ...live.head,
                status,
                ...(glossary !== undefined ? { glossary } : {}),
                units: out,
              },
              text.basis,
              signal,
            )
          : null,
      rejected = batches.rejections(wanted),
      output = translationReceipt(
        text,
        language,
        status,
        out,
        row?.sha256 ?? null,
        {
          reused,
          requested: wanted.length,
          ...batches.counts,
          truncated: batches.truncated.size,
          rejections: rejected.counts,
          formula_mismatches: rejected.formula_mismatches,
          usage: made
            ? combineTranslationUsage(made.usage, batches.usage)
            : batches.usage,
          glossary: {
            terms: glossary?.length ?? 0,
            used_layers: made?.used_layers ?? false,
            failed: made?.failed ?? false,
            missed_units: missedTerms(units, out, glossary),
          },
        },
      );
    if (batches.unavailable !== null)
      throw new TranslationStepError("translation-unavailable", output, {
        cause: batches.unavailable,
      });
    if (status === "partial")
      throw new TranslationStepError("translation-incomplete", output);
    return output;
  }
  /** The translation of exactly this text; an unreadable file is made again. */
  private async stored(
    { document, content_version }: TranslationText,
    language: TranslationLanguage,
    signal?: AbortSignal,
  ) {
    const { store } = this.options,
      row = await store.row(
        document.document_version_id,
        content_version,
        language,
        signal,
      );
    try {
      return row && { row, file: await store.load(row, signal) };
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }
  /**
   * What the paper's latest translation in a language already has for this
   * text: the units whose source is the same, or differs only in how it is
   * written (spec 9.11). Those keep the model and prompt they were made with.
   */
  private async earlier(
    text: TranslationText,
    language: TranslationLanguage,
    signal?: AbortSignal,
  ) {
    const { database, files, store } = this.options,
      done = new Map<string, DocumentTranslationUnit>(),
      { literature_id, asset_id } = text.document.source_material_ref;
    let glossary: DocumentTranslationFile["glossary"];
    try {
      const row = await store.latest(literature_id, language, signal);
      if (!row) return { done, glossary };
      const file = await store.load(row, signal),
        translated = file.units.filter((u) => u.translation !== null),
        take = <T>(
          keyOfUnit: (u: SourceUnit) => T,
          found: ReadonlyMap<T, DocumentTranslationUnit>,
        ) => {
          for (const u of text.units) {
            const old = !done.has(u.unit_id) && found.get(keyOfUnit(u));
            if (old)
              done.set(u.unit_id, {
                ...old,
                unit_id: u.unit_id,
                segment_ids: u.segment_ids,
                source_sha256: u.source_sha256,
              });
          }
        };
      glossary = file.glossary;
      take(
        (u) => u.source_sha256,
        new Map(translated.map((u) => [u.source_sha256, u])),
      );
      if (
        done.size === text.units.length ||
        file.document_version_id === text.document.document_version_id
      )
        return { done, glossary };
      const before = await loadTranslationText(
          database,
          files,
          {
            literature_id,
            asset_id,
            document_version_id: file.document_version_id,
            annotation_id: file.annotation_id,
          },
          signal,
        ),
        sources = new Map(before?.units.map((u) => [u.unit_id, u.source]));
      take(
        (u) => writtenAlike(u.source),
        new Map(
          translated.flatMap((u) => {
            const source = sources.get(u.unit_id);
            return source ? [[writtenAlike(source), u] as const] : [];
          }),
        ),
      );
    } catch {
      // An unreadable earlier file is not reused; its units are asked again.
      signal?.throwIfAborted();
    }
    return { done, glossary };
  }
}
const translationHead = (
  { document, annotation_id, content_version }: TranslationText,
  target_language: TranslationLanguage,
) => ({
  schema_version: 1 as const,
  literature_id: document.source_material_ref.literature_id as string,
  asset_id: document.source_material_ref.asset_id as string,
  document_version_id: document.document_version_id,
  annotation_id,
  content_version,
  target_language,
});
function missedTerms(
  units: readonly SourceUnit[],
  out: readonly DocumentTranslationUnit[],
  glossary: DocumentTranslationFile["glossary"],
) {
  const sources = new Map(units.map((u) => [u.unit_id, u.source]));
  return countGlossaryMissedUnits(
    out.map((u) => ({
      source: sources.get(u.unit_id) ?? "",
      translation: u.translation,
    })),
    glossary,
  );
}
