import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import {
  ChangeSet,
  EditorState,
  Prec,
  StateField,
  Text,
  type Range,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  WidgetType,
  keymap,
  type DecorationSet,
} from "@codemirror/view";
import { changeLook } from "./change-look.js";
import { pageLook, shadowParent } from "./editor.js";
import { editorTheme } from "./editor-theme.js";
import { personTheme } from "./others.js";
import { look } from "./tex-look.js";

class GoneWords extends WidgetType {
  constructor(private readonly words: string) {
    super();
  }
  override eq(other: GoneWords) {
    return other.words === this.words;
  }
  toDOM() {
    const words = document.createElement("span");
    words.className = "cm-gone";
    words.textContent = this.words;
    return words;
  }
}

/** One change from these words to those, as short as it can be. */
function between(before: string, after: string): ChangeSet {
  const most = Math.min(before.length, after.length);
  let head = 0,
    tail = 0;
  while (head < most && before[head] === after[head]) head++;
  while (
    tail < most - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  )
    tail++;
  return ChangeSet.of(
    {
      from: head,
      to: before.length - tail,
      insert: Text.of(after.slice(head, after.length - tail).split("\n")),
    },
    before.length,
  );
}

/** The quoted words as they are being changed: what went is struck through where it was, what came is marked. */
function changesOn(quote: string) {
  const original = Text.of(quote.split("\n"));
  const drawn = (changes: ChangeSet, doc: Text) => {
    const marks: Range<Decoration>[] = [];
    changes.iterChanges((fromA, toA, fromB, toB) => {
      const went = original.sliceString(fromA, toA);
      if (went === doc.sliceString(fromB, toB)) return;
      if (went)
        marks.push(
          Decoration.widget({ widget: new GoneWords(went), side: -1 }).range(
            fromB,
          ),
        );
      if (fromB < toB)
        marks.push(Decoration.mark({ class: "cm-came" }).range(fromB, toB));
    });
    return { changes, marks: Decoration.set(marks, true) };
  };
  return StateField.define<{ changes: ChangeSet; marks: DecorationSet }>({
    create: ({ doc }) => drawn(between(quote, doc.toString()), doc),
    update: (value, { docChanged, changes, newDoc }) =>
      !docChanged
        ? value
        : drawn(
            newDoc.eq(original)
              ? ChangeSet.empty(original.length)
              : value.changes.compose(changes),
            newDoc,
          ),
    provide: (field) =>
      Prec.low(EditorView.decorations.from(field, ({ marks }) => marks)),
  });
}

const theme = EditorView.theme({
  "&": { height: "auto" },
  "& .cm-scroller, &.cm-mono .cm-scroller": {
    // Eight lines, then it scrolls.
    maxHeight: "calc(8 * 28px + 16px)",
    lineHeight: "28px",
    overflowY: "auto",
  },
  ".cm-content": { padding: "8px 12px" },
  ".cm-line": { padding: "0" },
});

/** “原文，可以直接改”: the words themselves, each change to them seen as it is made. */
export function createWordsView(
  host: HTMLElement,
  shown: {
    readonly label: string;
    readonly path: string;
    readonly mono: boolean;
    readonly quote: string;
    readonly words: string;
    readonly colour: number;
    readonly onChange: (words: string) => void;
    readonly onSend: () => void;
  },
): () => void {
  const view = new EditorView({
    ...shadowParent(host),
    state: EditorState.create({
      doc: shown.words,
      extensions: [
        theme,
        editorTheme,
        personTheme,
        changeLook,
        pageLook(shown.path, shown.mono),
        look(shown.path),
        changesOn(shown.quote),
        history(),
        EditorView.lineWrapping,
        EditorView.editorAttributes.of({
          class: `cm-person-${shown.colour}`,
        }),
        EditorView.contentAttributes.of({
          "aria-label": shown.label,
          spellcheck: "false",
        }),
        keymap.of([
          {
            key: "Mod-Enter",
            run: () => {
              shown.onSend();
              return true;
            },
          },
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        EditorView.updateListener.of(({ docChanged, state }) => {
          if (docChanged) shown.onChange(state.doc.toString());
        }),
      ],
    }),
  });
  return () => view.destroy();
}
