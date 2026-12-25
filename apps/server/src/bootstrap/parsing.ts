import { lookup } from "node:dns/promises";
import type {
  PortalResourceGate,
  PortalResourceLease,
} from "../application/portal-gate.js";
import {
  bundlePreview,
  CredentialBoundaryError,
  type CredentialBundle,
  type CurrentCredentialReader,
} from "../configuration/credentials.js";
import { outboundEgress } from "../configuration/egress.js";
import type { OrdinaryConfiguration } from "../configuration/index.js";
import { NetworkBudgetCoordinator } from "../network/budget.js";
import type { ConnectionDependencies } from "../network/connection.js";
import { createAgentTransport } from "../network/http.js";
import type { Resolver } from "../network/policy.js";
import {
  createMinerUProtocolTransport,
  MinerUParser,
  type MinerUHttpTransport,
} from "../parsing/backends/mineru/index.js";
import { ParsingFailure, type RawParserBackend } from "../parsing/ports.js";
import {
  createParserReachability,
  type ParserReachability,
} from "../parsing/reachability.js";

/** The configured parse service: its client, and whether it answers. */
function serviceOrigin(value: string): string {
  const parsed = new URL(value);
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  )
    throw new ParsingFailure("parser-unavailable");
  return parsed.origin;
}
export function assembleConfiguredTypeScriptParser(
  configuration: OrdinaryConfiguration,
  credentials: CredentialBundle,
  currentCredential: CurrentCredentialReader,
  coordinator: NetworkBudgetCoordinator,
  resolver?: Resolver,
  connection?: ConnectionDependencies,
  transportFactory?: (origin: string) => MinerUHttpTransport,
): {
  readonly rawParser: RawParserBackend;
} | null {
  const config = configuration.parsing;
  if (
    config.connection_mode !== "remote" ||
    !config.remote_upload_authorized ||
    !config.base_url ||
    !config.model_identity
  )
    return null;
  let origin: string;
  try {
    origin = serviceOrigin(config.base_url);
  } catch {
    return null;
  }
  const section = bundlePreview(credentials).sections.find(
    (item) => item.section === "mineru" && item.origin === origin,
  );
  if (
    !section?.fields.some(
      (item) => item.field === "bearer_token" && item.present,
    )
  )
    return null;
  const parsed = new URL(config.base_url);
  const raw = transportFactory
    ? null
    : createAgentTransport({
        egress: outboundEgress(
          configuration.network,
          { kind: "mineru" },
          credentials,
          currentCredential,
        ),
        resolver:
          resolver ??
          (async (hostname) =>
            (await lookup(hostname, { all: true })).map(
              (item) => item.address,
            )),
        policy: {
          allowed_schemes: ["https"],
          allowed_classes: ["public"],
          allowed_origins: [
            {
              scheme: "https",
              hostname: parsed.hostname,
              port: Number(parsed.port || 443),
            },
          ],
          allowed_ports: [
            { scheme: "https", port: Number(parsed.port || 443) },
          ],
        },
        coordinator,
        scope: "parser",
        limits: {
          maxConcurrency: 1,
          maxHostConcurrency: 1,
          maxResponseBytes: 128 * 1024 * 1024,
          maxRedirects: 0,
          maxRetries: 0,
        },
        ...(connection ? { connection } : {}),
      });
  const injected = transportFactory?.(origin);
  const transport: MinerUHttpTransport = {
    request: async (url, options) => {
      const token = await currentCredential({
        namespace: "core",
        provider: "mineru",
        field: "bearer_token",
        origin,
        operation:
          options.method === "GET" && new URL(url).pathname.endsWith("/health")
            ? "parser-health"
            : "parser-upload",
      });
      if (token === null) throw new CredentialBoundaryError();
      const headers = {
        ...options.headers,
        authorization: `Bearer ${token}`,
      };
      if (injected) return injected.request(url, { ...options, headers });
      return raw!({
        endpoint: url,
        method: options.method ?? "POST",
        headers: Object.entries(headers),
        body: options.body,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    },
  };
  const parser = new MinerUParser(
    createMinerUProtocolTransport(transport, {
      baseUrl: config.base_url,
    }),
    {
      baseUrl: config.base_url,
      modelIdentity: config.model_identity,
    },
  );
  return {
    rawParser: parser,
  };
}
export function gateRawParserBackend(
  inner: RawParserBackend,
  portalGate: PortalResourceGate,
): RawParserBackend {
  return {
    identity: (profile) => inner.identity(profile),
    parseRaw: async (request, profile, signal) => {
      let lease: PortalResourceLease;
      try {
        lease = await portalGate.acquire("parsing", signal);
      } catch {
        throw new ParsingFailure(
          signal?.aborted ? "parser-cancelled" : "parser-unavailable",
        );
      }
      try {
        return await inner.parseRaw(request, profile, signal);
      } finally {
        lease.release();
      }
    },
  };
}

/** Asks the configured service whether it is there; null when none is configured. */
export function configuredReachability(
  { network, parsing }: OrdinaryConfiguration,
  credentials: CredentialBundle,
  currentCredential: CurrentCredentialReader,
  seam?: {
    readonly resolver?: Resolver;
    readonly connection?: ConnectionDependencies;
  },
): ParserReachability | null {
  return parsing.base_url
    ? createParserReachability({
        egress: outboundEgress(
          network,
          { kind: "mineru" },
          credentials,
          currentCredential,
        ),
        base_url: parsing.base_url,
        connection_mode: parsing.connection_mode,
        credentials,
        coordinator: new NetworkBudgetCoordinator(),
        ...(seam?.resolver ? { resolver: seam.resolver } : {}),
        ...(seam?.connection ? { connection: seam.connection } : {}),
      })
    : null;
}
