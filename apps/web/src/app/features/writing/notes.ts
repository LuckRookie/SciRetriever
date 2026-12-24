import * as Y from "yjs";
import type {
  WritingNote,
  WritingNoteOperation,
  WritingWithdrawRequest,
} from "@sciretriever/contracts";
import { ApiError } from "../../data/api.js";
import {
  addNote,
  changeNote,
  readNotes,
  removeNote,
  withdrawNotes,
} from "../../data/writing.js";
import { errorMessage } from "../../strings.js";
import { markAt, markIn, type Mark } from "./marks.js";
import type { WritingSession } from "./session.js";

/** The name of the note that is being written, where another has its id. */
export const NEW = "new";
/** Some words of a file, by their first and last characters. */
export interface NotePlace {
  readonly file_id: string;
  readonly start: Mark;
  readonly end: Mark;
  readonly quote: string;
}
/** A text, and the quoted words as they should be; left alone, they are the quote. */
export interface Said {
  readonly text: string;
  readonly words: string;
}
export interface NotesState {
  /** Oldest first. */
  readonly list: readonly WritingNote[];
  readonly read: boolean;
  readonly failure: unknown;
  /** The one whose card is open, `NEW` for the one being written. */
  readonly open: string | null;
  readonly draft: NotePlace | null;
  /** Deleted by its writer while a reply to it was being written here. */
  readonly removed: WritingNote | null;
}
export const noNotes: NotesState = {
  list: [],
  read: false,
  failure: null,
  open: null,
  draft: null,
  removed: null,
};
const SAVE_MS = 5000;
export const OFFLINE = "离线，连上以后才能发送。写好的内容留着。";

/**
 * The notes on one manuscript as the server tells them (technical 11, 3.5),
 * and what is being written for them here, which stays while the
 * manuscript's tab is open.
 */
export class NoteBook {
  /** Not sent yet: the new one, replies by their note's id, corrections by `edit:` and it. */
  readonly unsent = new Map<string, Said>();
  /** What was told since the last reading began, which its answer may lack. */
  private since = new Map<string, WritingNote | null>();

  constructor(
    private readonly session: WritingSession,
    private readonly changed: (state: NotesState) => void,
  ) {}
  private get state() {
    return this.session.snapshot().notes;
  }
  private set(patch: Partial<NotesState>) {
    this.changed({ ...this.state, ...patch });
  }

  /** On each connection: what was said meanwhile was missed. */
  async read(): Promise<void> {
    const since = (this.since = new Map());
    try {
      const list = await readNotes(this.session.id);
      if (this.since !== since) return;
      this.take(since.size ? told(list, since) : list);
      this.set({ read: true, failure: null });
    } catch (failure) {
      if (this.since === since) this.set({ failure });
    }
  }
  heard(id: string, note: WritingNote | null) {
    this.since.set(id, note);
    this.take(told(this.state.list, new Map([[id, note]])));
  }
  private take(list: readonly WritingNote[]) {
    const { open, list: before, removed } = this.state;
    const gone =
      open === null || open === NEW || list.some((one) => one.note_id === open)
        ? null
        : (before.find((one) => one.note_id === open) ?? removed);
    const replying = !!gone && !!this.unsent.get(gone.note_id)?.text.trim();
    this.set({
      list,
      removed: replying ? gone : null,
      ...(gone && !replying ? { open: null } : {}),
    });
  }

  open(id: string | null) {
    const { open, draft } = this.state;
    this.set({
      open: id,
      removed: null,
      draft: open === NEW && id !== NEW && !this.begun() ? null : draft,
    });
  }
  /** Its words pressed: its card opens, or closes when it is open; null closes any. True when something changed. */
  press(id: string | null): boolean {
    const { open } = this.state;
    if (open === null && id === null) return false;
    this.open(open === id ? null : id);
    return true;
  }
  /** Something is written in the new one. */
  private begun(): boolean {
    const said = this.unsent.get(NEW),
      { draft } = this.state;
    return (
      !!said &&
      !!draft &&
      (!!said.text.trim() || said.words !== draft.quote) &&
      // Once its file is deleted there is no way back to it.
      this.session.list().some((file) => file.id === draft.file_id)
    );
  }
  /** Begins one on these words; false when another is begun, which comes first. */
  begin(place: NotePlace): boolean {
    if (this.begun()) return false;
    this.unsent.set(NEW, { text: "", words: place.quote });
    this.set({ draft: place, open: NEW, removed: null });
    return true;
  }
  /** The same note on its words as they are by now. */
  requote(quote: string) {
    const { draft } = this.state,
      said = this.unsent.get(NEW);
    if (!draft || !said) return;
    if (said.words === draft.quote)
      this.unsent.set(NEW, { ...said, words: quote });
    this.set({ draft: { ...draft, quote } });
  }
  discard() {
    this.unsent.delete(NEW);
    this.set({
      draft: null,
      open: this.state.open === NEW ? null : this.state.open,
    });
  }

