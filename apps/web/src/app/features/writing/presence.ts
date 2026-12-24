import * as Y from "yjs";
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
} from "y-protocols/awareness";
import type { WritingPresence } from "@sciretriever/contracts";
import { markAt, type Mark } from "./marks.js";

/** Where somebody else's cursor is; `anchor` differs from `head` when text is chosen. */
export interface Cursor {
  readonly file_id: string;
  readonly anchor: Mark;
  readonly head: Mark;
}
/** Another person's page that has this manuscript open. */
export interface Other extends WritingPresence {
  readonly cursor: Cursor | null;
}

/** Cursors go out at most this often; typing moves one with every key. */
const SAY_MS = 100;

function cursorOf(state: unknown): Cursor | null {
  const cursor = (state as { cursor?: Record<string, unknown> | null } | null)
    ?.cursor;
  if (!cursor || typeof cursor.file_id !== "string") return null;
  try {
    return {
      file_id: cursor.file_id,
      anchor: Y.createRelativePositionFromJSON(cursor.anchor),
      head: Y.createRelativePositionFromJSON(cursor.head),
    };
  } catch {
    return null;
  }
}

/**
 * Who else is here and where (technical 11, 3.3). Which account a page is
 * comes from the server alone; from the pages come only their cursors.
 */
export class Presence {
  private readonly awareness: Awareness;
  private present: readonly WritingPresence[] = [];
  private waiting: ReturnType<typeof setTimeout> | undefined;
  private next: unknown = null;
  private said = "null";

  constructor(
    doc: Y.Doc,
    private readonly account: string,
    /** Sends this page's own cursor to the others. */
    private readonly send: (update: Uint8Array) => void,
    private readonly changed: (others: readonly Other[]) => void,
  ) {
    this.awareness = new Awareness(doc);
    this.awareness.setLocalState({ cursor: null });
    this.awareness.on("update", (_: unknown, origin: unknown) => {
      if (origin === "local") this.say();
    });
    this.awareness.on("change", (_: unknown, origin: unknown) => {
      if (origin !== "local") this.tell();
    });
  }
  /** Also on each new connection: the server knows this page by it. */
  say() {
    this.send(encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]));
  }
  heard(update: Uint8Array) {
    applyAwarenessUpdate(this.awareness, update, this);
  }
  /** Who the server says is here; none while there is no line to it. */
  here(present: readonly WritingPresence[]) {
    if (!present.length && !this.present.length) return;
    this.present = present;
    this.tell();
  }
  private tell() {
    const states = this.awareness.getStates();
    this.changed(
      this.present
        .filter((one) => one.account_id !== this.account)
        .map((one) => ({
          ...one,
          cursor: cursorOf(states.get(one.client_id)),
        })),
    );
  }
  /** This page's cursor; null when no text is on screen. */
  point(
    at: { file_id: string; text: Y.Text; anchor: number; head: number } | null,
  ) {
    this.next = at && {
      file_id: at.file_id,
      anchor: Y.relativePositionToJSON(markAt(at.text, at.anchor)) as unknown,
      head: Y.relativePositionToJSON(markAt(at.text, at.head)) as unknown,
    };
    if (this.waiting) return;
    this.publish();
    this.waiting = setTimeout(() => {
      this.waiting = undefined;
      this.publish();
    }, SAY_MS);
  }
  private publish() {
    const cursor = JSON.stringify(this.next);
    if (cursor === this.said) return;
    this.said = cursor;
    this.awareness.setLocalState({ cursor: this.next });
  }
  /** The document's own end ends the rest. */
  close() {
    clearTimeout(this.waiting);
  }
}
