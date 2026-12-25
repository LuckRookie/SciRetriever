import { QueueInterruptedError, QueuePausedError } from "./service.js";
import type { TwoLaneTargetHandler } from "./service.js";
import type { TranslationLanguage } from "@sciretriever/contracts";
import type { ArchiveOrchestrator } from "../../archive/orchestrator.js";
import type { DocumentProcessingService } from "../../document/service.js";
import { withActivity } from "../../logging/activity.js";
import type { ExecutionRepository } from "../../storage/execution/repository.js";
import type { ExecutionTarget } from "../../storage/sqlite/worker.js";

/** One paper's own failure, under a stable code. */
class ParseTranslateError extends Error {
  constructor(
    readonly code: string,
    readonly retryable = true,
  ) {
    super("parse and translate failed");
    this.name = "ParseTranslateError";
  }
}
/** A paper that met this many outages of the parse service may be what brings it down. */
const OUTAGES_PER_PAPER = 5;

/**
 * A task that parses and translates (spec 9.11): parsing is the first lane
 * and gives its place up as soon as a paper can be read, so in a batch every
 * paper becomes readable first and the translations follow.
 */
export function parseTranslateHandler(options: {
  readonly jobId: string;
  readonly language: TranslationLanguage;
  readonly archive: Pick<ArchiveOrchestrator, "textState" | "translate">;
  readonly documents: Pick<DocumentProcessingService, "parseDocuments">;
  readonly repository: Pick<
    ExecutionRepository,
    "listAttempts" | "updateTarget"
  >;
  /** The paper has a full text to read; recorded once. */
  readonly published: (target: ExecutionTarget) => Promise<void>;
  readonly fail: (error: unknown, active: AbortSignal) => never;
}): TwoLaneTargetHandler<null> {
  const { archive, documents, jobId, language, repository } = options;
  /** Papers between the end of parsing and the end of their translation. */
  let translating = 0,
    outage: QueuePausedError | null = null;
  const drained = new Set<() => void>();
  const readable = async (target: ExecutionTarget) => {
    await options.published(target);
    await repository.updateTarget(target.target_id, "analysis", "pending");
    translating++;
  };
  /**
   * The papers already parsed are translated to the end before the task waits
   * for the parse service: pausing it stops them too.
   */
  const pauseWhenDrained = async (
    pause: QueuePausedError,
    active: AbortSignal,
  ): Promise<never> => {
    outage = pause;
    while (translating && !active.aborted)
      await new Promise<void>((resolve) => {
        drained.add(resolve);
        active.addEventListener("abort", () => resolve(), { once: true });
      });
    if (active.aborted) throw new QueueInterruptedError();
    throw pause;
  };
  const parse = async (target: ExecutionTarget, active: AbortSignal) => {
    const { main } = await archive.textState(
      target.literature_id!,
      language,
      active,
    );
    if (!main) throw new ParseTranslateError("needs-pdf", false);
    const { profiles, draft } = await documents.parseDocuments(
        {
          literature_id: target.literature_id,
          asset_id: main.asset_id,
          asset_sha256: main.asset_sha256,
          profiles: [main.profile],
          force: false,
        },
        active,
      ),
      failed = profiles.find((p) => p.status === "failed");
    if (active.aborted) throw new QueueInterruptedError();
    if (failed)
      throw new ParseTranslateError(failed.failure_code ?? "parse-failed");
    if (draft.status === "failed")
      throw new ParseTranslateError(draft.failure_code);
  };
  const tracked = <T>(
    operation: string,
    { target_id, literature_id }: ExecutionTarget,
    work: () => Promise<T>,
  ) =>
    withActivity({ operation, target_id, literature_id: literature_id! }, work);
  return {
    classify: async (target, active) => {
      try {
        const {
          main,
          readable: text,
          translated,
        } = await archive.textState(target.literature_id!, language, active);
        if (!main || !text) return { route: "lane1" };
        if (!translated) {
          await readable(target);
          return { route: "lane2", state: null };
        }
        await options.published(target);
        return { route: "settled", disposition: "completed" };
      } catch (error) {
        return options.fail(error, active);
      }
    },
    runLane1: async (target, active) => {
      try {
        if (outage) return await pauseWhenDrained(outage, active);
        await tracked("parse-documents", target, () => parse(target, active));
        await readable(target);
        return { next: "lane2", state: null };
      } catch (error) {
        try {
          return options.fail(error, active);
        } catch (failure) {
          if (
            failure instanceof QueuePausedError &&
            failure.failure?.code === "parser-unavailable" &&
            failure !== outage
          ) {
            const met = (
              await repository.listAttempts(target.target_id)
            ).filter((a) => a.failure?.code === "parser-unavailable").length;
            if (met >= OUTAGES_PER_PAPER)
              return options.fail(
                new ParseTranslateError("parser-unavailable"),
                active,
              );
            return await pauseWhenDrained(failure, active);
          }
          throw failure;
        }
      }
    },
    runLane2: async (target, _state, active) => {
      try {
        const { outcome, issues } = await tracked("translate", target, () =>
          archive.translate(target.literature_id!, language, active, jobId),
        );
        if (outcome === "translated" || outcome === "skipped")
          return "completed";
        // Being archived: the archive build translates it.
        if (outcome === "archive-busy") return "skipped";
        throw new ParseTranslateError(
          outcome === "failed"
            ? (issues?.[0]?.reason ?? "translation-incomplete")
            : outcome,
        );
      } catch (error) {
        return options.fail(error, active);
      } finally {
        translating--;
        if (!translating) {
          for (const resolve of drained) resolve();
          drained.clear();
        }
      }
    },
  };
}
