import {
  Prec,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Range,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  WidgetType,
  keymap,
  showTooltip,
  type DecorationSet,
} from "@codemirror/view";
import { changeLook, pressTip, pressTipLook } from "./change-look.js";
import { NEW } from "./notes.js";
import { seen, type WordRun } from "./word-changes.js";

/** The slot the open note's card stands in: a child of the editor's own host, so that the page draws it and its styles hold. */
export const CARD = "note";
/** As much as one note may quote (the contract's own limit). */
const QUOTE_MAX = 100_000;

export interface NoteMark {
  readonly id: string;
  readonly from: number;
  readonly to: number;
  readonly quote: string;
  /** The words to show gone and come among these; null shows them as they are. */
  readonly proposed: readonly WordRun[] | null;
  readonly colour: number;
}
export interface NoteMarks {
  readonly notes: readonly NoteMark[];
  /** The one whose card stands under its line. */
  readonly open: string | null;
  readonly mayNote: boolean;
}
export interface NoteEvents {
  /** The words of a note were pressed. */
  pressed(id: string): void;
  /** A note is wanted on what is chosen. */
  annotate(from: number, to: number): void;
  /** Escape, when nothing else took it; true when a card closed. */
  shut(): boolean;
}

const setNotes = StateEffect.define<NoteMarks>();
export const tellNotes = (view: EditorView, notes: NoteMarks) =>
  view.dispatch({ effects: setNotes.of(notes) });

/**
 * A block under a line. It is drawn before the next line, not after its own:
 * CodeMirror 6.44 loses the line break behind a block at the end of a line
 * when something is typed on that line.
 */
export function underLine(
  doc: Text,
  at: number,
  widget: WidgetType,
): Range<Decoration> {
  const { to } = doc.lineAt(at),
    last = to === doc.length;
  return Decoration.widget({
    widget,
    block: true,
    side: last ? 1 : -1,
  }).range(last ? to : to + 1);
}

class CardRoom extends WidgetType {
  override eq() {
    return true;
  }
  override get estimatedHeight() {
    return 150;
  }
  toDOM() {
    const room = document.createElement("div"),
      slot = document.createElement("slot");
    room.className = "cm-note-room";
    slot.name = CARD;
    room.append(slot);
    return room;
  }
}
/** Words shown that the text has not. */
class ShownWords extends WidgetType {
  constructor(
    private readonly words: string,
    private readonly id: string,
    private readonly look: string,
  ) {
    super();
  }
  override eq(other: ShownWords) {
    return (
      other.words === this.words &&
      other.id === this.id &&
      other.look === this.look
    );
  }
  override ignoreEvent() {
    return false;
  }
  toDOM() {
    const words = document.createElement("span");
    words.className = `cm-note-shown ${this.look}`;
    words.dataset.note = this.id;
    words.textContent = this.words;
    return words;
  }
}

function drawn({ notes, open }: NoteMarks, doc: Text): DecorationSet {
  const marks: Range<Decoration>[] = [];
  for (const { id, from, to, quote, proposed, colour } of notes) {
    const look = `cm-person-${colour}${id === open ? " cm-note-open" : ""}`;
    const mark = (kind: string, start: number, end: number) =>
      marks.push(
        Decoration.mark({
          class: `${kind} ${look}`,
          attributes: { "data-note": id },
        }).range(start, end),
      );
    const show = (words: string, kind: string, at: number) =>
      marks.push(
        Decoration.widget({
          widget: new ShownWords(words, id, `${kind} ${look}`),
          side: 1,
        }).range(at),
      );
    if (proposed && doc.sliceString(from, to, "\n") === quote) {
      let at = from,
        instead = "";
      for (const { kind, text } of proposed) {
        if (kind === "insert") show(seen(text), `cm-came${instead}`, at);
        else {
          // What stays looks as it did, and opens the card as well.
          mark(
            kind === "delete" ? "cm-gone" : "cm-note-kept",
            at,
            at + text.length,
          );
          if (kind === "delete" && seen(text) !== text)
            show("↵", "cm-gone", at);
          at += text.length;
        }
        instead = kind === "delete" ? " cm-note-instead" : "";
      }
    } else if (from < to)
      mark(id === NEW ? "cm-note-begun" : "cm-note", from, to);
    if (id === open)
      marks.push(underLine(doc, Math.max(from, to - 1), new CardRoom()));
  }
  return Decoration.set(marks, true);
}

