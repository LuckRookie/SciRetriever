import { recordOperation } from "../application/operations.js";
import { prepareMetadataTask } from "./metadata-task.js";
import { browseQuery } from "../literature/query.js";
import { createTaskReader } from "./task-read.js";
import { createTaskPage } from "./task-page.js";
import type { Application } from "../bootstrap/application.js";
import { ProcessingTaskError } from "../application/jobs/processing.js";
import {
  normalizeExecutionPolicy,
  type ExecutionRepository,
} from "../storage/execution/repository.js";
import type { LiteratureSelector } from "./selectors.js";
import {
  ContractValidationError,
  parseAcquirePdfSelector,
  parseMetaLiteratureId,
  parseDiscoveryRunId,
  parseTaskTranslationRequest,
  parseLiteratureId,
} from "@sciretriever/contracts";
import { operationRecord as inputRecord } from "./query-operations.js";
function taskSelector(value: unknown): LiteratureSelector {
  const item = inputRecord(
    value,
    ["kind"],
    [
      "query",
      "sort",
      "limit",
      "literature_ids",
      "meta_literature_ids",
      "discovery_run_id",
    ],
  );
  switch (item.kind) {
    case "all-pending":
      inputRecord(value, ["kind"]);
      return { kind: "all-pending" };
    case "query":
      return parseAcquirePdfSelector(value);
    case "discovery-run":
      inputRecord(value, ["kind", "discovery_run_id"]);
      return {
        kind: "discovery-run",
        discovery_run_id: parseDiscoveryRunId(item.discovery_run_id),
      };
    case "literatures": {
      inputRecord(value, ["kind", "literature_ids"]);
      if (
        !Array.isArray(item.literature_ids) ||
        !item.literature_ids.length ||
        item.literature_ids.length > 10000
      )
        throw new ContractValidationError();
      return {
        kind: "literatures",
        literature_ids: item.literature_ids.map(parseLiteratureId),
      };
    }
    case "meta-literatures":
    case "import-report": {
      inputRecord(value, ["kind", "meta_literature_ids"]);
      if (
        !Array.isArray(item.meta_literature_ids) ||
        !item.meta_literature_ids.length ||
        item.meta_literature_ids.length > 10000
      )
        throw new ContractValidationError();
      return {
        kind: item.kind,
        meta_literature_ids: item.meta_literature_ids.map(
          parseMetaLiteratureId,
        ),
      };
    }
    default:
      throw new ContractValidationError();
  }
}

/** One task projection and lifecycle shared by machine and human adapters. */
export function createTaskOperations(
  app: Application,
  /** Where the page's reads go, if not to the connection that writes. */
  reads?: ExecutionRepository,
) {
  const repository = app.jobs,
    runtime = app.processingTasks;
  if (!repository || !runtime || !app.jobService) return null;
  const reader = createTaskReader(
    repository,
    undefined,
    undefined,
    app.translating,
  );
  const read = reader.read;
  const startOwned = async (id: string) => {
    const task = await repository.getJob(id);
    if (!task) throw new ProcessingTaskError("processing-not-found");
    if (task.status === "cancelled" || task.status === "completed")
      throw new ProcessingTaskError("processing-terminal");
    if (
      task.status === "paused" ||
      task.status === "interrupted" ||
      task.status === "failed"
    )
      throw new ProcessingTaskError("processing-resume-required");
    return { started: await runtime.start(id), task };
  };
  const start = (id: string) =>
    app.restartAdmission
      ? app.restartAdmission.newWork(() => startOwned(id))
      : startOwned(id);
  const control = async (
    id: string,
    action: "pause" | "cancel" | "resume" | "retry",
  ) => {
    if (!(await repository.getJob(id)))
      throw new ProcessingTaskError("processing-not-found");
    await runtime.control(id, action);
    if (action === "resume" || action === "retry")
      await runtime.start(id, action);
    return read(id);
  };
  return {
    ...reader,
    page: createTaskPage(reads ?? repository, {
      records: app.database,
      parserReachable: async (signal) =>
        (await app.configurationStatus(signal)).parser?.reachable ?? null,
    }),
    read,
    start,
    control: (id: string, action: "pause" | "cancel" | "resume" | "retry") =>
      action === "resume" || action === "retry"
        ? app.restartAdmission
          ? app.restartAdmission.newWork(() => control(id, action))
          : control(id, action)
        : recordOperation(app.database, `task-${action}`, { job_id: id }, () =>
            control(id, action),
          ),
    create: async (value: unknown) => {
      const r = inputRecord(
        value,
        ["kind"],
        ["idempotency_key", "selector", "policy", "request", "translate"],
      );
      if (r.kind === "processing") {
        inputRecord(value, ["kind", "request"]);
        return runtime.submit(r.request);
      }
      if (r.kind === "metadata") {
        inputRecord(value, ["kind", "idempotency_key", "request"]);
        return runtime.submit({
          schema_version: 1,
          idempotency_key: r.idempotency_key,
          operations: [
            {
              operation: "acquire-metadata",
              request: prepareMetadataTask(app, r.request),
            },
          ],
        });
      }
      if (r.kind !== "acquire-pdf" && r.kind !== "parse-documents")
        throw new ContractValidationError();
      inputRecord(
        value,
        ["kind", "idempotency_key", "selector"],
        ["policy", ...(r.kind === "parse-documents" ? ["translate"] : [])],
      );
      if (
        typeof r.idempotency_key !== "string" ||
        !/^[A-Za-z0-9._:-]{1,128}$/u.test(r.idempotency_key)
      )
        throw new ContractValidationError();
      let policy: Partial<ReturnType<typeof normalizeExecutionPolicy>>;
      try {
        const raw =
          r.policy === undefined
            ? {}
            : inputRecord(
                r.policy,
                [],
                [
                  "max_retries",
                  "max_attempts",
                  "max_network_bytes",
                  "max_model_calls",
                ],
              );
        const full = normalizeExecutionPolicy(raw);
        policy = Object.hasOwn(raw, "max_attempts")
          ? full
          : {
              max_retries: full.max_retries,
              max_network_bytes: full.max_network_bytes,
              max_model_calls: full.max_model_calls,
            };
      } catch {
        throw new ContractValidationError();
      }
      const parsedSelector = taskSelector(r.selector);
      const collectionScope =
        parsedSelector.kind === "query"
          ? (browseQuery(parsedSelector.query).collection_scope ?? "all")
          : undefined;
      const job = await app.jobService!.create({
        target_kind: "selector",
        selector: parsedSelector,
        goal: r.kind === "acquire-pdf" ? "pdf" : "parser",
        ...(r.kind === "parse-documents" ? { parse_only: true } : {}),
        ...(r.translate === undefined
          ? {}
          : { translate: parseTaskTranslationRequest(r.translate) }),
        policy_version: "workbench-v2",
        policy,
        idempotency_key: r.idempotency_key,
      });
      return collectionScope
        ? { ...job, collection_scope: collectionScope }
        : job;
    },
  };
}
