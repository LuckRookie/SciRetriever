import { EditorView } from "@codemirror/view";

/** Words that came and words that went, in a person's colour: in the history, and as a note proposes them. */
export const changeLook = EditorView.theme({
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
});

/** The one thing to do about a place in the text, in a tooltip beside it. */
export function pressTip(label: string, onPress: () => void) {
  const dom = document.createElement("div"),
    button = document.createElement("button");
  dom.className = "cm-press-tip";
  button.type = "button";
  button.textContent = label;
  // The text keeps the focus, and with it what is chosen.
  button.onmousedown = (event) => event.preventDefault();
  button.onclick = onPress;
  dom.append(button);
  return { dom, offset: { x: 0, y: 6 } };
}
export const pressTipLook = EditorView.theme({
  ".cm-tooltip.cm-press-tip": {
    border: "0",
    borderRadius: "8px",
    backgroundColor: "var(--surface-raised)",
    boxShadow: "0 0 0 1px var(--line), var(--shadow-pop)",
  },
  ".cm-press-tip button": {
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
