import type { ProcessorStorageAction } from "./processor-engine.js";

/** Processor storage actions that write the catalog and so need write admission. */
export const PROCESSOR_WRITE_ACTIONS: ReadonlySet<ProcessorStorageAction> =
  new Set<ProcessorStorageAction>([
    "publish",
    "project",
    "collection-put",
    "repair-projections",
    "mark-projections-clean",
    "settle-projection-reconcile",
    "collection-project",
  ]);
