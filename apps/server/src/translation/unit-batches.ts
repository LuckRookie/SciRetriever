import {
  DOCUMENT_TRANSLATION_PROMPT_VERSION,
  type DocumentTranslationGlossaryEntry,
  type DocumentTranslationUnit,
  type TranslationLanguage,
} from "@sciretriever/contracts";
import { remoteRetryDelayMs } from "../archive/text-session.js";
import {
  TranslationError,
  combineTranslationUsage,
  emptyTranslationUsage,
  formulaMismatch,
  formulaMismatchDiagnostic,
  waitForTranslationRetry,
  type FormulaMismatch,
  type FormulaMismatchDiagnostic,
  type TranslationRejectionCounts,
  type TranslationRejectionReason,
  type TranslationService,
  type UnitTranslationUsage,
} from "./service.js";
import type { SourceUnit } from "./unit-source.js";
import { lane2CacheKey } from "./usage.js";

const REPAIR_MAX_ROUNDS = 2;

/** Units in document order, as many to a request as the limits let. */
function batchesOf(
  units: readonly SourceUnit[],
  limits: { readonly code_points: number; readonly units: number },
): SourceUnit[][] {
  const batches: SourceUnit[][] = [];
  let size = 0;
  for (const u of units) {
    const n = [...u.source].length,
      last = batches.at(-1);
    if (last && last.length < limits.units && size + n <= limits.code_points) {
      last.push(u);
      size += n;
    } else {
      batches.push([u]);
      size = n;
    }
  }
  return batches;
}

type UnitAnswers = Awaited<ReturnType<TranslationService["translateUnits"]>>;
interface UnitBatchesInput {
  readonly literature_id: string;
  readonly language: TranslationLanguage;
  readonly title: string | null;
  readonly sections: ReadonlyMap<string, string | null>;
  readonly glossary: readonly DocumentTranslationGlossaryEntry[] | undefined;
  readonly force: boolean;
  readonly concurrency: number;
  readonly limits: { readonly code_points: number; readonly units: number };
  /** A unit accepted, at once. */
  readonly onUnit: (unit: DocumentTranslationUnit) => void;
  readonly signal?: AbortSignal | undefined;
  /** Once aborted, no further request starts. */
  readonly stop?: AbortSignal | undefined;
}
/**
 * The requests of one paper's translation (spec 9.3): the units in batches,
 * several in flight, then up to two rounds asking each missing unit alone.
 */
export class UnitBatches {
  usage: UnitTranslationUsage = emptyTranslationUsage();
  /** The failure that ended the work early: no model could be used. */
  unavailable: unknown = null;
  readonly counts = { batches: 0, repair_rounds: 0, repaired: 0 };
  readonly truncated = new Set<string>();
  private readonly done = new Set<string>();
  private readonly feedback = new Map<string, FormulaMismatch>();
  private readonly reasons = new Map<string, TranslationRejectionReason>();
  private readonly diagnostics = new Map<string, FormulaMismatchDiagnostic>();
  private readonly waits = new Map<string, number>();
  private get ended() {
    return this.unavailable !== null || this.input.stop?.aborted === true;
  }
  constructor(
    private readonly service: Pick<TranslationService, "translateUnits">,
    private readonly input: UnitBatchesInput,
  ) {}

  async run(units: readonly SourceUnit[]): Promise<void> {
    await this.round(batchesOf(units, this.input.limits), false);
    while (this.counts.repair_rounds < REPAIR_MAX_ROUNDS && !this.ended) {
      const missing = units.filter(
        (u) => !this.done.has(u.unit_id) && !this.truncated.has(u.unit_id),
      );
      if (!missing.length) break;
      this.counts.repair_rounds++;
      const before = this.done.size,
        waitOf = (u: SourceUnit) => this.waits.get(u.unit_id) ?? 0;
      await this.round(
        missing.sort((a, b) => waitOf(a) - waitOf(b)).map((u) => [u]),
        true,
      );
      this.counts.repaired += this.done.size - before;
    }
  }

