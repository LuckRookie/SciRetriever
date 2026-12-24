import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { connect as netConnect } from "node:net";
import type { Duplex } from "node:stream";
import {
  PORTAL_DISPLAY_NAME_HEADER,
  PORTAL_IDENTITY_HEADER_SET,
  PORTAL_KEY_TIER_HEADER,
  encodePortalHeaderValue,
  stripCookieByName,
  type PortalIdentity,
} from "./access.js";

/** The display name of the account in use that a request is about; for the writing process. */
export const PORTAL_PERSON_NAME_HEADER = "x-sciretriever-person-name";
/** The Agent an account's request comes from; for the writing process, and never from a browser. */
export const PORTAL_AGENT_NAME_HEADER = "x-sciretriever-agent-name";
export interface ForwardedIdentity extends PortalIdentity {
  readonly personName?: string;
}

const HTTP_HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const WS_DROP_HEADERS = new Set(["keep-alive", "proxy-connection"]);

function connectionListedHeaders(
  connectionHeader: string | string[] | undefined,
): Set<string> {
  const result = new Set<string>();
  if (!connectionHeader) return result;
  const raw = Array.isArray(connectionHeader)
    ? connectionHeader.join(",")
    : connectionHeader;
  for (const part of raw.split(",")) {
    const token = part.trim().toLowerCase();
    if (token) result.add(token);
  }
  return result;
}

export function buildUpstreamHeaders(
  request: IncomingMessage,
  authCookieName: string,
  identity: ForwardedIdentity | null,
  mode: "http" | "websocket",
): Record<string, string | string[]> {
  const drop = new Set(mode === "http" ? HTTP_HOP_BY_HOP : WS_DROP_HEADERS);
  if (mode === "http") {
    for (const token of connectionListedHeaders(request.headers.connection))
      drop.add(token);
  }
  const out: Record<string, string | string[]> = {};
  for (const [rawKey, rawValue] of Object.entries(
    request.headers as IncomingHttpHeaders,
  )) {
    if (rawValue === undefined) continue;
    const key = rawKey.toLowerCase();
    if (
      drop.has(key) ||
      key === "authorization" ||
      PORTAL_IDENTITY_HEADER_SET.has(key) ||
      key === PORTAL_PERSON_NAME_HEADER ||
      key === PORTAL_AGENT_NAME_HEADER
    )
      continue;
    if (key === "cookie") {
      const joined = Array.isArray(rawValue) ? rawValue.join("; ") : rawValue;
      const stripped = stripCookieByName(joined, authCookieName);
      if (stripped) out.cookie = stripped;
      continue;
    }
    out[key] = rawValue;
  }
  if (identity) {
    out["x-sciretriever-account"] = identity.accountId;
    out["x-sciretriever-role"] = identity.role;
    out["x-sciretriever-actor"] = encodePortalHeaderValue(identity.actor);
    if (identity.sessionId) out["x-sciretriever-session"] = identity.sessionId;
    if (identity.displayName !== undefined)
      out[PORTAL_DISPLAY_NAME_HEADER] = encodePortalHeaderValue(
        identity.displayName,
      );
    if (identity.personName !== undefined)
      out[PORTAL_PERSON_NAME_HEADER] = encodePortalHeaderValue(
        identity.personName,
      );
    if (identity.keyTier) {
      out["x-sciretriever-bearer"] = "1";
      out[PORTAL_KEY_TIER_HEADER] = identity.keyTier;
    }
  }
  return out;
}

type ForwardHttpOutcome = "ok" | "connect-failed" | "upstream-error";

function isPreConnectSocketError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === "ENOENT" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "EPIPE"
  );
}

function sendUnavailableHttp(response: ServerResponse): void {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const body = JSON.stringify({ code: "library-unavailable" });
  response.writeHead(503, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": Buffer.byteLength(body),
  });
  response.end(body);
}

