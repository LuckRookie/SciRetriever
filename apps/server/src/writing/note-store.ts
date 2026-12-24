import type { DatabaseSync } from "node:sqlite";
import type { WritingNote, WritingNoteCite } from "@sciretriever/contracts";
import * as Y from "yjs";
import { Anchors, type Place } from "./places.js";

const parsed = (position: unknown) =>
  Y.createRelativePositionFromJSON(JSON.parse(String(position)));
const stored = (position: Y.RelativePosition) =>
  JSON.stringify(Y.relativePositionToJSON(position));

/** Who wrote something: a person, or their Agent of this name. */
export interface Writer {
  readonly account_id: string;
  readonly agent: string | null;
}

/** The papers a replacement cites, for accepting it to work out their keys again. */
export interface StoredCites {
  /** The replacement with the placeholders where the keys go. */
  readonly template: string;
  readonly papers: readonly (WritingNoteCite & {
    readonly placeholder: string;
    readonly bibtex: string;
    /** False when the manuscript has it without this note. */
    readonly added: boolean;
  })[];
}

interface Said extends Pick<WritingNote, "text" | "replacement"> {
  readonly cites: StoredCites | null;
}

/** A note with account ids where a page is given people. */
export interface StoredNote extends Said, Writer {
  readonly note_id: string;
  readonly start: string;
  readonly end: string;
  readonly file_id: string;
  readonly quote: string;
  readonly at: string;
  readonly edited_at: string | null;
  readonly state: WritingNote["state"];
  readonly settled_by: string | null;
  readonly settled_at: string | null;
  readonly replies: readonly (Writer & {
    readonly reply_id: string;
    readonly at: string;
    readonly text: string;
  })[];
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
      `SELECT reply_id, account_id, agent, at, text FROM note_replies
       WHERE note_id = ? ORDER BY rowid`,
    );
    return this.db
      .prepare(
        `SELECT note_id, file_id, starts AS start, ends AS end, quote, text, replacement,
           cites, account_id, agent, at, edited_at, state, settled_by, settled_at
         FROM notes WHERE manuscript_id = ? AND note_id = coalesce(?, note_id)
         ORDER BY rowid`,
      )
      .all(id, noteId)
      .map((row) => ({
        ...(row as unknown as Omit<StoredNote, "replies" | "cites">),
        cites:
          row.cites === null
            ? null
            : (JSON.parse(String(row.cites)) as StoredCites),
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
    note: Said & Writer & Pick<StoredNote, "note_id" | "file_id" | "quote">,
  ): void {
    this.db
      .prepare(
        `INSERT INTO notes(note_id, manuscript_id, file_id, starts, ends, quote,
           text, replacement, cites, account_id, agent, at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        note.cites && JSON.stringify(note.cites),
        note.account_id,
        note.agent,
        new Date().toISOString(),
      );
  }

  reply(noteId: string, replyId: string, who: Writer, text: string) {
    this.db
      .prepare(
        `INSERT INTO note_replies(reply_id, note_id, account_id, agent, at, text)
         VALUES(?, ?, ?, ?, ?, ?)`,
      )
      .run(
        replyId,
        noteId,
        who.account_id,
        who.agent,
        new Date().toISOString(),
        text,
      );
  }

  edit(noteId: string, { text, replacement, cites }: Said): void {
    this.db
      .prepare(
        "UPDATE notes SET text = ?, replacement = ?, cites = ?, edited_at = ? WHERE note_id = ?",
      )
      .run(
        text,
        replacement,
        cites && JSON.stringify(cites),
        new Date().toISOString(),
        noteId,
      );
  }

  /** The open ones that Agents wrote on a manuscript. */
  openByAgents(id: string): number {
    const row = this.db
      .prepare(
        `SELECT count(*) AS n FROM notes
         WHERE manuscript_id = ? AND agent IS NOT NULL AND state = 'open'`,
      )
      .get(id) as { n: number };
    return row.n;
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

  /** `cited` is what the replacement has become with the keys it was accepted with. */
  settle(
    noteId: string,
    state: WritingNote["state"],
    accountId: string,
    cited: Pick<Said, "replacement" | "cites"> | null = null,
  ): void {
    const open = state === "open";
    this.db
      .prepare(
        `UPDATE notes SET state = ?, settled_by = ?, settled_at = ?,
           replacement = coalesce(?, replacement), cites = coalesce(?, cites)
         WHERE note_id = ?`,
      )
      .run(
        state,
        open ? null : accountId,
        open ? null : new Date().toISOString(),
        cited?.replacement ?? null,
        cited?.cites ? JSON.stringify(cited.cites) : null,
        noteId,
      );
  }

  /** Their replies go with them. */
  remove(noteIds: readonly string[]): void {
    this.transaction(() => {
      const remove = this.db.prepare("DELETE FROM notes WHERE note_id = ?");
      for (const noteId of noteIds) remove.run(noteId);
    });
  }
}
