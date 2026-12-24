import { posix } from "node:path";
import type { WritingAgentManuscript } from "@sciretriever/contracts";
import { withoutComments } from "../../writing/latex.js";
import { ReadProblem } from "../agent-arguments.js";
import { clip } from "../agent-tool.js";
import { named } from "../read/voice.js";

export interface TextFile {
  readonly file_id: string;
  readonly path: string;
  readonly text: string;
}
interface Line {
  readonly file: TextFile;
  /** From 1. */
  readonly number: number;
  readonly text: string;
  /** Without its comment. */
  readonly code: string;
}

/** Lines in the order they are read, of one file or of several. */
export class Run {
  readonly text: string;
  readonly code: string;
  readonly starts: readonly number[];
  private readonly codeStarts: readonly number[];
  constructor(readonly lines: readonly Line[]) {
    [this.text, this.starts] = joined(lines.map((line) => line.text));
    [this.code, this.codeStarts] = joined(lines.map((line) => line.code));
  }
  /** Which line a place in `text` is in, and one in `code`. */
  at(place: number): number {
    return lineOf(this.starts, place);
  }
  atCode(place: number): number {
    return lineOf(this.codeStarts, place);
  }
  slice(from: number, to: number): Run {
    return new Run(this.lines.slice(from, to));
  }
  get files(): number {
    return new Set(this.lines.map((line) => line.file)).size;
  }
}
function joined(texts: readonly string[]): [string, readonly number[]] {
  const starts: number[] = [];
  let at = 0;
  for (const text of texts) {
    starts.push(at);
    at += text.length + 1;
  }
  return [texts.join("\n"), starts];
}
/** The last start at or before a place. */
function lineOf(starts: readonly number[], place: number): number {
  let [low, high] = [0, starts.length - 1];
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (starts[middle]! <= place) low = middle;
    else high = middle - 1;
  }
  return low;
}

interface Section {
  /** As LaTeX counts, “2.1” or “A.1”; “*1” for the first that has no number, “0” before all. */
  readonly number: string;
  readonly depth: number;
  readonly title: string;
  /** With those below it, in `whole`. */
  readonly run: Run;
}

const ENTERS =
  /\\(?:(input|include|subfile)(?![A-Za-z])\s*(?:\{([^{}]+)\}|([^\s{}\\]+))|(?:sub)?import\*?\s*\{([^{}]*)\}\s*\{([^{}]+)\})/gu;
const HEADING =
  /\\(?:(part|chapter|section|subsection|subsubsection)(?![A-Za-z])(\*?)\s*(?:\[[^\]]{0,500}\]\s*)?\{|(appendix)(?![A-Za-z]))/gu;
const LEVELS = ["chapter", "section", "subsection", "subsubsection"];

export const linesOf = (file: TextFile): readonly Line[] => {
  const code = /\.(?:tex|cls|sty)$/iu.test(file.path)
    ? withoutComments(file.text).split("\n")
    : null;
  return file.text.split("\n").map((text, i) => ({
    ...{ file, number: i + 1, text },
    code: code?.[i] ?? text,
  }));
};

/** A manuscript as it is read: its files in the order LaTeX takes them, and its sections. */
export class Draft {
  readonly texts: readonly TextFile[];
  readonly main: TextFile | undefined;
  /** All that the main file leads to; every `.tex` file while there is none. */
  readonly whole: Run;
  readonly sections: readonly Section[];
  constructor(readonly read: WritingAgentManuscript) {
    const paths = new Map(
      read.manuscript.files.map((file) => [file.file_id, file.path]),
    );
    this.texts = read.texts.flatMap(({ file_id, text }) => {
      const path = paths.get(file_id);
      return path ? { file_id, path, text } : [];
    });
    this.main = this.texts.find(
      (file) => file.file_id === read.manuscript.main_file,
    );
    this.whole = new Run(this.main ? this.follow() : this.tex.flatMap(linesOf));
    this.sections = this.outline();
  }
  get tex(): readonly TextFile[] {
    return this.texts.filter((file) => /\.tex$/iu.test(file.path));
  }

  private follow(): readonly Line[] {
    const seen = new Set<TextFile>(),
      root = posix.dirname(this.main!.path),
      lines: Line[] = [];
    // Kept by hand: a manuscript can nest its files as deep as it likes.
    const open: { readonly of: readonly Line[]; at: number }[] = [];
    const enter = (file: TextFile | undefined) => {
      if (!file || seen.has(file)) return;
      seen.add(file);
      open.push({ of: linesOf(file), at: 0 });
    };
    enter(this.main);
    for (let top; (top = open.at(-1)); ) {
      const line = top.of[top.at++];
      if (!line) {
        open.pop();
        continue;
      }
      lines.push(line);
      const own = posix.dirname(line.file.path);
      const entered = [...line.code.matchAll(ENTERS)].map(
        ([, , braced, bare, folder, inner]) =>
          this.named(
            folder === undefined
              ? (braced ?? bare!).trim()
              : posix.join(folder.trim(), inner!.trim()),
            [root, own, "."],
          ),
      );
      for (const file of entered.reverse()) enter(file);
    }
    return lines;
  }
  private named(name: string, folders: readonly string[]) {
    for (const folder of folders)
      for (const path of [name, `${name}.tex`]) {
        const place = posix.join(folder, path),
          file = this.texts.find((one) => one.path === place);
        if (file) return file;
      }
    return undefined;
  }

