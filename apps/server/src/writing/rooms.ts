import {
  WRITING_CLOSE,
  WRITING_LIMITS,
  WRITING_SYNC,
} from "@sciretriever/contracts";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import {
  messageYjsSyncStep1,
  messageYjsSyncStep2,
  writeSyncStep1,
  writeSyncStep2,
  writeUpdate,
} from "y-protocols/sync";
import * as Y from "yjs";
import { createLogger } from "../logging/index.js";
import {
  changedOnlyText,
  readAllFiles,
  readFiles,
  type AnyFile,
  type ManuscriptFile,
} from "./document.js";
import { countCitations } from "./latex.js";
import { message } from "./message.js";
import type { FileMirror } from "./mirror.js";
import { Anchors, returned, type Place } from "./places.js";
import { Presence, type PageCursor } from "./presence.js";
import type { DocumentChange, StoredAsset, WritingStore } from "./store.js";

const log = createLogger("writing.rooms");

/** Stored updates of one manuscript that no version has, before one is due at once. */
const KEEP_AFTER = 5000;
/** The plain files and the counts follow a change this much later. */
const SETTLE_MS = 500;
const IDLE_MS = 60_000;

/** One page with the manuscript open. */
export interface Peer {
  readonly accountId: string;
  readonly displayName: string;
  readonly canWrite: boolean;
  send(message: Uint8Array): void;
  close(code: number): void;
}

interface PeerState {
  /** Changes received, and how many of them the page has been told are on disk. */
  received: number;
  told: number;
  /**
   * A change built on one this process never had was dropped. Nothing after it
   * counts until the page has sent all that is missing.
   */
  behind: boolean;
}

export function compileMessage(status: unknown): Uint8Array {
  return message(WRITING_SYNC.compile, (encoder) =>
    encoding.writeVarString(encoder, JSON.stringify(status)),
  );
}

/**
 * One manuscript in memory. What is in `doc` but not yet in the store sits in
 * `pending`; nothing of it leaves this process before `commit` has it on disk.
 */
class Room {
  readonly peers = new Map<Peer, PeerState>();
  readonly presence = new Presence(this.peers);
  idle: ReturnType<typeof setTimeout> | undefined;
  private doc!: Y.Doc;
  /** The last change on disk, and the last that a version was asked for or has. */
  seq = 0;
  kept = 0;
  private pending: (DocumentChange & { readonly from: Peer | null })[] = [];
  private produced: Uint8Array[] = [];
  /** Where the notes on it are, and those that a change not yet on disk moved. */
  private anchors!: Anchors;
  private moved = new Map<string, Place>();
  private sound = true;
  private flushing: ReturnType<typeof setImmediate> | undefined;
  private settling: ReturnType<typeof setTimeout> | undefined;
  private settled: Promise<void> = Promise.resolve();
  private gone = false;

  constructor(
    readonly id: string,
    private readonly owner: Rooms,
  ) {
    this.load();
  }

  private load(): void {
    const { seq, kept, updates } = this.owner.store.document(this.id);
    const doc = new Y.Doc();
    doc.transact(() => {
      for (const update of updates) Y.applyUpdate(doc, update);
    });
    doc.on("update", (update: Uint8Array) => this.produced.push(update));
    doc.on("afterTransaction", (transaction: Y.Transaction) => {
      if (transaction.origin === "page")
        this.sound &&= changedOnlyText(doc, transaction);
      if (!this.sound) return;
      const { notes } = this.owner.store;
      const places = returned(doc, transaction, this.anchors, (note) =>
        notes.quote(note),
      );
      for (const [note, place] of places) this.anchor(note, place, true);
    });
    this.anchors = this.owner.store.notes.anchors(this.id);
    this.moved = new Map();
    this.sound = true;
    (this.doc as Y.Doc | undefined)?.destroy();
    this.doc = doc;
    this.seq = seq;
    this.kept = kept;
  }

  files(): readonly ManuscriptFile[] {
    return readFiles(this.doc);
  }

  allFiles(): readonly AnyFile[] {
    return readAllFiles(this.doc);
  }

  /** Where a note is now, or that it is no more. */
  anchor(noteId: string, place: Place | null, unsaved = false): void {
    this.anchors.set(noteId, place);
    if (unsaved && place) this.moved.set(noteId, place);
    else this.moved.delete(noteId);
  }

