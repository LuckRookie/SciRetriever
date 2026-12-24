import {
  abstractFillOf,
  summarizeLiteratureRecognition,
  summarizeOriginalTextBibliography,
  type AbstractFillOperationRequest,
  type AbstractFillProgress,
  type LiteratureRecognizeResult,
  type OriginalTextBibliographyResult,
} from "@sciretriever/contracts";
import type { ExecutionRepository } from "../../storage/execution/repository.js";

/** Recognition and original-text bibliography tasks carry their counts beside per-target results. */
export function recognitionReport(
  selector: unknown,
  results: readonly unknown[],
) {
  const request =
    selector && typeof selector === "object" && "request" in selector
      ? (selector.request as { operations?: unknown })
      : null;
  const operations = Array.isArray(request?.operations)
    ? (request.operations as { operation?: unknown }[])
    : [];
  if (!operations.length) return {};
  if (operations.every((o) => o?.operation === "read-bibliography-from-text")) {
    return {
      original_text_bibliography: summarizeOriginalTextBibliography(
        operations.length,
        results.flatMap((value) =>
          value &&
          typeof value === "object" &&
          "operation" in value &&
          value.operation === "read-bibliography-from-text" &&
          "result" in value
            ? [value.result as OriginalTextBibliographyResult]
            : [],
        ),
      ),
    };
  }
  if (operations.some((o) => o?.operation !== "recognize-literature"))
    return {};
  const recognitionResults = results.flatMap((value) =>
    value &&
    typeof value === "object" &&
    "operation" in value &&
    value.operation === "recognize-literature" &&
    "result" in value
      ? [value.result as LiteratureRecognizeResult]
      : [],
  );
  const originalTextResults = recognitionResults.flatMap((r) =>
    r.original_text ? [r.original_text] : [],
  );
  return {
    literature_recognition: summarizeLiteratureRecognition(
      operations.length,
      recognitionResults,
    ),
    ...(originalTextResults.length
      ? {
          original_text_bibliography: summarizeOriginalTextBibliography(
            originalTextResults.length,
            originalTextResults,
          ),
        }
      : {}),
  };
}

/** What a task that fills in abstracts is about, and how far it is. */
export async function abstractsReport(
  repository: ExecutionRepository,
  jobId: string,
  selector: unknown,
): Promise<{
  readonly abstracts?: Omit<AbstractFillOperationRequest, "through"> & {
    readonly progress: AbstractFillProgress | null;
  };
}> {
  const request = abstractFillOf(selector);
  if (!request) return {};
  const { scope, sources, total } = request,
    progress = await repository.abstractFillProgress(jobId);
  return { abstracts: { scope, sources, total, progress } };
}
