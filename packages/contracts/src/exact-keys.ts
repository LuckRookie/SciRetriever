/** A plain object whose own keys are exactly `keys`, or `onInvalid()`. */
export function exactRecord(
  value: unknown,
  keys: readonly string[],
  onInvalid: () => never,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) onInvalid();
  const own = Object.keys(value);
  // Compare key sets, not joined strings: a key may contain any separator.
  if (
    own.length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  )
    onInvalid();
  return value as Record<string, unknown>;
}