  /** Why the units still missing are, for the step's receipt. */
  rejections(units: readonly SourceUnit[]): {
    readonly counts: TranslationRejectionCounts;
    readonly formula_mismatches: readonly FormulaMismatchDiagnostic[];
  } {
    const counts = {
      formula_mismatch: 0,
      truncated: 0,
      unmatched_unit: 0,
      empty_answer: 0,
      other: 0,
    };
    const formula_mismatches: FormulaMismatchDiagnostic[] = [];
    for (const { unit_id } of units) {
      if (this.done.has(unit_id)) continue;
      const reason = this.reasons.get(unit_id) ?? "other",
        diagnostic = this.diagnostics.get(unit_id);
      counts[reason]++;
      if (reason === "formula_mismatch" && diagnostic)
        formula_mismatches.push(diagnostic);
    }
    return { counts, formula_mismatches };
  }

  private async round(batches: readonly SourceUnit[][], repair: boolean) {
    if (!batches.length || this.ended) return;
    this.counts.batches += batches.length;
    let next = 0;
    const work = async () => {
      while (next < batches.length && !this.ended)
        await this.ask(batches[next++]!, repair);
    };
    await Promise.all(
      Array.from(
        {
          length: Math.max(1, Math.min(this.input.concurrency, batches.length)),
        },
        work,
      ),
    );
  }

  private async ask(batch: readonly SourceUnit[], repair: boolean) {
    const { literature_id, language, title, sections, glossary, signal } =
      this.input;
    const until = Math.max(
      0,
      ...batch.map((u) => this.waits.get(u.unit_id) ?? 0),
    );
    for (const u of batch) this.waits.delete(u.unit_id);
    if (until > Date.now())
      await waitForTranslationRetry(until - Date.now(), signal);
    let answers: UnitAnswers;
    try {
      answers = await this.service.translateUnits(
        {
          title,
          sections: [
            ...new Set(
              batch.flatMap(
                (u) => (u.section_id && sections.get(u.section_id)) || [],
              ),
            ),
          ],
          ...(glossary?.length ? { glossary } : {}),
          units: batch.map((u) => ({ id: u.unit_id, text: u.source })),
        },
        language,
        {
          force: this.input.force || repair,
          retry: false,
          cache_key: lane2CacheKey(literature_id, "translate"),
          ...(repair && this.feedback.size ? { feedback: this.feedback } : {}),
          ...(signal ? { signal } : {}),
        },
      );
    } catch (error) {
      const used = (error as { usage?: UnitTranslationUsage }).usage;
      if (used)
        this.usage = combineTranslationUsage(this.usage, {
          calls: used.calls,
          input_tokens: null,
          output_tokens: null,
        });
      if (
        error instanceof TranslationError &&
        error.code === "translation-model-unavailable"
      ) {
        this.unavailable = error;
        return;
      }
      throw error;
    }
    this.take(batch, answers);
  }

  private take(batch: readonly SourceUnit[], answers: UnitAnswers) {
    this.usage = combineTranslationUsage(this.usage, answers.usage);
    for (const id of answers.truncated) this.truncated.add(id);
    for (const [id, mismatch] of answers.mismatches ?? [])
      this.feedback.set(id, mismatch);
    for (const [id, reason] of answers.rejections ?? []) {
      this.reasons.set(id, reason);
      if (reason !== "formula_mismatch") this.diagnostics.delete(id);
    }
    for (const [id, diagnostic] of answers.formulaDiagnostics ?? [])
      this.diagnostics.set(id, diagnostic);
    for (const [id, backoff] of answers.remoteFailures ?? [])
      this.waits.set(
        id,
        Date.now() + remoteRetryDelayMs(backoff.retry_after_ms),
      );
    for (const u of batch) {
      const hit = answers.translations.get(u.unit_id);
      if (!hit) continue;
      // The service checked formulas against the normalized text; recheck the stored source.
      const mismatch = formulaMismatch(u.source, hit.translation);
      if (mismatch) {
        this.feedback.set(u.unit_id, mismatch);
        this.reasons.set(u.unit_id, "formula_mismatch");
        this.diagnostics.set(
          u.unit_id,
          formulaMismatchDiagnostic(
            u.unit_id,
            u.source,
            hit.translation,
            mismatch,
          ),
        );
        continue;
      }
      this.feedback.delete(u.unit_id);
      this.waits.delete(u.unit_id);
      this.done.add(u.unit_id);
      this.input.onUnit({
        unit_id: u.unit_id,
        segment_ids: u.segment_ids,
        source_sha256: u.source_sha256,
        translation: hit.translation,
        model: hit.model,
        prompt_version: DOCUMENT_TRANSLATION_PROMPT_VERSION,
      });
    }
  }
}
