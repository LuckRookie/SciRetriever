import { useSyncExternalStore } from "react";
import * as Y from "yjs";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import {
  messageYjsSyncStep1,
  messageYjsUpdate,
  readSyncMessage,
  writeSyncStep1,
  writeUpdate,
} from "y-protocols/sync";
import {
  WRITING_CLOSE,
  WRITING_DOC,
  WRITING_SYNC,
  type WritingCompileStatus,
  type WritingNote,
  type WritingPresence,
  type WritingProblem,
} from "@sciretriever/contracts";
import { beforeLogin } from "../../data/login.js";
import { syncAddress } from "../../data/writing.js";
import { bibEntries, type BibEntry } from "./latex.js";
import { lineStart, markAt, type Mark } from "./marks.js";
import { NoteBook, noNotes, type NotesState } from "./notes.js";
import { Presence, type Other } from "./presence.js";
import { unsentChanges, type Unsent } from "./unsent.js";
import { writtenIn, writtenSince, type Written } from "./written.js";

/**
 * 已保存, 正在保存, “离线，改动保存在本机” (technical 11, 3.2), and
 * `only-here`: offline, and this browser could not keep the changes either.
 */
type SaveState = "saved" | "saving" | "offline" | "only-here";
interface SessionState {
  readonly save: SaveState;
  /** The document is here; before that there is nothing to show. */
  readonly ready: boolean;
  /**
   * Over for good: the manuscript is gone for this account, the server
   * refused a change, or another account signed in in this browser.
   */
  readonly ended: "gone" | "refused" | "account" | null;
  /** It ended with something written that the server never said it had. */
  readonly unsent: boolean;
  /** The other people's pages that have it open now. */
  readonly others: readonly Other[];
  /** Files somebody deleted while this page, offline, wrote in them. */
  readonly intoDeleted: readonly string[];
  /** The login ended, and leaving for its page would lose changes. */
  readonly signedOut: boolean;
  /** The last the server said; null until it did. */
  readonly compile: WritingCompileStatus | null;
  /** What the last compile found wrong, held to its place in the text. */
  readonly problems: readonly LocatedProblem[];
  readonly notes: NotesState;
}
export interface LocatedProblem {
  readonly problem: WritingProblem;
  /** Null when LaTeX named no file, or one the manuscript does not have. */
  readonly file: DocFile | null;
  readonly at: Mark | undefined;
}
/** A file of the manuscript as the shared document has it. */
export interface DocFile {
  readonly id: string;
  readonly path: string;
  readonly kind: "text" | "asset";
  /** An asset's content; another one under the same name shows anew. */
  readonly sha256: string | null;
}

const RETRY_MS = [500, 1000, 2000, 4000, 8000, 15_000];
/** Sent and not said to be on disk for this long: the line is dead. */
const ANSWER_MS = 20_000;

/**
 * One open manuscript: its shared document and the line to the server
 * (technical 11, 3). It outlives the page that shows it, so going to another
 * tab and back neither loads it again nor loses the undo steps; it ends when
 * its tab closes.
 */