  /** The server judges a note by the text on its disk: ours has to be there. */
  private async saved(): Promise<void> {
    await this.session.whenSaved(SAVE_MS);
    const { save } = this.session.snapshot();
    if (save === "saved") return;
    throw new Error(
      save === "saving"
        ? "刚写的字还没有保存好，请稍后再试。写好的内容留着。"
        : OFFLINE,
    );
  }
  async post(said: Said): Promise<void> {
    await this.saved();
    const { draft } = this.state;
    if (!draft) return;
    const { file_id, start, end, quote } = draft;
    await addNote(this.session.id, {
      file_id,
      start: JSON.stringify(Y.relativePositionToJSON(start)),
      end: JSON.stringify(Y.relativePositionToJSON(end)),
      quote,
      ...asked(said, quote),
    });
    this.discard();
  }
  /** Every page is told what came of it, this one too: the answer is not needed. */
  async change(id: string, operation: WritingNoteOperation): Promise<void> {
    await this.saved();
    await changeNote(this.session.id, id, operation);
  }
  async remove(id: string): Promise<void> {
    await this.saved();
    await removeNote(this.session.id, id);
  }
  /** What one Agent wrote, but for what is settled or answered; how many there were. */
  async withdraw(agent: WritingWithdrawRequest): Promise<number> {
    await this.saved();
    return withdrawNotes(this.session.id, agent);
  }
}

/** The server's “something changed meanwhile”, which each caller says in its own words. */
export const changedSince = (error: unknown): boolean =>
  error instanceof ApiError && error.code === "writing-changed-since";
export const noteFailure = (error: unknown, meanwhile: string): string =>
  changedSince(error) ? meanwhile : errorMessage(error);

/** What is asked of the server; words left alone are no replacement. */
export function asked({ text, words }: Said, quote: string) {
  // Lines chosen and written over leave an empty one at the end (CodeMirror 6.44).
  const meant =
    words.endsWith("\n") && !quote.endsWith("\n") ? words.slice(0, -1) : words;
  return { text: text.trim(), replacement: meant === quote ? null : meant };
}
/** What goes when the Agent that wrote this note has its notes taken back, as the server judges it. */
export function withdrawable(
  notes: readonly WritingNote[],
  { agent, by }: Pick<WritingNote, "agent" | "by">,
): WritingNote[] {
  const wrote = (one: Pick<WritingNote, "agent" | "by">) =>
    one.agent === agent && one.by.account_id === by.account_id;
  return agent === null
    ? []
    : notes.filter(
        (note) =>
          note.state === "open" && wrote(note) && note.replies.every(wrote),
      );
}

function told(
  list: readonly WritingNote[],
  news: ReadonlyMap<string, WritingNote | null>,
): WritingNote[] {
  const known = new Set(list.map((one) => one.note_id));
  return [
    ...list.map((one) =>
      news.has(one.note_id) ? news.get(one.note_id)! : one,
    ),
    ...[...news].flatMap(([id, note]) => (known.has(id) ? [] : [note])),
  ].filter((one) => one !== null);
}

export const placeOf = (
  text: Y.Text,
  file_id: string,
  from: number,
  to: number,
): NotePlace => ({
  file_id,
  start: markAt(text, from),
  // Held by the last character: what is written right after is not part of it.
  end: Y.createRelativePositionFromTypeIndex(text, to, -1),
  quote: text.toString().slice(from, to),
});
export const placeOfNote = (note: WritingNote): NotePlace => ({
  file_id: note.file_id,
  start: Y.createRelativePositionFromJSON(JSON.parse(note.start)),
  end: Y.createRelativePositionFromJSON(JSON.parse(note.end)),
  quote: note.quote,
});
/** From where to where a place is now, found as the server finds it. */
export function rangeOf(
  text: Y.Text,
  { start, end }: NotePlace,
): readonly [number, number] | null {
  const from = markIn(text, start, false),
    to = markIn(text, end, false);
  return from === null || to === null ? null : [from, to];
}

/** Where a note's words are, and whether they are as they were when it was written. */
export interface Standing {
  readonly at: number;
  readonly words: "same" | "changed" | "gone";
}
export function standings(
  session: WritingSession,
  notes: readonly WritingNote[],
): Map<string, Standing> {
  const here = new Set(session.list().map((file) => file.id)),
    texts = new Map<string, string>();
  return new Map(
    notes.map((note): [string, Standing] => {
      const { note_id, file_id, quote } = note,
        text = session.text(file_id),
        range = text && rangeOf(text, placeOfNote(note));
      if (!text || !range) return [note_id, { at: 0, words: "gone" }];
      const [from, to] = range;
      if (!here.has(file_id) || from === to)
        return [note_id, { at: from, words: "gone" }];
      const now = texts.get(file_id) ?? text.toString();
      texts.set(file_id, now);
      const same = now.slice(from, to) === quote;
      return [note_id, { at: from, words: same ? "same" : "changed" }];
    }),
  );
}
