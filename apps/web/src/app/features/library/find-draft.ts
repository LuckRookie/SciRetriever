import { useSyncExternalStore } from "react";
import { LOOKUP_LINE_LIMIT } from "../../data/intake-lookup.js";
import {
  cleanLine,
  readLine,
  splitLines,
  type FoundLine,
} from "./find-lines.js";

export interface FindLine {
  readonly id: number;
  readonly text: string;
  readonly found: FoundLine;
}
/**
 * What was written into the 找 ball and not yet handed on (page specs
 * “文献库 → ‘找’球”): the lines taken, the box's own text, whether they are
 * being handed on now (the panel is locked meanwhile) and why the last
 * handing failed. Module-wide, so it outlives the panel and the library
 * page: a handing that ends after either is gone still clears or keeps it.
 */
interface Draft {
  readonly lines: readonly FindLine[];
  readonly typed: string;
  readonly sending: boolean;
  readonly failure: unknown;
}
const EMPTY: Draft = { lines: [], typed: "", sending: false, failure: null };
let draft = EMPTY;
let nextId = 0;
const listeners = new Set<() => void>();
function set(next: Partial<Draft>) {
  draft = { ...draft, ...next };
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const useFindDraft = () =>
  useSyncExternalStore(
    subscribe,
    () => draft,
    () => draft,
  );

/**
 * What the lines and the box's text come to, read the same way for every
 * count, label and button: the papers named (each once), the lines not
 * read, the repeats, and every non-empty line. Over 200 lines nothing goes;
 * one line read as a title may also be a topic.
 */
export interface FindSummary {
  readonly entries: readonly string[];
  /** The key of each paper in `entries`. */
  readonly keys: ReadonlySet<string>;
  readonly unread: number;
  readonly repeated: number;
  readonly total: number;
  readonly over: boolean;
  readonly topic: string | null;
}
export function summarize(
  lines: readonly { readonly text: string }[],
  typed: string,
): FindSummary {
  const texts = lines.map((line) => line.text);
  const box = cleanLine(typed);
  if (box) texts.push(box);
  const keys = new Set<string>();
  const entries: { text: string; found: FoundLine }[] = [];
  let unread = 0,
    repeated = 0;
  for (const text of texts) {
    const found = readLine(text);
    if (found.kind === null) unread++;
    else if (keys.has(found.key)) repeated++;
    else {
      keys.add(found.key);
      entries.push({ text, found });
    }
  }
  const total = texts.length;
  return {
    entries: entries.map((entry) => entry.text),
    keys,
    unread,
    repeated,
    total,
    over: total > LOOKUP_LINE_LIMIT,
    topic:
      total === 1 && entries[0]?.found.kind === "title"
        ? entries[0].text
        : null,
  };
}

/** The changes a person makes; none while the lines are being handed on. */
export const findDraft = {
  /**
   * Enter, or several lines pasted: each line becomes one, the same paper
   * named again is left out; nothing is cut at the limit.
   */
  take(text: string) {
    if (draft.sending) return;
    const keys = new Set(
      draft.lines.map((l) => (l.found.kind ? l.found.key : l.text)),
    );
    const lines = [...draft.lines];
    for (const raw of splitLines(text)) {
      const found = readLine(raw);
      const key = found.kind ? found.key : raw;
      if (keys.has(key)) continue;
      keys.add(key);
      lines.push({ id: nextId++, text: raw, found });
    }
    set({ lines, typed: "", failure: null });
  },
  /** Gone at once from what counts; its exit is only drawn. */
  drop(id: number) {
    if (draft.sending) return;
    set({ lines: draft.lines.filter((l) => l.id !== id), failure: null });
  },
  type(typed: string) {
    if (draft.sending) return;
    set({ typed, failure: null });
  },
  /** Handing on: locked until it ends. */
  lock() {
    set({ sending: true, failure: null });
  },
  /** Handed on: the next opening starts empty. */
  clear() {
    draft = EMPTY;
    for (const listener of listeners) listener();
  },
  /** Not handed on: everything stays as it was, with why. */
  fail(failure: unknown) {
    set({ sending: false, failure });
  },
};