  look<T>(read: (doc: Y.Doc) => T): T {
    this.commit();
    return read(this.doc);
  }

  /** A change of this process's own; on return it is on disk, with what `also` stored. */
  change(
    accountId: string,
    write: (doc: Y.Doc) => void,
    assets?: readonly StoredAsset[],
    also?: () => void,
  ): void {
    this.commit();
    this.produced = [];
    try {
      this.doc.transact(() => write(this.doc));
    } catch (error) {
      this.load();
      throw error;
    }
    for (const update of this.produced)
      this.pending.push({ account_id: accountId, update, from: null });
    this.commit(assets, also);
  }

  join(peer: Peer): void {
    clearTimeout(this.idle);
    this.commit();
    this.peers.set(peer, { received: 0, told: 0, behind: false });
    peer.send(
      message(WRITING_SYNC.sync, (encoder) =>
        writeSyncStep1(encoder, this.doc),
      ),
    );
    this.presence.join(peer);
  }

  leave(peer: Peer): void {
    this.flush();
    this.remove(peer);
  }

  private remove(peer: Peer): void {
    this.peers.delete(peer);
    this.presence.leave(peer);
  }

  receive(peer: Peer, bytes: Uint8Array): void {
    const state = this.peers.get(peer);
    if (!state) return;
    try {
      const decoder = decoding.createDecoder(bytes);
      const kind = decoding.readVarUint(decoder);
      if (kind === WRITING_SYNC.awareness) {
        this.presence.hear(peer, decoding.readVarUint8Array(decoder));
        return;
      }
      if (kind !== WRITING_SYNC.sync) throw new Error("unknown message");
      const type = decoding.readVarUint(decoder);
      const body = decoding.readVarUint8Array(decoder);
      if (type === messageYjsSyncStep1) {
        this.commit();
        peer.send(
          message(WRITING_SYNC.sync, (encoder) =>
            writeSyncStep2(encoder, this.doc, body),
          ),
        );
        return;
      }
      state.received++;
      this.apply(peer, state, body, type === messageYjsSyncStep2);
    } catch {
      this.reject(peer);
    }
  }

  private apply(
    peer: Peer,
    state: PeerState,
    update: Uint8Array,
    whole: boolean,
  ): void {
    this.produced = [];
    this.sound = true;
    Y.applyUpdate(this.doc, update, "page");
    if (!this.sound || (this.produced.length && !peer.canWrite))
      throw new Error("change not allowed");
    for (const item of this.produced)
      this.pending.push({
        account_id: peer.accountId,
        update: item,
        from: peer,
      });
    const { store } = this.doc;
    if (store.pendingStructs || store.pendingDs) {
      if (whole) throw new Error("change incomplete");
      store.pendingStructs = null;
      store.pendingDs = null;
      state.behind = true;
      this.commit();
      peer.send(
        message(WRITING_SYNC.sync, (encoder) =>
          writeSyncStep1(encoder, this.doc),
        ),
      );
    } else if (whole) state.behind = false;
    // All that is already here goes to disk together.
    this.flushing ??= setImmediate(() => this.flush());
  }

  /** The document in memory may be spoilt; what came before this message is not. */
  private reject(peer: Peer): void {
    this.remove(peer);
    peer.close(WRITING_CLOSE.invalid);
    if (this.gone) return;
    try {
      const written = this.write();
      this.load();
      this.announce(written);
    } catch (error) {
      // Not read back either: what is in memory must not be used again.
      if (!this.gone) this.owner.drop(this, error);
      return;
    }
    this.owner.wentAway(this);
  }

  /** `commit` where nobody waits for the outcome: `write` has dealt with a failure. */
  private flush(): void {
    try {
      this.commit();
    } catch {
      return;
    }
  }

  /** Everything received is on disk, and everyone knows it. */
  commit(assets?: readonly StoredAsset[], also?: () => void): void {
    clearImmediate(this.flushing);
    this.flushing = undefined;
    const written = this.write(assets, also);
    this.announce(written);
    const { moved } = this;
    this.moved = new Map();
    if (moved.size) this.owner.onNotesMoved(this.id, moved);
    if (this.seq - this.kept > KEEP_AFTER) {
      this.kept = this.seq;
      this.owner.onKeep(this.id);
    }
  }

