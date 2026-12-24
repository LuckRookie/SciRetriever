import type * as Y from "yjs";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import {
  defaultKeymap,
  indentWithTab,
  toggleComment,
} from "@codemirror/commands";
import { bracketMatching } from "@codemirror/language";
import { search, searchKeymap } from "@codemirror/search";
import {
  Annotation,
  Compartment,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  type Extension,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  WidgetType,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  type ViewUpdate,
} from "@codemirror/view";
import type { WritingProblem } from "@sciretriever/contracts";
import { citingAt, paperStart, type Citing } from "./latex.js";
import { editorTheme } from "./editor-theme.js";
import { markAt, markIndex, type Place } from "./marks.js";
import {
  annotate,
  noteMarks,
  tellNotes,
  underLine,
  type NoteEvents,
  type NoteMarks,
} from "./note-marks.js";
import {
  otherCursors,
  othersTheme,
  personTheme,
  tellOthers,
  type OtherCursor,
} from "./others.js";
import { look } from "./tex-look.js";

/** An error under its line: what is wrong in Chinese, then LaTeX's own words. */
class ProblemWidget extends WidgetType {
  constructor(private readonly problem: WritingProblem) {
    super();
  }
  override eq(other: ProblemWidget) {
    return (
      other.problem.message === this.problem.message &&
      other.problem.original === this.problem.original
    );
  }
  toDOM() {
    // Padding, not margin: the editor measures the box without its margins.
    const room = document.createElement("div"),
      box = document.createElement("div"),
      original = document.createElement("code");
    room.className = "tex-problem";
    box.setAttribute("role", "note");
    if (this.problem.message) {
      // What is wrong in the red; the rest of the sentence explains it.
      const [, wrong, rest] = /^([^，。：；]*)(.*)$/su.exec(
        this.problem.message,
      )!;
      const message = document.createElement("p"),
        said = document.createElement("b");
      said.textContent = wrong!;
      message.append(said, rest!);
      box.append(message);
    }
    original.textContent = this.problem.original;
    box.append(original);
    room.append(box);
    return room;
  }
}
interface PlacedProblem {
  readonly problem: WritingProblem;
  readonly at: number;
}
const setProblems = StateEffect.define<readonly PlacedProblem[]>();
/** The errors as they stand in this text. */
const placeProblems = (
  list: readonly PlacedProblem[],
  { doc }: EditorState,
) => ({
  list,
  drawn: Decoration.set(
    list.map(({ problem, at }) =>
      underLine(doc, at, new ProblemWidget(problem)),
    ),
    true,
  ),
});
const problemField = StateField.define<ReturnType<typeof placeProblems>>({
  create: (state) => placeProblems([], state),
  update(shown, { changes, docChanged, effects, state }) {
    let { list } = shown;
    if (docChanged)
      list = list.map(({ problem, at }) => ({
        problem,
        at: changes.mapPos(at, 1),
      }));
    for (const effect of effects)
      if (effect.is(setProblems)) list = effect.value;
    return list === shown.list ? shown : placeProblems(list, state);
  },
  provide: (field) => EditorView.decorations.from(field, ({ drawn }) => drawn),
});

/** A citation's braces come and go in pairs, so its place has an end. */
const citeBraces = EditorView.inputHandler.of((view, from, to, typed) => {
  if (view.state.readOnly || view.composing || from !== to) return false;
  const before = view.state.sliceDoc(Math.max(0, from - 600), from),
    next = view.state.sliceDoc(from, from + 1);
  const opens =
    typed === "{" &&
    /\\[A-Za-z]*cite[A-Za-z]*\*?(?:\s*\[[^\]]*\]){0,2}$/u.test(before);
  const passes =
    typed === "}" &&
    next === "}" &&
    citingAt(
      (start, end) => view.state.sliceDoc(start, end),
      from,
      view.state.doc.length,
    ) !== null;
  if (!opens && !passes) return false;
  view.dispatch({
    ...(opens ? { changes: { from, insert: "{}" } } : {}),
    selection: { anchor: from + 1 },
    scrollIntoView: true,
    userEvent: "input.type",
  });
  return true;
});

/** Made by the page, not the person: a jump does not open the citation list. */
const jumped = Annotation.define<boolean>();

