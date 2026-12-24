import { ContractValidationError, parseLiteratureId } from "./index.js";
import type { LiteratureId } from "./index.js";

/** Asked in this order: the next one only about papers the one before had nothing for. */
export const ABSTRACT_SOURCES = ["openalex", "semantic-scholar"] as const;
export type AbstractSource = (typeof ABSTRACT_SOURCES)[number];
/** Papers named in one request; all candidates have no such limit. */
export const ABSTRACT_FILL_LITERATURES = 10_000;

export type AbstractFillScope =
  | { readonly kind: "candidates" }
  | {
      readonly kind: "literatures";
      readonly literature_ids: readonly LiteratureId[];
    };
/** What a caller asks for; `limit` is for trying it on the first few. */
export interface AbstractFillRequest {
  readonly scope: AbstractFillScope;
  readonly limit: number | null;
  /** Only tell how many papers and requests it takes. */
  readonly preview: boolean;
}
/** The one target of a task: fixed when it is saved. */
export interface AbstractFillOperationRequest {
  readonly scope: AbstractFillScope;
  readonly sources: readonly AbstractSource[];
  readonly total: number;
  /** The last paper of a limited one, in the order of ids. */
  readonly through: LiteratureId | null;
}
export interface AbstractFillPlan {
  /** Papers without an abstract that a source can be asked about. */
  readonly total: number;
  /** Asked before, and no source had one. */
  readonly asked_before: number;
  /** Without a DOI or another number to ask by. */
  readonly without_identifier: number;
  /** At most this many: the second source is asked only about what is left. */
  readonly requests: Readonly<Partial<Record<AbstractSource, number>>>;
}
export interface AbstractSourceCount {
  readonly added: number;
  readonly none: number;
}
/** Why it is not going on now, and from when it can. */
export interface AbstractFillWait {
  readonly source: AbstractSource;
  readonly code: string;
  readonly until: string | null;
}
/** How far it is. Saved with each piece of work, and gone on from there. */
export interface AbstractFillProgress {
  /** Index into `sources` of the one being asked. */
  readonly source: number;
  /** Papers up to this one have been asked about there. */
  readonly cursor: LiteratureId | null;
  readonly counts: Readonly<
    Partial<Record<AbstractSource, AbstractSourceCount>>
  >;
  /** Papers no source has an abstract for. */
  readonly settled: number;
  readonly waiting: AbstractFillWait | null;
  readonly finished: boolean;
}
export const ABSTRACT_FILL_START: AbstractFillProgress = Object.freeze({
  source: 0,
  cursor: null,
  counts: Object.freeze({}),
  settled: 0,
  waiting: null,
  finished: false,
});

function exactRecord(value: unknown, keys: readonly string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join() !== [...keys].sort().join()
  )
    throw new ContractValidationError(["abstract-fill"]);
  return value as Record<string, unknown>;
}
function parseScope(value: unknown): AbstractFillScope {
  if ((value as { kind?: unknown } | null)?.kind === "candidates") {
    exactRecord(value, ["kind"]);
    return { kind: "candidates" };
  }
  const { kind, literature_ids: ids } = exactRecord(value, [
    "kind",
    "literature_ids",
  ]);
  if (
    kind !== "literatures" ||
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > ABSTRACT_FILL_LITERATURES
  )
    throw new ContractValidationError(["abstract-fill"]);
  return { kind, literature_ids: [...new Set(ids.map(parseLiteratureId))] };
}
export function parseAbstractFillRequest(value: unknown): AbstractFillRequest {
  const given = value && typeof value === "object" ? value : {},
    r = exactRecord({ limit: null, preview: false, ...given }, [
      "scope",
      "limit",
      "preview",
    ]);
  if (
    typeof r.preview !== "boolean" ||
    (r.limit !== null &&
      (!Number.isSafeInteger(r.limit) || (r.limit as number) < 1))
  )
    throw new ContractValidationError(["abstract-fill"]);
  return {
    scope: parseScope(r.scope),
    limit: r.limit as number | null,
    preview: r.preview,
  };
}
export function parseAbstractFillOperationRequest(
  value: unknown,
): AbstractFillOperationRequest {
  const r = exactRecord(value, ["scope", "sources", "total", "through"]),
    sources = r.sources as readonly AbstractSource[];
  if (
    !Array.isArray(sources) ||
    !sources.length ||
    new Set(sources).size !== sources.length ||
    sources.some((source) => !ABSTRACT_SOURCES.includes(source)) ||
    !Number.isSafeInteger(r.total) ||
    (r.total as number) < 0
  )
    throw new ContractValidationError(["abstract-fill"]);
  return {
    scope: parseScope(r.scope),
    sources: [...sources],
    total: r.total as number,
    through: r.through === null ? null : parseLiteratureId(r.through),
  };
}
/** The request of a task that fills in abstracts, or null for any other task. */
export function abstractFillOf(
  selector: unknown,
): AbstractFillOperationRequest | null {
  const [first] =
    (
      selector as {
        request?: { operations?: readonly Record<string, unknown>[] };
      } | null
    )?.request?.operations ?? [];
  return first?.operation === "fill-abstracts"
    ? parseAbstractFillOperationRequest(first.request)
    : null;
}
/** Papers that got an abstract, from whichever source. */
export const abstractsAdded = ({ counts }: AbstractFillProgress): number =>
  Object.values(counts).reduce((sum, { added }) => sum + added, 0);
/** For a list of tasks: papers with an outcome, among all it is about. */
export function abstractFillDone(
  { total }: AbstractFillOperationRequest,
  progress: AbstractFillProgress | null,
): { readonly total: number; readonly done: number } {
  const done = progress ? abstractsAdded(progress) + progress.settled : 0;
  // Papers may be deleted, or get an abstract elsewhere, while it works.
  return {
    total,
    done: progress?.finished ? total : Math.min(done, total),
  };
}
