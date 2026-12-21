import { parseStrictJsonObject } from "@sciretriever/contracts";

interface RemoteErrorDetails {
  readonly http_status?: number;
  readonly remote_error_type?: string;
  readonly remote_error_code?: string;
  readonly remote_error_message?: string;
}

/** Bounded identifier-like error token; never retains free-form response bodies. */
function remoteErrorToken(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value))
    return String(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^[A-Za-z0-9._:/-]{1,128}$/u.test(trimmed) ? trimmed : undefined;
}

/** Bounded, redacted remote error message suitable for error details and UI display. */
function remoteErrorMessage(
  value: unknown,
  secrets: readonly string[],
): string | undefined {
  if (typeof value !== "string") return undefined;
  let text = value;
  const usableSecrets = secrets.filter((secret) => secret.length >= 6);
  for (const secret of usableSecrets) {
    text = text.replaceAll(secret, "[redacted]");
  }
  text = text
    .replace(/\p{Cf}+/gu, "")
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!text) return undefined;
  for (const secret of usableSecrets) {
    text = text.replaceAll(secret, "[redacted]");
  }
  text = text.replace(
    /\b(?:Bearer\s+\S+|(?:sk|sra)[-_][A-Za-z0-9_-]{8,})\b/giu,
    "[redacted]",
  );
  const codePoints = Array.from(text);
  return codePoints.length > 240
    ? `${codePoints.slice(0, 239).join("")}…`
    : text;
}

/**
 * Extract bounded type/code identifiers from a remote error payload or SSE event.
 * `remote_error_message` is included only when `secrets` is passed (opt-in for
 * HTTP error responses where the caller credential is known; SSE paths omit it).
 */
export function extractRemoteError(
  payload: unknown,
  secrets?: readonly string[],
): RemoteErrorDetails {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return {};
  const record = payload as Record<string, unknown>;
  const nestedResponse =
    record.response &&
    typeof record.response === "object" &&
    !Array.isArray(record.response)
      ? (record.response as Record<string, unknown>)
      : undefined;
  const nestedError =
    record.error &&
    typeof record.error === "object" &&
    !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>)
      : nestedResponse?.error &&
          typeof nestedResponse.error === "object" &&
          !Array.isArray(nestedResponse.error)
        ? (nestedResponse.error as Record<string, unknown>)
        : undefined;
  const topType =
    record.type === "error" || record.type === "response.failed"
      ? undefined
      : remoteErrorToken(record.type);
  const remoteType = remoteErrorToken(nestedError?.type) ?? topType;
  const remoteCode =
    remoteErrorToken(nestedError?.code) ?? remoteErrorToken(record.code);
  const remoteMessage =
    secrets === undefined
      ? undefined
      : remoteErrorMessage(nestedError?.message ?? record.message, secrets);
  return {
    ...(remoteType === undefined ? {} : { remote_error_type: remoteType }),
    ...(remoteCode === undefined ? {} : { remote_error_code: remoteCode }),
    ...(remoteMessage === undefined
      ? {}
      : { remote_error_message: remoteMessage }),
  };
}

/** Parse bounded, redacted remote error fields from raw JSON HTTP response bytes. */
export function extractRemoteErrorFromBytes(
  body: Uint8Array,
  secrets: readonly string[] = [],
): RemoteErrorDetails {
  if (!body.byteLength) return {};
  try {
    return extractRemoteError(
      parseStrictJsonObject(
        new TextDecoder("utf-8", { fatal: true }).decode(body),
      ),
      secrets,
    );
  } catch {
    return {};
  }
}

/** Pick only defined bounded remote error fields from any failure or draft object. */
export function pickRemoteErrorDetails(
  value:
    | {
        readonly http_status?: number | undefined;
        readonly remote_error_type?: string | undefined;
        readonly remote_error_code?: string | undefined;
        readonly remote_error_message?: string | undefined;
      }
    | undefined,
): RemoteErrorDetails {
  if (!value) return {};
  return {
    ...(value.http_status === undefined
      ? {}
      : { http_status: value.http_status }),
    ...(value.remote_error_type === undefined
      ? {}
      : { remote_error_type: value.remote_error_type }),
    ...(value.remote_error_code === undefined
      ? {}
      : { remote_error_code: value.remote_error_code }),
    ...(value.remote_error_message === undefined
      ? {}
      : { remote_error_message: value.remote_error_message }),
  };
}
