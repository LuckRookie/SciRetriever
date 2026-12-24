import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import {
  parseWritingNote,
  parseWritingNoteOperation,
  parseWritingWithdraw,
  type WritingErrorCode,
  type WritingMember,
  type WritingNote,
  type WritingPerson,
  type WritingWithdrawRequest,
} from "@sciretriever/contracts";

/** The process's rules on notes (`apps/server/src/writing/notes.ts`), over one manuscript in memory. */
export class NotesInMemory {
  notes: WritingNote[] = [];
  constructor(
    private readonly on: {
      doc: () => Y.Doc;
      text: (fileId: string) => Y.Text | null;
      /** A deleted file has its text still. */
      deleted: (fileId: string) => boolean;
      person: (account: string) => WritingPerson;
      role: (account: string) => WritingMember["role"];
      tell: (id: string, note: WritingNote | null) => void;
      refuse: (code: WritingErrorCode, status: number) => Error;
    },
  ) {}

  answer(method: string, noteId: string, body: unknown, account: string) {
    if (method === "GET") return { notes: this.notes };
    const { on } = this,
      role = on.role(account),
      writes = role === "owner" || role === "editor";
    if (role === "viewer") throw on.refuse("writing-forbidden", 403);
    if (method === "POST" && !noteId) return this.add(body, account);
    if (noteId === "withdraw") {
      const { account_id } = body as WritingWithdrawRequest;
      // The accounts here are “a” and “b”, which the contract would not have.
      const { agent } = parseWritingWithdraw({
        ...(body as object),
        account_id: randomUUID(),
      });
      if (account_id !== account && !writes)
        throw on.refuse("writing-forbidden", 403);
      const wrote = (one: Pick<WritingNote, "agent" | "by">) =>
        one.agent === agent && one.by.account_id === account_id;
      const gone = this.notes.filter(
        (one) => one.state === "open" && wrote(one) && one.replies.every(wrote),
      );
      this.notes = this.notes.filter((one) => !gone.includes(one));
      for (const one of gone) on.tell(one.note_id, null);
      return { withdrawn: gone.length };
    }
    const note = this.notes.find((one) => one.note_id === noteId);
    if (!note) throw on.refuse("writing-note-not-found", 404);
    const mine = note.by.account_id === account,
      changed = () => on.refuse("writing-changed-since", 409);
    if (method === "DELETE") {
      if (!mine) throw on.refuse("writing-forbidden", 403);
      if (
        note.state !== "open" ||
        note.replies.some((one) => one.by.account_id !== account)
      )
        throw changed();
      this.notes = this.notes.filter((one) => one !== note);
      on.tell(noteId, null);
      return {};
    }
    const operation = parseWritingNoteOperation(body),
      now = new Date().toISOString();
    if (operation.operation === "reply")
      return this.put({
        ...note,
        replies: [
          ...note.replies,
          {
            reply_id: randomUUID(),
            by: on.person(account),
            agent: null,
            at: now,
            text: operation.text,
          },
        ],
      });
    if (operation.operation === "edit") {
      if (!mine || note.agent !== null)
        throw on.refuse("writing-forbidden", 403);
      if (note.state !== "open") throw changed();
      const { text, replacement } = operation;
      return this.put({ ...note, text, replacement, edited_at: now });
    }
    const { state } = operation;
    if (!writes && (state === "accepted" || !mine))
      throw on.refuse("writing-forbidden", 403);
    if (
      state !== "open" &&
      (state === "resolved") !== (note.replacement === null)
    )
      throw on.refuse("writing-input-invalid", 400);
    if (note.state === state) return note;
    if (state !== "open" && note.state !== "open") throw changed();
    if (state === "accepted") {
      const range = this.range(note);
      if (!range || this.words(note, range) !== note.quote) throw changed();
      const text = on.text(note.file_id)!;
      on.doc().transact(() => {
        text.delete(range[0], note.quote.length);
        text.insert(range[0], note.replacement!);
      });
    }
    return this.put({
      ...note,
      state,
      settled_by: state === "open" ? null : on.person(account),
      settled_at: state === "open" ? null : now,
    });
  }

  /** An Agent of this account writes one, as the portal lets it. */
  byAgent(
    account: string,
    agent: string,
    file_id: string,
    quote: string,
    said: Partial<Pick<WritingNote, "text" | "replacement" | "cites">>,
  ): WritingNote {
    const text = this.on.text(file_id)!,
      from = text.toString().indexOf(quote);
    const at = (index: number, assoc: number) =>
      JSON.stringify(
        Y.relativePositionToJSON(
          Y.createRelativePositionFromTypeIndex(text, index, assoc),
        ),
      );
    return this.put({
      ...unsettled(this.on.person(account)),
      file_id,
      quote,
      start: at(from, 0),
      end: at(from + quote.length, -1),
      text: "",
      replacement: null,
      ...said,
      agent,
    });
  }
  private add(body: unknown, account: string): WritingNote {
    const { on } = this,
      asked = parseWritingNote(body),
      { quote, replacement } = asked;
    if (replacement === quote || (replacement === null && !asked.text.trim()))
      throw on.refuse("writing-input-invalid", 400);
    const range = this.range(asked);
    if (!range) throw on.refuse("writing-input-invalid", 400);
    if (this.words(asked, range) !== quote)
      throw on.refuse("writing-changed-since", 409);
    const at = (index: number, assoc: number) =>
      JSON.stringify(
        Y.relativePositionToJSON(
          Y.createRelativePositionFromTypeIndex(
            on.text(asked.file_id)!,
            index,
            assoc,
          ),
        ),
      );
    return this.put({
      ...asked,
      start: at(range[0], 0),
      end: at(range[1], -1),
      ...unsettled(on.person(account)),
    });
  }
  /** As it is now, to every page and to who asked. */
  put(note: WritingNote): WritingNote {
    const at = this.notes.findIndex((one) => one.note_id === note.note_id);
    this.notes =
      at < 0
        ? [...this.notes, note]
        : this.notes.map((one, i) => (i === at ? note : one));
    this.on.tell(note.note_id, note);
    return note;
  }
  private range({
    file_id,
    start,
    end,
  }: Pick<WritingNote, "file_id" | "start" | "end">): [number, number] | null {
    const text = this.on.deleted(file_id) ? null : this.on.text(file_id);
    const at = (position: string) => {
      const place = Y.createAbsolutePositionFromRelativePosition(
        Y.createRelativePositionFromJSON(JSON.parse(position)),
        this.on.doc(),
        false,
      );
      return place && place.type === text ? place.index : null;
    };
    const from = at(start),
      to = at(end);
    return from === null || to === null || from > to ? null : [from, to];
  }
  private words(
    { file_id }: Pick<WritingNote, "file_id">,
    [from, to]: readonly [number, number],
  ): string {
    return this.on.text(file_id)!.toString().slice(from, to);
  }
}

const unsettled = (by: WritingPerson) => ({
  note_id: randomUUID(),
  by,
  at: new Date().toISOString(),
  edited_at: null,
  state: "open" as const,
  settled_by: null,
  settled_at: null,
  agent: null,
  cites: [],
  replies: [],
});
