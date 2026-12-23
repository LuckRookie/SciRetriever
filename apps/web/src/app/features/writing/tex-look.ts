import { StreamLanguage, syntaxTree } from "@codemirror/language";
import type { StreamParser } from "@codemirror/language";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import type { Extension, Range } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { HEADING_COMMANDS } from "./latex.js";

/**
 * How a `.tex` file looks (page specs “源码的样子”): the author's words as on
 * a page, everything said to LaTeX small and quiet. The look needs to know
 * what an argument is — a title is words, a label is not — which the stock
 * `stex` mode does not say, so `.tex` has this small reader of its own;
 * `.cls`, `.sty` and `.bib` keep `stex`.
 *
 * `names` are ones CodeMirror already knows, for what each means here.
 */
type As = "words" | "code" | "math" | "key" | "h1" | "h2" | "h3";
const names: Record<As | "command" | "comment", string | null> = {
  words: null,
  command: "keyword",
  code: "meta",
  math: "monospace",
  key: "labelName",
  comment: "comment",
  h1: "heading1",
  h2: "heading2",
  h3: "heading3",
};
interface Group {
  readonly as: As;
  readonly close: "}" | "]" | "$" | "$$" | "\\]" | "\\)";
  /** The command whose argument this is, and which argument. */
  readonly of: string | null;
  readonly nth: number;
}
interface State {
  groups: readonly Group[];
  /** A command whose arguments may follow. */
  command: string | null;
  nth: number;
  /** Before `\begin{document}`: what is there is said to LaTeX. */
  preamble: boolean;
  /** An environment set as mathematics, or as it stands. */
  inside: {
    readonly name: string;
    readonly as: "math" | "code";
    /** Groups open before it: what it leaves open ends with it. */
    readonly depth: number;
  } | null;
}
const MATH =
  /^(?:equation|align|alignat|flalign|gather|multline|eqnarray|math|displaymath|subequations)\*?$/u;
const VERBATIM =
  /^(?:verbatim|lstlisting|minted|tikzpicture|pgfplots|filecontents|comment)\*?$/u;
/** Commands whose arguments are names, sizes and files, not words to read. */
const CODE =
  /^(?:documentclass|usepackage|RequirePackage|label|(?:eq|page|auto|name|c|C|v)?ref|bibliography|bibliographystyle|addbibresource|input|include|includeonly|includegraphics|graphicspath|begin|end|url|(?:re)?newcommand|providecommand|def|let|newenvironment|setlength|addtolength|setcounter|[hv]space|pagestyle|thispagestyle|pgfplotsset|usetikzlibrary|hypersetup|geometry|definecolor|color|hyphenation|input|vskip|hskip|rule|resizebox|scalebox|SI|si|num|qty|ce)\*?$/u;
const WORDS_IN_PREAMBLE =
  /^(?:title|author|affiliation|address|institute|date|abstract|keywords|thanks|email)\*?$/u;

function argumentOf(
  state: State,
  command: string,
  nth: number,
  around: As,
): As {
  if (around === "math") return "math";
  const heading = HEADING_COMMANDS.indexOf(command.replace(/\*$/u, ""));
  if (heading >= 0) return heading < 3 ? "h1" : heading === 3 ? "h2" : "h3";
  if (/cite/u.test(command)) return "key";
  if (CODE.test(command)) return "code";
  if (command === "href") return nth === 0 ? "code" : "words";
  if (state.preamble && !WORDS_IN_PREAMBLE.test(command)) return "code";
  return around;
}

