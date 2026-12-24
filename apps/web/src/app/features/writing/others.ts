import type * as Y from "yjs";
import {
  EditorSelection,
  StateEffect,
  type Extension,
} from "@codemirror/state";
import {
  EditorView,
  RectangleMarker,
  ViewPlugin,
  layer,
  type LayerMarker,
  type ViewUpdate,
} from "@codemirror/view";
import { markIn } from "./marks.js";
import { PERSON_COLOURS } from "./persons.js";
import type { Cursor } from "./presence.js";

/**
 * The other people's cursors in the file on screen (page specs “别人的光标”).
 * `y-codemirror.next` has some too, but writes their colours in `style`
 * attributes, which the product's CSP refuses, puts them into the text's own
 * lines, and takes the names from the pages themselves.
 */
export interface OtherCursor extends Cursor {
  readonly client_id: number;
  readonly name: string;
  readonly colour: number;
}
/** How long a name stays after its cursor moved. */
const NAME_MS = 2000,
  /** From the top of the text a name has no room above its line. */
  NAME_ROOM = 24;

const setOthers = StateEffect.define<readonly OtherCursor[]>(),
  /** Names came or went: drawn again. */
  named = StateEffect.define<null>();

class CursorMarker implements LayerMarker {
  constructor(
    private readonly of: OtherCursor,
    private readonly at: RectangleMarker,
    private readonly shown: boolean,
    private readonly flipped: boolean,
  ) {}
  eq(other: CursorMarker) {
    return (
      other.at.eq(this.at) &&
      other.of.client_id === this.of.client_id &&
      other.of.name === this.of.name &&
      other.shown === this.shown &&
      other.flipped === this.flipped
    );
  }
  draw() {
    const caret = document.createElement("div"),
      name = document.createElement("span");
    name.textContent = this.of.name;
    caret.append(name);
    this.dress(caret);
    return caret;
  }
  update(caret: HTMLElement, before: CursorMarker) {
    if (
      before.of.client_id !== this.of.client_id ||
      before.of.name !== this.of.name
    )
      return false;
    this.dress(caret);
    return true;
  }
  private dress(caret: HTMLElement) {
    caret.className = `cm-other cm-person-${this.of.colour}`;
    caret.classList.toggle("cm-other-named", this.shown);
    caret.classList.toggle("cm-other-under", this.at.top < NAME_ROOM);
    caret.classList.toggle("cm-other-flipped", this.flipped);
    caret.dataset.client = String(this.of.client_id);
    caret.style.left = `${this.at.left}px`;
    caret.style.top = `${this.at.top}px`;
    caret.style.height = `${this.at.height}px`;
  }
}

/** Where everyone is, and whose names are shown now. */
const others = (text: Y.Text) =>
  ViewPlugin.fromClass(
    class {
      list: readonly OtherCursor[] = [];
      private readonly heads = new Map<number, number>();
      private readonly timers = new Map<
        number,
        ReturnType<typeof setTimeout>
      >();
      constructor(readonly view: EditorView) {}
      at(mark: Cursor["head"]): number | null {
        const index = markIn(text, mark);
        return index === null
          ? null
          : Math.min(index, this.view.state.doc.length);
      }
      isNamed = (client: number) => this.timers.has(client);
      name(client: number) {
        clearTimeout(this.timers.get(client));
        this.timers.set(
          client,
          setTimeout(() => {
            this.timers.delete(client);
            this.view.dispatch({ effects: named.of(null) });
          }, NAME_MS),
        );
      }
      update({ transactions, changes, docChanged }: ViewUpdate) {
        let news = false;
        for (const { effects } of transactions)
          for (const effect of effects)
            if (effect.is(setOthers)) {
              this.list = effect.value;
              news = true;
            }
        if (!news && !docChanged) return;
        const here = new Set<number>();
        for (const { client_id, head } of this.list) {
          const now = this.at(head),
            before = this.heads.get(client_id);
          if (now === null) continue;
          here.add(client_id);
          this.heads.set(client_id, now);
          // Text that came in front of it moves it without its person.
          if (
            before === undefined ||
            now !== (docChanged ? changes.mapPos(before, -1) : before)
          )
            this.name(client_id);
        }
        for (const client of [...this.heads.keys()])
          if (!here.has(client)) this.heads.delete(client);
      }
      destroy() {
        for (const timer of this.timers.values()) clearTimeout(timer);
      }
    },
    {
      eventHandlers: {
        // The layer takes no pointer, so the text under a cursor can be pressed.
        mousemove(event, view) {
          if (!this.list.length) return;
          for (const caret of view.scrollDOM.querySelectorAll<HTMLElement>(
            ".cm-other",
          )) {
            const box = caret.getBoundingClientRect();
            if (
              Math.abs(event.clientX - box.left) > 5 ||
              event.clientY < box.top ||
              event.clientY > box.bottom
            )
              continue;
            this.name(Number(caret.dataset.client));
            view.dispatch({ effects: named.of(null) });
          }
        },
      },
    },
  );

