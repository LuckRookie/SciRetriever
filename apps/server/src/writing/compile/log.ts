import { posix } from "node:path";
import type { WritingProblem } from "@sciretriever/contracts";
import { explain } from "./explain.js";
import { manuscriptPath } from "./paths.js";

const PROBLEMS_MAX = 200;
const ORIGINAL_MAX = 600;

interface Manuscript {
  readonly mainFile: string;
  /** Every file's path, with its content when it is text. */
  readonly files: ReadonlyMap<string, string | null>;
}
interface CompileLogs {
  /** The TeX log, written with `-file-line-error` and unwrapped lines. */
  readonly log: string;
  /** The BibTeX or Biber log; empty when neither ran. */
  readonly bibliography: string;
}
export interface LogReading {
  readonly problems: readonly WritingProblem[];
  /** An error lies in a file an earlier compile generated, such as `main.toc`. */
  readonly generatedFileFailed: boolean;
}
interface Place {
  readonly file: string | null;
  readonly line: number | null;
}
const NOWHERE: Place = { file: null, line: null };

const ERROR = /^(?:(.+?):(\d+): |! ?)(\s*\S.*)$/u;
const CONTEXT = /^(?:l\.(\d+) |<\*> (.+))/u;
const WARNING = /^(LaTeX(?: Font)?|(?:Package|Class) \S+) Warning: (.*)$/u;
const BOX = /^(Over|Under)full \\[hv]box /u;
/** Said again after the ones that name a place, or settled by the next run. */
const SUMMARY =
  /There were |[Rr]erun|\(re\)run|Some font shapes|Empty bibliography/u;
const UNSETTLED = /^(?:LaTeX|Package \S+) Warning: (?:Citation|Reference) /u;
const FATAL = /^(?:Emergency stop\.|==> Fatal error occurred)/u;

/** What went wrong in one compile, errors first, each said once. */
export function readLogs(
  logs: CompileLogs,
  manuscript: Manuscript,
): LogReading {
  const reader = new LogReader(manuscript);
  reader.tex(logs.log);
  reader.bibliography(logs.bibliography);
  return reader.result();
}

class LogReader {
  private readonly directory: string;
  private readonly names: readonly string[];
  private readonly found = new Map<string, WritingProblem>();
  /** Files open at this point of the log; "" is a parenthesis in the text. */
  private open: string[] = [];
  private generatedFileFailed = false;

  constructor(private readonly manuscript: Manuscript) {
    this.directory = posix.dirname(manuscript.mainFile);
    this.names = [...manuscript.files.keys()]
      .map((path) => posix.relative(this.directory, path))
      .sort((a, b) => b.length - a.length);
  }

  result(): LogReading {
    const all = [...this.found.values()],
      real = all.filter(
        ({ severity, original }) =>
          severity === "error" && !FATAL.test(original),
      ),
      errors = real.length
        ? real
        : all.filter(({ severity }) => severity === "error"),
      // After an error latexmk stops before the runs that settle these.
      warnings = all.filter(
        ({ severity, original }) =>
          severity === "warning" &&
          !(errors.length && UNSETTLED.test(original)),
      );
    return {
      problems: [...errors, ...warnings].slice(0, PROBLEMS_MAX),
      generatedFileFailed: this.generatedFileFailed,
    };
  }

  tex(log: string) {
    const lines = log.split(/\r?\n/u);
    for (let i = 0; i < lines.length; ) {
      const line = lines[i]!,
        error = this.startsError(line);
      if (error) i = this.error(lines, i, error);
      else if (WARNING.test(line)) i = this.warning(lines, i);
      else if (BOX.test(line)) i = this.box(lines, i);
      else {
        if (/^Missing character: (?!.*nullfont)/u.test(line))
          this.missingCharacter(line);
        else this.parentheses(line);
        i++;
      }
    }
  }

  private startsError(line: string) {
    const match = ERROR.exec(line),
      name = match?.[1];
    return name === undefined ||
      name.startsWith("/") ||
      /\.\w+$/u.test(name) ||
      this.inManuscript(name)
      ? match
      : null;
  }
  private inManuscript(name: string): string | null {
    const path = manuscriptPath(name, this.directory);
    return path !== null && this.manuscript.files.has(path) ? path : null;
  }

