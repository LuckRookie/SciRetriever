import { randomUUID } from "node:crypto";
import {
  WRITING_SYNC,
  type WritingNote,
  type WritingNoteOperation,
  type WritingNoteRequest,
  type WritingPerson,
} from "@sciretriever/contracts";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";
import { createLogger } from "../logging/index.js";
import { replaceAt, textIn, textTooLong } from "./document.js";
import { WritingError } from "./errors.js";
import type { Manuscripts } from "./manuscripts.js";
import { message } from "./message.js";
import type { StoredNote } from "./note-store.js";
import { indexOf, placeOf, rangeOf, type Place } from "./places.js";
import type { Rooms } from "./rooms.js";
import type { WritingStore } from "./store.js";

const log = createLogger("writing.notes");

/** Notes on the words of a manuscript, each time for one account (technical 11 §3.5). */
export class Notes {
  constructor(
    private readonly store: WritingStore,
    private readonly rooms: Rooms,
    private readonly manuscripts: Manuscripts,
  ) {}

  list(accountId: string, id: string): readonly WritingNote[] {
    this.manuscripts.role(accountId, id);
    return this.store.notes.notes(id).map((note) => this.shown(note));
  }

  private person(account_id: string): WritingPerson {
    return { account_id, display_name: this.store.nameOf(account_id) };
  }

  private shown({ account_id, replies, ...note }: StoredNote): WritingNote {
    return {
      ...note,
      by: this.person(account_id),
      settled_by:
        note.settled_by === null ? null : this.person(note.settled_by),
      replies: replies.map(({ account_id: who, ...reply }) => ({
        ...reply,
        by: this.person(who),
      })),
    };
  }

  private note(id: string, noteId: string): StoredNote {
    const [note] = this.store.notes.notes(id, noteId);
    if (!note) throw new WritingError("writing-note-not-found");
    return note;
  }

  /** As it is now, to every open page and to who asked. */
  private tell(id: string, noteId: string): WritingNote {
    const note = this.shown(this.note(id, noteId));
    this.send(id, noteId, note);
    return note;
  }

  private send(id: string, noteId: string, note: WritingNote | null): void {
    this.rooms.broadcast(
      id,
      message(WRITING_SYNC.note, (encoder) =>
        encoding.writeVarString(
          encoder,
          JSON.stringify({ note_id: noteId, note }),
        ),
      ),
    );
  }

  add(accountId: string, id: string, request: WritingNoteRequest): WritingNote {
    this.manuscripts.toNote(accountId, id);
    const { file_id, quote } = request;
    const said = saidOf(request, quote);
    const file = this.rooms.files(id).find((item) => item.file_id === file_id);
    if (file?.kind !== "text") throw new WritingError("writing-not-found");
    const place = this.rooms.look(id, (doc) => {
      const text = textIn(doc, file_id)!;
      const from = given(doc, text, request.start);
      const to = given(doc, text, request.end);
      if (from > to) throw new WritingError("writing-input-invalid");
      if (text.toString().slice(from, to) !== quote)
        throw new WritingError("writing-changed-since");
      return placeOf(text, from, to);
    });
    const note_id = randomUUID();
    this.store.notes.add(id, place, {
      note_id,
      file_id,
      quote,
      account_id: accountId,
      ...said,
    });
    this.rooms.anchor(id, note_id, place);
    return this.tell(id, note_id);
  }

  change(
    accountId: string,
    id: string,
    noteId: string,
    operation: WritingNoteOperation,
  ): WritingNote {
    this.manuscripts.toNote(accountId, id);
    const note = this.note(id, noteId);
    switch (operation.operation) {
      case "reply":
        this.store.notes.reply(noteId, randomUUID(), accountId, operation.text);
        break;
      case "edit":
        toOwn(note, accountId);
        this.store.notes.edit(noteId, saidOf(operation, note.quote));
        break;
      case "settle":
        this.settle(accountId, id, note, operation.state);
        break;
    }
    return this.tell(id, noteId);
  }

