import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WRITING_DOC,
  WRITING_SYNC,
  type WritingCompileStatus,
  type WritingManuscript,
} from "@sciretriever/contracts";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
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
  });
  return {
    home,
    root: join(home, ".sciretriever", "writing"),
    socketPath,
    account: (name: string) => new WritingAccount(socketPath, name),
    stop: () => server.close(),
    async close() {
      await server.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

export class WritingAccount {
  readonly id = randomUUID();
  readonly headers: Record<string, string>;

  constructor(
    readonly socketPath: string,
    name: string,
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
      request.end(
        body === undefined || Buffer.isBuffer(body)
          ? body
          : JSON.stringify(body),
      );
    });
  }

  async create(
    template = "blank",
    title = "A paper",
  ): Promise<WritingManuscript> {
    const answer = await this.call("POST", "manuscripts", { title, template });
    expect(answer.status).toBe(201);
    return answer.json as WritingManuscript;
  }

  open(manuscriptId: string, doc = new Y.Doc()): WritingPage {
    return new WritingPage(
      new WebSocket(
        `ws+unix://${this.socketPath}:/api/writing/manuscripts/${manuscriptId}/sync`,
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
  private readonly forward = (update: Uint8Array, origin: unknown) => {
    if (origin === this || !this.synced) return;
    this.sent++;
    this.send((encoder) => writeUpdate(encoder, update));
  };

  constructor(
    readonly socket: WebSocket,
    readonly doc: Y.Doc,
  ) {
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

  private receive(data: Buffer): void {
    const decoder = decoding.createDecoder(data);
    const kind = decoding.readVarUint(decoder);
    if (kind === WRITING_SYNC.saved) this.saved = decoding.readVarUint(decoder);
    else if (kind === WRITING_SYNC.compile)
      this.statuses.push(
        JSON.parse(decoding.readVarString(decoder)) as WritingCompileStatus,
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
