import {
  extractRemoteErrorFromBytes,
  pickRemoteErrorDetails,
} from "../agents/remote-error.js";
import { AgentFailure } from "../agents/protocol.js";

/** Map a non-200 provider model-directory probe response to a failed probe draft. */
export function providerDirectoryFailure<
  T extends { readonly checks?: readonly string[] },
>(status: number, body: Uint8Array, credential: string | null, described: T) {
  const base = {
    outcome: "failed" as const,
    ...described,
    network_performed: true,
  };
  if ([301, 302, 303, 307, 308].includes(status)) {
    return {
      ...base,
      reason: "provider-redirect-refused",
      action: "fix-provider-base-url",
    };
  }
  if (status === 401) {
    return {
      ...base,
      reason: "provider-credential-rejected",
      action: "set-credential",
      authentication: "rejected" as const,
    };
  }
  if (status === 403) {
    return {
      ...base,
      reason: "provider-permission-denied",
      action: "check-provider-declaration",
      authentication: "not-attempted" as const,
      http_status: 403,
      ...extractRemoteErrorFromBytes(
        body,
        credential ? [credential] : undefined,
      ),
    };
  }
  if (status === 404) {
    return {
      ...base,
      reason: "provider-endpoint-unknown",
      action: "fix-provider-base-url",
    };
  }
  if (status === 429) {
    return {
      ...base,
      reason: "provider-rate-limited",
      action: "retry-later",
    };
  }
  if (status >= 500) {
    return {
      ...base,
      reason: "provider-unavailable",
      action: "retry-later",
    };
  }
  return {
    ...base,
    reason: "provider-request-rejected",
    action: "check-provider-declaration",
  };
}

/** Build the failed probe draft for a runtime 403 (`agent-permission`) failure. */
export function agentPermissionFailure<T extends object>(
  error: unknown,
  described: T,
) {
  return {
    outcome: "failed" as const,
    reason: "provider-permission-denied",
    action: "check-model-declaration",
    ...described,
    network_performed: true,
    authentication: "not-attempted" as const,
    ...pickRemoteErrorDetails(
      error instanceof AgentFailure ? error : undefined,
    ),
  };
}