  private settle(
    accountId: string,
    id: string,
    note: StoredNote,
    state: WritingNote["state"],
  ): void {
    if (state === "accepted" || note.account_id !== accountId)
      this.manuscripts.toWrite(accountId, id);
    if (
      state !== "open" &&
      (state === "resolved") !== (note.replacement === null)
    )
      throw new WritingError("writing-input-invalid");
    // Someone else was quicker, and did the same.
    if (note.state === state) return;
    if (state !== "open" && note.state !== "open")
      throw new WritingError("writing-changed-since");
    const settle = () =>
      this.store.notes.settle(note.note_id, state, accountId);
    if (state === "accepted") this.accept(accountId, id, note, settle);
    else settle();
  }

  /** The words and the note change together, or neither does. */
  private accept(
    accountId: string,
    id: string,
    note: StoredNote,
    settle: () => void,
  ): void {
    const next = note.replacement!;
    const file = this.rooms
      .files(id)
      .find((item) => item.file_id === note.file_id);
    const range = this.rooms.look(id, (doc) =>
      stands(doc, note, this.store.notes.placeOf(note)),
    );
    if (file?.kind !== "text" || !range)
      throw new WritingError("writing-changed-since");
    if (textTooLong(file, next)) throw new WritingError("writing-too-large");
    this.rooms.change(
      id,
      accountId,
      (doc) => replaceAt(doc, note.file_id, range[0], note.quote.length, next),
      [],
      settle,
    );
  }

  remove(accountId: string, id: string, noteId: string): void {
    this.manuscripts.toNote(accountId, id);
    const note = this.note(id, noteId);
    toOwn(note, accountId);
    if (note.replies.some((reply) => reply.account_id !== accountId))
      throw new WritingError("writing-changed-since");
    this.store.notes.remove(noteId);
    this.rooms.anchor(id, noteId, null);
    this.send(id, noteId, null);
  }

  /** Their words came back in other characters. What cannot be stored is found again no more. */
  moved(id: string, places: ReadonlyMap<string, Place>): void {
    try {
      this.store.notes.move(places);
      for (const noteId of places.keys()) this.tell(id, noteId);
    } catch (error) {
      log.warn("notes-not-moved", {
        manuscript_id: id,
        code: (error as { code?: string }).code ?? "unknown",
      });
    }
  }
}

/** Only its writer changes a note, and only while it is open. */
function toOwn(note: StoredNote, accountId: string): void {
  if (note.account_id !== accountId)
    throw new WritingError("writing-forbidden");
  if (note.state !== "open") throw new WritingError("writing-changed-since");
}

/** What a note says: a text, other words for the quoted ones, or both. */
function saidOf(
  said: Pick<WritingNote, "text" | "replacement">,
  quote: string,
): Pick<WritingNote, "text" | "replacement"> {
  const replacement = said.replacement?.replace(/\r\n?/gu, "\n") ?? null;
  if (replacement === quote || (replacement === null && !said.text.trim()))
    throw new WritingError("writing-input-invalid");
  return { text: said.text, replacement };
}

/** Where a position that a page sent is in this text. */
function given(doc: Y.Doc, text: Y.Text, position: string): number {
  let at: ReturnType<typeof indexOf>;
  try {
    const place = Y.createRelativePositionFromJSON(JSON.parse(position));
    // By name it is no place in a file, and asking for it would make one.
    at = place.tname === null ? indexOf(doc, text, place) : null;
  } catch (error) {
    throw new WritingError("writing-input-invalid", { cause: error });
  }
  if (at === undefined) throw new WritingError("writing-changed-since");
  if (at === null) throw new WritingError("writing-input-invalid");
  return at;
}

/** Where its words are, as long as they are the same. */
function stands(
  doc: Y.Doc,
  note: StoredNote,
  place: Place,
): readonly [number, number] | null {
  const range = rangeOf(doc, note.file_id, place);
  const text = textIn(doc, note.file_id)?.toString();
  return range && text?.slice(...range) === note.quote ? range : null;
}
