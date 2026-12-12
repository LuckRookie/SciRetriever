function assertExactRecord(
  value: unknown,
  keys: readonly string[],
  separator: "," | "\u0000",
  onInvalid: () => never,
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(separator) !==
      [...keys].sort().join(separator)
  )
    onInvalid();
  return value as Record<string, unknown>;
}

/** Exact own-key check preserving legacy `,`-joined comparison semantics. */
export const exactRecordCommaJoined = (
  value: unknown,
  keys: readonly string[],
  onInvalid: () => never,
): Record<string, unknown> => assertExactRecord(value, keys, ",", onInvalid);

/** Exact own-key check preserving legacy `\u0000`-joined comparison semantics. */
export const exactRecordNullJoined = (
  value: unknown,
  keys: readonly string[],
  onInvalid: () => never,
): Record<string, unknown> =>
  assertExactRecord(value, keys, "\u0000", onInvalid);
