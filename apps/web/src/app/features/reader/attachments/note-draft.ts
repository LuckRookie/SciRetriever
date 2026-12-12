import {
  NOTE_LIMITS,
  normalizeNoteBody,
  normalizeNoteTitle,
  truncateUtf16,
  type LiteratureNote,
  type NoteAuthorKind,
} from "@sciretriever/contracts";

/**
 * Where saving stands (page specs “笔记 · 自动保存”): nothing to save yet,
 * saving, saved, failing and trying again every 5 s, stopped by a newer
 * version elsewhere, or stopped because the text is too long.
 */
export type NoteSaveState =
  | "idle"
  | "saving"
  | "saved"
  | "retrying"
  | "conflict"
  | "too-long";
export interface NoteConflict {
  revision: number;
  updated_at: string;
  updated_by_kind: NoteAuthorKind;
}
export interface NoteDraftWrites {
  create(title: string | null, body: string): Promise<LiteratureNote>;
  update(
    noteId: string,
    expectedRevision: number,
    title: string | null,
    body: string,
  ): Promise<LiteratureNote>;
  read(noteId: string): Promise<LiteratureNote>;
}
export interface NoteDraftClock {
  set(run: () => void, ms: number): unknown;
  clear(timer: unknown): void;
}
const realClock: NoteDraftClock = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};
/** Stopped typing for about a second: saved (page specs “自动保存”). */
export const SAVE_PAUSE_MS = 1000;
/** A failed save is tried again every 5 s. */
export const RETRY_MS = 5000;
/**
 * After the sheet has gone, a failed save is tried this many times in all
 * (about half a minute) before the writer is told it was not saved.
 */
export const LEAVE_TRIES = 6;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;
/** As the service keeps a body: line ends as `\n`, no control characters. */
export const cleanBody = (body: string) =>
  body.replace(/\r\n?/gu, "\n").replace(CONTROL, "");
/** A title is one line; empty is none. */
export const cleanTitle = (title: string) =>
  title.replace(/[\r\n]+/gu, " ").replace(/[\p{Cc}\p{Cf}]/gu, "");

/**
 * The title as the service keeps it (`normalizeNoteTitle`: trimmed, NFC,
 * empty is none). What is compared with the saved note and what is sent.
 */
export function keptTitle(title: string): string | null {
  const normalized = normalizeNoteTitle(title);
  if (normalized.ok) return normalized.value;
  return title.trim().normalize("NFC") || null;
}
let lastBody = "",
  lastKeptBody = "";
/** The body as the service keeps it (`normalizeNoteBody`: NFC). */
export function keptBody(body: string): string {
  if (body === lastBody) return lastKeptBody;
  const normalized = normalizeNoteBody(body);
  lastBody = body;
  lastKeptBody = normalized.ok ? normalized.value : body;
  return lastKeptBody;
}
const MINE = "（我的版本）";
/**
 * “另存为新笔记”'s title (page specs “别处改过时”): the title with
 * “（我的版本）” after it, the title shortened so that both stay within the
 * title limit.
 */
export function asNewTitle(title: string): string {
  const own = keptTitle(title) ?? "";
  return truncateUtf16(own, NOTE_LIMITS.title - MINE.length).trimEnd() + MINE;
}

/**
 * Where the writing stands with its sheet: on the desk; left, with what
 * was not saved still being saved; let go unsaved (“放弃修改”); or ended
 * by “另存为新笔记”. Saving, leaving, letting go and saving as a new note
 * all read and set this one state.
 */
export type NotePhase = "open" | "left" | "abandoned" | "done";
/** The sheet showing the draft, while it does. */
export interface NoteDraftOwner {
  /** A new note was made: its first save. */
  created(note: LiteratureNote): void;
}
export interface NoteDraftLeave {
  /** All the writing is saved (at once, or after trying again). */
  saved?(): void;
  /** It could not be saved: a newer version elsewhere, too long, or the tries ran out. */
  lost?(): void;
}

/**
 * The drafts of this page, each under its paper and note (`new` until a
 * blank sheet has become a note). A sheet coming back to a note takes its
 * draft from here, unsaved writing included; a draft leaves when all of it
 * is saved, it is let go, or it became a new note.
 */
const kept = new Map<string, NoteDraft>();
const keyOf = (paper: string, noteId: string | null) =>
  `${paper}\u0000${noteId ?? "new"}`;
/** The draft this page still has for the paper's note (null: a blank sheet). */
export function keptDraft(
  paper: string,
  noteId: string | null,
): NoteDraft | null {
  return kept.get(keyOf(paper, noteId)) ?? null;
}
// Closing the browser tab with a left draft not saved asks first, as an
// open sheet's does (page specs “离开时”).
let unloadAsked = false;
const askUnload = (event: BeforeUnloadEvent) => {
  event.preventDefault();
  event.returnValue = "";
};
function watchUnload() {
  if (typeof globalThis.addEventListener !== "function") return;
  const ask = [...kept.values()].some((draft) => draft.lostWhileLeft());
  if (ask === unloadAsked) return;
  unloadAsked = ask;
  if (ask) globalThis.addEventListener("beforeunload", askUnload);
  else globalThis.removeEventListener("beforeunload", askUnload);
}

