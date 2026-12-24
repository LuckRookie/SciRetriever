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

type Accounts = Pick<
  AccountStore,
  "listAccounts" | "findAccountById" | "recordAudit"
>;

/** A manuscript of a disabled account on its way to another (technical 11 §3.3). */
interface HandOver {
  readonly from: string;
  readonly manuscript: string;
  readonly to: { readonly account_id: string; readonly display_name: string };
}

/**
 * What an administrator asks about another account's manuscripts. The writing
 * process answers whoever comes: nothing under `accounts/` goes on to it but
 * these two paths, spelt just so.
 */
function ofAnAccount(
  method: string | undefined,
  pathname: string,
  role: PortalIdentity["role"],
  accounts: Accounts,
):
  | { readonly refused: readonly [status: number, code: string] }
  | { readonly handOver: HandOver | null } {
  if (role !== "admin") return { refused: [403, "admin-only"] };
  const [, from, manuscript, to] =
    /^\/api\/writing\/accounts\/([0-9a-f-]{36})\/manuscripts(?:\/([0-9a-f-]{36})\/owner\/([0-9a-f-]{36}))?$/u.exec(
      pathname,
    ) ?? [];
  if (!from || method !== (to ? "PUT" : "GET"))
    return { refused: [404, "writing-not-found"] };
  const owner = accounts.findAccountById(from);
  if (!owner) return { refused: [404, "account-not-found"] };
  if (owner.status !== "disabled")
    return { refused: [409, "account-not-disabled"] };
  if (!manuscript || !to) return { handOver: null };
  const person = accounts.findAccountById(to);
  return person?.status === "active"
    ? { handOver: { from, manuscript, to: person } }
    : { refused: [404, "writing-person-not-found"] };
}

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
    readonly accounts: Accounts;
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
  let handOver: HandOver | null = null;
  if (/^\/api\/writing\/accounts(?:\/|$)/u.test(pathname)) {
    const asked = ofAnAccount(
      request.method,
      pathname,
      identity.role,
      accounts,
    );
    if ("refused" in asked) {
      refuse(response, ...asked.refused);
      return;
    }
    handOver = asked.handOver;
    if (handOver)
      identity = { ...identity, personName: handOver.to.display_name };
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
    if (outcome === "ok") {
      if (handOver && response.headersSent && response.statusCode === 200)
        accounts.recordAudit({
          actorAccountId: identity.accountId,
          action: "account.hand-over-manuscript",
          targetAccountId: handOver.from,
          detail: {
            manuscript_id: handOver.manuscript,
            to_account_id: handOver.to.account_id,
            to_display_name: handOver.to.display_name,
          },
        });
      return;
    }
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
