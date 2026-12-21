import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { PortalIdentity } from "./access.js";
import type {
  PortalLibraryResolution,
  PortalLibraryResolver,
} from "./portal-http.js";
import type { PortalProxy } from "./portal-proxy.js";

const DEFAULT_RESTART_RETRY_AFTER_SECONDS = 3;

function normalizeResolution(
  raw: string | null | PortalLibraryResolution,
): PortalLibraryResolution {
  if (raw === null) return { ok: false, code: "library-unavailable" };
  if (typeof raw === "string") return { ok: true, socketPath: raw };
  return raw;
}

function sendLibraryResolutionHttpError(
  response: ServerResponse,
  resolution: Extract<PortalLibraryResolution, { readonly ok: false }>,
): void {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const headers: Record<string, string | number> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  let payload: Record<string, unknown>;
  if (resolution.code === "library-capacity") {
    headers["Retry-After"] = "60";
    payload = {
      code: "library-capacity",
      message: "同时打开的文献库已满，请稍后再试",
    };
  } else if (resolution.code === "library-restarting") {
    headers["Retry-After"] = String(
      Math.max(
        1,
        Math.ceil(
          resolution.retry_after ?? DEFAULT_RESTART_RETRY_AFTER_SECONDS,
        ),
      ),
    );
    payload = {
      code: "library-restarting",
      message: "文献库正在重启，请稍后重试",
    };
  } else {
    payload = {
      code: "library-unavailable",
      ...(resolution.failure_code
        ? {
            failure_code: resolution.failure_code,
            ...(resolution.failure_reason
              ? { failure_reason: resolution.failure_reason }
              : {}),
          }
        : {}),
    };
  }
  const body = JSON.stringify(payload);
  headers["Content-Length"] = Buffer.byteLength(body);
  response.writeHead(503, headers);
  response.end(body);
}