/**
 * One note being written (page specs “笔记 · 自动保存”, “离开时”). What is
 * typed is kept here and saved after a pause, at once on leaving, or by
 * ⌘S; a new note is made by its first save; a newer version elsewhere is
 * taken in quietly when nothing is unsaved, and stops the saving when
 * something is. A draft is bound to its paper: after its sheet has gone it
 * goes on saving what was not saved, tells the writer when that failed,
 * and is there again when the note is opened. React reads it through
 * `subscribe` and `snapshot`.
 */
export class NoteDraft {
  base: LiteratureNote | null;
  title: string;
  body: string;
  state: NoteSaveState;
  phase: NotePhase = "open";
  conflict: NoteConflict | null = null;
  /** The last change made elsewhere and taken in (“此笔记已由 Agent 更新”). */
  updatedBy: { kind: NoteAuthorKind; at: number } | null = null;
  /** The paper the note belongs to; null keeps the draft off the page's list. */
  readonly paper: string | null;
  private readonly clock: NoteDraftClock;
  private timer: unknown = null;
  private running: Promise<void> | null = null;
  private again = false;
  private making: Promise<LiteratureNote> | null = null;
  private key: string | null = null;
  private owner: NoteDraftOwner | null = null;
  private leaving: NoteDraftLeave = {};
  /** Failed saves since the sheet went. */
  private tries = 0;
  private readonly listeners = new Set<() => void>();
  constructor(
    private readonly writes: NoteDraftWrites,
    base: LiteratureNote | null,
    options: { paper?: string; clock?: NoteDraftClock } = {},
  ) {
    this.base = base;
    this.title = base?.title ?? "";
    this.body = base?.body ?? "";
    this.state = base ? "saved" : "idle";
    this.paper = options.paper ?? null;
    this.clock = options.clock ?? realClock;
    this.keep();
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  private version = 0;
  /** Changes whenever anything shown changes. */
  snapshot = () => this.version;
  private emit() {
    this.version++;
    for (const listener of this.listeners) listener();
  }
  /** On the page's list under its paper and note (the note's id once made). */
  private keep() {
    if (this.paper === null) return;
    const key = keyOf(this.paper, this.base?.note_id ?? null);
    if (key === this.key) return;
    this.release();
    kept.set(key, this);
    this.key = key;
  }
  private release() {
    if (this.key !== null && kept.get(this.key) === this) kept.delete(this.key);
    this.key = null;
    watchUnload();
  }
  /**
   * Something here is not yet where the service has it, compared as the
   * service keeps it: a title's spaces at either end, or another Unicode
   * form, are not a change.
   */
  dirty(): boolean {
    const title = keptTitle(this.title),
      body = keptBody(this.body);
    if (!this.base) return title !== null || body !== "";
    return title !== this.base.title || body !== this.base.body;
  }
  /** What leaving must ask about (page specs “离开时”). */
  unsaved(): boolean {
    return (
      (this.phase === "open" || this.phase === "left") &&
      this.dirty() &&
      (this.state === "retrying" ||
        this.state === "conflict" ||
        this.state === "too-long")
    );
  }
  /** Left, and what was not saved stays unsaved or is still being tried. */
  lostWhileLeft(): boolean {
    return this.phase === "left" && this.unsaved();
  }
  /**
   * A sheet shows the draft. Coming back to a draft that was left: its
   * saving goes on as on the desk. Returns the sheet's leaving.
   */
  attach(owner: NoteDraftOwner): () => void {
    this.owner = owner;
    if (this.phase === "left") {
      this.phase = "open";
      this.leaving = {};
      this.tries = 0;
      if (
        !this.running &&
        this.timer === null &&
        this.dirty() &&
        (this.state === "retrying" || this.state === "idle")
      )
        this.schedule(this.state === "retrying" ? RETRY_MS : SAVE_PAUSE_MS);
      watchUnload();
      this.emit();
    }
    return () => {
      if (this.owner === owner) this.owner = null;
    };
  }
  edit(change: { title?: string; body?: string }) {
    if (this.phase === "done") return;
    // Writing again after “放弃修改” whose leaving did not happen.
    if (this.phase === "abandoned") this.phase = "open";
    if (change.title !== undefined) this.title = cleanTitle(change.title);
    if (change.body !== undefined) this.body = cleanBody(change.body);
    if (this.state !== "conflict") {
      if (this.body.length > NOTE_LIMITS.body) this.state = "too-long";
      else if (this.state === "too-long") this.state = "idle";
      this.schedule(SAVE_PAUSE_MS);
    }
    this.emit();
  }
  /** At once: ⌘S, the page hidden. */
  flush(): Promise<void> {
    this.cancel();
    return this.save();
  }
  /**
   * The sheet goes (another note, the leaf closed, another paper): what is
   * unsaved is saved at once and, failing, tried again every 5 s
   * (`LEAVE_TRIES` in all). Nothing that was let go or saved as a new note
   * is written.
   */
  leave(leaving: NoteDraftLeave = {}): Promise<void> {
    this.owner = null;
    if (this.phase === "abandoned" || this.phase === "done") {
      this.cancel();
      this.release();
      return this.running ?? Promise.resolve();
    }
    this.phase = "left";
    this.leaving = leaving;
    this.tries = 0;
    return this.flush();
  }
  /**
   * “放弃修改” (page specs “离开时”): what is not saved is let go — no save
   * waiting to be tried again is made, and nothing is written on leaving.
   */
  abandon() {
    if (this.phase === "done") return;
    this.phase = "abandoned";
    this.again = false;
    this.cancel();
    this.emit();
  }
  private cancel() {
    if (this.timer !== null) this.clock.clear(this.timer);
    this.timer = null;
  }
  private schedule(ms: number) {
    if (this.phase === "abandoned" || this.phase === "done") return;
    this.cancel();
    this.timer = this.clock.set(() => {
      this.timer = null;
      void this.save();
    }, ms);
  }
  private save(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    if (this.phase === "abandoned" || this.phase === "done")
      return Promise.resolve();
    if (
      !this.dirty() ||
      this.state === "conflict" ||
      this.body.length > NOTE_LIMITS.body
    ) {
      if (!this.dirty() && this.state !== "conflict" && this.base)
        this.state = "saved";
      this.emit();
      this.settle();
      return Promise.resolve();
    }
    const title = keptTitle(this.title),
      body = this.body,
      base = this.base;
    this.state = "saving";
    this.emit();
    this.running = (async () => {
      try {
        const saved = base
          ? await this.writes.update(base.note_id, base.revision, title, body)
          : await this.writes.create(title, body);
        this.base = saved;
        if (!base) {
          this.keep();
          this.owner?.created(saved);
        }
        this.state = this.dirty() ? "idle" : "saved";
        if (this.dirty()) this.schedule(SAVE_PAUSE_MS);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === "note-revision-conflict") {
          const details = (error as { details?: Record<string, unknown> })
            .details;
          this.state = "conflict";
          this.conflict = {
            revision: Number(details?.revision ?? 0),
            updated_at: String(details?.updated_at ?? ""),
            updated_by_kind: (details?.updated_by_kind ??
              "human") as NoteAuthorKind,
          };
          this.cancel();
        } else if (code === "note-too-long") {
          this.state = "too-long";
        } else {
          this.state = "retrying";
          this.schedule(RETRY_MS);
        }
      } finally {
        this.running = null;
        this.emit();
      }
      if (this.again) {
        this.again = false;
        if (this.state !== "conflict" && this.state !== "retrying") {
          await this.save();
          return;
        }
      }
      this.settle();
    })();
    return this.running;
  }
  /** After a save while left: done, trying again, or not saved after all. */
  private settle() {
    if (this.phase !== "left" || this.running) return;
    const leaving = this.leaving;
    if (!this.dirty()) {
      this.leaving = {};
      this.release();
      leaving.saved?.();
      return;
    }
    watchUnload();
    if (this.state === "retrying") {
      this.tries++;
      if (this.tries < LEAVE_TRIES) return;
      this.cancel();
    } else if (this.state !== "conflict" && this.state !== "too-long") return;
    this.leaving = {};
    leaving.lost?.();
  }
  /**
   * A newer version elsewhere (page specs “别处改过时”): taken in when
   * nothing here is unsaved; otherwise the next save finds the conflict.
   * True when it was taken in.
   */
  async remote(revision: number): Promise<boolean> {
    const base = this.base;
    if (!base || revision <= base.revision || this.dirty() || this.running)
      return false;
    const next = await this.writes.read(base.note_id);
    if (this.base !== base || this.dirty() || next.revision <= base.revision)
      return false;
    this.base = next;
    this.title = next.title ?? "";
    this.body = next.body;
    this.state = "saved";
    this.updatedBy = { kind: next.updated_by_kind, at: Date.now() };
    this.emit();
    return true;
  }
  /**
   * “另存为新笔记”: what is here, as a note of its own, made once however
   * often it is asked. Once made, this draft ends: nothing more is written
   * to the note it was on.
   */
  saveAsNew(): Promise<LiteratureNote> {
    if (this.making) return this.making;
    const making = this.writes.create(asNewTitle(this.title), this.body).then(
      (made) => {
        this.phase = "done";
        this.again = false;
        this.cancel();
        this.release();
        this.emit();
        return made;
      },
      (error: unknown) => {
        // Not made: it can be asked again.
        this.making = null;
        throw error;
      },
    );
    this.making = making;
    return making;
  }
  /** “放弃我的修改”: the version there now. */
  async discard(): Promise<void> {
    if (!this.base) {
      this.title = "";
      this.body = "";
      this.state = "idle";
      this.emit();
      return;
    }
    const next = await this.writes.read(this.base.note_id);
    this.base = next;
    this.title = next.title ?? "";
    this.body = next.body;
    this.state = "saved";
    this.conflict = null;
    this.emit();
  }
}
