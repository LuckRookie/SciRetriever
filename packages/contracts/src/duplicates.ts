import {
  ContractValidationError,
  parseLiteratureId,
  type LiteratureId,
} from "./index.js";

export const DUPLICATE_REASONS = [
  "title-similarity",
  "first-author",
  "year",
] as const;
export type DuplicateReason = (typeof DUPLICATE_REASONS)[number];

export interface DuplicateSide {
  readonly literature_id: LiteratureId;
  readonly title: string;
  readonly authors: readonly string[];
  readonly publication_year: number | null;
  readonly container_title: string | null;
  readonly doi: string | null;
  readonly has_pdf: boolean;
}

export interface DuplicatePair {
  readonly pair_id: string;
  readonly literatures: readonly [DuplicateSide, DuplicateSide];
  readonly similarity: number;
  readonly reasons: readonly DuplicateReason[];
}

export interface DuplicateScanSummary {
  readonly job_id: string;
  readonly state: string;
  readonly finished_at: string | null;
  readonly skipped_generic_title_groups?: number;
  readonly skipped_generic_title_papers?: number;
}

export interface DuplicatesScanResult {
  readonly job_id: string;
}

export interface DuplicatesQueryRequest {
  readonly cursor: string | null;
  readonly limit: number;
}

export interface DuplicatesQueryResult {
  readonly scan: DuplicateScanSummary | null;
  readonly items: readonly DuplicatePair[];
  readonly next_cursor: string | null;
}

export interface DuplicatesMergeRequest {
  readonly pair_id: string;
  readonly keep: LiteratureId;
}

export interface DuplicatesMergeResult {
  readonly pair_id: string;
  readonly kept: LiteratureId;
  readonly removed: LiteratureId;
  readonly unmoved_marks?: readonly string[];
}

export type DuplicateScanOperationRequest = Readonly<Record<string, never>>;

function objectRecord(
  value: unknown,
  allowed: readonly string[],
  required: readonly string[] = [],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ContractValidationError();
  const r = value as Record<string, unknown>;
  for (const key of required)
    if (!Object.hasOwn(r, key)) throw new ContractValidationError();
  for (const key of Object.keys(r))
    if (!allowed.includes(key)) throw new ContractValidationError();
  return r;
}

function parsePairId(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value !== value.trim() ||
    value.length > 128 ||
    !/^[A-Za-z0-9._:-]+$/u.test(value)
  )
    throw new ContractValidationError();
  return value;
}

export function parseDuplicateScanOperationRequest(
  value: unknown,
): DuplicateScanOperationRequest {
  objectRecord(value, []);
  return Object.freeze({});
}

export function parseDuplicatesQueryRequest(
  value: unknown,
): DuplicatesQueryRequest {
  const r = objectRecord(value, ["cursor", "limit"]);
  let cursor: string | null = null;
  if (r.cursor !== undefined && r.cursor !== null) {
    cursor = parsePairId(r.cursor);
  }
  let limit = 50;
  if (r.limit !== undefined) {
    if (
      typeof r.limit !== "number" ||
      !Number.isSafeInteger(r.limit) ||
      r.limit < 1 ||
      r.limit > 200
    )
      throw new ContractValidationError();
    limit = r.limit;
  }
  return Object.freeze({ cursor, limit });
}

export function parseDuplicatesMergeRequest(
  value: unknown,
): DuplicatesMergeRequest {
  const r = objectRecord(value, ["pair_id", "keep"], ["pair_id", "keep"]);
  return Object.freeze({
    pair_id: parsePairId(r.pair_id),
    keep: parseLiteratureId(r.keep),
  });
}
