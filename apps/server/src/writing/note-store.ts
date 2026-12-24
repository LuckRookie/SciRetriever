import type { DatabaseSync } from "node:sqlite";
import type { WritingNote } from "@sciretriever/contracts";
import * as Y from "yjs";
import { Anchors, type Place } from "./places.js";

const parsed = (position: unknown) =>
  Y.createRelativePositionFromJSON(JSON.parse(String(position)));
const stored = (position: Y.RelativePosition) =>
  JSON.stringify(Y.relativePositionToJSON(position));

type Said = Pick<WritingNote, "text" | "replacement">;

/** A note with account ids where a page is given people. */
export interface StoredNote extends Said {
  readonly note_id: string;
  readonly start: string;
  readonly end: string;
  readonly file_id: string;
  readonly quote: string;
  readonly account_id: string;
  readonly at: string;
  readonly edited_at: string | null;
  readonly state: WritingNote["state"];
  readonly settled_by: string | null;
  readonly settled_at: string | null;
  readonly replies: readonly {
    readonly reply_id: string;
    readonly account_id: string;
    readonly at: string;
    readonly text: string;
  }[];
}

/** The notes on the manuscripts; nothing of them is in the document. */
export class NoteStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly transaction: (run: () => void) => void,
  ) {}

  /** Oldest first; with `noteId` that one alone. */
  notes(id: string, noteId: string | null = null): readonly StoredNote[] {
    const replies = this.db.prepare(
      `SELECT reply_id, account_id, at, text FROM note_replies
       WHERE note_id = ? ORDER BY rowid`,
    );
    return this.db
      .prepare(
        `SELECT note_id, file_id, starts AS start, ends AS end, quote, text, replacement,
           account_id, at, edited_at, state, settled_by, settled_at
         FROM notes WHERE manuscript_id = ? AND note_id = coalesce(?, note_id)
         ORDER BY rowid`,
      )
      .all(id, noteId)
      .map((row) => ({
        ...(row as unknown as Omit<StoredNote, "replies">),
        replies: replies.all(row.note_id!) as unknown as StoredNote["replies"],
      }));
  }

  /** Where all of a manuscript's are. */
  anchors(id: string): Anchors {
    const anchors = new Anchors();
    for (const row of this.db
      .prepare(
        "SELECT note_id, starts, ends FROM notes WHERE manuscript_id = ?",
      )
      .all(id))
      anchors.set(String(row.note_id), {
        start: parsed(row.starts),
        end: parsed(row.ends),
      });
    return anchors;
  }

  /** The words a note was written on. */
  quote(noteId: string): string {
    const row = this.db
      .prepare("SELECT quote FROM notes WHERE note_id = ?")
      .get(noteId) as { quote: string };
    return row.quote;
  }

  placeOf(note: StoredNote): Place {
    return { start: parsed(note.start), end: parsed(note.end) };
  }

  add(
    id: string,
    place: Place,
    note: Said &
      Pick<StoredNote, "note_id" | "file_id" | "quote" | "account_id">,
  ): void {
    this.db
      .prepare(
        `INSERT INTO notes(note_id, manuscript_id, file_id, starts, ends, quote,
           text, replacement, account_id, at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        note.note_id,
        id,
        note.file_id,
        stored(place.start),
        stored(place.end),
        note.quote,
        note.text,
        note.replacement,
        note.account_id,
        new Date().toISOString(),
      );
  }

  reply(noteId: string, replyId: string, accountId: string, text: string) {
    this.db
      .prepare("INSERT INTO note_replies VALUES(?, ?, ?, ?, ?)")
      .run(replyId, noteId, accountId, new Date().toISOString(), text);
  }

  edit(noteId: string, { text, replacement }: Said): void {
    this.db
      .prepare(
        "UPDATE notes SET text = ?, replacement = ?, edited_at = ? WHERE note_id = ?",
      )
      .run(text, replacement, new Date().toISOString(), noteId);
  }

  move(places: ReadonlyMap<string, Place>): void {
    this.transaction(() => {
      const move = this.db.prepare(
        "UPDATE notes SET starts = ?, ends = ? WHERE note_id = ?",
      );
      for (const [noteId, { start, end }] of places)
        move.run(stored(start), stored(end), noteId);
    });
  }

  settle(noteId: string, state: WritingNote["state"], accountId: string): void {
    const open = state === "open";
    this.db
      .prepare(
        "UPDATE notes SET state = ?, settled_by = ?, settled_at = ? WHERE note_id = ?",
      )
      .run(
        state,
        open ? null : accountId,
        open ? null : new Date().toISOString(),
        noteId,
      );
  }

  /** Its replies go with it. */
  remove(noteId: string): void {
    this.db.prepare("DELETE FROM notes WHERE note_id = ?").run(noteId);
  }
}
