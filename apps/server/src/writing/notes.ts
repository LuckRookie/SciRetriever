import { randomUUID } from "node:crypto";
import {
  WRITING_AGENT_LIMITS,
  WRITING_SYNC,
  type WritingAgentNoteOperation,
  type WritingAgentNoteRequest,
  type WritingNote,
  type WritingNoteOperation,
  type WritingNoteRequest,
  type WritingPerson,
  type WritingWithdrawRequest,
  type WritingWithdrawn,
} from "@sciretriever/contracts";
import * as encoding from "lib0/encoding";
import type * as Y from "yjs";
import { createLogger } from "../logging/index.js";
import { replaceAt, textIn, textTooLong } from "./document.js";
import { WritingError } from "./errors.js";
import type { Manuscripts } from "./manuscripts.js";
import { message } from "./message.js";
import { citing } from "./note-cites.js";
import type { StoredNote, Writer } from "./note-store.js";
import { indexOf, placeOf, positionOf, rangeOf, type Place } from "./places.js";
import type { Rooms } from "./rooms.js";
import type { WritingStore } from "./store.js";

const log = createLogger("writing.notes");

type Range = readonly [from: number, to: number];

/** Notes on the words of a manuscript, each time for one account or its Agent (technical 11 §3.5, §3.6). */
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

  private shown(stored: StoredNote): WritingNote {
    const { account_id, replies, cites, ...note } = stored;
    return {
      ...note,
      cites: (cites?.papers ?? [])
        .filter((paper) => paper.added)
        .map(({ key, label, bib_file }) => ({ key, label, bib_file })),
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

  add(who: Writer, id: string, request: WritingNoteRequest): WritingNote {
    this.manuscripts.toNote(who.account_id, id);
    return this.put(who, id, request, (doc, text) => {
      const from = given(doc, text, request.start);
      const to = given(doc, text, request.end);
      if (from > to) throw new WritingError("writing-input-invalid");
      if (text.toString().slice(from, to) !== request.quote)
        throw new WritingError("writing-changed-since");
      return [from, to];
    });
  }

  /** An Agent knows a text as it read it, not the characters it is made of. */
  addRead(
    who: Writer,
    id: string,
    request: WritingAgentNoteRequest,
  ): WritingNote {
    this.manuscripts.toNote(who.account_id, id);
    if (this.store.notes.openByAgents(id) >= WRITING_AGENT_LIMITS.open_notes)
      throw new WritingError("writing-notes-full");
    const { quote, at } = request;
    return this.put(who, id, request, (_, text) => {
      const now = text.toString();
      const from = now.startsWith(quote, at) ? at : now.indexOf(quote);
      if (from < 0 || (from !== at && now.includes(quote, from + 1)))
        throw new WritingError("writing-changed-since");
      return [from, from + quote.length];
    });
  }

  private put(
    who: Writer,
    id: string,
    request: WritingNoteRequest | WritingAgentNoteRequest,
    find: (doc: Y.Doc, text: Y.Text) => Range,
  ): WritingNote {
    const { file_id, quote } = request;
    const said = this.said(id, request, quote);
    const file = this.rooms.files(id).find((item) => item.file_id === file_id);
    if (file?.kind !== "text") throw new WritingError("writing-not-found");
    const place = this.rooms.look(id, (doc) => {
      const text = textIn(doc, file_id)!;
      return placeOf(text, ...find(doc, text));
    });
    const note_id = randomUUID();
    this.store.notes.add(id, place, {
      note_id,
      file_id,
      quote,
      account_id: who.account_id,
      agent: who.agent,
      ...said,
    });
    this.rooms.anchor(id, note_id, place);
    return this.tell(id, note_id);
  }

  /** What a note says: a text, other words for the quoted ones, or both. */
  private said(
    id: string,
    { text, replacement, cites }: Said,
    quote: string,
  ): Pick<StoredNote, "text" | "replacement" | "cites"> {
    const words = replacement?.replace(/\r\n?/gu, "\n") ?? null;
    if (words === null && (cites?.length || !text.trim()))
      throw new WritingError("writing-input-invalid");
    const said =
      words !== null && cites?.length
        ? citing(
            words,
            cites,
            this.manuscripts.citing(
              id,
              cites.map((paper) => paper.bibtex),
            ).papers,
          )
        : { replacement: words, cites: null };
    if (said.replacement === quote)
      throw new WritingError("writing-input-invalid");
    return { text, ...said };
  }

  change(
    who: Writer,
    id: string,
    noteId: string,
    operation: WritingNoteOperation | WritingAgentNoteOperation,
  ): WritingNote {
    this.manuscripts.toNote(who.account_id, id);
    const note = this.note(id, noteId);
    switch (operation.operation) {
      case "reply":
        this.store.notes.reply(noteId, randomUUID(), who, operation.text);
        break;
      case "edit":
        if (!sameWriter(note, who)) throw new WritingError("writing-forbidden");
        if (note.state !== "open")
          throw new WritingError("writing-changed-since");
        this.store.notes.edit(noteId, this.said(id, operation, note.quote));
        break;
      case "settle":
        this.settle(who.account_id, id, note, operation.state);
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
    if (state === "accepted") this.accept(accountId, id, note);
    else this.store.notes.settle(note.note_id, state, accountId);
  }

  /** The words, the bibliography and the note change together, or none does. */
  private accept(accountId: string, id: string, note: StoredNote): void {
    const file = this.rooms
      .files(id)
      .find((item) => item.file_id === note.file_id);
    const range = this.rooms.look(id, (doc) =>
      stands(doc, note, this.store.notes.placeOf(note)),
    );
    if (file?.kind !== "text" || !range)
      throw new WritingError("writing-changed-since");
    // Since it was written its papers may have come in, or others under their keys.
    const plan =
      note.cites &&
      this.manuscripts.citing(
        id,
        note.cites.papers.map((paper) => paper.bibtex),
      );
    const cited =
      plan && citing(note.cites!.template, note.cites!.papers, plan.papers);
    const next = cited ? cited.replacement : note.replacement!;
    if (textTooLong(file, next)) throw new WritingError("writing-too-large");
    const settle = () =>
      this.store.notes.settle(note.note_id, "accepted", accountId, cited);
    // With no change to the document nothing would be stored with it.
    if (next === note.quote && !plan?.write) settle();
    else
      this.rooms.change(
        id,
        accountId,
        (doc) => {
          replaceAt(doc, note.file_id, range[0], note.quote.length, next);
          plan?.write?.(doc);
        },
        [],
        settle,
      );
  }

  /** To a person, what their Agents wrote is theirs too; to an Agent only its own is. */
  remove(who: Writer, id: string, noteId: string): void {
    this.manuscripts.toNote(who.account_id, id);
    const note = this.note(id, noteId);
    const isOwn = (writer: Writer) =>
      who.agent === null
        ? writer.account_id === who.account_id
        : sameWriter(writer, who);
    if (!isOwn(note)) throw new WritingError("writing-forbidden");
    if (note.state !== "open" || !note.replies.every(isOwn))
      throw new WritingError("writing-changed-since");
    this.drop(id, [noteId]);
  }

  /** Takes back what one Agent wrote that is open and that nobody answered. */
  withdraw(
    accountId: string,
    id: string,
    agent: WritingWithdrawRequest,
  ): WritingWithdrawn {
    this.manuscripts.toNote(accountId, id);
    if (agent.account_id !== accountId) this.manuscripts.toWrite(accountId, id);
    const wrote = (writer: Writer) => sameWriter(writer, agent);
    const gone = this.store.notes
      .notes(id)
      .filter(
        (note) =>
          wrote(note) && note.state === "open" && note.replies.every(wrote),
      )
      .map((note) => note.note_id);
    this.drop(id, gone);
    return { withdrawn: gone.length };
  }

  private drop(id: string, noteIds: readonly string[]): void {
    this.store.notes.remove(noteIds);
    for (const noteId of noteIds) {
      this.rooms.anchor(id, noteId, null);
      this.send(id, noteId, null);
    }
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

/** What is said of some words; only an Agent's comes with papers. */
type Said = Pick<WritingNote, "text" | "replacement"> &
  Pick<WritingAgentNoteRequest, "cites">;

const sameWriter = (a: Writer, b: Writer): boolean =>
  a.account_id === b.account_id && a.agent === b.agent;

/** Where a position that a page sent is in this text. */
function given(doc: Y.Doc, text: Y.Text, position: string): number {
  let at: ReturnType<typeof indexOf>;
  try {
    const place = positionOf(JSON.parse(position));
    at = place && indexOf(doc, text, place);
  } catch (error) {
    throw new WritingError("writing-input-invalid", { cause: error });
  }
  if (at === undefined) throw new WritingError("writing-changed-since");
  if (at === null) throw new WritingError("writing-input-invalid");
  return at;
}

/** Where its words are, as long as they are the same. */
function stands(doc: Y.Doc, note: StoredNote, place: Place): Range | null {
  const range = rangeOf(doc, note.file_id, place);
  const text = textIn(doc, note.file_id)?.toString();
  return range && text?.slice(...range) === note.quote ? range : null;
}
