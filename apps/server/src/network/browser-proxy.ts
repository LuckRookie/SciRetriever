import { connectProxyTunnel } from "./proxy-tunnel.js";
import {
  networkEgressSelected,
  isProxyUnavailable,
  ProxyUnavailableError,
  type OutboundEgress,
} from "./egress.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createConnection, isIP, type Socket } from "node:net";
import { once } from "node:events";
import {
  NetworkBudgetCoordinator,
  type BudgetLimits,
  type BudgetPermit,
} from "./budget.js";
import { raceAbort, remainingTimeout, requestOnce } from "./http.js";
import {
  resolveDestination,
  resolveBrowserDestination,
  type DestinationPolicy,
  type Resolver,
  type ResolvedDestination,
} from "./policy.js";

export class BrowserProxyError extends Error {
  readonly code = "browser-proxy";
  constructor() {
    super("browser network operation failed");
  }
}
export interface BrowserProxyOptions {
  readonly egress?: OutboundEgress;
  readonly resolver: Resolver;
  readonly policy: DestinationPolicy;
  readonly coordinator: NetworkBudgetCoordinator;
  readonly limits: BudgetLimits;
  readonly timeoutMs?: number;
}
/** A process-local capability. Never serialize this in readiness, logs or Web DTOs. */
export interface BrowserProxyConnection {
  readonly server: string;
  readonly username: string;
  readonly password: string;
}
const HOP_HEADERS = new Set([
  "connection",
  "proxy-connection",
  "proxy-authorization",
  "proxy-authenticate",
  "host",
  "content-length",
  "transfer-encoding",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
  "expect",
]);

/** Race only already admitted addresses; no second system DNS lookup is possible. */
function connectPinned(destination: ResolvedDestination): Socket {
  return createConnection({
    host: destination.url.hostname,
    port: destination.url.port,
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: 250,
    lookup: (_hostname, _options, callback) =>
      callback(
        null,
        destination.addresses.map((address) => ({
          address,
          family: isIP(address),
        })),
      ),
  });
}

