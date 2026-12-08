import {
  NOTE_LIMITS,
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
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;
/** As the service keeps a body: line ends as `\n`, no control characters. */
export const cleanBody = (body: string) =>
  body.replace(/\r\n?/gu, "\n").replace(CONTROL, "");
/** A title is one line; empty is none. */
export const cleanTitle = (title: string) =>
  title.replace(/[\r\n]+/gu, " ").replace(/[\p{Cc}\p{Cf}]/gu, "");

/**
 * One note being written on its sheet. What is typed is kept here and
 * saved after a pause, at once on leaving, or by ⌘S; a new note is made by
 * its first save; a newer version elsewhere is taken in quietly when
 * nothing is unsaved, and stops the saving when something is. React reads
 * it through `subscribe` and `snapshot`.
 */
export class NoteDraft {
  base: LiteratureNote | null;
  title: string;
  body: string;
  state: NoteSaveState;
  conflict: NoteConflict | null = null;
  /** The last change made elsewhere and taken in (“此笔记已由 Agent 更新”). */
  updatedBy: { kind: NoteAuthorKind; at: number } | null = null;
  private timer: unknown = null;
  private running: Promise<void> | null = null;
  private again = false;
  private closed = false;
  private version = 0;
  private readonly listeners = new Set<() => void>();
  constructor(
    private readonly writes: NoteDraftWrites,
    base: LiteratureNote | null,
    /** A new note was made: its first save. */
    private readonly created: (note: LiteratureNote) => void = () => {},
    private readonly clock: NoteDraftClock = realClock,
  ) {
    this.base = base;
    this.title = base?.title ?? "";
    this.body = base?.body ?? "";
    this.state = base ? "saved" : "idle";
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  /** Changes whenever anything shown changes. */
  snapshot = () => this.version;
  private emit() {
    this.version++;
    for (const listener of this.listeners) listener();
  }
  /** Something here is not yet where the service has it. */
  dirty(): boolean {
    const title = this.title.trim() ? this.title : null;
    if (!this.base) return !!title || this.body !== "";
    return title !== this.base.title || this.body !== this.base.body;
  }
  /** What leaving must ask about (page specs “离开时”). */
  unsaved(): boolean {
    return (
      this.dirty() &&
      (this.state === "retrying" ||
        this.state === "conflict" ||
        this.state === "too-long")
    );
  }
  edit(change: { title?: string; body?: string }) {
    if (change.title !== undefined) this.title = cleanTitle(change.title);
    if (change.body !== undefined) this.body = cleanBody(change.body);
    if (this.state !== "conflict") {
      if (this.body.length > NOTE_LIMITS.body) this.state = "too-long";
      else if (this.state === "too-long") this.state = "idle";
      this.schedule(SAVE_PAUSE_MS);
    }
    this.emit();
  }
  /** At once: ⌘S, leaving the note, the page hidden. */
  flush(): Promise<void> {
    this.cancel();
    return this.save();
  }
  /** The sheet goes: what is unsaved is saved once more, then nothing runs. */
  close(): Promise<void> {
    const last = this.flush();
    this.closed = true;
    this.cancel();
    return last;
  }
  private cancel() {
    if (this.timer !== null) this.clock.clear(this.timer);
    this.timer = null;
  }
  private schedule(ms: number) {
    if (this.closed) return;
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
    if (
      !this.dirty() ||
      this.state === "conflict" ||
      this.body.length > NOTE_LIMITS.body
    ) {
      if (!this.dirty() && this.state !== "conflict" && this.base)
        this.state = "saved";
      this.emit();
      return Promise.resolve();
    }
    const title = this.title.trim() ? this.title : null,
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
        if (!base) this.created(saved);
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
        if (this.state !== "conflict" && this.state !== "retrying")
          await this.save();
      }
    })();
    return this.running;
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
  /** “另存为新笔记”: what is here, as a note of its own. */
  async saveAsNew(): Promise<LiteratureNote> {
    const title = `${this.title.trim()}（我的版本）`;
    const made = await this.writes.create(title, this.body);
    this.closed = true;
    this.cancel();
    return made;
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