function sendLibraryResolutionSocketError(
  socket: Duplex,
  resolution: Extract<PortalLibraryResolution, { readonly ok: false }>,
): void {
  if (socket.destroyed) return;
  const isCapacity = resolution.code === "library-capacity";
  const isRestarting = resolution.code === "library-restarting";
  const retryAfter = isCapacity
    ? 60
    : isRestarting
      ? Math.max(
          1,
          Math.ceil(
            resolution.retry_after ?? DEFAULT_RESTART_RETRY_AFTER_SECONDS,
          ),
        )
      : null;
  const body = JSON.stringify(
    isCapacity
      ? {
          code: "library-capacity",
          message: "同时打开的文献库已满，请稍后再试",
        }
      : isRestarting
        ? {
            code: "library-restarting",
            message: "文献库正在重启，请稍后重试",
          }
        : { code: "library-unavailable" },
  );
  socket.end(
    `HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json; charset=utf-8\r\n${retryAfter !== null ? `Retry-After: ${retryAfter}\r\n` : ""}Connection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

export async function forwardLibraryHttpWithRetry(params: {
  readonly proxy: PortalProxy;
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly accountId: string;
  readonly identity: PortalIdentity | null;
  readonly resolveLibrarySocket: PortalLibraryResolver;
  readonly isLibraryRestarting?: (accountId: string) => boolean;
  readonly redirectRoot: (code: string) => void;
}): Promise<void> {
  const {
    proxy,
    request,
    response,
    accountId,
    identity,
    resolveLibrarySocket,
    isLibraryRestarting,
  } = params;
  const controller = new AbortController();
  const abortWait = () => {
    if (!response.writableEnded) controller.abort();
  };
  request.once("aborted", abortWait);
  response.once("close", abortWait);
  const sendUnavailable = () =>
    sendLibraryResolutionHttpError(response, {
      ok: false,
      code: "library-unavailable",
    });
  try {
    const resolved = normalizeResolution(
      await resolveLibrarySocket(accountId, controller.signal),
    );
    if (controller.signal.aborted || response.destroyed) return;
    if (!resolved.ok) {
      const path = new URL(request.url ?? "/", "http://portal.invalid")
        .pathname;
      if (
        resolved.code !== "library-restarting" &&
        (request.method === "GET" || request.method === "HEAD") &&
        path === "/" &&
        identity?.sessionId
      ) {
        params.redirectRoot(resolved.code);
        return;
      }
      sendLibraryResolutionHttpError(response, resolved);
      return;
    }
    const outcome = await proxy.forwardHttp(
      request,
      response,
      resolved.socketPath,
      identity,
      { deferError: true },
    );
    if (outcome === "connect-failed" && !controller.signal.aborted) {
      const retried = normalizeResolution(
        await resolveLibrarySocket(accountId, controller.signal, {
          afterConnectError: true,
        }),
      );
      if (controller.signal.aborted || response.destroyed) return;
      if (!retried.ok) {
        sendLibraryResolutionHttpError(response, retried);
        return;
      }
      const retryOutcome = await proxy.forwardHttp(
        request,
        response,
        retried.socketPath,
        identity,
        { deferError: true },
      );
      if (retryOutcome === "connect-failed") {
        // Request never reached the library (or was a safe GET/HEAD/OPTIONS read).
        sendLibraryResolutionHttpError(
          response,
          isLibraryRestarting?.(accountId)
            ? {
                ok: false,
                code: "library-restarting",
                retry_after: DEFAULT_RESTART_RETRY_AFTER_SECONDS,
              }
            : { ok: false, code: "library-unavailable" },
        );
      } else if (retryOutcome === "upstream-error") {
        // Connected before failing: never return library-restarting to avoid replaying writes.
        sendUnavailable();
      }
    } else if (outcome === "upstream-error") {
      // Connected before failing: never return library-restarting to avoid replaying writes.
      sendUnavailable();
    }
  } finally {
    request.off("aborted", abortWait);
    response.off("close", abortWait);
  }
}

export function forwardLibraryWebSocketWithRetry(params: {
  readonly proxy: PortalProxy;
  readonly request: IncomingMessage;
  readonly socket: Duplex;
  readonly head: Buffer;
  readonly accountId: string;
  readonly identity: PortalIdentity;
  readonly resolveLibrarySocket: PortalLibraryResolver;
  readonly isOpen: () => boolean;
}): void {
  const {
    proxy,
    request,
    socket,
    head,
    accountId,
    identity,
    resolveLibrarySocket,
    isOpen,
  } = params;
  const controller = new AbortController();
  const abortUpgrade = () => controller.abort();
  const cleanup = () => {
    socket.off("close", abortUpgrade);
    socket.off("error", abortUpgrade);
  };
  socket.once("close", abortUpgrade);
  socket.once("error", abortUpgrade);
  const resolveAndConnect = (afterConnectError: boolean) => {
    void resolveLibrarySocket(
      accountId,
      controller.signal,
      afterConnectError ? { afterConnectError: true } : undefined,
    ).then(
      (raw) => {
        if (controller.signal.aborted || socket.destroyed) {
          cleanup();
          return;
        }
        const resolved = normalizeResolution(raw);
        if (!resolved.ok || !isOpen()) {
          cleanup();
          sendLibraryResolutionSocketError(
            socket,
            !resolved.ok
              ? resolved
              : { ok: false, code: "library-unavailable" },
          );
          return;
        }
        if (afterConnectError) {
          cleanup();
          proxy.forwardWebSocket(
            request,
            socket,
            head,
            resolved.socketPath,
            identity,
          );
          return;
        }
        proxy.forwardWebSocket(
          request,
          socket,
          head,
          resolved.socketPath,
          identity,
          {
            onConnected: cleanup,
            onConnectError: () => {
              if (controller.signal.aborted || socket.destroyed) {
                cleanup();
                return;
              }
              resolveAndConnect(true);
            },
          },
        );
      },
      () => {
        cleanup();
        sendLibraryResolutionSocketError(socket, {
          ok: false,
          code: "library-unavailable",
        });
      },
    );
  };
  resolveAndConnect(false);
}
