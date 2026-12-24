import { chmodSync, lstatSync, rmSync } from "node:fs";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http";
import { join, resolve } from "node:path";
import { WRITING_CLOSE } from "@sciretriever/contracts";
import { WebSocketServer, type WebSocket } from "ws";
import {
  PORTAL_DISPLAY_NAME_HEADER,
  decodePortalHeaderValue,
} from "../workbench/access.js";
import { PORTAL_AGENT_NAME_HEADER } from "../workbench/portal-proxy.js";
import { Agents } from "./agents.js";
import { AssetFiles } from "./assets.js";
import { Compiling } from "./compiling.js";
import type { WritingCompiler } from "./compile/index.js";
import { WritingError } from "./errors.js";
import { handleWriting, sendError, type WritingServices } from "./http.js";
import { History } from "./history.js";
import { Manuscripts } from "./manuscripts.js";
import { FileMirror } from "./mirror.js";
import type { Writer } from "./note-store.js";
import { Notes } from "./notes.js";
import {
  MAX_MESSAGE_BYTES,
  Rooms,
  compileMessage,
  type Peer,
} from "./rooms.js";
import { WritingStore } from "./store.js";

const PING_MS = 30_000;

interface WritingServerOptions {
  readonly home: string;
  readonly socketPath: string;
  readonly compiler: WritingCompiler;
  /** Test seams. */
  readonly quietMs?: number;
  readonly idleMs?: number;
  readonly versionMs?: number;
}

/** Who asks, as the portal says; it lets no key through, and neither does this. */
function writerOf(headers: IncomingHttpHeaders, store: WritingStore): Writer {
  const account = headers["x-sciretriever-account"];
  if (typeof account !== "string" || headers["x-sciretriever-bearer"])
    throw new WritingError("writing-forbidden");
  const agent = headers[PORTAL_AGENT_NAME_HEADER];
  if (agent === "") throw new WritingError("writing-forbidden");
  const name = headers[PORTAL_DISPLAY_NAME_HEADER];
  store.remember(
    account,
    typeof name === "string" ? decodePortalHeaderValue(name) : account,
  );
  return {
    account_id: account,
    agent: typeof agent === "string" ? decodePortalHeaderValue(agent) : null,
  };
}

/** The writing process: its database, its private socket, its pages. */
export async function startWritingServer(
  options: WritingServerOptions,
): Promise<{ close(): Promise<void> }> {
  const root = join(resolve(options.home), ".sciretriever", "writing");
  // First, since it waits for a predecessor to be gone.
  const store = WritingStore.open(root);
  const assets = new AssetFiles(root);
  const rooms = new Rooms(
    store,
    new FileMirror(join(root, "files"), assets.path),
    options.idleMs,
  );
  const compiling = new Compiling(
    root,
    store,
    rooms,
    assets,
    options.compiler,
    options.quietMs,
  );
  const history = new History(store, rooms, options.versionMs);
  rooms.onChange = (id) => {
    compiling.soon(id);
    history.soon(id);
  };
  rooms.onKeep = (id) => void history.keep(id);
  const manuscripts = new Manuscripts(store, rooms, assets, compiling, history);
  const notes = new Notes(store, rooms, manuscripts);
  rooms.onNotesMoved = (id, places) => notes.moved(id, places);
  const services: WritingServices = {
    manuscripts,
    notes,
    agents: new Agents(rooms, manuscripts, notes, compiling),
    compiling,
    history,
    assets,
  };

  const requests = new Set<Promise<void>>();
  const server = createServer(
    { requestTimeout: 0, maxHeaderSize: 32 * 1024 },
    (request, response) => {
      let who: Writer;
      try {
        who = writerOf(request.headers, store);
      } catch (error) {
        request.resume();
        sendError(response, error);
        return;
      }
      const work = handleWriting(services, request, response, who)
        .catch(() => void response.destroy())
        .finally(() => requests.delete(work));
      requests.add(work);
    },
  );
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
  });
  server.on("upgrade", (request: IncomingMessage, socket, head) => {
    const id = /^\/api\/writing\/manuscripts\/([^/?]+)\/sync(?:\?|$)/u.exec(
      request.url ?? "",
    )?.[1];
    let account: string;
    socket.on("error", () => socket.destroy());
    try {
      if (!id) throw new WritingError("writing-not-found");
      const who = writerOf(request.headers, store);
      if (who.agent !== null) throw new WritingError("writing-forbidden");
      account = who.account_id;
    } catch {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    // The page keeps what it has; under another name it must not arrive here.
    const whose = new URL(request.url!, "http://writing").searchParams.get(
      "account",
    );
    sockets.handleUpgrade(request, socket, head, (page) => {
      if (whose !== null && whose !== account)
        page.close(WRITING_CLOSE.account);
      else openPage(services, store, rooms, page, account, id);
    });
  });
  const pings = setInterval(() => {
    for (const page of sockets.clients) {
      if (silent.has(page)) page.terminate();
      else {
        silent.add(page);
        page.ping();
      }
    }
  }, PING_MS);
  pings.unref();

  try {
    if (lstatSync(options.socketPath, { throwIfNoEntry: false })?.isSocket())
      rmSync(options.socketPath);
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(options.socketPath, done);
    });
    chmodSync(options.socketPath, 0o600);
  } catch (error) {
    clearInterval(pings);
    server.close();
    store.close();
    throw error;
  }

  let closing: Promise<void> | undefined;
  return {
    close: () =>
      (closing ??= (async () => {
        clearInterval(pings);
        const stopped = new Promise<void>((done) => server.close(() => done()));
        // First, since a compile that ends reads the documents once more.
        await compiling.close();
        await history.close();
        await rooms.close();
        server.closeAllConnections();
        await Promise.allSettled([...requests]);
        for (const page of sockets.clients) page.terminate();
        await stopped;
        store.close();
      })()),
  };
}

/** Pages that have not answered the last ping. */
const silent = new WeakSet<WebSocket>();

function openPage(
  { manuscripts, compiling, history }: WritingServices,
  store: WritingStore,
  rooms: Rooms,
  page: WebSocket,
  accountId: string,
  id: string,
): void {
  page.on("error", () => page.terminate());
  const first = !rooms.isOpen(id);
  let peer: Peer;
  try {
    // A browser cannot read why a handshake failed, but it can read this.
    peer = {
      accountId,
      displayName: store.nameOf(accountId),
      canWrite: manuscripts.canWrite(accountId, id),
      send: (message) => page.send(message),
      close: (code) => page.close(code),
    };
    rooms.join(id, peer);
  } catch (error) {
    page.close(error instanceof WritingError ? WRITING_CLOSE.gone : 1011);
    return;
  }
  page.on("message", (data: Buffer, binary) => {
    silent.delete(page);
    rooms.receive(id, peer, binary ? data : new Uint8Array(0));
  });
  page.on("pong", () => silent.delete(page));
  page.on("close", () => rooms.leave(id, peer));
  peer.send(compileMessage(compiling.status(id)));
  compiling.soon(id);
  // What was left without a version, by a killed process or before there were
  // any, is one of its own, apart from what is written now.
  if (first) void history.keep(id);
}
