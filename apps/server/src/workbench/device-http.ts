import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ContractValidationError,
  DEVICE_PURPOSES,
  INTAKE_HTTP_ENDPOINTS,
  parseStrictJsonObject,
  deviceRecord,
  parseDevicePairingRequest,
  type DeviceConnection,
  type DevicePurpose,
} from "@sciretriever/contracts";
import {
  DeviceConnectionError,
  requireDevicePurpose,
  type DeviceConnectionService,
} from "./device-connections.js";
import type { WorkbenchSecretCheck } from "./access.js";
import { catalogCorruption } from "../storage/sqlite/errors.js";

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

export interface DeviceRoute {
  readonly method: "GET" | "POST" | "DELETE";
  /** Anchored literal path, with optional :id segments. No wildcard/implicit subtree grants. */
  readonly path: string;
  /** Any one explicitly registered purpose suffices. No purpose implies another. */
  readonly purposes: readonly DevicePurpose[];
  handle(
    request: IncomingMessage,
    response: ServerResponse,
    connection: DeviceConnection,
    parameters: Readonly<Record<string, string>>,
  ): Promise<void>;
  /** Explicit opt-in for HTTP MCP Web-key Bearer authentication (ADR 0075). */
  handleWebKey?(
    request: IncomingMessage,
    response: ServerResponse,
    parameters: Readonly<Record<string, string>>,
  ): Promise<void>;
  /** Explicit opt-in after the ordinary Web session/client/CSRF admission. */
  handleWeb?(
    request: IncomingMessage,
    response: ServerResponse,
    parameters: Readonly<Record<string, string>>,
  ): Promise<void>;
}

