import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  isInitializeRequest,
  isJSONRPCRequest,
  type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import { parseStrictJsonObject } from "@sciretriever/contracts";
import {
  createQueryApplication,
  type Application,
  type QueryApplication,
} from "../bootstrap/application.js";
import { activityContext } from "../logging/activity.js";
import { createLogger } from "../logging/index.js";
import type { MachineRoute } from "../workbench/machine-http.js";
import type { SharedViewService } from "../workbench/shared-view.js";
import { classifyMcpToolCall } from "./access-classification.js";
import { authOfKey, keyInstructions, keyOfRequest } from "./key-tier.js";
import type { AgentHost } from "./agent-tool.js";
import type { AgentWriting } from "./manuscript/desk.js";
import { createMcpServer } from "./server.js";

import { SdkTransportAdapter } from "./transport.js";

export const MCP_HTTP_LIMITS = {
  request_bytes: 10 * 1024 * 1024,
  sessions: 64,
  idle_ms: 30 * 60 * 1000,
  /** For a client that has gone: one that is there opens its stream again within seconds. */
  gone_ms: 2 * 60 * 1000,
  /** Clients give up a stream that is silent for 5 minutes, and may then open a session anew. */
  beat_ms: 30 * 1000,
} as const;
interface Session {
  readonly id: string;
  /** Whose key opened it: no key takes the places of the others. */
  readonly holder: string;
  readonly tier: string;
  readonly host: ReturnType<typeof createMcpServer>;
  readonly transport: StreamableHTTPServerTransport;
  readonly responses: Set<ServerResponse>;
  /** The ids of unfinished requests: the SDK keeps one of each. */
  readonly calls: Set<RequestId>;
  /** Requests not over yet, a write whose client has gone among them; no stream. */
  working: number;
  touched: number;
  /** Nothing came since it was opened or since its stream closed: its client may be gone. */
  quiet: boolean;
  closing?: Promise<void>;
}
export interface McpHttpOptions {
  readonly now?: () => number;
  readonly sharedView?: SharedViewService;
  readonly writing?: AgentWriting | undefined;
  /** The version of the skill this library hands out now; null when it has none to give. */
  readonly skillVersion?: () => string | null;
  readonly limits?: {
    readonly sessions?: number;
    readonly beat_ms?: number;
    readonly idle_ms?: number;
  };
}
/** The id of a call that only reads: once its client is gone, it reads for nobody. */
function readingCall(payload: unknown) {
  const call = CallToolRequestSchema.safeParse(payload);
  if (!call.success || !isJSONRPCRequest(payload)) return undefined;
  const { name, arguments: args } = call.data.params;
  return classifyMcpToolCall(name, args) === "read" ? payload.id : undefined;
}
function failure(
  res: ServerResponse,
  status: number,
  code: string,
  rpc = -32000,
  limit?: { retry_after_s: number; message: string; detail: object },
) {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  if (limit) res.setHeader("Retry-After", String(limit.retry_after_s));
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: rpc,
        message: limit?.message ?? "MCP request rejected",
        data: { code, ...(limit?.detail ?? {}) },
      },
    }),
  );
}
async function body(req: IncomingMessage) {
  if (
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(
      String(req.headers["content-type"]),
    ) ||
    req.headers["content-encoding"] !== undefined
  )
    throw new Error("invalid");
  if (
    Number(req.headers["content-length"] ?? 0) > MCP_HTTP_LIMITS.request_bytes
  ) {
    req.resume();
    throw Object.assign(new Error("large"), { code: "mcp-request-too-large" });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += Buffer.byteLength(chunk);
    if (size > MCP_HTTP_LIMITS.request_bytes) {
      req.resume();
      throw Object.assign(new Error("large"), {
        code: "mcp-request-too-large",
      });
    }
    chunks.push(Buffer.from(chunk));
  }
  return parseStrictJsonObject(Buffer.concat(chunks));
}
/** The SDK receives protocol headers only, after authentication has completed. */
function protocolHeaders(req: IncomingMessage) {
  const allowed = new Set([
    "host",
    "accept",
    "content-type",
    "content-length",
    "mcp-session-id",
    "mcp-protocol-version",
    "last-event-id",
  ]);
  req.rawHeaders = req.rawHeaders.flatMap((value, index, all) =>
    index % 2 === 0 && allowed.has(value.toLowerCase())
      ? [value, all[index + 1]!]
      : [],
  );
  for (const key of Object.keys(req.headers))
    if (!allowed.has(key)) delete req.headers[key];
}
/** HTTP transport sessions contain protocol state only; all facts remain in borrowed owners. */
export class McpHttpService {
  private readonly sessions = new Map<string, Session>();
  private readonly finishing = new Set<Promise<void>>();
  private readonly now: () => number;
  private readonly limits;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly host: Pick<AgentHost, "sharedView" | "writing">;
  private readonly skillVersion: () => string | null;
  private readonly logger = createLogger("mcp-http");
  private ownQuery: Promise<QueryApplication> | undefined;
  private closed = false;
  private closing: Promise<void> | undefined;
  constructor(
    private readonly app: Application,
    private readonly query?: QueryApplication,
    options: McpHttpOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.limits = { ...MCP_HTTP_LIMITS, ...options.limits };
    this.host = {
      ...(options.sharedView ? { sharedView: options.sharedView } : {}),
      ...(options.writing ? { writing: options.writing } : {}),
    };
    this.skillVersion = options.skillVersion ?? (() => null);
  }
  private reading() {
    if (this.query) return Promise.resolve(this.query);
    this.ownQuery ??= createQueryApplication(this.app.home, {
      catalog_path:
        this.app.configuration.paths.catalog_path ??
        join(this.app.home, "catalog.sqlite"),
      artifact_root:
        this.app.configuration.paths.artifact_root ??
        join(this.app.home, "artifacts"),
      ...(this.app.jobs ? { sourceStatisticsWriter: this.app.jobs } : {}),
      logger: this.logger,
      translating: this.app.translating,
    });
    return this.ownQuery;
  }
  private retire(session: Session) {
    if (session.closing) return session.closing;
    this.sessions.delete(session.id);
    // Abort active requests before awaiting a non-cancellable committed operation.
    for (const res of session.responses) res.destroy();
    session.closing = session.host.close();
    this.finishing.add(session.closing);
    void session.closing.then(
      () => this.finishing.delete(session.closing!),
      () => {
        this.finishing.delete(session.closing!);
        this.logger.warn("MCP session cleanup failed");
      },
    );
    return session.closing;
  }
  private sweep() {
    for (const session of this.sessions.values())
      if (
        !session.responses.size &&
        this.now() - session.touched >=
          Math.min(
            this.limits.idle_ms,
            session.quiet ? this.limits.gone_ms : Infinity,
          )
      )
        this.retire(session);
  }
  /**
   * Closes a session at rest for a new one of `holder`; false when all are at
   * work. An open stream is no work: many clients never close theirs, and a
   * client whose session is gone opens another. It is taken from whoever holds
   * the most, so that one client opening many costs the others none.
   */
  private makeRoom(holder: string): boolean {
    const held = new Map([[holder, 1]]);
    for (const { holder } of this.sessions.values())
      held.set(holder, (held.get(holder) ?? 0) + 1);
    const [first] = [...this.sessions.values()]
      .filter((session) => !session.working)
      .sort(
        (a, b) =>
          held.get(b.holder)! - held.get(a.holder)! ||
          // What a session at rest still answers is its stream.
          Math.sign(a.responses.size) - Math.sign(b.responses.size) ||
          a.touched - b.touched,
      );
    if (!first) return false;
    this.logger.warn(`MCP session closed to make room: ${this.census()}`);
    void this.retire(first);
    return true;
  }
  /** What is open and how many each key holds, by its tier; no key is named. */
  private census(): string {
    const open = [...this.sessions.values()],
      tiers = new Map<string, Map<string, number>>();
    for (const { holder, tier } of open) {
      const held = tiers.get(tier) ?? new Map<string, number>();
      tiers.set(tier, held.set(holder, (held.get(holder) ?? 0) + 1));
    }
    const keys = [...tiers].map(
      ([tier, held]) =>
        `${tier} ${[...held.values()].sort((a, b) => b - a).join(", ")}`,
    );
    return `${open.length} open (${open.filter((s) => s.responses.size).length} with a stream, ${open.filter((s) => s.working).length} working), by keys: ${keys.join("; ")}`;
  }
  routes(): MachineRoute[] {
    return (["GET", "POST", "DELETE"] as const).map((method) => ({
      method,
      path: "/mcp",
      // Any key may connect: what a call needs is checked with the call.
      keyTier: "read",
      // A session outlives its first key, so the key goes with the request.
      handleKey: (req, res, _parameters, tier) =>
        this.handle(
          Object.assign(req, {
            auth: authOfKey(tier, activityContext().actor),
          }),
          res,
        ),
    }));
  }
  /** A session for the key of this request; none when it was answered with 429. */
  private async open(
    auth: AuthInfo,
    res: ServerResponse,
  ): Promise<Session | undefined> {
    const holder = activityContext().actor,
      limit = this.limits.sessions,
      open_sessions = this.sessions.size;
    if (open_sessions >= limit && !this.makeRoom(holder)) {
      const retry_after_s = 5;
      failure(res, 429, "mcp-session-limit", -32000, {
        retry_after_s,
        message: `The library already has ${open_sessions} open MCP sessions (at most ${limit}), and every one of them is running a call. Try again in ${retry_after_s} s: the first to finish makes room.`,
        detail: { open_sessions, limit, scope: "library", retry_after_s },
      });
      return undefined;
    }
    if (!this.timer) {
      this.timer = setInterval(() => this.sweep(), 60_000);
      this.timer.unref();
    }
    const id = randomUUID();
    const host = createMcpServer({
      maintenance: true,
      sharedApplications: true,
      ...this.host,
      httpAccess: {
        actor: holder.startsWith("account:") ? holder : "mcp:web-key",
        key: keyOfRequest,
      },
      instructions: keyInstructions(auth, this.skillVersion()),
      applicationFactory: async () => this.app,
      queryFactory: () => this.reading(),
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      enableJsonResponse: true,
    });
    const session: Session = {
      id,
      holder,
      tier: auth.scopes[0]!,
      host,
      transport,
      responses: new Set(),
      calls: new Set(),
      // The request that opens it.
      working: 1,
      touched: this.now(),
      quiet: true,
    };
    this.sessions.set(id, session);
    host.server.onclose = () => {
      this.retire(session);
    };
    await host.connect(new SdkTransportAdapter(transport));
    return session;
  }
  async handle(
    req: IncomingMessage & { readonly auth: AuthInfo },
    res: ServerResponse,
  ) {
    if (this.closed) {
      failure(res, 503, "mcp-unavailable");
      return;
    }
    this.sweep();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    let payload: Record<string, unknown> | undefined;
    if (req.method === "POST") {
      try {
        payload = await body(req);
      } catch (error) {
        const large =
          !!error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "mcp-request-too-large";
        if (large) res.setHeader("Connection", "close");
        failure(
          res,
          large ? 413 : 400,
          large ? "mcp-request-too-large" : "mcp-input-invalid",
          -32700,
        );
        return;
      }
    }
    const header = req.headers["mcp-session-id"];
    let session =
      typeof header === "string" ? this.sessions.get(header) : undefined;
    if (header !== undefined && !session) {
      failure(res, 404, "mcp-session-missing");
      return;
    }
    const opening = !session;
    if (!session) {
      if (req.method !== "POST" || !isInitializeRequest(payload)) {
        failure(res, 400, "mcp-session-required");
        return;
      }
      session = await this.open(req.auth, res);
      if (!session) return;
    } else {
      session.quiet = false;
      if (req.method !== "GET") session.working++;
    }
    const current = session;
    // Nobody but this client would ever learn of the session.
    const undelivered = () => {
      if (opening && !res.writableFinished) this.retire(current);
    };
    if (res.destroyed) {
      // It has closed already, and will not say so again.
      if (req.method !== "GET") current.working--;
      if (req.method === "DELETE") this.retire(current);
      undelivered();
      return;
    }
    if (current.closing || this.closed) {
      failure(res, 503, "mcp-unavailable");
      return;
    }
    const call = isJSONRPCRequest(payload) ? payload.id : undefined;
    if (call !== undefined) {
      if (current.calls.has(call)) {
        current.working--;
        failure(res, 409, "mcp-request-id-in-use", -32600);
        return;
      }
      current.calls.add(call);
    }
    if (req.method !== "DELETE") current.responses.add(res);
    const streaming = req.method === "GET";
    // Keeps the client from giving the stream up, and finds one that has vanished.
    const beat = streaming
      ? setInterval(() => {
          if (res.headersSent && !res.writableEnded) res.write(":\n\n");
        }, this.limits.beat_ms)
      : undefined;
    const ended = () => {
      clearInterval(beat);
      current.responses.delete(res);
      current.touched = this.now();
      if (streaming) current.quiet = true;
    };
    res.once("close", ended);
    res.once("finish", ended);
    res.once("close", undelivered);
    // The SDK hears of a client that gave up only when that client says so.
    const reading = readingCall(payload);
    const closed = new Promise((resolve) => res.once("close", resolve));
    const abandoned = closed.then(() => {
      if (!res.writableFinished && reading !== undefined) {
        current.transport.onmessage?.({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: reading },
        });
        const error = { code: -32000, message: "Request was cancelled" };
        current.transport
          .send({ jsonrpc: "2.0", id: reading, error })
          .catch(() => {});
      }
      // A write goes on without its client, and until then the server is busy.
      return current.host.settled();
    });
    protocolHeaders(req);
    try {
      // The SDK never answers a call that was cancelled or whose session ended.
      await Promise.race([
        current.transport.handleRequest(req, res, payload),
        abandoned,
      ]);
    } catch {
      failure(res, 503, "mcp-unavailable");
    } finally {
      if (req.method !== "GET") current.working--;
      if (call !== undefined) current.calls.delete(call);
      if (!current.transport.sessionId) this.retire(current);
      if (req.method === "DELETE") this.retire(current);
    }
  }
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.closed = true;
      if (this.timer) clearInterval(this.timer);
      await Promise.allSettled(
        [...this.sessions.values()].map((s) => this.retire(s)),
      );
      await Promise.allSettled([...this.finishing]);
      if (this.ownQuery) {
        const opened = await Promise.allSettled([this.ownQuery]);
        if (opened[0]?.status === "fulfilled") await opened[0].value.close();
      }
    })();
    return this.closing;
  }
}