  private write(assets?: readonly StoredAsset[], also?: () => void) {
    const written = this.pending;
    if (!written.length) return written;
    // By account, so that it stays known who wrote what.
    const changes: DocumentChange[] = [];
    for (let i = 0, next; i < written.length; i = next) {
      const { account_id } = written[i]!;
      next = i + 1;
      while (written[next]?.account_id === account_id) next++;
      const updates = written.slice(i, next).map((item) => item.update);
      changes.push({
        account_id,
        update: updates.length > 1 ? Y.mergeUpdates(updates) : updates[0]!,
      });
    }
    try {
      this.seq = this.owner.store.append(
        this.id,
        this.seq,
        changes,
        assets,
        also,
      );
    } catch (error) {
      // The pages still hold what is lost here, and send it again.
      this.owner.drop(this, error);
      throw error;
    }
    this.pending = [];
    return written;
  }

  private announce(written: readonly (typeof this.pending)[number][] = []) {
    for (const item of written) {
      const update = message(WRITING_SYNC.sync, (encoder) =>
        writeUpdate(encoder, item.update),
      );
      for (const peer of this.peers.keys())
        if (peer !== item.from) peer.send(update);
    }
    let vector: Uint8Array | undefined;
    for (const [peer, state] of this.peers) {
      if (state.behind || state.told === state.received) continue;
      state.told = state.received;
      vector ??= Y.encodeStateVector(this.doc);
      const known = vector;
      peer.send(
        message(WRITING_SYNC.saved, (encoder) => {
          encoding.writeVarUint(encoder, state.told);
          encoding.writeVarUint8Array(encoder, known);
        }),
      );
    }
    if (written.length) {
      this.settling ??= setTimeout(() => void this.settle(), SETTLE_MS);
      this.owner.changed(this.id);
    }
  }

  /** The plain files and the counts in the list take in every change so far. */
  settle(): Promise<void> {
    clearTimeout(this.settling);
    this.settling = undefined;
    this.settled = this.settled.then(async () => {
      this.flush();
      if (this.gone) return;
      const { seq } = this;
      const files = this.files();
      try {
        await this.owner.mirror.write(this.id, files);
        this.owner.store.settled(this.id, seq, countCitations(files));
      } catch (error) {
        log.warn("plain-files-failed", {
          manuscript_id: this.id,
          code: (error as NodeJS.ErrnoException).code ?? "unknown",
        });
      }
    });
    return this.settled;
  }

  /** Nothing of it is used after this. */
  destroy(): void {
    this.gone = true;
    clearTimeout(this.idle);
    clearTimeout(this.settling);
    clearImmediate(this.flushing);
    this.pending = [];
    this.doc.destroy();
  }
}

/** The manuscripts in use; one that nobody uses leaves memory. */
export class Rooms {
  private readonly rooms = new Map<string, Room>();
  private closed = false;
  /** Told of every change that is on disk. */
  onChange: (manuscriptId: string) => void = () => undefined;
  /** Told when a version is due: the last page is gone, or much is written. */
  onKeep: (manuscriptId: string) => void = () => undefined;
  /** Told where notes are now whose words a change brought back. */
  onNotesMoved: (
    manuscriptId: string,
    places: ReadonlyMap<string, Place>,
  ) => void = () => undefined;

  constructor(
    readonly store: WritingStore,
    readonly mirror: FileMirror,
    private readonly idleMs = IDLE_MS,
  ) {}

  private room(id: string): Room {
    if (this.closed) throw new Error("writing is closing");
    let room = this.rooms.get(id);
    if (!room) {
      room = new Room(id, this);
      this.rooms.set(id, room);
    }
    this.left(room);
    return room;
  }

  files(id: string): readonly ManuscriptFile[] {
    return this.room(id).files();
  }

  allFiles(id: string): readonly AnyFile[] {
    return this.room(id).allFiles();
  }

  /** The number of the last change; all that was received is on disk. */
  seq(id: string): number {
    const room = this.rooms.get(id);
    room?.commit();
    return room?.seq ?? this.store.row(id)?.seq ?? 0;
  }