const texWords: StreamParser<State> = {
  startState: () => ({
    groups: [],
    command: null,
    nth: 0,
    preamble: false,
    inside: null,
  }),
  // Every change makes new values, so the states can share them.
  copyState: (state) => ({ ...state }),
  blankLine(state) {
    // A paragraph ends here whatever was left open, so one missing brace
    // does not turn the rest of the paper to code.
    if (!state.preamble) {
      state.groups = [];
      if (state.inside) state.inside = { ...state.inside, depth: 0 };
    }
    state.command = null;
  },
  token(stream, state) {
    const current: As =
      state.groups.at(-1)?.as ??
      state.inside?.as ??
      (state.preamble ? "code" : "words");
    const open = (as: As, close: Group["close"]) => {
      state.groups = [
        ...state.groups,
        { as, close, of: state.command, nth: state.nth },
      ];
      state.command = null;
    };
    const shut = () => {
      const group = state.groups.at(-1)!;
      state.groups = state.groups.slice(0, -1);
      state.command = group.of;
      state.nth = group.nth + (group.close === "}" ? 1 : 0);
    };
    /** The quiet of what is said to LaTeX, unless it is within mathematics. */
    const said = current === "math" ? names.math : names.command;
    if (stream.eatSpace()) return null;
    const environment = stream.match(
      /^\\(begin|end)\s*\{([^{}]*)\}/u,
    ) as RegExpMatchArray | null;
    if (environment) {
      const [, which, name] = environment as unknown as [
        string,
        string,
        string,
      ];
      if (which === "end") {
        if (state.inside?.name === name) {
          state.groups = state.groups.slice(0, state.inside.depth);
          state.inside = null;
        }
        if (name === "document") state.preamble = false;
        state.command = null;
        return names.command;
      }
      const depth = state.groups.length;
      if (state.inside?.as !== "code") {
        if (name === "document") state.preamble = false;
        else if (VERBATIM.test(name))
          state.inside = { name, as: "code", depth };
        else if (MATH.test(name)) state.inside = { name, as: "math", depth };
      }
      state.command = "begin";
      state.nth = 1;
      return names.command;
    }
    if (
      state.inside?.as === "code" &&
      state.groups.length === state.inside.depth
    ) {
      stream.next();
      stream.eatWhile(/[^\\]/u);
      return names.code;
    }
    if (stream.eat("%")) {
      stream.skipToEnd();
      return names.comment;
    }
    if (stream.eat("\\")) {
      if (stream.match(/^[A-Za-z@]+\*?/u)) {
        state.command = stream.current().slice(1);
        state.nth = 0;
        if (state.command === "documentclass") state.preamble = true;
        return said;
      }
      const sign = stream.next();
      const top = state.groups.at(-1)?.close;
      if (sign === "[" || sign === "(")
        open("math", sign === "[" ? "\\]" : "\\)");
      else if (
        (sign === "]" && top === "\\]") ||
        (sign === ")" && top === "\\)")
      )
        shut();
      state.command = null;
      return sign === "[" || sign === "(" ? names.math : said;
    }
    if (stream.match(/^\$\$?/u)) {
      const sign = stream.current() as "$" | "$$",
        top = state.groups.at(-1)?.close;
      if (top === "$" || top === "$$") shut();
      else open("math", sign);
      state.command = null;
      return names.math;
    }
    if (stream.eat("{")) {
      open(
        state.command === null
          ? current
          : argumentOf(state, state.command, state.nth, current),
        "}",
      );
      return said;
    }
    if (stream.eat("}")) {
      if (state.groups.at(-1)?.close === "}") shut();
      return said;
    }
    if (state.command !== null && stream.eat("[")) {
      open(current === "math" ? "math" : "code", "]");
      return said;
    }
    if (state.groups.at(-1)?.close === "]" && stream.eat("]")) {
      shut();
      return said;
    }
    state.command = null;
    if (stream.eat("&")) return said;
    if (current === "key" && stream.eat(",")) return names.command;
    stream.next();
    stream.eatWhile(current === "key" ? /[^\\{}%,]/u : /[^\\{}%$&[\]]/u);
    return names[current];
  },
  languageData: { commentTokens: { line: "%" } },
};

const marks: Record<string, Decoration> = Object.fromEntries(
  Object.entries(names).flatMap(([kind, name]) =>
    name ? [[name, Decoration.mark({ class: `tex-${kind}` })]] : [],
  ),
);
/** The look of what is on screen, from the reader's tree. */
const dress = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.read(view);
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      )
        this.decorations = this.read(update.view);
    }
    read(view: EditorView): DecorationSet {
      const ranges: Range<Decoration>[] = [];
      for (const { from, to } of view.visibleRanges)
        syntaxTree(view.state).iterate({
          from,
          to,
          enter: (node) => {
            const mark = marks[node.name];
            if (mark && node.from < node.to)
              ranges.push(mark.range(node.from, node.to));
          },
        });
      return Decoration.set(ranges, true);
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

/** `.tex` as a page of words; every other text file in one width throughout. */
export function look(path: string): Extension {
  if (/\.tex$/iu.test(path)) return [StreamLanguage.define(texWords), dress];
  return /\.(?:cls|sty|bst|bbx|cbx|bib)$/iu.test(path)
    ? StreamLanguage.define(stex)
    : [];
}