interface EditorEvents extends NoteEvents {
  /** The cursor moved or the text changed. */
  moved(view: EditorView, changed: boolean): void;
  /** Whether the cursor is in a citation, and whether this was typed there. */
  citing(citing: Citing | null, typed: boolean): void;
  /** A key the citation list may take; true when it did. */
  listKey(key: "up" | "down" | "enter" | "escape"): boolean;
  /** 在成稿中显示. */
  showInPdf(): void;
}
export interface Editor {
  readonly view: EditorView;
  show(
    file: { path: string; text: Y.Text; undo: Y.UndoManager },
    place: Place | null,
  ): void;
  place(): Place | null;
  /** The line the cursor is on, counted from 1. */
  line(): number;
  /** The cursor to a line, in the middle of what is seen. */
  goTo(at: number): void;
  /** The same for a line by its number, the last one when there are fewer. */
  goToLine(line: number): void;
  /** Brings a place in sight; the cursor stays where it is. */
  bring(at: number): void;
  others(list: readonly OtherCursor[]): void;
  problems(list: readonly PlacedProblem[]): void;
  notes(shown: NoteMarks): void;
  /** Asks for a note on what is chosen. */
  annotate(): void;
  mono(on: boolean): void;
  /** Takes the words of a citation's place out for its key. */
  cite(citing: Citing, key: string): void;
  /** `\cite{}` at the cursor, the cursor in it. */
  startCiting(): void;
  destroy(): void;
}

export const phrases = {
  Find: "查找",
  Replace: "替换为",
  next: "下一个",
  previous: "上一个",
  all: "全选",
  "match case": "区分大小写",
  regexp: "正则",
  "by word": "整词",
  replace: "替换",
  "replace all": "全部替换",
  close: "关闭",
  "current match": "当前",
  "replaced match on line $": "已替换第 $ 行的一处",
  "replaced $ matches": "已替换 $ 处",
  "on line": "在第几行",
};

/** `\cite{}` at the cursor, the cursor in it. */
function startCiting(view: EditorView): boolean {
  const { from, to } = view.state.selection.main;
  view.dispatch({
    changes: { from, to, insert: "\\cite{}" },
    selection: { anchor: from + 6 },
    scrollIntoView: true,
    userEvent: "input.type",
  });
  view.focus();
  return true;
}

/** What every file is edited with, whatever its kind. */
function editing(on: EditorEvents, readOnly: boolean): Extension {
  const take = (key: Parameters<EditorEvents["listKey"]>[0]) => ({
    run: () => on.listKey(key),
  });
  return [
    Prec.highest(
      keymap.of([
        { key: "ArrowUp", ...take("up") },
        { key: "ArrowDown", ...take("down") },
        { key: "Enter", ...take("enter") },
        { key: "Tab", ...take("enter") },
        { key: "Escape", run: () => on.listKey("escape") || on.shut() },
        {
          key: "Mod-Enter",
          run: () => {
            on.showInPdf();
            return true;
          },
        },
        { key: "Mod-Shift-c", preventDefault: true, run: startCiting },
        { key: "Mod-/", run: toggleComment },
      ]),
    ),
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightActiveLine(),
    highlightSpecialChars(),
    drawSelection(),
    bracketMatching(),
    search({ top: true }),
    EditorState.phrases.of(phrases),
    EditorState.allowMultipleSelections.of(false),
    EditorState.readOnly.of(readOnly),
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({
      "aria-label": "源码",
      spellcheck: "false",
    }),
    citeBraces,
    problemField,
    noteMarks(on),
    editorTheme,
    keymap.of([
      ...yUndoManagerKeymap,
      ...searchKeymap,
      ...defaultKeymap,
      indentWithTab,
    ]),
    EditorView.updateListener.of((update: ViewUpdate) => {
      if (!update.docChanged && !update.selectionSet) return;
      on.moved(update.view, update.docChanged);
      if (update.transactions.some((one) => one.annotation(jumped)))
        return on.citing(null, false);
      const { main } = update.state.selection;
      on.citing(
        main.empty && !readOnly
          ? citingAt(
              (from, to) => update.state.sliceDoc(from, to),
              main.head,
              update.state.doc.length,
            )
          : null,
        update.transactions.some(
          (one) => one.isUserEvent("input") || one.isUserEvent("delete"),
        ),
      );
    }),
  ];
}