export async function handleWebDeviceRoute(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  options: DeviceHttpOptions | undefined,
): Promise<boolean> {
  const registered = options?.routes?.find(request.method, url.pathname);
  if (!registered?.route.handleWeb) return false;
  await registered.route.handleWeb(request, response, registered.parameters);
  return true;
}
/** Only intake/MCP business surfaces can be registered. */
export class DeviceRouteRegistry {
  private readonly routes: {
    route: DeviceRoute;
    expression: RegExp;
    keys: string[];
  }[] = [];
  constructor(
    routes: readonly DeviceRoute[] = [],
    private readonly dispose?: () => Promise<void>,
  ) {
    for (const route of routes) {
      if (
        (!route.purposes.length && !route.handleWeb) ||
        (route.handleWebKey && route.path !== "/mcp") ||
        route.purposes.some(
          (p) => !(DEVICE_PURPOSES as readonly string[]).includes(p),
        ) ||
        !/^(?:\/api\/v1\/intake\/[a-zA-Z0-9:/_-]+|\/mcp)$/u.test(route.path) ||
        this.routes.some(
          (v) => v.route.method === route.method && v.route.path === route.path,
        )
      )
        throw new Error("Device route registration invalid");
      const keys: string[] = [];
      const pattern = route.path
        .split("/")
        .map((part) => {
          if (part.startsWith(":")) {
            if (!/^:[a-z_]+$/u.test(part))
              throw new Error("Device route registration invalid");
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
  skill: "skill.zip",
  extension: "browser-extension.zip",
} as const;
export const DEVICE_ARTIFACT_DIRECTORY = new URL(
  "../agent-access/",
  import.meta.url,
);
export interface DeviceHttpOptions {
  readonly service: DeviceConnectionService;
  readonly routes?: DeviceRouteRegistry;
}
function reply(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(value));
}
export function deviceFailure(response: ServerResponse, error: unknown) {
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
      : error instanceof DeviceConnectionError
        ? error.code
        : error instanceof ContractValidationError
          ? "device-input-invalid"
          : "device-unavailable";
  const status =
    code === "content-type-unsupported"
      ? 415
      : code === "device-exchange-rate-limited"
        ? 429
        : code === "device-purpose-forbidden" ||
            code === "device-address-mismatch"
          ? 403
          : code === "device-connection-missing"
            ? 404
            : code === "device-artifact-unavailable" ||
                code === "device-unavailable"
              ? 503
              : code === "device-token-invalid" || code === "device-revoked"
                ? 401
                : code === "device-pairing-used" ||
                    code === "device-pairing-expired"
                  ? 409
                  : 400;
  if (status === 429) response.setHeader("Retry-After", "60");
  if (response.headersSent || response.destroyed) {
    response.destroy();
    return;
  }
  reply(response, status, { protocol_version: 1, code });
}
/** Issued material is recognizable; encoded URL material is rejected before any auth/logging. */
export function deviceMaterialInUrl(raw: string): boolean {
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
  return /(?:srd1_|srp1_|sr-connect1:|[?&](?:token|access_token|device_token|pairing_code|connection_code|authorization|api_key|password)=)/iu.test(
    decoded,
  );
}
async function readBody(request: IncomingMessage): Promise<unknown> {
  assertRequestContentType(request);
  if (request.headers["content-encoding"] !== undefined)
    throw new ContractValidationError();
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    const bytes = Buffer.from(part);
    size += bytes.length;
    if (size > 8192) throw new ContractValidationError();
    parts.push(bytes);
  }
  return parseStrictJsonObject(Buffer.concat(parts));
}
export async function downloadDeviceArtifact(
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
      throw new Error("Invalid device artifact");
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
      throw new Error("Invalid device artifact");
    const bytes = buffer.subarray(0, size);
    response.writeHead(200, {
      "Content-Type":
        kind === "agent-guide" || kind === "install"
          ? "text/markdown; charset=utf-8"
          : "application/zip",
      ...(kind === "install"
        ? {}
        : {
            "Content-Disposition": `attachment; filename="sciretriever-${artifactNames[kind]}"`,
          }),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(bytes);
  } catch {
    throw new DeviceConnectionError("device-artifact-unavailable");
  } finally {
    await file?.close();
  }
}
/** Explicit artifact entries share the ordinary intake purpose and Web admission. */
export function intakeArtifactRoutes(
  directory = DEVICE_ARTIFACT_DIRECTORY,
): DeviceRoute[] {
  return INTAKE_HTTP_ENDPOINTS.filter((e) =>
    ["agent-guide", "skill", "extension"].includes(e[2]),
  ).map(([method, path, operation]) => {
    const handle = async (_req: IncomingMessage, res: ServerResponse) => {
      try {
        await downloadDeviceArtifact(
          res,
          operation as keyof typeof artifactNames,
          directory,
        );
      } catch (error) {
        deviceFailure(res, error);
      }
    };
    return { method, path, purposes: ["intake"], handle, handleWeb: handle };
  });
}
export interface WebKeyVerifier {
  verifySecret(secret: string, address: string): Promise<WorkbenchSecretCheck>;
}
/** Runs before Web authentication. A token or Web-key MCP call never becomes a Web Cookie/client grant. */
export async function handleDeviceRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  options: DeviceHttpOptions | undefined,
  access?: WebKeyVerifier,
): Promise<boolean> {
  const exchange = url.pathname === "/api/v1/device-connections/exchange";
  const mcp = url.pathname === "/mcp";
  const authorization = request.headers.authorization;
  if (!exchange && !mcp && authorization === undefined) return false;
  try {
    if (!options) throw new DeviceConnectionError("device-unavailable");
    if (url.search) throw new DeviceConnectionError("device-token-in-url");
    if (exchange) {
      if (authorization !== undefined)
        throw new DeviceConnectionError("device-purpose-forbidden");
      if (request.method !== "POST")
        throw new DeviceConnectionError("device-input-invalid");
      let value: unknown;
      try {
        value = await readBody(request);
      } catch (error) {
        // Bad media types never reach the pairing attempt/rate-limit owner.
        if (error instanceof RequestContentTypeError) throw error;
        value = null;
      }
      // Direct socket identity, never forwarding headers supplied by a client.
      const result = await options.service.exchange(
        value,
        request.socket.remoteAddress ?? "unknown",
      );
      reply(response, 200, { protocol_version: 1, result });
      return true;
    }
    const dispatchDevice = async (connection: DeviceConnection) => {
      const registered = options.routes?.find(request.method, url.pathname);
      if (!registered)
        throw new DeviceConnectionError("device-purpose-forbidden");
      requireDevicePurpose(connection, registered.route.purposes);
      if (request.method === "POST")
        assertRequestContentType(
          request,
          /\/(?:bytes|file-items|pdf)$/u.test(registered.route.path)
            ? "bytes"
            : "json",
        );
      await registered.route.handle(
        request,
        response,
        connection,
        registered.parameters,
      );
    };
    if (mcp) {
      const bearer = /^Bearer ([^\r\n]+)$/u.exec(authorization ?? "")?.[1];
      if (!bearer) throw new DeviceConnectionError("device-token-invalid");
      if (/^srd1_[A-Za-z0-9_-]{43}$/u.test(bearer)) {
        try {
          const { connection } = await options.service.authenticate(bearer);
          await dispatchDevice(connection);
          return true;
        } catch (error) {
          if (
            !(error instanceof DeviceConnectionError) ||
            error.code !== "device-token-invalid" ||
            !access
          )
            throw error;
        }
      }
      if (!access) throw new DeviceConnectionError("device-token-invalid");
      const check = await access.verifySecret(
        bearer,
        request.socket.remoteAddress ?? "unknown",
      );
      if (check === "rate-limited") {
        response.setHeader("Retry-After", "60");
        reply(response, 429, {
          protocol_version: 1,
          code: "login-rate-limited",
        });
        return true;
      }
      if (check !== "ok") {
        reply(response, 401, { protocol_version: 1, code: "login-failed" });
        return true;
      }
      const registered = options.routes?.find(request.method, url.pathname);
      if (!registered?.route.handleWebKey)
        throw new DeviceConnectionError("device-purpose-forbidden");
      if (request.method === "POST") assertRequestContentType(request, "json");
      await registered.route.handleWebKey(
        request,
        response,
        registered.parameters,
      );
      return true;
    }
    const match = /^Bearer (srd1_[A-Za-z0-9_-]{43})$/u.exec(
      authorization ?? "",
    );
    if (!match) throw new DeviceConnectionError("device-token-invalid");
    const { connection } = await options.service.authenticate(match[1]!);
    await dispatchDevice(connection);
  } catch (error) {
    deviceFailure(response, error);
  }
  return true;
}
/** Called only after Web login, client and POST CSRF admission. Not an Entry operation. */
export async function manageDevices(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  origin: string,
  options: DeviceHttpOptions | undefined,
): Promise<boolean> {
  const path = url.pathname;
  if (
    !/^\/api\/v1\/device-connections(?:\/(?:pairings|rename|revoke))?$/u.test(
      path,
    )
  )
    return false;
  try {
    if (!options) throw new DeviceConnectionError("device-unavailable");
    let result: unknown;
    if (request.headers["x-sciretriever-protocol-version"] !== "1")
      throw new ContractValidationError();
    if (path === "/api/v1/device-connections" && request.method === "POST") {
      const value = await readBody(request);
      const envelope = deviceRecord(value, ["protocol_version", "request"]);
      if (envelope.protocol_version !== 1) throw new ContractValidationError();
      result = await options.service.list(envelope.request);
    } else {
      if (request.method !== "POST") throw new ContractValidationError();
      const envelope = deviceRecord(await readBody(request), [
        "protocol_version",
        "request",
      ]);
      if (envelope.protocol_version !== 1) throw new ContractValidationError();
      if (path.endsWith("/pairings")) {
        const r = parseDevicePairingRequest(envelope.request);
        if (new URL(r.address).origin !== origin)
          throw new DeviceConnectionError("device-address-mismatch");
        result = await options.service.create(r);
      } else if (path.endsWith("/rename"))
        result = await options.service.rename(envelope.request);
      else if (path.endsWith("/revoke"))
        result = await options.service.revoke(envelope.request);
      else throw new ContractValidationError();
    }
    reply(response, 200, { protocol_version: 1, result });
  } catch (error) {
    deviceFailure(response, error);
  }
  return true;
}
