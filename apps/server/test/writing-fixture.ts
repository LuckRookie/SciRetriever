import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WRITING_DOC,
  WRITING_SYNC,
  type WritingCompileStatus,
  type WritingHistory,
  type WritingManuscript,
  type WritingNote,
  type WritingPresence,
  type WritingRole,
  type WritingVersionChanges,
} from "@sciretriever/contracts";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
} from "y-protocols/awareness";
import { readSyncMessage, writeSyncStep1, writeUpdate } from "y-protocols/sync";
import { expect } from "vitest";
import { WebSocket } from "ws";
import * as Y from "yjs";
import { encodePortalHeaderValue } from "../src/workbench/access.js";
import type { WritingCompiler } from "../src/writing/compile/index.js";
import { startWritingServer } from "../src/writing/server.js";

const noCompiler: WritingCompiler = {
  probe: () =>
    Promise.resolve({
      available: false,
      missing: ["latexmk", "bwrap"],
      engines: [],
    }),
  compile: () => Promise.reject(new Error("no compiler")),
  toPdf: () => Promise.resolve([]),
  toSource: () => Promise.resolve(null),
  releaseOld: () => Promise.resolve(),
};

/** The writing server in this process, asked over its socket as the portal asks. */
export async function startWriting(
  options: {
    readonly compiler?: WritingCompiler;
    readonly quietMs?: number;
    readonly versionMs?: number;
    readonly home?: string;
  } = {},
) {
  const home =
    options.home ?? (await mkdtemp(join(tmpdir(), "sciretriever-writing-")));
  const socketPath = join(home, "w.sock");
  const server = await startWritingServer({
    home,
    socketPath,
    compiler: options.compiler ?? noCompiler,
    ...(options.quietMs === undefined ? {} : { quietMs: options.quietMs }),
    ...(options.versionMs === undefined
      ? {}
      : { versionMs: options.versionMs }),
  });
  return {
    home,
    root: join(home, ".sciretriever", "writing"),
    socketPath,
    account: (name: string, id?: string) =>
      new WritingAccount(socketPath, name, id),
    stop: () => server.close(),
    async close() {
      await server.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

export class WritingAccount {
  readonly headers: Record<string, string>;

  constructor(
    readonly socketPath: string,
    readonly name: string,
    readonly id: string = randomUUID(),
  ) {
    this.headers = {
      "x-sciretriever-account": this.id,
      "x-sciretriever-display-name": encodePortalHeaderValue(name),
    };
  }

  call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    /** The last of the body is sent only then. */
    until?: Promise<unknown>,
  ): Promise<{
    readonly status: number;
    readonly headers: NodeJS.Dict<string | string[]>;
    readonly bytes: Buffer;
    readonly json: unknown;
  }> {
    return new Promise((done, fail) => {
      const request = httpRequest(
        {
          socketPath: this.socketPath,
          method,
          path: `/api/writing/${path}`,
          headers: { ...this.headers, ...headers },
          agent: false,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("error", fail);
          response.on("end", () => {
            const bytes = Buffer.concat(chunks);
            done({
              status: response.statusCode!,
              headers: response.headers,
              bytes,
              get json(): unknown {
                return JSON.parse(bytes.toString("utf8"));
              },
            });
          });
        },
      );
      request.on("error", fail);
      const bytes =
        body === undefined || Buffer.isBuffer(body)
          ? body
          : JSON.stringify(body);
      if (until) {
        request.write(bytes!.slice(0, 1));
        void until.then(() => request.end(bytes!.slice(1)));
      } else request.end(bytes);
    });
  }

  async create(title = "A paper"): Promise<WritingManuscript> {
    const answer = await this.call("POST", "manuscripts", { title });
    expect(answer.status).toBe(201);
    return answer.json as WritingManuscript;
  }

  /** As the portal sends it on, once it knows the other account. */
  share(manuscriptId: string, other: WritingAccount, role: WritingRole) {
    return this.call(
      "PUT",
      `manuscripts/${manuscriptId}/members/${other.id}`,
      { role },
      { "x-sciretriever-person-name": encodePortalHeaderValue(other.name) },
    );
  }

  async history(manuscriptId: string): Promise<WritingHistory["versions"]> {
    const answer = await this.call(
      "GET",
      `manuscripts/${manuscriptId}/history`,
    );
    expect(answer.status).toBe(200);
    return (answer.json as WritingHistory).versions;
  }

  async changes(manuscriptId: string, from: number, to: number) {
    const answer = await this.call(
      "GET",
      `manuscripts/${manuscriptId}/history/changes?from=${from}&to=${to}`,
    );
    expect(answer.status).toBe(200);
    return answer.json as WritingVersionChanges;
  }

  open(
    manuscriptId: string,
    doc = new Y.Doc(),
    account: string = this.id,
  ): WritingPage {
    return new WritingPage(
      new WebSocket(
        `ws+unix://${this.socketPath}:/api/writing/manuscripts/${manuscriptId}/sync?account=${account}`,
        { headers: this.headers },
      ),
      doc,
    );
  }
}

/** A page with a manuscript open, by the contract alone. */
export class WritingPage {
  /** Changes sent, and how many of them are said to be on disk. */
  sent = 0;
  saved = 0;
  closed: number | null = null;
  synced = false;
  readonly statuses: WritingCompileStatus[] = [];
  present: readonly WritingPresence[] = [];
  /** As they were pushed, by note id. */
  readonly notes = new Map<string, WritingNote | null>();
  readonly awareness: Awareness;
  private readonly forward = (update: Uint8Array, origin: unknown) => {
    if (origin === this || !this.synced) return;
    this.sent++;
    this.send((encoder) => writeUpdate(encoder, update));
  };

  constructor(
    readonly socket: WebSocket,
    readonly doc: Y.Doc,
  ) {
    this.awareness = new Awareness(doc);
    clearInterval(this.awareness._checkInterval as unknown as NodeJS.Timeout);
    this.awareness.on("update", (_: unknown, origin: unknown) => {
      if (origin === "local") this.sendAwareness([doc.clientID]);
    });
    socket.on("open", () =>
      this.send((encoder) => writeSyncStep1(encoder, doc)),
    );
    socket.on("close", (code) => (this.closed = code));
    socket.on("error", () => undefined);
    socket.on("message", (data: Buffer) => this.receive(data));
    doc.on("update", this.forward);
  }

  send(write: (encoder: encoding.Encoder) => void): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, WRITING_SYNC.sync);
    write(encoder);
    this.socket.send(encoding.toUint8Array(encoder));
  }

  sendAwareness(clients: number[]): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, WRITING_SYNC.awareness);
    encoding.writeVarUint8Array(
      encoder,
      encodeAwarenessUpdate(this.awareness, clients),
    );
    this.socket.send(encoding.toUint8Array(encoder));
  }

  /** The cursors of the others, by client id. */
  cursors(): Record<string, unknown> {
    return Object.fromEntries(
      [...this.awareness.getStates()].filter(
        ([id, state]) => id !== this.doc.clientID && "cursor" in state,
      ),
    );
  }

  private receive(data: Buffer): void {
    const decoder = decoding.createDecoder(data);
    const kind = decoding.readVarUint(decoder);
    if (kind === WRITING_SYNC.saved) this.saved = decoding.readVarUint(decoder);
    else if (kind === WRITING_SYNC.compile)
      this.statuses.push(
        JSON.parse(decoding.readVarString(decoder)) as WritingCompileStatus,
      );
    else if (kind === WRITING_SYNC.present)
      this.present = JSON.parse(
        decoding.readVarString(decoder),
      ) as WritingPresence[];
    else if (kind === WRITING_SYNC.note) {
      const { note_id, note } = JSON.parse(decoding.readVarString(decoder)) as {
        note_id: string;
        note: WritingNote | null;
      };
      this.notes.set(note_id, note);
    } else if (kind === WRITING_SYNC.awareness)
      applyAwarenessUpdate(
        this.awareness,
        decoding.readVarUint8Array(decoder),
        "server",
      );
    else if (kind === WRITING_SYNC.sync) {
      const answer = encoding.createEncoder();
      encoding.writeVarUint(answer, WRITING_SYNC.sync);
      const type = readSyncMessage(decoder, answer, this.doc, this);
      if (type === 0) {
        this.sent++;
        this.synced = true;
        this.socket.send(encoding.toUint8Array(answer));
      }
    }
  }

  text(path = "main.tex"): Y.Text {
    for (const file of this.doc
      .getMap<Y.Map<unknown>>(WRITING_DOC.files)
      .values())
      if (file.get(WRITING_DOC.path) === path)
        return file.get(WRITING_DOC.text) as Y.Text;
    throw new Error(`no ${path}`);
  }

  /** A note on the first `quote` in a text, as a page asks for it. */
  noteOn(quote: string, said: object = { text: "Why?" }, path = "main.tex") {
    const text = this.text(path);
    const at = text.toString().indexOf(quote);
    const place = (index: number) =>
      JSON.stringify(Y.createRelativePositionFromTypeIndex(text, index));
    const [file_id] = [...this.doc.getMap("files")].find(
      ([, file]) => (file as Y.Map<unknown>).get(WRITING_DOC.text) === text,
    )!;
    return {
      file_id,
      start: place(at),
      end: place(at + quote.length),
      quote,
      text: "",
      replacement: null,
      ...said,
    };
  }

  /** What a note's words are now in this page. */
  wordsOf(note: { readonly start: string; readonly end: string }): string {
    const [start, end] = [note.start, note.end].map((position) =>
      Y.createAbsolutePositionFromRelativePosition(
        Y.createRelativePositionFromJSON(JSON.parse(position)),
        this.doc,
        false,
      ),
    );
    return String(start!.type).slice(start!.index, end!.index);
  }

  /** Everything this page wrote is on disk. */
  async allSaved(): Promise<void> {
    await expect
      .poll(() => this.synced && this.saved === this.sent, { interval: 5 })
      .toBe(true);
  }

  async ready(path = "main.tex"): Promise<this> {
    await this.allSaved();
    await expect
      .poll(() => {
        try {
          return this.text(path) instanceof Y.Text;
        } catch {
          return false;
        }
      })
      .toBe(true);
    return this;
  }

  /** The connection is gone; what is typed from here on stays in the page. */
  async goOffline(): Promise<void> {
    this.doc.off("update", this.forward);
    this.socket.close();
    await expect.poll(() => this.closed).not.toBeNull();
  }
}