  /** A version has taken in all up to `seq`. */
  kept(id: string, seq: number): void {
    const room = this.rooms.get(id);
    if (room) room.kept = seq;
  }

  /** A note was made, or is no more. */
  anchor(id: string, noteId: string, place: Place | null): void {
    this.rooms.get(id)?.anchor(noteId, place);
  }

  /** Reads the document as it is on disk. */
  look<T>(id: string, read: (doc: Y.Doc) => T): T {
    return this.room(id).look(read);
  }

  change(
    id: string,
    accountId: string,
    write: (doc: Y.Doc) => void,
    assets?: readonly StoredAsset[],
    also?: () => void,
  ): void {
    this.room(id).change(accountId, write, assets, also);
  }

  settle(id: string): Promise<void> {
    return this.room(id).settle();
  }

  join(id: string, peer: Peer): void {
    this.room(id).join(peer);
  }

  receive(id: string, peer: Peer, bytes: Uint8Array): void {
    this.rooms.get(id)?.receive(peer, bytes);
  }

  leave(id: string, peer: Peer): void {
    const room = this.rooms.get(id);
    if (!room?.peers.has(peer)) return;
    room.leave(peer);
    this.wentAway(room);
  }

  isOpen(id: string): boolean {
    return (this.rooms.get(id)?.peers.size ?? 0) > 0;
  }

  /** What an account has open, and its cursors there; the last used first. */
  openBy(accountId: string): readonly {
    readonly id: string;
    readonly cursors: readonly PageCursor[];
  }[] {
    return [...this.rooms.values()]
      .filter((room) =>
        [...room.peers.keys()].some((peer) => peer.accountId === accountId),
      )
      .map(({ id, presence }) => ({ id, cursors: presence.of(accountId) }))
      .sort((a, b) => (b.cursors[0]?.moved ?? 0) - (a.cursors[0]?.moved ?? 0));
  }

  broadcast(id: string, bytes: Uint8Array): void {
    for (const peer of this.rooms.get(id)?.peers.keys() ?? []) peer.send(bytes);
  }

  /** Its pages close, or those of one account, and what they sent is kept. */
  dismiss(id: string, code: number, accountId?: string): void {
    const room = this.rooms.get(id);
    if (!room) return;
    room.commit();
    const pages = [...room.peers.keys()].filter(
      (peer) => accountId === undefined || peer.accountId === accountId,
    );
    if (!pages.length) return;
    for (const peer of pages) {
      room.leave(peer);
      peer.close(code);
    }
    this.wentAway(room);
  }

  /** A page of it is gone. */
  wentAway(room: Room): void {
    if (!room.peers.size) this.onKeep(room.id);
    this.left(room);
  }

  changed(id: string): void {
    this.onChange(id);
  }

  /** Starts the time after which an unused manuscript leaves memory. */
  left(room: Room): void {
    clearTimeout(room.idle);
    if (room.peers.size || this.closed || this.rooms.get(room.id) !== room)
      return;
    const timer = setTimeout(() => {
      void room.settle().then(() => {
        // Used again meanwhile: then a later timer has it.
        if (room.idle !== timer || room.peers.size) return;
        if (this.rooms.get(room.id) !== room) return;
        this.rooms.delete(room.id);
        room.destroy();
      });
    }, this.idleMs);
    room.idle = timer;
    timer.unref();
  }

  /** It could not be written: forget what is in memory, the pages come back with it. */
  drop(room: Room, error: unknown): void {
    log.error("manuscript-not-written", {
      manuscript_id: room.id,
      code: (error as { code?: string }).code ?? "unknown",
    });
    if (this.rooms.get(room.id) === room) this.rooms.delete(room.id);
    const peers = [...room.peers.keys()];
    room.peers.clear();
    room.destroy();
    for (const peer of peers) peer.close(1011);
  }

  async close(): Promise<void> {
    const open = [...this.rooms.values()];
    for (const room of open)
      for (const peer of [...room.peers.keys()]) {
        room.leave(peer);
        peer.close(1001);
      }
    this.closed = true;
    await Promise.all(open.map((room) => room.settle()));
    for (const room of open) room.destroy();
    this.rooms.clear();
  }
}

export const MAX_MESSAGE_BYTES = WRITING_LIMITS.text_bytes * 16;
