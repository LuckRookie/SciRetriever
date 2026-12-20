export interface ExactRecordIssue {
  readonly path: string;
  readonly reason: string;
}

/** A plain object whose own keys are exactly `keys`, or `onInvalid(issues)`. */
export function exactRecord(
  value: unknown,
  keys: readonly string[],
  onInvalid: (issues?: readonly ExactRecordIssue[]) => never,
  prefix = "",
): Record<string, unknown> {
  const join = (key: string) => (prefix ? `${prefix}.${key}` : key);
  if (!value || typeof value !== "object" || Array.isArray(value))
    onInvalid([{ path: prefix || "$", reason: "must be an object" }]);
  const own = Object.keys(value);
  const expected = new Set(keys);
  const issues: ExactRecordIssue[] = [];
  for (const key of keys)
    if (!Object.hasOwn(value, key))
      issues.push({ path: join(key), reason: "missing required field" });
  for (const key of own)
    if (!expected.has(key))
      issues.push({ path: join(key), reason: "unexpected field" });
  if (issues.length > 0) onInvalid(issues);
  return value as Record<string, unknown>;
}
