// The Unicode flag treats a surrogate pair as one code point, so any
// surrogate left in the range is unpaired. C0 controls and DEL stay invalid.
export const INVALID_CONTRACT_TEXT =
  /[^\x20-\x7e\x80-\ud7ff\ue000-\u{10ffff}]/u;

let textValidationCache: Map<string, string> | undefined;

/** Reuse successful checks of immutable strings in synchronous batch work. */
export class ContractTextValidation {
  private readonly strings = new Map<string, string>();

  run<T>(validate: () => T): T {
    const previous = textValidationCache;
    textValidationCache = this.strings;
    try {
      return validate();
    } finally {
      textValidationCache = previous;
    }
  }
}

export function normalizeContractText<P>(
  value: unknown,
  nonblank: boolean,
  onInvalid: (path: P) => never,
  path: P,
): string {
  if (typeof value !== "string") onInvalid(path);
  const cached = textValidationCache?.get(value);
  if (cached !== undefined) {
    if (nonblank && cached.length === 0) onInvalid(path);
    return cached;
  }
  const normalized = value.normalize("NFC").trim();
  if (nonblank && normalized.length === 0) onInvalid(path);
  if (INVALID_CONTRACT_TEXT.test(normalized)) onInvalid(path);
  if (
    textValidationCache &&
    textValidationCache.size < 512 &&
    value.length <= 4096
  )
    textValidationCache.set(value, normalized);
  return normalized;
}

export function assertRawContractText<P>(
  value: unknown,
  onInvalid: (path: P) => never,
  path: P,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    INVALID_CONTRACT_TEXT.test(value)
  )
    onInvalid(path);
  return value;
}
