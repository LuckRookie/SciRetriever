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
import type {
  ConfigurationProbeSeams,
  TypeScriptConfigurationOwner,
} from "../configuration/owner.js";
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
} as const;
interface Session {
  readonly id: string;
  readonly host: ReturnType<typeof createMcpServer>;
  readonly transport: StreamableHTTPServerTransport;
  readonly responses: Set<ServerResponse>;
  /** The ids of unfinished requests: the SDK keeps one of each. */
  readonly calls: Set<RequestId>;
  touched: number;
  closing?: Promise<void>;
}
export interface McpHttpOptions {
  readonly now?: () => number;
  readonly configurationOwner?: TypeScriptConfigurationOwner;
  readonly probeSeams?: ConfigurationProbeSeams;
  readonly sharedView?: SharedViewService;
  readonly writing?: AgentWriting | undefined;
  /** The version of the skill this library hands out now; null when it has none to give. */
  readonly skillVersion?: () => string | null;
  readonly limits?: {
    readonly sessions?: number;
    readonly idle_ms?: number;
  };
}
/** The id of a call that only reads: once its client is gone, it reads for nobody. */
function readingCall(payload: unknown) {
  const call = CallToolRequestSchema.safeParse(payload);
  if (!call.success || !isJSONRPCRequest(payload)) return undefined;
  const { name, arguments: args } = call.data.params;
  return name === "call_readonly_tool" ||
    classifyMcpToolCall(name, args) === "read"
    ? payload.id
    : undefined;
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
  private readonly configurationOwner: TypeScriptConfigurationOwner | undefined;
  private readonly probeSeams: ConfigurationProbeSeams | undefined;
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
    this.configurationOwner = options.configurationOwner;
    this.probeSeams = options.probeSeams;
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
        this.now() - session.touched >= this.limits.idle_ms
      )
        this.retire(session);
  }
  /**
   * When a session slot frees at the earliest: an idle session is released by
   * the first request after its idle deadline (every request sweeps); one with
   * an open stream only after the stream closes and then the full idle time.
   * Closing a session with DELETE /mcp frees its slot at once.
   */
  private sessionLimit(blocking: readonly Session[]) {
    const now = this.now();
    const wait = Math.min(
      ...blocking.map((s) =>
        s.responses.size
          ? this.limits.idle_ms
          : Math.max(0, s.touched + this.limits.idle_ms - now),
      ),
    );
    const retry_after_s = Math.max(1, Math.ceil(wait / 1000));
    const limit = this.limits.sessions;
    return {
      retry_after_s,
      message: `The library already has ${blocking.length} open MCP sessions (at most ${limit}). Reuse an open session by sending its Mcp-Session-Id, and close sessions you no longer need with DELETE /mcp, which frees them at once; otherwise the earliest idle session is released in ${retry_after_s} s.`,
      detail: {
        open_sessions: blocking.length,
        limit,
        scope: "library",
        retry_after_s,
      },
    };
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
    if (!session) {
      if (req.method !== "POST" || !isInitializeRequest(payload)) {
        failure(res, 400, "mcp-session-required");
        return;
      }
      if (this.sessions.size >= this.limits.sessions) {
        failure(
          res,
          429,
          "mcp-session-limit",
          -32000,
          this.sessionLimit([...this.sessions.values()]),
        );
        return;
      }
      if (!this.timer) {
        this.timer = setInterval(() => this.sweep(), 60_000);
        this.timer.unref();
      }
      const id = randomUUID();
      const host = createMcpServer({
        home: this.app.home,
        now: this.now,
        maintenance: true,
        sharedApplications: true,
        ...(this.configurationOwner
          ? { configurationOwner: this.configurationOwner }
          : {}),
        ...(this.probeSeams ? { probeSeams: this.probeSeams } : {}),
        ...this.host,
        httpAccess: {
          actor: activityContext().actor.startsWith("account:")
            ? activityContext().actor
            : "mcp:web-key",
          key: keyOfRequest,
        },
        instructions: keyInstructions(req.auth, this.skillVersion()),
        applicationFactory: async () => this.app,
        queryFactory: () => this.reading(),
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => id,
        enableJsonResponse: true,
      });
      session = {
        id,
        host,
        transport,
        responses: new Set(),
        calls: new Set(),
        touched: this.now(),
      };
      this.sessions.set(id, session);
      const opened = session;
      host.server.onclose = () => {
        this.retire(opened);
      };
      await host.connect(new SdkTransportAdapter(transport));
    }
    const current = session;
    if (current.closing || this.closed) {
      failure(res, 503, "mcp-unavailable");
      return;
    }
    const call = isJSONRPCRequest(payload) ? payload.id : undefined;
    if (call !== undefined) {
      if (current.calls.has(call)) {
        failure(res, 409, "mcp-request-id-in-use", -32600);
        return;
      }
      current.calls.add(call);
    }
    if (req.method !== "DELETE") current.responses.add(res);
    const ended = () => {
      current.responses.delete(res);
      current.touched = this.now();
    };
    res.once("close", ended);
    res.once("finish", ended);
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