function sendUnavailableSocket(socket: Duplex): void {
  if (socket.destroyed) return;
  const body = JSON.stringify({ code: "library-unavailable" });
  socket.end(
    `HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

interface TrackedConnection {
  destroy(): void;
}

/**
 * Bidirectional streaming HTTP, SSE, and WebSocket proxy from the portal to
 * per-account library Unix sockets (spec §5).
 */
export class PortalProxy {
  private readonly allConnections = new Set<TrackedConnection>();
  private readonly sessionConnections = new Map<
    string,
    Set<TrackedConnection>
  >();
  private readonly keyConnections = new Map<string, Set<TrackedConnection>>();
  private readonly accountConnections = new Map<
    string,
    Set<TrackedConnection>
  >();

  constructor(private readonly authCookieName: string) {}

  private addToBucket(
    map: Map<string, Set<TrackedConnection>>,
    key: string,
    connection: TrackedConnection,
  ): Set<TrackedConnection> {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = new Set();
      map.set(key, bucket);
    }
    bucket.add(connection);
    return bucket;
  }

  private removeFromBucket(
    map: Map<string, Set<TrackedConnection>>,
    key: string,
    bucket: Set<TrackedConnection>,
    connection: TrackedConnection,
  ): void {
    bucket.delete(connection);
    if (bucket.size === 0 && map.get(key) === bucket) map.delete(key);
  }

  private track(
    identity: PortalIdentity | null,
    connection: TrackedConnection,
  ): () => void {
    this.allConnections.add(connection);
    const sessionId = identity?.sessionId;
    const keyId = identity?.agentKeyId;
    const accountId = identity?.accountId;
    const sessionBucket = sessionId
      ? this.addToBucket(this.sessionConnections, sessionId, connection)
      : undefined;
    const keyBucket = keyId
      ? this.addToBucket(this.keyConnections, keyId, connection)
      : undefined;
    const accountBucket = accountId
      ? this.addToBucket(this.accountConnections, accountId, connection)
      : undefined;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.allConnections.delete(connection);
      if (sessionId && sessionBucket)
        this.removeFromBucket(
          this.sessionConnections,
          sessionId,
          sessionBucket,
          connection,
        );
      if (keyId && keyBucket)
        this.removeFromBucket(
          this.keyConnections,
          keyId,
          keyBucket,
          connection,
        );
      if (accountId && accountBucket)
        this.removeFromBucket(
          this.accountConnections,
          accountId,
          accountBucket,
          connection,
        );
    };
  }

  /** Immediately close all active SSE streams and WebSockets belonging to a revoked session. */
  revokeSession(sessionId: string): void {
    const bucket = this.sessionConnections.get(sessionId);
    if (!bucket) return;
    this.sessionConnections.delete(sessionId);
    for (const connection of [...bucket]) {
      this.allConnections.delete(connection);
      connection.destroy();
    }
  }

  /** Immediately close all active HTTP/SSE streams opened with a revoked agent key (spec §9.2). */
  revokeAgentKey(keyId: string): void {
    const bucket = this.keyConnections.get(keyId);
    if (!bucket) return;
    this.keyConnections.delete(keyId);
    for (const connection of [...bucket]) {
      this.allConnections.delete(connection);
      connection.destroy();
    }
  }

  /** Immediately close all active streams and sockets belonging to a disabled account (spec §9.2). */
  revokeAccount(accountId: string): void {
    const bucket = this.accountConnections.get(accountId);
    if (!bucket) return;
    this.accountConnections.delete(accountId);
    for (const connection of [...bucket]) {
      this.allConnections.delete(connection);
      connection.destroy();
    }
  }

  forwardHttp(
    request: IncomingMessage,
    response: ServerResponse,
    socketPath: string,
    identity: ForwardedIdentity | null,
    options?: { readonly deferError?: boolean },
  ): Promise<ForwardHttpOutcome> {
    return new Promise<ForwardHttpOutcome>((done) => {
      let settled = false;
      let connected = false;
      let upstreamRes: IncomingMessage | undefined;
      const headers = buildUpstreamHeaders(
        request,
        this.authCookieName,
        identity,
        "http",
      );
      const upstreamReq = httpRequest({
        socketPath,
        path: request.url ?? "/",
        method: request.method ?? "GET",
        // The library must not close the socket after answering: a request
        // written before the socket connected still ends with an empty write,
        // which then fails with EPIPE and loses the answer. This side closes
        // it once the answer is read (`agent: false` keeps no socket).
        headers: { ...headers, connection: "keep-alive" },
        agent: false,
      });

      const finish = (outcome: ForwardHttpOutcome = "ok") => {
        if (settled) return;
        settled = true;
        request.off("aborted", onClientAbort);
        request.off("error", teardown);
        response.off("close", onResponseClose);
        response.off("finish", onResponseFinish);
        untrack();
        done(outcome);
      };

      const teardown = () => {
        if (!upstreamReq.destroyed) upstreamReq.destroy();
        if (upstreamRes && !upstreamRes.destroyed) upstreamRes.destroy();
        if (!response.destroyed && !response.writableEnded) response.destroy();
        finish("ok");
      };

      const untrack = this.track(identity, { destroy: teardown });

      const onClientAbort = () => {
        if (!response.writableEnded) teardown();
      };
      const onResponseClose = () => {
        if (!response.writableEnded) teardown();
        else finish("ok");
      };
      const onResponseFinish = () => finish("ok");
      request.once("aborted", onClientAbort);
      response.once("close", onResponseClose);

      const startPiping = () => {
        if (connected || settled || response.destroyed) return;
        connected = true;
        if (request.readableEnded) upstreamReq.end();
        else request.pipe(upstreamReq);
      };
      upstreamReq.once("socket", (socket) => {
        if (socket.connecting) socket.once("connect", startPiping);
        else startPiping();
      });

      upstreamReq.once("error", (error: unknown) => {
        const method = (request.method ?? "GET").toUpperCase();
        const safeRetryRead =
          method === "GET" || method === "HEAD" || method === "OPTIONS";
        const outcome: ForwardHttpOutcome =
          isPreConnectSocketError(error) &&
          (!connected || (safeRetryRead && !upstreamRes))
            ? "connect-failed"
            : "upstream-error";
        if (
          options?.deferError &&
          !response.headersSent &&
          !response.destroyed &&
          !response.writableEnded
        ) {
          finish(outcome);
          return;
        }
        sendUnavailableHttp(response);
        finish(outcome);
      });

      upstreamReq.once("response", (res) => {
        upstreamRes = res;
        if (response.destroyed) {
          res.destroy();
          finish("ok");
          return;
        }
        const statusCode = res.statusCode ?? 502;
        response.writeHead(statusCode, res.headers);
        const contentType = String(res.headers["content-type"] ?? "");
        if (contentType.toLowerCase().includes("text/event-stream")) {
          response.flushHeaders();
        }
        res.once("error", () => {
          if (!response.destroyed) response.destroy();
          finish("ok");
        });
        res.once("aborted", () => {
          if (!response.writableEnded && !response.destroyed)
            response.destroy();
          finish("ok");
        });
        response.once("finish", onResponseFinish);
        res.pipe(response);
      });

      request.once("error", teardown);
    });
  }

  forwardWebSocket(
    request: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
    socketPath: string,
    identity: PortalIdentity,
    options?: {
      readonly onConnected?: () => void;
      readonly onConnectError?: () => void;
    },
  ): void {
    const rawUrl = request.url ?? "/";
    if (/[\r\n]/u.test(rawUrl)) {
      clientSocket.destroy();
      return;
    }
    const headers = buildUpstreamHeaders(
      request,
      this.authCookieName,
      identity,
      "websocket",
    );
    const lines = [`${request.method ?? "GET"} ${rawUrl} HTTP/1.1`];
    for (const [key, value] of Object.entries(headers)) {
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) {
        if (/[\r\n]/u.test(key) || /[\r\n]/u.test(item)) continue;
        lines.push(`${key}: ${item}`);
      }
    }
    const handshake = Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");

    let connected = false;
    let deferred = false;
    const upstreamSocket = netConnect({ path: socketPath });

    const teardown = () => {
      if (deferred) return;
      clientSocket.off("error", teardown);
      clientSocket.off("close", teardown);
      untrack();
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };

    const untrack = this.track(identity, { destroy: teardown });

    upstreamSocket.once("error", (error: unknown) => {
      clientSocket.off("error", teardown);
      clientSocket.off("close", teardown);
      untrack();
      if (
        !connected &&
        options?.onConnectError &&
        isPreConnectSocketError(error) &&
        !clientSocket.destroyed
      ) {
        deferred = true;
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
        options.onConnectError();
        return;
      }
      if (!connected) sendUnavailableSocket(clientSocket);
      else if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    });

    clientSocket.once("error", teardown);
    clientSocket.once("close", teardown);
    upstreamSocket.once("close", teardown);

    upstreamSocket.once("connect", () => {
      connected = true;
      options?.onConnected?.();
      if (clientSocket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      upstreamSocket.write(handshake);
      if (head.length > 0) upstreamSocket.write(head);
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });
  }

  close(): void {
    for (const connection of [...this.allConnections]) connection.destroy();
    this.allConnections.clear();
    this.sessionConnections.clear();
    this.keyConnections.clear();
    this.accountConnections.clear();
  }
}