const none: NoteMarks = { notes: [], open: null, mayNote: false };
const noteField = StateField.define<{ shown: NoteMarks; marks: DecorationSet }>(
  {
    create: () => ({ shown: none, marks: Decoration.none }),
    update(value, { changes, docChanged, effects, state }) {
      let { shown } = value;
      if (docChanged && shown.notes.length)
        shown = {
          ...shown,
          // As the places are held: by the first and the last character.
          notes: shown.notes.map((note) => {
            const from = changes.mapPos(note.from, 1);
            return {
              ...note,
              from,
              to: Math.max(from, changes.mapPos(note.to, -1)),
            };
          }),
        };
      for (const effect of effects)
        if (effect.is(setNotes)) shown = effect.value;
      return shown === value.shown
        ? value
        : { shown, marks: drawn(shown, state.doc) };
    },
    provide: (field) =>
      // Low: around the look's own marks, so each note is one line of ink.
      Prec.low(EditorView.decorations.from(field, ({ marks }) => marks)),
  },
);

/** What is chosen without the blanks around it; null where no note can stand. */
function chosen(state: EditorState) {
  const { from, to } = state.selection.main;
  if (
    from === to ||
    to - from > QUOTE_MAX ||
    !state.field(noteField).shown.mayNote
  )
    return null;
  const words = state.sliceDoc(from, to),
    start = from + words.length - words.trimStart().length,
    end = start + words.trim().length;
  return start < end ? { from: start, to: end } : null;
}
export function annotate(view: EditorView, on: NoteEvents): boolean {
  const place = chosen(view.state);
  if (!place) return false;
  on.annotate(place.from, place.to);
  // The words are marked now; left chosen, the others would see them so.
  view.dispatch({ selection: { anchor: place.to } });
  return true;
}

const noteLook = EditorView.theme({
  ".cm-note": {
    backgroundColor: "var(--hl)",
    textDecoration: "underline 2px var(--person)",
    textUnderlineOffset: "5px",
    textDecorationSkipInk: "none",
  },
  ".cm-note-begun": {
    backgroundColor: "color-mix(in srgb, var(--blue) 20%, transparent)",
  },
  ".cm-note.cm-note-open, .cm-came.cm-note-open": {
    textDecorationThickness: "3px",
  },
  ".cm-note-shown": { whiteSpace: "pre-wrap" },
  ".cm-note-instead": { marginInlineStart: "0.25em" },
  ".cm-note-room": {
    boxSizing: "border-box",
    maxWidth: "calc(46 * 17.5px + 28px)",
    padding: "8px 28px 14px 0",
    // What the card would take over from the text it stands in.
    cursor: "default",
    font: "14px/1.6 var(--sans)",
    whiteSpace: "normal",
    wordBreak: "normal",
    overflowWrap: "break-word",
  },
  // Not while the pointer still chooses, nor for what a search has chosen.
  ".cm-press-tip": { visibility: "hidden" },
  "&.cm-focused .cm-press-tip": { visibility: "visible" },
  "&:has(.cm-content:active) .cm-press-tip": { visibility: "hidden" },
});

/** The notes on the text (page specs “批注”); `tellNotes` says which. */
export const noteMarks = (on: NoteEvents): Extension => [
  noteField,
  changeLook,
  pressTipLook,
  noteLook,
  keymap.of([
    {
      key: "Mod-Alt-m",
      preventDefault: true,
      run: (view) => annotate(view, on),
    },
  ]),
  showTooltip.compute([noteField, "selection"], (state) => {
    const place = chosen(state);
    if (!place) return null;
    const { head, anchor } = state.selection.main;
    return {
      pos: head < anchor ? place.from : place.to,
      above: head < anchor,
      create: (view) => pressTip("批注", () => annotate(view, on)),
    };
  }),
  EditorView.domEventHandlers({
    click(event, view) {
      const note = (event.target as Element).closest<HTMLElement>(
        "[data-note]",
      );
      // One press; words chosen by dragging or by pressing twice are not one.
      if (!note || event.detail > 1 || !view.state.selection.main.empty) return;
      on.pressed(note.dataset.note!);
    },
  }),
];
