import {
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";
import type { WritingPeople } from "@sciretriever/contracts";
import {
  PORTAL_DISPLAY_NAME_HEADER,
  encodePortalHeaderValue,
  type PortalIdentity,
} from "./access.js";
import { normalizeAgentKeyName, type AccountStore } from "./account-store.js";
import {
  PORTAL_AGENT_NAME_HEADER,
  type ForwardedIdentity,
  type PortalProxy,
} from "./portal-proxy.js";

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
  const { pathname } = new URL(request.url ?? "/", "http://portal");
  // Only `askWritingForAgent` asks there.
  if (/^\/api\/writing\/agent(?:\/|$)/u.test(pathname)) {
    refuse(response, 404, "writing-not-found");
    return;
  }
  if (
    request.method !== "GET" &&
    request.method !== "HEAD" &&
    request.headers.origin !== params.origin
  ) {
    refuse(response, 403, "origin-not-allowed");
    return;
  }
  // The writing process reads no accounts: who there is, is answered here.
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

/** More than a manuscript an Agent could make anything of. */
const AGENT_ANSWER_BYTES = 32 * 1024 * 1024;
const AGENT_TIMEOUT_MS = 60_000;

export interface AgentAnswer {
  readonly status: number;
  /** What the contract says of the path, or `{ code }`. */
  readonly body: unknown;
}

/** What an Agent asks of the writing process; whose Agent it is, is not for it to say. */
export interface AgentRequest {
  /** The name of its key. */
  readonly agent: string;
  readonly method: "GET" | "POST" | "DELETE";
  /** `agent/…`. */
  readonly path: string;
  readonly body?: unknown;
}

/**
 * One request to the writing process for an account's Agent (technical 11
 * §3.6). Whose it is, the caller knows for itself: it must not be taken from
 * who asks. The path is spelt `agent/…`; no other is asked for.
 */
export async function askWritingForAgent(
  params: AgentRequest & {
    readonly writing: PortalWriting;
    readonly accounts: Pick<AccountStore, "findAccountById">;
    readonly accountId: string;
  },
): Promise<AgentAnswer> {
  const { writing, accounts, accountId, agent, method, path, body } = params;
  const refused = (status: number, code: string) => ({
    status,
    body: { code },
  });
  if (!/^agent(?:\/[A-Za-z0-9-]+)+$/u.test(path))
    return refused(404, "writing-not-found");
  if (!normalizeAgentKeyName(agent)) return refused(403, "writing-forbidden");
  for (let attempt = 0; attempt < 2; attempt++) {
    const socketPath = await writing.socket(attempt > 0);
    if (!socketPath) break;
    // After the wait: it may have been disabled meanwhile.
    const account = accounts.findAccountById(accountId);
    if (account?.status !== "active") return refused(403, "writing-forbidden");
    const outcome = await askOnce(
      {
        socketPath,
        method,
        path: `/api/writing/${path}`,
        headers: {
          "x-sciretriever-account": accountId,
          [PORTAL_DISPLAY_NAME_HEADER]: encodePortalHeaderValue(
            account.display_name,
          ),
          [PORTAL_AGENT_NAME_HEADER]: encodePortalHeaderValue(agent),
        },
      },
      body,
    );
    if (outcome === "too-large") return refused(413, "writing-too-large");
    if (typeof outcome === "object") return outcome;
    // It may have been carried out, so that it is not sent again.
    if (outcome === "broken" && method !== "GET") break;
  }
  return refused(503, "writing-unavailable");
}

function askOnce(
  options: {
    readonly socketPath: string;
    readonly method: string;
    readonly path: string;
    readonly headers: Readonly<Record<string, string>>;
  },
  body: unknown,
): Promise<AgentAnswer | "not-connected" | "broken" | "too-large"> {
  return new Promise((done) => {
    let connected = false;
    const failed = () => done(connected ? "broken" : "not-connected");
    const request = httpRequest(
      {
        ...options,
        agent: false,
        signal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
      },
      (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > AGENT_ANSWER_BYTES) {
            done("too-large");
            response.destroy();
          } else chunks.push(chunk);
        });
        response.once("error", failed);
        response.once("end", () => {
          try {
            done({
              status: response.statusCode ?? 502,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            });
          } catch {
            failed();
          }
        });
      },
    );
    request.once("error", failed);
    request.once("socket", (socket) => {
      const start = () => {
        connected = true;
        request.end(body === undefined ? undefined : JSON.stringify(body));
      };
      if (socket.connecting) socket.once("connect", start);
      else start();
    });
  });
}
