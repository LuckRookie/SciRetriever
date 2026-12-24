import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import {
  EditorState,
  Prec,
  StateField,
  type Range,
  type Text,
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
import { seen, wordRuns } from "./word-changes.js";

class GoneWords extends WidgetType {
  constructor(
    private readonly words: string,
    private readonly look: string,
  ) {
    super();
  }
  override eq(other: GoneWords) {
    return other.words === this.words && other.look === this.look;
  }
  toDOM() {
    const words = document.createElement("span");
    words.className = `cm-gone ${this.look}`;
    words.textContent = this.words;
    return words;
  }
}

/** The quoted words as they are being changed: what went is struck through where it was, what came is marked. */
function changesOn(quote: string, colour: number) {
  const look = `cm-person-${colour}`,
    came = Decoration.mark({ class: `cm-came ${look}` });
  const drawn = (doc: Text) => {
    const marks: Range<Decoration>[] = [];
    let at = 0;
    const runs = wordRuns(quote, doc.toString());
    for (const [i, { kind, text }] of runs.entries()) {
      if (kind === "delete")
        marks.push(
          Decoration.widget({
            widget: new GoneWords(
              seen(text),
              runs[i + 1]?.kind === "insert" ? `${look} cm-gone-for` : look,
            ),
            side: -1,
          }).range(at),
        );
      else {
        if (kind === "insert") marks.push(came.range(at, at + text.length));
        at += text.length;
      }
    }
    return Decoration.set(marks);
  };
  return StateField.define<DecorationSet>({
    create: ({ doc }) => drawn(doc),
    update: (marks, { docChanged, newDoc }) =>
      docChanged ? drawn(newDoc) : marks,
    provide: (field) => Prec.low(EditorView.decorations.from(field)),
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
  ".cm-gone-for": { marginInlineEnd: "0.25em" },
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
        changesOn(shown.quote, shown.colour),
        history(),
        EditorView.lineWrapping,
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
