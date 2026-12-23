import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ContractValidationError,
  INTAKE_HTTP_ENDPOINTS,
  isAgentKeyTier,
  type AgentKeyTier,
} from "@sciretriever/contracts";
import { withActivity } from "../logging/activity.js";
import { PORTAL_KEY_TIER_HEADER, type WorkbenchSecretCheck } from "./access.js";
import { intakeKeyTier, refusedKeyTier } from "./key-tier.js";
import { catalogCorruption } from "../storage/sqlite/errors.js";

export type MachineHttpErrorCode =
  | "credential-in-url"
  | "bearer-not-allowed"
  | "artifact-unavailable"
  | "login-failed"
  | "login-rate-limited"
  | "machine-unavailable";

export class MachineHttpError extends Error {
  constructor(readonly code: MachineHttpErrorCode) {
    super(code);
  }
}

export class RequestContentTypeError extends Error {
  readonly code = "content-type-unsupported" as const;
  constructor() {
    super("Request Content-Type unsupported");
  }
}

/** Shared transport policy; protocol and authentication parsing stay with their owners. */
export function assertRequestContentType(
  request: IncomingMessage,
  kind: "json" | "bytes" = "json",
) {
  const value = request.headers["content-type"];
  const valid =
    typeof value === "string" &&
    (kind === "json"
      ? /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/iu.test(
          value,
        )
      : /^(?:application\/pdf|application\/octet-stream)\s*$/iu.test(value));
  if (!valid) throw new RequestContentTypeError();
  // Downstream adapters consume the validated media type, not its wire spelling.
  request.headers["content-type"] =
    kind === "json" ? "application/json" : value!.trim().toLowerCase();
}

export interface MachineRoute {
  readonly method: "GET" | "POST" | "DELETE";
  /** Anchored literal path, with optional :id segments. No wildcard/implicit subtree grants. */
  readonly path: string;
  /** What `handleKey` needs of a key; the service does not start without it. */
  readonly keyTier?: AgentKeyTier | undefined;
  /** Explicit opt-in for Bearer key authentication. Absent on Web-only routes. */
  handleKey?(
    request: IncomingMessage,
    response: ServerResponse,
    parameters: Readonly<Record<string, string>>,
    /** The key's own tier, for what depends on the request itself. */
    tier: AgentKeyTier,
  ): Promise<void>;
  /** Explicit opt-in after the ordinary Web session/client/CSRF admission. */
  handleWeb?(
    request: IncomingMessage,
    response: ServerResponse,
    parameters: Readonly<Record<string, string>>,
  ): Promise<void>;
}

export async function handleWebMachineRoute(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  options: MachineHttpOptions | undefined,
): Promise<boolean> {
  const registered = options?.routes?.find(request.method, url.pathname);
  if (!registered?.route.handleWeb) return false;
  await registered.route.handleWeb(request, response, registered.parameters);
  return true;
}

/** Only intake and HTTP MCP business surfaces can be registered. */
export class MachineRouteRegistry {
  private readonly routes: {
    route: MachineRoute;
    expression: RegExp;
    keys: string[];
  }[] = [];
  constructor(
    routes: readonly MachineRoute[] = [],
    private readonly dispose?: () => Promise<void>,
  ) {
    for (const route of routes) {
      if (
        (!route.handleKey && !route.handleWeb) ||
        (route.handleKey && !isAgentKeyTier(route.keyTier)) ||
        !/^(?:\/api\/v1\/intake\/[a-zA-Z0-9:/_-]+|\/mcp)$/u.test(route.path) ||
        this.routes.some(
          (v) => v.route.method === route.method && v.route.path === route.path,
        )
      )
        throw new Error("Machine route registration invalid");
      const keys: string[] = [];
      const pattern = route.path
        .split("/")
        .map((part) => {
          if (part.startsWith(":")) {
            if (!/^:[a-z_]+$/u.test(part))
              throw new Error("Machine route registration invalid");
            keys.push(part.slice(1));
            return "([A-Za-z0-9_-]{1,128})";
          }
          return part;
        })
        .join("/");
      this.routes.push({
        route,
        expression: new RegExp("^" + pattern + "$", "u"),
        keys,
      });
    }
  }
  close(): Promise<void> {
    return this.dispose?.() ?? Promise.resolve();
  }
  find(method: string | undefined, path: string) {
    for (const entry of this.routes) {
      const match = entry.expression.exec(path);
      if (entry.route.method === method && match)
        return {
          route: entry.route,
          parameters: Object.fromEntries(
            entry.keys.map((key, i) => [key, match[i + 1]!]),
          ),
        };
    }
    return null;
  }
}

const artifactNames = {
  "agent-guide": "agent-guide.md",
  install: "install.md",
  connection: "connection.py",
  skill: "skill.zip",
  extension: "browser-extension.zip",
} as const;

export const ARTIFACT_DIRECTORY = new URL("../agent-access/", import.meta.url);

export interface MachineHttpOptions {
  readonly routes?: MachineRouteRegistry;
}

function reply(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(value));
}

export function machineFailure(response: ServerResponse, error: unknown) {
  if (catalogCorruption(error)) {
    if (response.headersSent || response.destroyed) response.destroy();
    else
      reply(response, 503, {
        protocol_version: 1,
        code: "catalog-corrupt",
        maintenance_hint: "verify-catalog",
      });
    return;
  }
  const code =
    error instanceof RequestContentTypeError
      ? error.code
      : error instanceof MachineHttpError
        ? error.code
        : error instanceof ContractValidationError
          ? "intake-input-invalid"
          : "machine-unavailable";
  const status =
    code === "content-type-unsupported"
      ? 415
      : code === "login-rate-limited"
        ? 429
        : code === "bearer-not-allowed"
          ? 403
          : code === "artifact-unavailable" || code === "machine-unavailable"
            ? 503
            : code === "login-failed"
              ? 401
              : 400;
  if (status === 429) response.setHeader("Retry-After", "60");
  if (response.headersSent || response.destroyed) {
    response.destroy();
    return;
  }
  reply(response, status, { protocol_version: 1, code });
}