/** `.tex` as a page of words unless all is asked in one width; the rest always is. */
export const pageLook = (path: string, mono: boolean) =>
  EditorView.editorAttributes.of({
    class: mono || !/\.tex$/iu.test(path) ? "cm-mono" : "cm-words",
  });

/**
 * An editor's place, in a shadow root: the product's CSP refuses the `<style>`
 * CodeMirror would add to the page, while in a shadow root it adopts style
 * sheets instead. The theme's variables come in by inheritance.
 */
export function shadowParent(host: HTMLElement) {
  const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  root.replaceChildren();
  const parent = document.createElement("div");
  parent.style.height = "100%";
  root.append(parent);
  return { root, parent };
}

export function createEditor(
  host: HTMLElement,
  readOnly: boolean,
  on: EditorEvents,
): Editor {
  const mono = new Compartment();
  let monoOn = false,
    shown: { text: Y.Text } | null = null;
  const view = new EditorView({
    ...shadowParent(host),
    state: EditorState.create({ doc: "" }),
  });
  const page = (path: string) => pageLook(path, monoOn);
  let path = "";
  const goTo = (at: number) => {
    const line = view.state.doc.lineAt(
      Math.min(Math.max(0, at), view.state.doc.length),
    );
    const indent = /^\s*/u.exec(line.text)![0].length;
    view.dispatch({
      selection: { anchor: line.from + indent },
      effects: EditorView.scrollIntoView(line.from, { y: "center" }),
      annotations: jumped.of(true),
    });
    view.focus();
  };
  return {
    view,
    show(file, place) {
      shown = file;
      path = file.path;
      const words = file.text.toString();
      // Opened for the first time: at the paper, not at what sets LaTeX up.
      const first = /\.tex$/iu.test(path) ? paperStart(words) : 0;
      const head = place ? markIndex(file.text, place.head) : first;
      view.setState(
        EditorState.create({
          doc: words,
          selection: { anchor: head },
          extensions: [
            editing(on, readOnly),
            mono.of(page(path)),
            look(path),
            yCollab(file.text, null, { undoManager: file.undo }),
            otherCursors(file.text),
            othersTheme,
            personTheme,
          ],
        }),
      );
      const top = place ? markIndex(file.text, place.top) : first;
      // Measured from the line's first letters, which stand lower than the
      // line itself: the margin takes in the whole of it.
      if (top)
        view.dispatch({
          effects: EditorView.scrollIntoView(top, { y: "start", yMargin: 14 }),
          annotations: jumped.of(true),
        });
      // Ready to write in, unless something else on the page is in use.
      if (!place && document.activeElement === document.body) view.focus();
    },
    place() {
      if (!shown) return null;
      const top = view.lineBlockAtHeight(
        view.scrollDOM.scrollTop - view.documentPadding.top,
      ).from;
      return {
        head: markAt(shown.text, view.state.selection.main.head),
        top: markAt(shown.text, top),
      };
    },
    line: () => view.state.doc.lineAt(view.state.selection.main.head).number,
    goTo,
    goToLine(line) {
      const { doc } = view.state;
      goTo(doc.line(Math.max(1, Math.min(line, doc.lines))).from);
    },
    bring: (at) =>
      view.dispatch({
        effects: EditorView.scrollIntoView(
          Math.min(at, view.state.doc.length),
          { y: "center" },
        ),
      }),
    others: (list) => tellOthers(view, list),
    problems(list) {
      const length = view.state.doc.length;
      view.dispatch({
        effects: setProblems.of(
          list.map((item) => ({ ...item, at: Math.min(item.at, length) })),
        ),
      });
    },
    notes: (shown) => tellNotes(view, shown),
    annotate: () => void annotate(view, on),
    mono(on_) {
      monoOn = on_;
      if (shown) view.dispatch({ effects: mono.reconfigure(page(path)) });
    },
    cite(citing, key) {
      view.dispatch({
        changes: {
          from: citing.from,
          to: citing.to,
          insert: citing.closed ? key : `${key}}`,
        },
        selection: { anchor: citing.from + key.length },
        annotations: jumped.of(true),
        userEvent: "input.complete",
      });
      view.focus();
    },
    startCiting: () => void startCiting(view),
    destroy: () => view.destroy(),
  };
}
