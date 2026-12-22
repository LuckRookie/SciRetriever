import { exactRecord, type ExactRecordIssue } from "./exact-keys.js";
import { ContractValidationError } from "./index.js";

/** Checks shared by the search requests and responses. */
function fail(issues: readonly ExactRecordIssue[] = []): never {
  throw new ContractValidationError(
    issues.map((i) => i.path),
    issues,
  );
}
export function failField(path: string, reason: string): never {
  fail([{ path, reason }]);
}
export function exact(value: unknown, keys: readonly string[], prefix = "") {
  return exactRecord(value, keys, (issues) => fail(issues ?? []), prefix);
}
/** The words searched for, without the space around them. */
export function parseSearchText(value: unknown): string {
  if (typeof value !== "string") failField("query", "must be a string");
  const query = value.trim();
  if (!query || new TextEncoder().encode(query).length > 512)
    failField("query", "must be non-empty and at most 512 UTF-8 bytes");
  return query;
}
