import {
  Compartment,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  type Range,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  WidgetType,
  drawSelection,
  highlightSpecialChars,
  keymap,
  lineNumbers as numbered,
  showTooltip,
  type DecorationSet,
} from "@codemirror/view";
import { defaultKeymap } from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";
import type { WritingChange } from "@sciretriever/contracts";
import { pageLook, phrases, shadowParent } from "./editor.js";
import { editorTheme } from "./editor-theme.js";
import {
  lineNumbers,
  shownText,
  unchangedLines,
  type ChangedPlace,
} from "./history.js";
import { personTheme } from "./others.js";
import { look } from "./tex-look.js";

/**
 * A file's changes to read (page specs “历史”): what it was and what it
 * became as one text, in the look of the source. What was deleted is in the
 * text itself, so it can be found and copied.
 */
export interface ChangesView {
  readonly places: readonly ChangedPlace[];
  /** Brings a place in sight and marks it; null marks none. */
  go(place: number | null): void;
  mono(on: boolean): void;
  destroy(): void;
}
interface Shown {
  readonly path: string;
  readonly changes: readonly WritingChange[];
  /** Null where nobody knows. */
  readonly personOf: (account: string) => {
    readonly name: string;
    readonly colour: number;
  };
  readonly mono: boolean;
  /** Left out for a person who may not write. */
  readonly takeBack?: (place: ChangedPlace) => void;
  readonly onPlace: (place: number | null) => void;
}

const unfold = StateEffect.define<number>(),
  choose = StateEffect.define<number | null>();

class FoldedLines extends WidgetType {
  constructor(
    private readonly words: string,
    private readonly at: number,
  ) {
    super();
  }
  override eq(other: FoldedLines) {
    return other.words === this.words && other.at === this.at;
  }
  toDOM(view: EditorView) {
    const row = document.createElement("div"),
      button = document.createElement("button");
    row.className = "cm-unchanged";
    button.type = "button";
    button.textContent = this.words;
    button.onclick = () => view.dispatch({ effects: unfold.of(this.at) });
    row.append(button);
    return row;
  }
}
/** A change of nothing but blanks and line breaks would not be seen. */
class LineBreak extends WidgetType {
  override eq() {
    return true;
  }
  toDOM() {
    const sign = document.createElement("span");
    sign.textContent = "↵";
    return sign;
  }
}