/** Reject credential material placed in the URL before authentication or logging. */
export function credentialInUrl(raw: string): boolean {
  let decoded = raw;
  try {
    for (let n = 0; n < 3; n++) {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    }
  } catch {
    return true;
  }
  return /(?:srd1_|srp1_|sr-connect1:|[?&](?:token|access_token|device_token|pairing_code|connection_code|authorization|api_key|key|password|web_key)=)/iu.test(
    decoded,
  );
}

export async function downloadArtifact(
  response: ServerResponse,
  kind: keyof typeof artifactNames,
  directory: URL,
) {
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(
      new URL(artifactNames[kind], directory),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    const info = await file.stat();
    const limit =
      kind === "extension"
        ? 16 * 1024 * 1024
        : kind === "skill"
          ? 8 * 1024 * 1024
          : 1024 * 1024;
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size < 1 ||
      info.size > limit
    )
      throw new Error("Invalid artifact");
    // A replaced/growing build file must not turn a bounded download into an
    // unbounded readFile allocation. Read no more than its admitted size + 1.
    const buffer = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const part = await file.read(buffer, size, buffer.length - size, size);
      if (!part.bytesRead) break;
      size += part.bytesRead;
    }
    const after = await file.stat();
    if (
      size !== info.size ||
      after.size !== info.size ||
      after.mtimeMs !== info.mtimeMs ||
      after.ctimeMs !== info.ctimeMs
    )
      throw new Error("Invalid artifact");
    const bytes = buffer.subarray(0, size);
    response.writeHead(200, {
      "Content-Type":
        kind === "connection"
          ? "text/x-python; charset=utf-8"
          : kind === "agent-guide" || kind === "install"
            ? "text/markdown; charset=utf-8"
            : "application/zip",
      ...(kind === "install"
        ? {}
        : {
            "Content-Disposition":
              kind === "connection"
                ? 'attachment; filename="connection.py"'
                : `attachment; filename="sciretriever-${artifactNames[kind]}"`,
          }),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(bytes);
  } catch {
    throw new MachineHttpError("artifact-unavailable");
  } finally {
    await file?.close();
  }
}

/** Explicit artifact entries share Bearer Web-key and Web admission. */
export function intakeArtifactRoutes(
  directory = ARTIFACT_DIRECTORY,
): MachineRoute[] {
  return INTAKE_HTTP_ENDPOINTS.filter((e) =>
    ["agent-guide", "skill", "extension"].includes(e[2]),
  ).map(([method, path, operation]) => {
    const handle = async (_req: IncomingMessage, res: ServerResponse) => {
      try {
        await downloadArtifact(
          res,
          operation as keyof typeof artifactNames,
          directory,
        );
      } catch (error) {
        machineFailure(res, error);
      }
    };
    return {
      method,
      path,
      keyTier: intakeKeyTier(operation),
      handleKey: handle,
      handleWeb: handle,
    };
  });
}

export interface WebKeyVerifier {
  verifySecret(secret: string, address: string): Promise<WorkbenchSecretCheck>;
}

/**
 * Runs before Web authentication for /mcp and any request carrying Authorization.
 * Paths outside /mcp and Bearer-enabled /api/v1/intake/* are rejected with 403
 * bearer-not-allowed without verifying the secret or spending login attempts.
 * A Bearer call never falls back to or issues Web Cookies.
 */
export async function handleMachineRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  options: MachineHttpOptions | undefined,
  access?: WebKeyVerifier,
  trustedPortal?: { readonly actor: string },
): Promise<boolean> {
  const mcp = url.pathname === "/mcp";
  const authorization = request.headers.authorization;
  if (!trustedPortal && !mcp && authorization === undefined) return false;
  try {
    if (url.search) throw new MachineHttpError("credential-in-url");
    const registered = options?.routes?.find(request.method, url.pathname);
    const { handleKey, keyTier } = registered?.route ?? {};
    if (!registered || !handleKey || !keyTier) {
      if (trustedPortal || authorization !== undefined)
        throw new MachineHttpError("bearer-not-allowed");
      // Unauthenticated request to /mcp with an unsupported method (e.g. PUT)
      throw new MachineHttpError("login-failed");
    }
    if (!trustedPortal) {
      const bearer = /^Bearer ([^\r\n]+)$/u.exec(authorization ?? "")?.[1];
      if (!bearer || !access) throw new MachineHttpError("login-failed");
      const check = await access.verifySecret(
        bearer,
        request.socket.remoteAddress ?? "unknown",
      );
      if (check === "rate-limited")
        throw new MachineHttpError("login-rate-limited");
      if (check !== "ok") throw new MachineHttpError("login-failed");
    }
    // The portal found the tier with the key; a single library has only the Web key.
    const tier = trustedPortal
      ? request.headers[PORTAL_KEY_TIER_HEADER]
      : "network-process";
    if (!isAgentKeyTier(tier)) throw new MachineHttpError("bearer-not-allowed");
    if (refusedKeyTier(response, tier, keyTier)) return true;
    if (request.method === "POST")
      assertRequestContentType(
        request,
        /\/(?:bytes|file-items|pdf|attachments)$/u.test(registered.route.path)
          ? "bytes"
          : "json",
      );
    const run = () => handleKey(request, response, registered.parameters, tier);
    await (trustedPortal
      ? withActivity({ actor: trustedPortal.actor }, run)
      : run());
  } catch (error) {
    machineFailure(response, error);
  }
  return true;
}