  private parentheses(line: string) {
    for (let at = 0; at < line.length; at++) {
      if (line[at] === ")") this.open.pop();
      if (line[at] !== "(") continue;
      const start = line.startsWith("./", at + 1) ? at + 3 : at + 1,
        rest = line.slice(start),
        name =
          this.names.find(
            (known) =>
              rest.startsWith(known) &&
              /^(?:$|[\s()[{<])/u.test(rest.slice(known.length)),
          ) ??
          /^(?:\.{0,2}\/[^\s()]*|[^\s()]+\.\w+(?=$|[\s()]))/u.exec(rest)?.[0];
      this.open.push(name ?? "");
      if (name) at = start + name.length - 1;
    }
  }

  private error(
    lines: readonly string[],
    start: number,
    match: RegExpExecArray,
  ) {
    let message = match[3]!.trim(),
      i = start + 1;
    for (; /^(?:\s{5,}|\([\w-]+\)\s)\s*\S/u.test(lines[i] ?? ""); i++)
      message += ` ${lines[i]!.replace(/^\([\w-]+\)/u, "").trim()}`;
    // The lines up to `l.12 …` show where TeX was; help follows, to a blank line.
    let first: string | null = null,
      place: string | null = null,
      number: number | null = null,
      ended: string | null = null;
    for (let j = i; j < Math.min(lines.length, i + 40); j++) {
      const line = lines[j]!;
      if (this.startsError(line)) {
        i = j;
        break;
      }
      if (
        !line.trim() ||
        /^(?:See the |Type {2}|For immediate|Enter file)/u.test(line)
      )
        continue;
      first ??= line.trim();
      const context = CONTEXT.exec(line);
      if (!context) continue;
      place = line.trim();
      // The end of a file is noticed once it is closed.
      ended = context[2]?.trim() ?? null;
      number = context[1] === undefined ? null : Number(context[1]);
      i = j + 2;
      while (i < lines.length && lines[i]!.trim()) i++;
      break;
    }
    const runaway = /^Runaway argument/u.test(lines[start - 2] ?? "")
        ? lines[start - 1]!
        : null,
      raw = match[1] ?? ended,
      at = this.locate(
        raw,
        match[2] === undefined ? number : Number(match[2]),
        message,
        runaway,
      ),
      culprit = /\\(?:[A-Za-z@]+|.)$/u.exec(first ?? "")?.[0] ?? null;
    if (raw !== null) {
      const path = manuscriptPath(raw, this.directory);
      if (path !== null && !this.manuscript.files.has(path))
        this.generatedFileFailed = true;
    }
    this.add(
      "error",
      at,
      place && !FATAL.test(message) ? `${message}\n${place}` : message,
      explain(message, culprit),
    );
    return i;
  }
  private warning(lines: readonly string[], start: number) {
    let text = lines[start]!,
      i = start + 1;
    for (; lines[i]?.trim(); i++)
      text += ` ${lines[i]!.replace(/^\([\w-]+\)/u, "").trim()}`;
    if (SUMMARY.test(text)) return i;
    const line = /on input line (\d+)/u.exec(text)?.[1],
      label = /Label `(.+)' multiply defined/u.exec(text)?.[1],
      file = this.current();
    this.add(
      "warning",
      label !== undefined
        ? this.search(`\\label{${label}}`, 1)
        : { file, line: file && line ? Number(line) : null },
      text,
      explain(text, null),
    );
    return i;
  }

  private box(lines: readonly string[], start: number) {
    const text = lines[start]!;
    if (text.startsWith("Over")) {
      const line = /at lines? (\d+)/u.exec(text)?.[1],
        file = this.current();
      this.add(
        "warning",
        { file, line: file && line ? Number(line) : null },
        text,
        explain(text, null),
      );
    }
    // What is in the box follows, with parentheses of its own.
    let i = start + 1;
    while (i < lines.length && lines[i]!.trim()) i++;
    return i;
  }

  private missingCharacter(line: string) {
    this.add("warning", NOWHERE, line, explain(line, null));
  }

  bibliography(log: string) {
    const lines = log.split(/\r?\n/u),
      failed: { at: Place; text: string; consequence: boolean }[] = [];
    let database: string | null = null;
    for (const [i, line] of lines.entries()) {
      // A manuscript that cites nothing yet; latexmk goes on as well.
      if (line.startsWith("I found no \\citation commands")) continue;
      database = /data source '(.+)'/u.exec(line)?.[1] ?? database;
      const bibtex = /^(.*)---(line (\d+) of|while reading) file (.+)$/u.exec(
          line,
        ),
        biber = /> ERROR - (?!ERRORS:)(.+)$/u.exec(line)?.[1];
      if (bibtex) {
        const [, said, , number, name] = bibtex,
          file = this.inManuscript(name!),
          text = said || lines[i - 1]!;
        failed.push({
          at: file
            ? { file, line: number ? Number(number) : null }
            : this.search(
                /\.bst$/u.test(text)
                  ? "\\bibliographystyle"
                  : "\\bibliography{",
              ),
          text,
          consequence: number === undefined,
        });
      } else if (biber) {
        const number = /, line (\d+),/u.exec(biber)?.[1],
          file = number && database ? this.inManuscript(database) : null;
        failed.push({
          at: file
            ? { file, line: Number(number) }
            : this.search("\\addbibresource"),
          text: biber.replace(/^BibTeX subsystem: \S+, line \d+, /u, ""),
          consequence: false,
        });
      }
    }
    const causes = failed.filter(({ consequence }) => !consequence);
    for (const { at, text } of causes.length ? causes : failed)
      this.add("error", at, text, explain(text, null));
  }

  /** The innermost manuscript file that is open. */
  private current(): string | null {
    for (const name of [...this.open].reverse()) {
      const path = name && this.inManuscript(name);
      if (path) return path;
    }
    return null;
  }

  private locate(
    raw: string | null,
    line: number | null,
    message: string,
    runaway: string | null,
  ): Place {
    const missing = /File `(.+?)(?:\.\w+)?' not found/u.exec(message)?.[1],
      named = raw === null ? this.current() : this.inManuscript(raw);
    if (missing) {
      const wanted = this.search(missing);
      if (wanted.file) return wanted;
    }
    if (runaway !== null && line === null) {
      const command = /use of (\\\S+?) ?\.$/u.exec(message)?.[1] ?? "",
        text = runaway
          .split(/\\par|\\ETC\./u)[0]!
          .trim()
          .slice(0, 30);
      if (text) {
        const begun = this.begun(command, text);
        if (begun.file) return begun;
      }
    }
    if (named) return { file: named, line };
    return this.cause();
  }

  /** Where an argument that was never closed begins, as TeX quotes it. */
  private begun(command: string, text: string): Place {
    const first = this.search(command + text);
    if (first.file) return first;
    // A later argument of the command; TeX joins the lines it runs over.
    for (let part = text; part.length > 3; ) {
      const place = this.search(part, 0, part !== text);
      if (place.file) return place;
      part = part.slice(0, Math.max(0, part.lastIndexOf(" "))).trimEnd();
    }
    return NOWHERE;
  }

  /** The line that loads the package or generated file TeX is in. */
  private cause(): Place {
    const files = this.open.filter(Boolean),
      inner = files.reduce(
        (last, name, at) => (this.inManuscript(name) ? at : last),
        -1,
      ),
      loaded = files[inner + 1];
    if (inner < 0 || !loaded) return NOWHERE;
    const file = this.inManuscript(files[inner]!)!,
      { name, ext } = posix.parse(loaded),
      loads =
        ext === ".bbl"
          ? /\\(?:bibliography\s*\{|printbibliography)/u
          : ext === ".toc"
            ? /\\tableofcontents/u
            : /\\(?:usepackage|RequirePackage|documentclass|LoadClass|input|include)/u,
      lines = (this.manuscript.files.get(file) ?? "").split("\n"),
      index = lines.findIndex(
        (line) =>
          loads.test(line) &&
          (ext === ".bbl" || ext === ".toc" || mentions(line, name)),
      );
    return index < 0 ? { file, line: null } : { file, line: index + 1 };
  }

  /** Where the manuscript says `text`, outside comments; `skip` earlier ones. */
  private search(text: string, skip = 0, endsLine = false): Place {
    for (const [file, content] of this.manuscript.files) {
      if (content === null || !/\.(?:tex|cls|sty)$/u.test(file)) continue;
      for (const [index, line] of content.split("\n").entries())
        for (
          let at = line.indexOf(text);
          at >= 0;
          at = line.indexOf(text, at + 1)
        )
          if (
            !/(?:^|[^\\])%/u.test(line.slice(0, at)) &&
            (!endsLine || !line.slice(at + text.length).trim()) &&
            skip-- === 0
          )
            return { file, line: index + 1 };
    }
    return NOWHERE;
  }

  private add(
    severity: WritingProblem["severity"],
    { file, line }: Place,
    text: string,
    message: string | null,
  ) {
    const original = text.slice(0, ORIGINAL_MAX);
    const key = JSON.stringify([severity, file, line, original]);
    if (!this.found.has(key))
      this.found.set(key, { severity, file, line, message, original });
  }
}

const mentions = (line: string, name: string) =>
  line.split(/[{},\s[\]]+/u).some((word) => posix.parse(word).name === name);