export class WritingSession {
  readonly doc = new Y.Doc();
  readonly files = this.doc.getMap<Y.Map<unknown>>(WRITING_DOC.files);
  /** Undo steps, kept while the file is not on screen; a text put in its place has its own. */
  private readonly undo = new Map<Y.Text, Y.UndoManager>();
  /** Read once per version of each `.bib`. */
  private readonly bibs = new Map<Y.Text, BibEntry[]>();
  private readonly listeners = new Set<() => void>();
  private readonly unsent: Unsent;
  readonly presence: Presence;
  readonly notes = new NoteBook(this, (notes) => this.set({ notes }));
  private state: SessionState = {
    save: "saving",
    ready: false,
    ended: null,
    unsent: false,
    others: [],
    intoDeleted: [],
    signedOut: false,
    compile: null,
    problems: [],
    notes: noNotes,
  };
  private socket: WebSocket | null = null;
  /** On this line: changes sent, and how many of them are on disk. */
  private sent = 0;
  private stored = 0;
  /** The server's document is in, and ours was asked for and answered. */
  private received = false;
  private answered = false;
  /** Something is not known to be on the server's disk. */
  private unsaved = false;
  /** What is unsaved is not in this browser's store either. */
  private lost = false;
  /** Which characters are not known to be on the server's disk. */
  private written: Written = new Map();
  /** The last write to that store, and whether it holds all that is unsaved. */
  private keeping: Promise<boolean> = Promise.resolve(true);
  private connecting = false;
  private attempts = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private waiting: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly id: string,
    private readonly account: string,
    private readonly on: {
      /** Connected (again): what was said meanwhile was missed. */
      connected(): void;
      /** The line did not open: the login may have ended. */
      failed(): void;
    },
  ) {
    this.unsent = unsentChanges(`account:${account}`, id);
    this.presence = new Presence(
      this.doc,
      account,
      (update) =>
        this.say(WRITING_SYNC.awareness, (encoder) =>
          encoding.writeVarUint8Array(encoder, update),
        ),
      (others) => this.set({ others }),
    );
    this.doc.on("update", this.changed);
    window.addEventListener("online", this.reconnect);
    window.addEventListener("focus", this.reconnect);
    window.addEventListener("offline", this.dropped);
    beforeLogin.add(this.mayLeave);
    void this.connect();
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  readonly snapshot = () => this.state;
  private set(patch: Partial<SessionState>) {
    const next = { ...this.state, ...patch };
    if (
      Object.entries(patch).every(
        ([key, value]) => this.state[key as keyof SessionState] === value,
      )
    )
      return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  compiled(compile: WritingCompileStatus) {
    const before = this.state.compile?.latest;
    // Said again on each connection: found once, the places are kept.
    const same =
      compile.latest?.compile_id === before?.compile_id &&
      compile.latest?.state === before?.state;
    this.set({ compile, ...(same ? {} : { problems: this.locate(compile) }) });
  }
  private locate({ latest }: WritingCompileStatus): LocatedProblem[] {
    if (!latest || latest.state === "queued" || latest.state === "running")
      return [...this.state.problems];
    const files = this.list();
    return latest.problems.map((problem) => {
      const file = files.find((one) => one.path === problem.file) ?? null,
        text = file && problem.line !== null ? this.text(file.id) : null;
      return {
        problem,
        file,
        at: text
          ? markAt(text, lineStart(text.toString(), problem.line ?? 1))
          : undefined,
      };
    });
  }
  text(fileId: string): Y.Text | null {
    const text = this.files.get(fileId)?.get(WRITING_DOC.text);
    return text instanceof Y.Text ? text : null;
  }
  /** The files as they are, those deleted left out. */
  list(): DocFile[] {
    return [...this.files].flatMap(([id, file]) => {
      const path = file.get(WRITING_DOC.path);
      return typeof path === "string" && !file.has(WRITING_DOC.deleted)
        ? [
            {
              id,
              path,
              kind: file.get(WRITING_DOC.kind) === "text" ? "text" : "asset",
              sha256: (file.get(WRITING_DOC.sha256) as string) ?? null,
            },
          ]
        : [];
    });
  }
  /** The papers this manuscript has already, over its `.bib` files. */
  entries(): BibEntry[] {
    return this.list().flatMap((file) => {
      const text = /\.bib$/iu.test(file.path) ? this.text(file.id) : null;
      if (!text) return [];
      let read = this.bibs.get(text);
      if (!read) {
        this.bibs.set(text, (read = bibEntries(text.toString())));
        const stale = () => {
          this.bibs.delete(text);
          text.unobserve(stale);
        };
        text.observe(stale);
      }
      return read;
    });
  }
  undoFor(text: Y.Text): Y.UndoManager {
    let manager = this.undo.get(text);
    if (!manager)
      this.undo.set(
        text,
        (manager = new Y.UndoManager(text, { captureTimeout: 500 })),
      );
    return manager;
  }
  /** Waits until all that was written is on disk, at most `ms`. */
  whenSaved(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        if (this.state.save === "saving") return;
        clearTimeout(timer);
        off();
        resolve();
      };
      const off = this.subscribe(done),
        timer = setTimeout(() => {
          off();
          resolve();
        }, ms);
      done();
    });
  }

  private readonly changed = (update: Uint8Array, origin: unknown) => {
    if (origin === this) return;
    this.unsaved = true;
    writtenSince(this.written, update);
    const keeping = (this.keeping = this.unsent.keep(update, () =>
      Y.encodeStateAsUpdate(this.doc),
    ));
    void keeping.then((kept) => {
      // A later write answers for this one too.
      if (this.keeping !== keeping) return;
      this.lost = !kept;
      this.judge();
    });
    if (this.answered) {
      this.say(WRITING_SYNC.sync, (encoder) => writeUpdate(encoder, update));
      this.sent++;
    }
    this.judge();
  };
  private say(kind: number, write: (encoder: encoding.Encoder) => void) {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, kind);
    write(encoder);
    this.socket.send(encoding.toUint8Array(encoder));
  }
  /** What the page may say now, from the count of changes on disk alone. */
  private judge() {
    const open = this.socket?.readyState === WebSocket.OPEN;
    this.guard();
    if (!open) return this.set({ save: this.lost ? "only-here" : "offline" });
    if (this.received && this.answered && this.stored >= this.sent) {
      clearTimeout(this.waiting);
      this.waiting = undefined;
      if (this.unsaved) void this.unsent.clear();
      this.unsaved = false;
      this.written.clear();
      this.guard();
      return this.set({ save: "saved", signedOut: false });
    }
    this.waiting ??= setTimeout(this.dropped, ANSWER_MS);
    this.set({ save: "saving" });
  }

  /** Closing the page now would lose something. */
  private get atRisk() {
    return this.unsaved && this.lost;
  }
  /** Each session its own: another one being safe does not take it away. */
  private readonly askToStay = (event: Event) => event.preventDefault();
  private guard() {
    if (this.atRisk) window.addEventListener("beforeunload", this.askToStay);
    else window.removeEventListener("beforeunload", this.askToStay);
  }
  /** Before the login page: whether everything is on a disk somewhere. */
  private readonly mayLeave = async () => {
    await this.keeping;
    this.set({ signedOut: this.atRisk });
    return !this.atRisk;
  };
  /** Once nothing is in this page alone, or it can no longer be sent. */
  async whenSafe(): Promise<void> {
    await this.keeping;
    if (!this.atRisk || this.state.ended) return;
    await new Promise<void>((resolve) => {
      const off = this.subscribe(() => {
        if (this.atRisk && !this.state.ended) return;
        off();
        resolve();
      });
    });
  }

  private async connect() {
    clearTimeout(this.retry);
    if (this.socket || this.connecting || this.state.ended) return;
    this.connecting = true;
    // Each time: another tab may have closed since, with changes left here.
    const left = await this.unsent.load();
    this.connecting = false;
    if (this.state.ended) return;
    if (!this.unsaved) this.lost = !left;
    if (left?.length) {
      this.unsaved = true;
      for (const update of left) {
        writtenSince(this.written, update);
        Y.applyUpdate(this.doc, update, this);
      }
    }
    const socket = new WebSocket(syncAddress(this.id, this.account));
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    this.sent = this.stored = 0;
    this.received = this.answered = false;
    let opened = false;
    socket.onopen = () => {
      opened = true;
      this.say(WRITING_SYNC.sync, (encoder) =>
        writeSyncStep1(encoder, this.doc),
      );
      this.presence.say();
      this.judge();
      this.on.connected();
    };
    socket.onmessage = (event: MessageEvent<ArrayBuffer>) =>
      this.receive(new Uint8Array(event.data));
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      if (event.code === WRITING_CLOSE.gone) return this.end("gone");
      if (event.code === WRITING_CLOSE.invalid) return this.end("refused");
      if (event.code === WRITING_CLOSE.account) return this.end("account");
      if (event.code === WRITING_CLOSE.role) {
        // At once: what may be done here is read again as the line opens.
        this.socket = null;
        return this.reconnect();
      }
      if (!opened) this.on.failed();
      this.dropped();
    };
  }
  private receive(data: Uint8Array) {
    // It answers: waiting for the rest starts again.
    clearTimeout(this.waiting);
    this.waiting = undefined;
    const decoder = decoding.createDecoder(data),
      kind = decoding.readVarUint(decoder);
    if (kind === WRITING_SYNC.saved) {
      this.stored = decoding.readVarUint(decoder);
      // Only now is it a line that works: one may open and break at once.
      this.attempts = 0;
      this.judge();
    } else if (kind === WRITING_SYNC.compile) {
      this.compiled(
        JSON.parse(decoding.readVarString(decoder)) as WritingCompileStatus,
      );
      this.judge();
    } else if (kind === WRITING_SYNC.present) {
      this.presence.here(
        JSON.parse(decoding.readVarString(decoder)) as WritingPresence[],
      );
    } else if (kind === WRITING_SYNC.note) {
      const { note_id, note } = JSON.parse(decoding.readVarString(decoder)) as {
        note_id: string;
        note: WritingNote | null;
      };
      this.notes.heard(note_id, note);
    } else if (kind === WRITING_SYNC.awareness) {
      this.presence.heard(decoding.readVarUint8Array(decoder));
    } else if (kind === WRITING_SYNC.sync) {
      const reply = encoding.createEncoder();
      encoding.writeVarUint(reply, WRITING_SYNC.sync);
      const type = readSyncMessage(decoder, reply, this.doc, this);
      if (type === messageYjsSyncStep1) {
        // Asked for ours: all of it goes now, each change after it by itself.
        this.socket?.send(encoding.toUint8Array(reply));
        this.answered = true;
        this.sent++;
      } else if (type !== messageYjsUpdate) {
        this.received = true;
        // From here on this page is told of each: none is missed between.
        void this.notes.read();
        const into = writtenIn(this.files, this.written);
        if (into.length)
          this.set({
            intoDeleted: [...new Set([...this.state.intoDeleted, ...into])],
          });
      }
      if (this.received && !this.state.ready) {
        const { compile } = this.state;
        // Said before the text was here: only now can its places be found.
        this.set({
          ready: true,
          ...(compile ? { problems: this.locate(compile) } : {}),
        });
      }
      this.judge();
    }
  }
  /** The line is gone, or as good as: what is written now stays here. */
  private readonly dropped = () => {
    clearTimeout(this.waiting);
    this.waiting = undefined;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.presence.here([]);
    if (this.state.ended) return;
    this.judge();
    clearTimeout(this.retry);
    this.retry = setTimeout(
      () => void this.connect(),
      RETRY_MS[Math.min(this.attempts++, RETRY_MS.length - 1)],
    );
  };
  private readonly reconnect = () => {
    this.attempts = 0;
    void this.connect();
  };
  /** Nothing more is sent; what was not saved stays in this browser. */
  private end(ended: NonNullable<SessionState["ended"]>) {
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    clearTimeout(this.retry);
    clearTimeout(this.waiting);
    this.presence.here([]);
    this.set({ ended, unsent: this.unsaved });
  }
  /** The person knows that these files were deleted. */
  toldOfDeleted() {
    this.set({ intoDeleted: [] });
  }
  /** Drops what the server refused, so opening again starts from its text. */
  forget(): Promise<unknown> {
    this.unsaved = false;
    return this.unsent.clear();
  }
  close() {
    this.doc.off("update", this.changed);
    window.removeEventListener("online", this.reconnect);
    window.removeEventListener("focus", this.reconnect);
    window.removeEventListener("beforeunload", this.askToStay);
    beforeLogin.delete(this.mayLeave);
    window.removeEventListener("offline", this.dropped);
    this.listeners.clear();
    this.end("gone");
    this.presence.close();
    this.doc.destroy();
  }
}

export function useSession<T>(
  session: WritingSession,
  select: (state: SessionState) => T,
): T {
  return useSyncExternalStore(session.subscribe, () =>
    select(session.snapshot()),
  );
}
