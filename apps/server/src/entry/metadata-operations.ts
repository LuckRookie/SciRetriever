import { guardRuntimeMethods } from "../application/restart-admission.js";
import type { Application } from "../bootstrap/application.js";
import {
  ContractValidationError,
  isIntakeBibliographyFormat,
  IMPORT_LIMITS,
  parseAssetId,
  parseLiteratureId,
} from "@sciretriever/contracts";
import { ProcessingTaskError } from "../application/jobs/processing.js";
import type { BibliographyInputFormat } from "../literature/bibliography-import.js";
import { intakeOrigin } from "../literature/intake.js";
import {
  operationRecord as inputRecord,
  ProductOperationError,
} from "./query-operations.js";
import { ImportSessionError } from "./import-files.js";
import { submitMetadataTask } from "./metadata-task.js";

function parseLookupFolderIds(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > IMPORT_LIMITS.folder_ids)
    throw new ContractValidationError();
  const parsed = value.map(parseAssetId);
  if (new Set(parsed).size !== parsed.length)
    throw new ProductOperationError("intake-folder-target-missing");
  return parsed;
}
function parseLookupRequest(value: unknown):
  | { readonly kind: "reference"; readonly from_reference: unknown }
  | {
      readonly kind: "lines";
      readonly text: string;
      readonly folder_ids: readonly string[];
    } {
  const r = inputRecord(
    value,
    [],
    ["text", "lines", "from_reference", "folder_ids"],
  );
  const supplied =
    Number(Object.hasOwn(r, "text")) +
    Number(Object.hasOwn(r, "lines")) +
    Number(Object.hasOwn(r, "from_reference"));
  if (supplied !== 1) throw new ContractValidationError();
  if (Object.hasOwn(r, "from_reference")) {
    if (Object.hasOwn(r, "folder_ids")) throw new ContractValidationError();
    return { kind: "reference", from_reference: r.from_reference };
  }
  let text: string;
  if (Object.hasOwn(r, "text")) {
    if (typeof r.text !== "string") throw new ContractValidationError();
    text = r.text;
  } else {
    if (
      !Array.isArray(r.lines) ||
      r.lines.some((l) => typeof l !== "string" || /[\r\n]/u.test(l))
    )
      throw new ContractValidationError();
    text = (r.lines as string[]).join("\n");
  }
  if (
    !text.trim() ||
    new TextEncoder().encode(text).byteLength > IMPORT_LIMITS.request_bytes
  )
    throw new ContractValidationError();
  return {
    kind: "lines",
    text,
    folder_ids: parseLookupFolderIds(r.folder_ids),
  };
}
export function createMetadataOperations(app: Application) {
  const operations = {
    discovery: async (value: unknown, signal?: AbortSignal) => {
      if (signal?.aborted)
        throw new ProductOperationError("operation-cancelled");
      if (
        value &&
        typeof value === "object" &&
        "kind" in value &&
        value.kind === "citation"
      ) {
        const r = inputRecord(
          value,
          ["kind", "direction"],
          [
            "seed_literature_id",
            "seed_literature_ids",
            "max_depth",
            "result_limit",
            "scan_limit",
          ],
        );
        const singleSeed = Object.hasOwn(r, "seed_literature_id");
        if (singleSeed === Object.hasOwn(r, "seed_literature_ids"))
          throw new ContractValidationError();
        const seeds = singleSeed
          ? [r.seed_literature_id]
          : r.seed_literature_ids;
        if (!Array.isArray(seeds) || seeds.length < 1 || seeds.length > 1000)
          throw new ContractValidationError();
        const seedIds = [...new Set(Array.from(seeds, parseLiteratureId))];
        if (!["references", "cited-by", "both"].includes(String(r.direction)))
          throw new ContractValidationError();
        if (!app.metadata.reference_selection.length)
          throw new ProcessingTaskError("metadata-unavailable");
        return submitMetadataTask(
          app,
          {
            kind: "citation",
            seed_literature_ids: seedIds,
            direction: r.direction as "references" | "cited-by" | "both",
            max_depth: r.max_depth,
            result_limit: r.result_limit,
            scan_limit: r.scan_limit,
          },
          { start: true },
        );
      }
      const r = inputRecord(
        value,
        ["query"],
        ["scan_limit", "year_from", "year_to"],
      );
      if (
        typeof r.query !== "string" ||
        !r.query.trim() ||
        r.query.length > 8192
      )
        throw new ContractValidationError();
      const limit =
        r.scan_limit ?? app.configuration.sources.metadata.limit ?? 500;
      if (
        typeof limit !== "number" ||
        !Number.isSafeInteger(limit) ||
        limit < 1
      )
        throw new ContractValidationError();
      const year = (value: unknown): number | null => {
        if (value === undefined || value === null) return null;
        if (
          typeof value !== "number" ||
          !Number.isSafeInteger(value) ||
          value < 1 ||
          value > 9999
        )
          throw new ContractValidationError();
        return value;
      };
      const from = year(r.year_from),
        to = year(r.year_to);
      if (from !== null && to !== null && from > to)
        throw new ContractValidationError();
      if (!app.metadata.topic_selection.length)
        throw new ProcessingTaskError("metadata-unavailable");
      return submitMetadataTask(
        app,
        {
          kind: "topic",
          query: r.query,
          year_from: from,
          year_to: to,
          scan_limit: limit,
        },
        { start: true },
      );
    },
    importBibliography: async (value: unknown) => {
      // format may be left out: recognized from file_name, else the content (6.4.14).
      const r = inputRecord(value, ["content"], ["format", "file_name"]);
      if (
        r.file_name !== undefined &&
        r.file_name !== null &&
        (typeof r.file_name !== "string" ||
          !r.file_name.trim() ||
          r.file_name.length > 1024)
      )
        throw new ContractValidationError();
      if (
        typeof r.content !== "string" ||
        (r.format !== undefined &&
          r.format !== null &&
          !isIntakeBibliographyFormat(r.format))
      )
        throw new ContractValidationError();
      return app.importSessions.importBibliography(
        new TextEncoder().encode(r.content),
        (r.format ?? null) as BibliographyInputFormat | null,
        (r.file_name ?? null) as string | null,
        intakeOrigin(),
      );
    },
    /** Add one paper from a parsed reference (6.4.15). */
    addFromReference: async (value: unknown, signal?: AbortSignal) => {
      try {
        return await app.importSessions.addFromReference(
          value,
          intakeOrigin(),
          signal,
        );
      } catch (error) {
        if (error instanceof ImportSessionError)
          throw new ProductOperationError(error.code, { cause: error });
        throw error;
      }
    },
    /** {text}, {lines} (6.4.12; optional folder_ids), or {from_reference} (6.4.15), mutually exclusive. */
    importLookup: async (value: unknown, signal?: AbortSignal) => {
      const parsed = parseLookupRequest(value);
      if (parsed.kind === "reference")
        return operations.addFromReference(parsed.from_reference, signal);
      try {
        return await app.importSessions.addLiteratures(
          parsed.text,
          intakeOrigin(),
          parsed.folder_ids,
        );
      } catch (error) {
        // Intake codes such as intake-lookup-too-many reach the caller as is.
        if (error instanceof ImportSessionError)
          throw new ProductOperationError(error.code, { cause: error });
        throw error;
      }
    },
  };
  return app.restartAdmission
    ? guardRuntimeMethods(
        operations,
        ["discovery", "importBibliography", "importLookup", "addFromReference"],
        app.restartAdmission,
      )
    : operations;
}