  private outline(): readonly Section[] {
    const { code, lines } = this.whole,
      found: { number: string; depth: number; title: string; from: number }[] =
        [],
      marks = [...code.matchAll(HEADING)],
      top = marks.some(([, name]) => name === "chapter") ? 0 : 1,
      counts = [0, 0, 0, 0];
    let [parts, unnumbered] = [0, 0],
      appendix = false;
    for (const { 0: all, 1: name, 2: star, 3: turn, index } of marks) {
      if (turn) {
        appendix = true;
        counts.fill(0);
        continue;
      }
      const title = braced(code, index + all.length);
      if (title === null) continue;
      const level = LEVELS.indexOf(name!);
      let number: string;
      if (star) number = `*${++unnumbered}`;
      else if (level < 0) number = `P${++parts}`;
      else {
        counts[level]!++;
        counts.fill(0, level + 1);
        const [first = 0, ...rest] = counts.slice(
          Math.min(top, level),
          level + 1,
        );
        number = [
          appendix && first > 0 && first <= 26
            ? String.fromCharCode(64 + first)
            : first,
          ...rest,
        ].join(".");
      }
      found.push({
        ...{ number, title: clip(named(title), 200) },
        depth: Math.max(0, level - top + 1),
        from: this.whole.atCode(index),
      });
    }
    const upTo = (from: number, to: number) => {
      // The line that leads to the next file belongs to no section.
      const idle = ({ code }: Line) => !code.replace(ENTERS, "").trim();
      while (to > from + 1 && idle(lines[to - 1]!)) to--;
      return this.whole.slice(from, to);
    };
    const before = found[0]?.from ?? 0;
    return [
      ...(before
        ? [
            {
              ...{ number: "0", depth: 0, run: upTo(0, before) },
              title: "（第一个标题之前：导言区、题名、摘要等）",
            },
          ]
        : []),
      ...found.map(({ from, ...section }, i) => {
        const next = found.find((s, j) => j > i && s.depth <= section.depth);
        return { ...section, run: upTo(from, next?.from ?? lines.length) };
      }),
    ];
  }

  /** By number, title or part of a title. */
  section(value: string): Section {
    const flat = (title: string) =>
        title.toLowerCase().replace(/[\s{}\\$]+/gu, ""),
      wanted = flat(value.replace(/^\s*(?:§|section\b|第)|节\s*$/giu, "")),
      whole = flat(value),
      by = (is: (section: Section) => boolean) => this.sections.filter(is),
      ways = [
        by((s) => s.number.toLowerCase() === wanted),
        by((s) => flat(s.title) === whole),
        by((s) => whole !== "" && flat(s.title).includes(whole)),
      ],
      found = ways.find((some) => some.length) ?? [];
    if (found.length === 1) return found[0]!;
    if (found.length)
      throw new ReadProblem(
        `有 ${found.length} 节对得上，section 写前面的序号：`,
        found.map(sectionLine).join("\n"),
      );
    throw new ReadProblem(
      this.sections.length
        ? `没有“${value.slice(0, 100)}”这一节。有的是：`
        : "这份稿件里没有认出分节的标题。用 file 和 lines 读。",
      this.sections.slice(0, 80).map(sectionLine).join("\n"),
    );
  }

  /** A file by its path, or by as much of its end as names just one. */
  file(value: string): { readonly file_id: string; readonly path: string } {
    const wanted = value.replace(/^\.?\/+/u, "").toLowerCase(),
      { files } = this.read.manuscript,
      ways = [
        files.filter((f) => f.path === value),
        files.filter((f) => f.path.toLowerCase() === wanted),
        files.filter((f) => `/${f.path.toLowerCase()}`.endsWith(`/${wanted}`)),
        files.filter((f) =>
          `/${f.path.toLowerCase()}`.endsWith(`/${wanted}.tex`),
        ),
      ],
      found = ways.find((some) => some.length) ?? [];
    if (found.length === 1 && found[0]!.kind === "text") return found[0]!;
    throw new ReadProblem(
      found.length === 1
        ? "这个文件是图或附件，不是文字，这里读不了。"
        : `${found.length ? `有 ${found.length} 个文件对得上` : `没有“${value.slice(0, 100)}”这个文件`}，file 写完整的路径。文字文件有：`,
      found.length === 1
        ? ""
        : (found.length ? found : files.filter((f) => f.kind === "text"))
            .slice(0, 80)
            .map((f) => named(f.path))
            .join("\n"),
    );
  }
}

/** What stands in braces from `at` on, up to the one that closes them. */
function braced(source: string, at: number): string | null {
  let depth = 1;
  for (let i = at; i < Math.min(source.length, at + 1_000); i++) {
    if (source[i] === "\\") i++;
    else if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(at, i);
  }
  return null;
}

/** Words and Chinese characters, about: no commands, keys or labels. */
const wordsIn = (code: string): number =>
  code
    .replace(
      /\\(?:[A-Za-z]{0,40}(?:cite|ref)[A-Za-z]{0,40}|label|begin|end|input|include|includegraphics|bibliography|bibliographystyle|usepackage|documentclass)\*?\s*(?:\[[^\]]{0,500}\]\s*)*\{[^{}]*\}|\\[A-Za-z]+/gu,
      " ",
    )
    .match(
      /\p{sc=Han}|(?:(?!\p{sc=Han})[\p{L}\p{N}])+(?:['’-](?:(?!\p{sc=Han})[\p{L}\p{N}])+)*/gu,
    )?.length ?? 0;

/** From where to where these lines go. */
function spanOf({ lines }: Run): string {
  const [first, last] = [lines[0]!, lines.at(-1)!],
    path = (line: Line) => named(line.file.path);
  return first.file === last.file
    ? `${path(first)} ${first.number}–${last.number}`
    : `${path(first)} ${first.number} – ${path(last)} ${last.number}`;
}
export const sectionLine = ({ number, depth, title, run }: Section): string =>
  `${"  ".repeat(depth)}${number} ${title} · ${spanOf(run)} · 约 ${wordsIn(run.code)} 字`;