const redrawn = ({ docChanged, viewportChanged, transactions }: ViewUpdate) =>
  docChanged ||
  viewportChanged ||
  transactions.some(({ effects }) =>
    effects.some((effect) => effect.is(setOthers) || effect.is(named)),
  );

/** The other cursors in this text; `tellOthers` says where they are. */
export function otherCursors(text: Y.Text): Extension {
  const plugin = others(text);
  return [
    plugin,
    layer({
      above: true,
      class: "cm-others",
      update: redrawn,
      markers(view) {
        const all = view.plugin(plugin);
        if (!all) return [];
        const width = view.scrollDOM.clientWidth;
        return all.list.flatMap((one) => {
          const head = all.at(one.head);
          if (head === null) return [];
          return RectangleMarker.forRange(
            view,
            "",
            EditorSelection.cursor(head),
          ).map(
            (at) =>
              new CursorMarker(
                one,
                at,
                all.isNamed(one.client_id),
                at.left > width - 120,
              ),
          );
        });
      },
    }),
    layer({
      above: false,
      class: "cm-others",
      update: redrawn,
      markers(view) {
        const all = view.plugin(plugin);
        return (all?.list ?? []).flatMap((one) => {
          const anchor = all!.at(one.anchor),
            head = all!.at(one.head);
          return anchor === null || head === null || anchor === head
            ? []
            : RectangleMarker.forRange(
                view,
                `cm-other-chosen cm-person-${one.colour}`,
                EditorSelection.range(anchor, head),
              );
        });
      },
    }),
  ];
}
export const tellOthers = (view: EditorView, list: readonly OtherCursor[]) =>
  view.dispatch({ effects: setOthers.of(list) });

/** `--person` for what is marked `cm-person-1` and on. */
export const personTheme = EditorView.theme(
  Object.fromEntries(
    Array.from({ length: PERSON_COLOURS }, (_, i) => [
      `.cm-person-${i + 1}`,
      { "--person": `var(--person-${i + 1})` },
    ]),
  ),
);
export const othersTheme = EditorView.theme({
  ".cm-others": { pointerEvents: "none" },
  ".cm-other": {
    width: "2px",
    marginLeft: "-1px",
    backgroundColor: "var(--person)",
    // A name may be wider than what is left of the line.
    "& > span": {
      position: "absolute",
      left: "0",
      bottom: "100%",
      padding: "0 6px",
      borderRadius: "4px 4px 4px 0",
      backgroundColor: "var(--person)",
      color: "var(--person-fg)",
      font: "500 13px/20px var(--sans)",
      whiteSpace: "nowrap",
      opacity: "0",
      transition: "opacity var(--dur-2) var(--ease-out)",
    },
  },
  ".cm-other-named > span": { opacity: "1" },
  ".cm-other-under > span": {
    top: "100%",
    bottom: "auto",
    borderRadius: "0 4px 4px 4px",
  },
  ".cm-other-flipped > span": {
    left: "auto",
    right: "0",
    borderRadius: "4px 4px 0 4px",
  },
  ".cm-other-chosen": {
    backgroundColor: "color-mix(in srgb, var(--person) 20%, transparent)",
  },
});