function folding(text: string, places: readonly ChangedPlace[]) {
  return StateField.define<DecorationSet>({
    create({ doc }) {
      return Decoration.set(
        unchangedLines(text, places).map(({ first, last }) => {
          const where = !first
              ? "前面"
              : last === doc.lines - 1
                ? "后面"
                : "中间",
            from = doc.line(first + 1).from;
          return Decoration.replace({
            widget: new FoldedLines(
              `${where} ${last - first + 1} 行没有改动`,
              from,
            ),
            block: true,
          }).range(from, doc.line(last + 1).to);
        }),
      );
    },
    update(folds, { effects }) {
      for (const effect of effects)
        if (effect.is(unfold))
          folds = folds.update({ filter: (from) => from !== effect.value });
      return folds;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
}

function changeMarks(
  runs: ReturnType<typeof shownText>["runs"],
  personOf: Shown["personOf"],
): DecorationSet {
  const marks: Range<Decoration>[] = [];
  for (const { kind, text, by, from, to } of runs) {
    if (kind === "keep" || from === to) continue;
    const person = by === null ? null : personOf(by),
      did = kind === "insert" ? "加的" : "删的",
      style = `${kind === "insert" ? "cm-came" : "cm-gone"} ${person ? `cm-person-${person.colour}` : ""}`;
    marks.push(
      Decoration.mark({
        class: style,
        attributes: { title: `${person?.name ?? "不知道是谁"} ${did}` },
      }).range(from, to),
    );
    if (!text.trim())
      marks.push(
        Decoration.widget({ widget: new LineBreak(), side: 1 }).range(from),
      );
  }
  return Decoration.set(marks, true);
}

/** The place that was pressed or gone to, with what can be done about it beside. */
const chosenPlace = (
  places: readonly ChangedPlace[],
  takeBack: Shown["takeBack"],
) =>
  StateField.define<number | null>({
    create: () => null,
    update(chosen, { effects }) {
      for (const effect of effects)
        if (effect.is(choose)) chosen = effect.value;
      return chosen;
    },
    provide: (field) => [
      // Lowest of all: around every run of the place.
      Prec.lowest(
        EditorView.decorations.from(field, (chosen) => {
          const place = chosen === null ? undefined : places[chosen];
          return place
            ? Decoration.set(
                Decoration.mark({ class: "cm-chosen-change" }).range(
                  place.from,
                  place.to,
                ),
              )
            : Decoration.none;
        }),
      ),
      showTooltip.from(field, (chosen) => {
        const place = chosen === null ? undefined : places[chosen];
        return place && takeBack
          ? {
              pos: place.from,
              above: true,
              create: () => {
                const dom = document.createElement("div"),
                  button = document.createElement("button");
                dom.className = "cm-take-back";
                button.type = "button";
                button.textContent = "撤回这处改动";
                button.onclick = () => takeBack(place);
                dom.append(button);
                return { dom };
              },
            }
          : null;
      }),
    ],
  });

const theme = EditorView.theme({
  ".cm-content": { cursor: "text" },
  ".cm-came": {
    backgroundColor: "var(--status-done-bg)",
    textDecoration: "underline 2px var(--person, var(--fg3))",
    textUnderlineOffset: "5px",
    textDecorationSkipInk: "none",
  },
  ".cm-gone, &.cm-words .cm-gone *, &.cm-mono .cm-gone *": {
    color: "var(--fg3)",
    borderBottomColor: "transparent",
  },
  ".cm-gone": {
    textDecoration: "line-through 1.5px var(--person, var(--fg3))",
  },
  ".cm-chosen-change": {
    borderRadius: "2px",
    outline: "1.5px solid var(--fg3)",
    outlineOffset: "2px",
  },
  ".cm-unchanged": {
    padding: "6px 28px 6px 0",
    lineHeight: "1.5",
  },
  ".cm-unchanged button": {
    padding: "2px 10px",
    border: "0",
    borderRadius: "6px",
    background: "var(--tag-bg)",
    color: "var(--fg2)",
    font: "13px/1.5 var(--sans)",
    cursor: "pointer",
    "&:hover": { background: "var(--active)" },
    "&:focus-visible": { outline: "2px solid var(--focus)" },
  },
  ".cm-tooltip.cm-take-back": {
    marginBottom: "6px",
    border: "0",
    borderRadius: "8px",
    backgroundColor: "var(--surface-raised)",
    boxShadow: "0 0 0 1px var(--line), var(--shadow-pop)",
  },
  ".cm-take-back button": {
    height: "30px",
    padding: "0 11px",
    border: "0",
    borderRadius: "8px",
    background: "transparent",
    color: "var(--fg)",
    font: "14px/1.4 var(--sans)",
    cursor: "pointer",
    "&:hover": { background: "var(--hover)" },
    "&:focus-visible": { outline: "2px solid var(--focus)" },
  },
});

export function createChangesView(
  host: HTMLElement,
  shown: Shown,
): ChangesView {
  const { text, runs, places } = shownText(shown.changes),
    numbers = lineNumbers(runs),
    mono = new Compartment(),
    chosen = chosenPlace(places, shown.takeBack);
  const view = new EditorView({
    ...shadowParent(host),
    state: EditorState.create({
      doc: text,
      extensions: [
        numbered({
          formatNumber: (line) => String(numbers[line - 1] ?? ""),
        }),
        highlightSpecialChars(),
        drawSelection(),
        search({ top: true }),
        EditorState.phrases.of(phrases),
        EditorState.readOnly.of(true),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({
          "aria-label": "那时的改动",
          spellcheck: "false",
        }),
        editorTheme,
        personTheme,
        theme,
        mono.of(pageLook(shown.path, shown.mono)),
        look(shown.path),
        folding(text, places),
        chosen,
        // Low: around the look's own marks, so each change is one line of ink.
        Prec.low(EditorView.decorations.of(changeMarks(runs, shown.personOf))),
        keymap.of([...searchKeymap, ...defaultKeymap]),
        EditorView.domEventHandlers({
          click(event, self) {
            const at = (event.target as Element).closest(".cm-came, .cm-gone")
              ? self.posAtCoords({ x: event.clientX, y: event.clientY })
              : null;
            const place =
              at === null
                ? -1
                : places.findIndex(({ from, to }) => from <= at && at <= to);
            tell(place < 0 ? null : place);
          },
        }),
      ],
    }),
  });
  const tell = (place: number | null) => {
    if (view.state.field(chosen) === place) return;
    view.dispatch({ effects: choose.of(place) });
    shown.onPlace(place);
  };
  const bring = ({ from }: ChangedPlace) =>
    view.dispatch({
      effects: EditorView.scrollIntoView(from, { y: "center" }),
    });
  if (places[0]) bring(places[0]);
  return {
    places,
    go(place) {
      if (place !== null) bring(places[place]!);
      tell(place);
    },
    mono: (on) =>
      view.dispatch({
        effects: mono.reconfigure(pageLook(shown.path, on)),
      }),
    destroy: () => view.destroy(),
  };
}