/** Target admission preserves Chromium TLS; only the configured upstream exit changes. */
export class BrowserNetworkProxy {
  private readonly username = randomBytes(16).toString("hex");
  private readonly password = randomBytes(32).toString("hex");
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  private readonly abort = new AbortController();
  private closed = false;
  private activeTunnels = 0;
  private readonly failures = new Map<string, number>();
  failureFor(url: string): "proxy-unavailable" | null {
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      return null;
    }
    const at = this.failures.get(origin);
    return at !== undefined && Date.now() - at < 30000
      ? "proxy-unavailable"
      : null;
  }
  private recordProxyFailure(url: string): void {
    const origin = new URL(url).origin;
    this.failures.delete(origin);
    for (const [key, at] of this.failures)
      if (Date.now() - at >= 30000) this.failures.delete(key);
    if (this.failures.size >= 256)
      this.failures.delete(this.failures.keys().next().value!);
    this.failures.set(origin, Date.now());
  }
  private readonly timeoutMs: number;
  constructor(private readonly options: BrowserProxyOptions) {
    this.timeoutMs = options.timeoutMs ?? 30000;
    if (
      !Number.isSafeInteger(this.timeoutMs) ||
      this.timeoutMs < 1 ||
      this.timeoutMs > 120000
    )
      throw new BrowserProxyError();
  }
  async start(): Promise<BrowserProxyConnection> {
    if (this.server || this.closed) throw new BrowserProxyError();
    const server = createServer((request, response) => {
      void this.forward(request, response);
    });
    this.server = server;
    server.on("connection", (socket) => this.track(socket));
    server.on("connect", (request, socket, head) => {
      void this.tunnel(request, socket as Socket, head);
    });
    server.on("upgrade", (_request, socket) => socket.destroy());
    server.on("clientError", (_error, socket) => socket.destroy());
    server.requestTimeout = this.timeoutMs;
    server.headersTimeout = this.timeoutMs;
    server.maxHeadersCount = 100;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new BrowserProxyError();
    return Object.freeze({
      server: `http://127.0.0.1:${address.port}`,
      username: this.username,
      password: this.password,
    });
  }
  private track(socket: Socket): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  }
  private authenticated(request: IncomingMessage): boolean {
    const actual = Buffer.from(request.headers["proxy-authorization"] ?? "");
    const expected = Buffer.from(
      `Basic ${Buffer.from(`${this.username}:${this.password}`).toString("base64")}`,
    );
    return (
      actual.length === expected.length && timingSafeEqual(actual, expected)
    );
  }
  private async forward(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.authenticated(request)) {
      response.writeHead(407, {
        "Proxy-Authenticate": 'Basic realm="SciRetriever"',
      });
      response.end();
      return;
    }
    const abort = new AbortController();
    const cancel = () => {
      abort.abort();
      request.destroy();
    };
    this.abort.signal.addEventListener("abort", cancel, { once: true });
    response.once("close", cancel);
    const started = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (
        this.closed ||
        request.headers.upgrade ||
        !request.url?.startsWith("http://")
      )
        throw new BrowserProxyError();
      const destination = await raceAbort(
        resolveBrowserDestination(
          request.url,
          this.options.resolver,
          this.options.policy,
        ),
        abort.signal,
        this.timeoutMs,
      );
      timer = setTimeout(cancel, remainingTimeout(started, this.timeoutMs));
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const part of request) {
        const chunk: Buffer = Buffer.isBuffer(part)
          ? part
          : Buffer.from(part as string);
        size += chunk.byteLength;
        if (size > 1048576 || abort.signal.aborted)
          throw new BrowserProxyError();
        chunks.push(chunk);
      }
      const headers: [string, string][] = [];
      for (const [key, value] of Object.entries(request.headers)) {
        if (HOP_HEADERS.has(key) || value === undefined) continue;
        if (Array.isArray(value))
          for (const item of value) headers.push([key, item]);
        else headers.push([key, value]);
      }
      clearTimeout(timer);
      await requestOnce(destination, destination.addresses[0]!, {
        method: request.method ?? "GET",
        ...(this.options.egress?.mode === "proxy" &&
        destination.classes.every((c) => c === "public")
          ? { egress: this.options.egress }
          : { connection: { connect: () => connectPinned(destination) } }),
        headers,
        body: Buffer.concat(chunks),
        signal: abort.signal,
        timeoutMs: remainingTimeout(started, this.timeoutMs),
        maxResponseBytes: this.options.limits.maxResponseBytes,
        responseSink: {
          idleTimeoutMs: 120_000,
          lifetimeMs: 20 * 60_000,
          headers: (result) => {
            const outgoing: Record<string, string[]> = {};
            for (const [key, value] of result.headers)
              if (!HOP_HEADERS.has(key.toLowerCase()))
                (outgoing[key] ??= []).push(value);
            response.writeHead(result.status, outgoing);
            response.flushHeaders();
          },
          write: async (chunk) => {
            if (!response.write(chunk))
              await once(response, "drain", { signal: abort.signal });
          },
        },
        budget: {
          coordinator: this.options.coordinator,
          scope: "browser",
          limits: this.options.limits,
        },
      });
      this.failures.delete(new URL(request.url).origin);
      response.end();
    } catch (error) {
      if (isProxyUnavailable(error) && request.url) {
        this.recordProxyFailure(request.url);
        if (!response.headersSent)
          response.setHeader(
            "X-SciRetriever-Network-Error",
            "proxy-unavailable",
          );
      }
      if (response.headersSent) response.destroy();
      else {
        response.writeHead(502);
        response.end();
      }
    } finally {
      clearTimeout(timer);
      response.removeListener("close", cancel);
      this.abort.signal.removeEventListener("abort", cancel);
    }
  }
  private async tunnel(
    request: IncomingMessage,
    client: Socket,
    head: Buffer,
  ): Promise<void> {
    if (!this.authenticated(request)) {
      client.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="SciRetriever"\r\nConnection: close\r\n\r\n',
      );
      return;
    }
    let upstream: Socket | undefined;
    let permit: BudgetPermit | undefined;
    let counted = false;
    let connectingProxy = false;
    const abort = new AbortController();
    const cancel = () => {
      abort.abort();
      client.destroy();
      upstream?.destroy();
    };
    this.abort.signal.addEventListener("abort", cancel, { once: true });
    client.once("close", cancel);
    const timer = setTimeout(() => {
      if (connectingProxy && request.url)
        this.recordProxyFailure(`https://${request.url}/`);
      cancel();
    }, this.timeoutMs);
    try {
      if (
        this.closed ||
        !request.url ||
        /[/?#@\s]/u.test(request.url) ||
        head.byteLength > 65536
      )
        throw new BrowserProxyError();
      // Socket capacity and HTTP request capacity are different resources. Never
      // queue a new origin behind idle keepalive tunnels. The socket ceiling is a
      // process resource bound; connection establishment still uses Network budget.
      if (this.activeTunnels >= 128) throw new BrowserProxyError();
      this.activeTunnels++;
      counted = true;
      const destination = await raceAbort(
        resolveDestination(
          `https://${request.url}/`,
          this.options.resolver,
          this.options.policy,
        ),
        abort.signal,
      );
      permit = await this.options.coordinator.acquire(
        "browser",
        destination.url.hostname,
        this.options.limits,
        { signal: abort.signal, timeoutMs: this.timeoutMs },
      );
      if (abort.signal.aborted) throw new BrowserProxyError();
      const viaProxy =
        this.options.egress?.mode === "proxy" &&
        destination.classes.every((c) => c === "public");
      networkEgressSelected(viaProxy ? "proxy" : "direct");
      if (viaProxy) {
        connectingProxy = true;
        if (!this.options.egress?.proxy) throw new ProxyUnavailableError();
        upstream = await connectProxyTunnel(
          this.options.egress.proxy,
          destination.url.hostname,
          destination.url.port,
          this.timeoutMs,
          abort.signal,
        );
      } else {
        upstream = connectPinned(destination);
        await once(upstream, "connect", { signal: abort.signal });
      }
      this.track(upstream);
      if (abort.signal.aborted) throw new BrowserProxyError();
      this.failures.delete(new URL(`https://${request.url}/`).origin);
      permit.release();
      permit = undefined;
      clearTimeout(timer);
      // TLS may multiplex many HTTP responses: per-response/upload byte limits
      // cannot be applied to encrypted connection totals. Intake bounds PDF bytes.
      client.setTimeout(120_000, cancel);
      upstream.setTimeout(120_000, cancel);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.byteLength) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
      upstream.resume();
      await once(upstream, "close");
    } catch (error) {
      if (isProxyUnavailable(error) && request.url && !this.closed) {
        this.recordProxyFailure(`https://${request.url}/`);
        if (!client.destroyed)
          client.end(
            "HTTP/1.1 502 Proxy Unavailable\r\nX-SciRetriever-Network-Error: proxy-unavailable\r\nConnection: close\r\n\r\n",
          );
      } else cancel();
    } finally {
      clearTimeout(timer);
      this.abort.signal.removeEventListener("abort", cancel);
      client.removeListener("close", cancel);
      permit?.release();
      if (counted) this.activeTunnels--;
      upstream?.destroy();
      if (!client.writableEnded) client.destroy();
    }
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    for (const socket of this.sockets) socket.destroy();
    if (this.server)
      await new Promise<void>((resolve, reject) =>
        this.server!.close((error) => (error ? reject(error) : resolve())),
      );
  }
}
