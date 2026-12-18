import {
  ConfigurationAdminOnlyError,
  type ConfigurationProbeRequest,
} from "./owner.js";

interface MemberProbeContext {
  readonly accountLayer: {
    readonly providers?: Readonly<Record<string, unknown>>;
    readonly models?: Readonly<Record<string, unknown>>;
    readonly parsing?: Readonly<Record<string, unknown>>;
  } | null;
  readonly assignments: readonly {
    readonly work: string;
    readonly source: string | null;
  }[];
  readonly parsing: {
    readonly source: string | null;
    readonly desired_source?: string | null;
  };
}

/**
 * Enforces member probe boundaries inside the configuration layer so neither
 * HTTP nor MCP can probe system proxies, system sources, shared models/parsing,
 * or browser sites with system credentials.
 */
export function assertAdminOwner(owner: {
  readonly isAccountLayered: boolean;
}): void {
  if (owner.isAccountLayered) throw new ConfigurationAdminOnlyError();
}

export function assertMemberProbeAllowed(
  current: MemberProbeContext,
  request: ConfigurationProbeRequest,
  sharedModelPrefix: string,
  isInternalSharedProvider: (providerName: string) => boolean,
): void {
  const { owner, target } = request;
  const ownProviders = current.accountLayer?.providers ?? {};
  const ownModels = current.accountLayer?.models ?? {};
  const ownParsingUrl = current.accountLayer?.parsing?.base_url;
  const ownParsingConfigured =
    current.parsing.source === "own" ||
    (typeof ownParsingUrl === "string" &&
      ownParsingUrl.trim().length > 0 &&
      current.parsing.desired_source === "own");
  const analyzeAssignment = current.assignments.find(
    (entry) => entry.work === "analyze",
  );
  const allowed =
    (owner === "parse" && ownParsingConfigured) ||
    (owner === "provider" &&
      typeof target === "string" &&
      !isInternalSharedProvider(target) &&
      Object.hasOwn(ownProviders, target)) ||
    (owner === "model" &&
      typeof target === "string" &&
      !target.startsWith(sharedModelPrefix) &&
      Object.hasOwn(ownModels, target)) ||
    (owner === "analyze" && analyzeAssignment?.source === "own");
  if (!allowed) {
    throw new ConfigurationAdminOnlyError(
      `administrator role required for configuration probe: ${owner}`,
    );
  }
}
