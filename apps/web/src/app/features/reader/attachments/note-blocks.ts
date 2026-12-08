/**
 * A note's body cut into Markdown blocks for the sheet (page specs “笔记”):
 * the block the caret is in shows its Markdown, the others are set. The
 * cut is for showing only; what is saved is always the whole body, and
 * joining the blocks gives it back character for character.
 *
 * A block is its own lines (`text`, without the newline that ends its last
 * line) and what follows them before the next block (`gap`: that newline
 * and the blank lines after it). Blank lines before the first block are
 * `lead`.
 */
export type NoteBlockKind =
  | "paragraph"
  | "heading"
  | "list"
  | "quote"
  | "code"
  | "math"
  | "table";
export interface NoteBlock {
  text: string;
  gap: string;
  kind: NoteBlockKind;
}
export interface NoteBlocks {
  lead: string;
  blocks: NoteBlock[];
}

const BLANK = /^[ \t]*\n?$/u;
const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
const MATH = /^ {0,3}\$\$/u;
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/u;
const LIST = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/u;
const QUOTE = /^ {0,3}>/u;
const TABLE_RULE =
  /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/u;

const content = (line: string) =>
  line.endsWith("\n") ? line.slice(0, -1) : line;
/** A line that starts a block of its own, ending the paragraph above it. */
const opens = (line: string) =>
  FENCE.test(line) || MATH.test(line) || HEADING.test(line);

export function splitNote(body: string): NoteBlocks {
  const lines = body.split(/(?<=\n)/u).filter((line) => line !== "");
  const blocks: NoteBlock[] = [];
  let i = 0,
    lead = "";
  while (i < lines.length && BLANK.test(lines[i]!)) lead += lines[i++];
  while (i < lines.length) {
    const start = i,
      first = content(lines[i]!);
    let kind: NoteBlockKind;
    const fence = FENCE.exec(first);
    if (fence) {
      const mark = fence[1]!;
      kind = "code";
      i++;
      while (i < lines.length) {
        const line = content(lines[i]!).trim();
        i++;
        if (
          line.startsWith(mark[0]!.repeat(mark.length)) &&
          /^[`~]+$/u.test(line)
        )
          break;
      }
    } else if (MATH.test(first)) {
      kind = "math";
      // `$$x$$` on one line closes where it opens.
      const rest = first.trim().slice(2);
      i++;
      if (!rest.includes("$$"))
        while (i < lines.length) if (content(lines[i++]!).includes("$$")) break;
    } else if (HEADING.test(first)) {
      kind = "heading";
      i++;
    } else {
      i++;
      while (
        i < lines.length &&
        !BLANK.test(lines[i]!) &&
        !opens(content(lines[i]!))
      )
        i++;
      const second = i - start > 1 ? content(lines[start + 1]!) : "";
      kind =
        first.includes("|") && TABLE_RULE.test(second)
          ? "table"
          : LIST.test(first)
            ? "list"
            : QUOTE.test(first)
              ? "quote"
              : "paragraph";
    }
    const raw = lines.slice(start, i).join("");
    const ended = raw.endsWith("\n");
    let gap = ended ? "\n" : "";
    while (i < lines.length && BLANK.test(lines[i]!)) gap += lines[i++];
    blocks.push({ text: ended ? raw.slice(0, -1) : raw, gap, kind });
  }
  return { lead, blocks };
}
export function joinNote(note: NoteBlocks): string {
  let body = note.lead;
  for (const block of note.blocks) body += block.text + block.gap;
  return body;
}

/** One change to a block's text, made as typing would make it (undo keeps it). */
export interface TextEdit {
  from: number;
  to: number;
  insert: string;
  /** The selection afterwards. */
  selection: [number, number];
}
const lineAt = (text: string, at: number) => {
  const start = text.lastIndexOf("\n", at - 1) + 1;
  const end = text.indexOf("\n", at);
  return { start, end: end < 0 ? text.length : end };
};
const ITEM = /^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))([ \t]+)(\[[ xX]\][ \t]+)?/u;

/**
 * 回车延续列表 (page specs “笔记”): on a list item, a new item with the same
 * indent and marker (numbers counting on, a task box empty); on an empty
 * item, the marker goes and the list ends. Null where it is no list.
 */
export function continueList(
  text: string,
  start: number,
  end: number,
): TextEdit | null {
  if (start !== end) return null;
  const line = lineAt(text, start);
  const own = text.slice(line.start, line.end);
  const item = ITEM.exec(own);
  if (!item || start < line.start + item[0].length) return null;
  if (own.slice(item[0].length).trim() === "" && start === line.end)
    return {
      from: line.start,
      to: line.end,
      insert: "",
      selection: [line.start, line.start],
    };
  const marker = item[2] ?? `${Number(item[3]) + 1}${item[4]}`;
  const insert = `\n${item[1]}${marker}${item[5]}${item[6] ? "[ ] " : ""}`;
  return {
    from: start,
    to: end,
    insert,
    selection: [start + insert.length, start + insert.length],
  };
}
/**
 * Tab and Shift+Tab on list items: each line the selection touches goes in
 * or out by two spaces. Null where no list item is touched.
 */
export function indentList(
  text: string,
  start: number,
  end: number,
  out: boolean,
): TextEdit | null {
  const from = lineAt(text, start).start,
    to = lineAt(text, end).end;
  const lines = text.slice(from, to).split("\n");
  if (!lines.some((line) => ITEM.test(line))) return null;
  let shiftStart = 0,
    shiftEnd = 0;
  const next = lines.map((line, index) => {
    if (!ITEM.test(line)) return line;
    const removed = out ? Math.min(2, /^ */u.exec(line)![0].length) : -2;
    if (index === 0) shiftStart = -removed;
    shiftEnd -= removed;
    return out ? line.slice(removed) : `  ${line}`;
  });
  const insert = next.join("\n");
  return {
    from,
    to,
    insert,
    selection: [
      Math.max(from, start + shiftStart),
      Math.max(from, end + shiftEnd),
    ],
  };
}
/** ⌘B, ⌘I: the selection between the marks, still selected. */
export function wrapSelection(
  text: string,
  start: number,
  end: number,
  mark: string,
): TextEdit {
  const inner = text.slice(start, end);
  return {
    from: start,
    to: end,
    insert: `${mark}${inner}${mark}`,
    selection: [start + mark.length, end + mark.length],
  };
}
/** ⌘K: the selection as a link's words, the caret where the address goes. */
export function linkSelection(
  text: string,
  start: number,
  end: number,
): TextEdit {
  const words = text.slice(start, end);
  const insert = `[${words}]()`;
  const at = start + insert.length - 1;
  return { from: start, to: end, insert, selection: [at, at] };
}

/**
 * Where the caret goes in a block's Markdown for a press at `offset` in
 * its set text: just after the words before the press, found in the
 * Markdown; else at the same share of it.
 */
export function caretFor(raw: string, shown: string, offset: number): number {
  // The Markdown without its marks, each character knowing where it was.
  const plain: string[] = [],
    at: number[] = [];
  for (let i = 0; i < raw.length; i++)
    if (!/[*_`~#>[\]\\$]/u.test(raw[i]!)) {
      plain.push(raw[i]!);
      at.push(i);
    }
  const text = plain.join("");
  for (let size = Math.min(16, offset); size >= 2; size--) {
    const before = shown.slice(offset - size, offset);
    const found = text.indexOf(before);
    if (found >= 0 && text.indexOf(before, found + 1) < 0)
      return at[found + size - 1]! + 1;
  }
  if (!shown.length) return raw.length;
  return Math.round((offset / shown.length) * raw.length);
}
