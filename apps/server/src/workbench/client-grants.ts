import { randomBytes } from "node:crypto";
import { WorkbenchSessionError } from "./session.js";

/** One connected client of the workbench: a page, or the CLI or MCP. */
export interface ClientGrant {
  readonly csrf: string;
  readonly authSessionId: string;
  touched: number;
  /** Its event streams open now. */
  streams: number;
  /** It has opened an event stream, as every workbench page does. */
  page: boolean;
}

/** The CLI and MCP open no event stream; they ask every 30 s instead. */
const SILENT_MS = 60_000;

/** The client to give up its place: gone, and longest without a request. */
function goneClient(clients: ReadonlyMap<string, ClientGrant>) {
  let gone: [string, ClientGrant] | undefined;
  for (const entry of clients) {
    const [, { page, streams, touched }] = entry;
    if (page ? streams > 0 : Date.now() - touched <= SILENT_MS) continue;
    if (!gone || touched < gone[1].touched) gone = entry;
  }
  return gone?.[0];
}

/**
 * Registers a client. A page's notice that it leaves may not arrive, so when
 * every place is taken, one that is gone makes room; were it still there, its
 * next request is refused with `client-required` and it registers again.
 */
export function admitClient(
  session: { attach(): string },
  clients: Map<string, ClientGrant>,
  authSessionId: string,
  release: (clientId: string) => void,
): readonly [clientId: string, grant: ClientGrant] {
  let clientId: string;
  try {
    clientId = session.attach();
  } catch (error) {
    const full =
      error instanceof WorkbenchSessionError && error.code === "viewer-limit";
    const gone = full ? goneClient(clients) : undefined;
    if (gone === undefined) throw error;
    release(gone);
    clientId = session.attach();
  }
  const grant: ClientGrant = {
    csrf: randomBytes(32).toString("hex"),
    authSessionId,
    touched: Date.now(),
    streams: 0,
    page: false,
  };
  clients.set(clientId, grant);
  return [clientId, grant];
}
