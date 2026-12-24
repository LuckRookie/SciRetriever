import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { WritingPeople } from "@sciretriever/contracts";
import type { PortalIdentity } from "./access.js";
import type { AccountStore } from "./account-store.js";
import type { ForwardedIdentity, PortalProxy } from "./portal-proxy.js";

export interface PortalWriting {
  /**
   * The writing process's socket, started if need be; null when it does not
   * start. After a failed connection it waits to see that the process is gone.
   */
  socket(failed?: boolean): Promise<string | null>;
}

export const isWritingPath = (path: string): boolean =>
  path.startsWith("/api/writing/");

const refusal = (status: string, code: string) => {
  const body = JSON.stringify({ code });
  return `HTTP/1.1 ${status}\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
};

function answer(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

const refuse = (response: ServerResponse, status: number, code: string) =>
  answer(response, status, { code });

interface Forward {
  readonly writing: PortalWriting;
  readonly proxy: PortalProxy;
  readonly request: IncomingMessage;
  readonly identity: PortalIdentity;
  /** Still signed in, after the wait for the process. */
  readonly allowed: () => boolean;
}

export async function forwardWritingHttp(
  params: Forward & {
    readonly response: ServerResponse;
    readonly origin: string;
    readonly accounts: Pick<AccountStore, "listAccounts" | "findAccountById">;
  },
): Promise<void> {
  const { writing, proxy, request, response, accounts } = params;
  let identity: ForwardedIdentity = params.identity;
  if (
    request.method !== "GET" &&
    request.method !== "HEAD" &&
    request.headers.origin !== params.origin
  ) {
    refuse(response, 403, "origin-not-allowed");
    return;
  }
  // The writing process reads no accounts: who there is, is answered here.
  const { pathname } = new URL(request.url ?? "/", "http://portal");
  if (request.method === "GET" && pathname === "/api/writing/people") {
    answer(response, 200, {
      people: accounts
        .listAccounts()
        .filter((account) => account.status === "active")
        .map(({ account_id, display_name }) => ({ account_id, display_name })),
    } satisfies WritingPeople);
    return;
  }
  const other =
    request.method === "PUT" &&
    /^\/api\/writing\/manuscripts\/[^/]+\/members\/([^/]+)$/u.exec(
      pathname,
    )?.[1];
  if (other) {
    const account = accounts.findAccountById(other);
    if (account?.status !== "active") {
      refuse(response, 404, "writing-person-not-found");
      return;
    }
    identity = { ...identity, personName: account.display_name };
  }
  // A process that has just died is found out by connecting to it: once more.
  for (let attempt = 0; attempt < 2; attempt++) {
    const socket = await writing.socket(attempt > 0);
    if (!socket || response.destroyed) break;
    if (!params.allowed()) {
      refuse(response, 401, "login-required");
      return;
    }
    const outcome = await proxy.forwardHttp(
      request,
      response,
      socket,
      identity,
      { deferError: true },
    );
    if (outcome === "ok") return;
    // It may have been carried out, so that it is not sent again.
    if (outcome === "upstream-error") break;
  }
  refuse(response, 503, "writing-unavailable");
}

export function forwardWritingWebSocket(
  params: Forward & {
    readonly socket: Duplex;
    readonly head: Buffer;
  },
): void {
  const { writing, proxy, request, socket, head, identity } = params;
  const unavailable = () => {
    if (!socket.destroyed)
      socket.end(refusal("503 Service Unavailable", "writing-unavailable"));
  };
  // Without a listener an error of the page's connection would end the portal.
  socket.on("error", () => socket.destroy());
  const connect = async (again: boolean): Promise<void> => {
    const path = await writing.socket(!again);
    if (!path || socket.destroyed || !params.allowed()) {
      unavailable();
      return;
    }
    proxy.forwardWebSocket(request, socket, head, path, identity, {
      onConnectError: () => {
        if (again) void connect(false);
        else unavailable();
      },
    });
  };
  void connect(true);
}
