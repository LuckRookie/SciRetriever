import { EditorView } from "@codemirror/view";

/**
 * The page the source is written on (page specs “源码的样子”): the author's
 * words in the serif of a book, 46 em wide at most, and what is said to
 * LaTeX small and in the quieter inks. All colours are the theme's own.
 */
const quiet = {
  fontFamily: "var(--mono)",
  fontSize: "0.77em",
  lineHeight: "1",
};
export const editorTheme = EditorView.theme({
  "&": {
    height: "100%",
    color: "var(--fg)",
    backgroundColor: "transparent",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "var(--serif)",
    fontSize: "17.5px",
    lineHeight: "32px",
    fontVariantNumeric: "tabular-nums",
    overflowX: "hidden",
  },
  "&.cm-mono .cm-scroller": {
    fontFamily: "var(--mono)",
    fontSize: "14px",
    lineHeight: "24px",
  },
  ".cm-content": {
    padding: "4px 0 40vh",
    caretColor: "var(--fg)",
    // The words' measure, set here so that `em` is the words' own size.
    "--measure": "46em",
  },
  "&.cm-mono .cm-content": { "--measure": "92ch" },
  // The line runs to the edge, so its ground does; only its words stop.
  ".cm-line": {
    padding: "0 max(28px, calc(100% - var(--measure))) 0 0",
  },
  ".cm-gutters": {
    backgroundColor: "transparent",
    border: "none",
    color: "var(--fg-quiet)",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    minWidth: "56px",
    padding: "0 18px 0 8px",
    fontFamily: "var(--mono)",
    fontSize: "12px",
  },
  ".cm-activeLine, .cm-activeLineGutter": {
    backgroundColor: "var(--hover-soft)",
  },
  ".cm-activeLineGutter": { color: "var(--fg)" },
  ".cm-cursor": { borderLeft: "2px solid var(--fg)", marginLeft: "-1px" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground":
    {
      background: "color-mix(in srgb, var(--blue) 20%, transparent)",
    },
  "&.cm-focused .cm-matchingBracket": {
    backgroundColor: "var(--active)",
    borderRadius: "2px",
  },
  "&.cm-focused .cm-nonmatchingBracket": { backgroundColor: "transparent" },

  "&.cm-words .tex-command": { ...quiet, color: "var(--fg3)" },
  "&.cm-words .tex-code": { ...quiet, color: "var(--fg3)" },
  "&.cm-words .tex-comment": { ...quiet, color: "var(--fg3)" },
  "&.cm-words .tex-math": {
    ...quiet,
    fontSize: "0.83em",
    color: "var(--fg2)",
  },
  "&.cm-words .tex-key": {
    ...quiet,
    color: "var(--blue)",
    borderBottom: "1px solid color-mix(in srgb, var(--blue) 35%, transparent)",
    paddingBottom: "1px",
  },
  "&.cm-words .tex-h1": { fontSize: "19px", fontWeight: "600" },
  "&.cm-words .tex-h2": { fontSize: "18px", fontWeight: "600" },
  "&.cm-words .tex-h3": { fontWeight: "600" },
  "&.cm-mono .tex-command": { color: "var(--fg2)" },
  "&.cm-mono .tex-comment": { color: "var(--fg3)" },
  "&.cm-mono .tex-key": { color: "var(--blue)" },
  "&.cm-mono .tex-h1, &.cm-mono .tex-h2, &.cm-mono .tex-h3": {
    fontWeight: "600",
  },

  ".tex-problem": { padding: "4px 28px 10px 0" },
  ".tex-problem > div": {
    maxWidth: "calc(46 * 17.5px)",
    boxSizing: "border-box",
    padding: "10px 14px",
    borderRadius: "8px",
    background: "var(--status-problem-bg)",
    color: "var(--fg)",
    font: "14px/1.6 var(--sans)",
  },
  ".tex-problem p": { margin: "0 0 2px" },
  ".tex-problem b": { color: "var(--status-problem)", fontWeight: "500" },
  ".tex-problem code": {
    display: "block",
    whiteSpace: "pre-wrap",
    font: "12.5px/1.6 var(--mono)",
    color: "var(--fg2)",
  },

  // The find panel, as the product's own fields and buttons.
  ".cm-panels": {
    backgroundColor: "var(--bg)",
    color: "var(--fg)",
    border: "none",
  },
  ".cm-panels-top": { borderBottom: "1px solid var(--line)" },
  ".cm-panel.cm-search": {
    padding: "6px 40px 8px 24px",
    font: "14px/1.4 var(--sans)",
    "& label": {
      marginInlineEnd: "10px",
      fontSize: "13px",
      color: "var(--fg2)",
      whiteSpace: "nowrap",
    },
    // One cursor at a time here, so there is nothing to select them all for.
    "& [name=select]": { display: "none" },
    "& input[type=checkbox]": { accentColor: "var(--blue)" },
    "& [name=close]": {
      right: "16px",
      top: "8px",
      width: "26px",
      height: "26px",
      fontSize: "18px",
      color: "var(--fg2)",
      cursor: "pointer",
    },
  },
  ".cm-textfield": {
    width: "172px",
    height: "30px",
    boxSizing: "border-box",
    padding: "0 10px",
    border: "1px solid var(--control-border)",
    borderRadius: "6px",
    background: "var(--field-fill)",
    font: "14px/1.4 var(--sans)",
    color: "var(--fg)",
    "&:focus": { outline: "2px solid var(--focus)", outlineOffset: "-1px" },
  },
  ".cm-button": {
    height: "30px",
    padding: "0 11px",
    border: "1px solid var(--control-edge)",
    borderRadius: "6px",
    background: "var(--bg)",
    backgroundImage: "none",
    font: "14px/1.4 var(--sans)",
    color: "var(--fg)",
    "&:active": { backgroundImage: "none", background: "var(--active)" },
  },
  ".cm-searchMatch": { backgroundColor: "var(--hl)" },
  ".cm-searchMatch-selected": { backgroundColor: "var(--hl-current)" },
});
