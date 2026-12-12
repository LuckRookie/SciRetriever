import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { markdown } from "../../../../reading/markdown.js";
import {
  caretFor,
  continueList,
  indentList,
  joinNote,
  linkSelection,
  splitNote,
  wrapSelection,
  type NoteBlock,
  type NoteBlocks,
  type TextEdit,
} from "./note-blocks.js";
import { htmlToMarkdown } from "./note-paste.js";

const EMPTY: NoteBlock = { text: "", gap: "", kind: "paragraph" };
/** The blocks to show: an empty note is one empty block to type in. */
const shown = (note: NoteBlocks): NoteBlocks =>
  note.blocks.length ? note : { lead: note.lead, blocks: [{ ...EMPTY }] };
const isMac =
  typeof navigator !== "undefined" &&
  /Mac|iP(hone|ad)/u.test(navigator.platform);

/**
 * The note's body on its sheet (page specs “一直可以写，边写边看”): set as
 * Markdown, the block the caret is in a text box with its Markdown, the
 * rest as the reading copy sets it (`markdown.ts`, KaTeX for formulas). No
 * “edit” and “preview”: pressing a block puts the caret there; ↑ on the
 * first line and ↓ on the last go to the block next to it; Enter on an
 * empty line starts a block, Backspace at a block's start joins the one
 * above. What changes is always the whole body (`onChange`).
 */
export function NoteEditor({
  body,
  onChange,
  onSave,
  notify,
  label = "笔记正文",
  readOnly = false,
}: {
  body: string;
  /** Set for reading only: no block takes the caret (page specs “删除的文献”). */
  readOnly?: boolean;
  onChange: (body: string) => void;
  /** ⌘S: saved at once, nothing else. */
  onSave: () => void;
  notify: (message: string) => void;
  label?: string;
}) {
  const [note, setNote] = useState<NoteBlocks>(() => shown(splitNote(body)));
  const [current, setCurrent] = useState<number | null>(null);
  /** Where the caret goes once the text box of `current` is on screen. */
  const caret = useRef<[number, number] | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // A body from elsewhere (a newer version, 放弃我的修改): set again, the
  // caret kept in the block of the same number.
  const joined = useMemo(() => joinNote(note), [note]);
  useEffect(() => {
    if (body === joined) return;
    const next = shown(splitNote(body));
    setNote(next);
    setCurrent((at) =>
      at === null ? null : Math.min(at, next.blocks.length - 1),
    );
    // Only a body that is not this one's own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [body]);
  const commit = (next: NoteBlocks) => {
    setNote(next);
    const text = joinNote(next);
    if (text !== body) onChange(text);
  };
  // The text box as tall as its text; the caret where it was asked.
  useLayoutEffect(() => {
    const field = box.current;
    if (!field) return;
    field.style.height = "0px";
    field.style.height = `${field.scrollHeight}px`;
    if (caret.current) {
      field.focus({ preventScroll: true });
      field.setSelectionRange(...caret.current);
      caret.current = null;
    }
    moving.current = false;
  });
  /** Leaves the block: the body is cut again, as it reads now. */
  const leave = () => {
    setCurrent(null);
    setNote(shown(splitNote(joinNote(note))));
  };
  /** Moving to another block: the text box going is no leaving. */
  const moving = useRef(false);
  const go = (index: number, at: [number, number]) => {
    caret.current = at;
    moving.current = true;
    setCurrent(index);
  };
  /** A change as typing would make it: the text box keeps its undo. */
  const apply = (edit: TextEdit) => {
    const field = box.current;
    if (!field) return;
    field.focus();
    field.setSelectionRange(edit.from, edit.to);
    const done = edit.insert
      ? document.execCommand("insertText", false, edit.insert)
      : document.execCommand("delete");
    if (!done) {
      field.setRangeText(edit.insert, edit.from, edit.to, "end");
      typed(field.value);
    }
    field.setSelectionRange(...edit.selection);
  };
  /** The text box's new text: a block cut in two by an empty line splits. */
  const typed = (text: string) => {
    if (current === null) return;
    const blocks = [...note.blocks];
    const old = blocks[current]!;
    blocks[current] = { ...old, text };
    commit({ lead: note.lead, blocks });
  };
  /** Enter on an empty line: the block ends there, a new one begins. */
  const split = (text: string, at: number) => {
    if (current === null) return;
    const old = note.blocks[current]!;
    const parts = splitNote(text);
    const blocks = [...note.blocks];
    let lead = note.lead;
    const made = parts.blocks.map((b) => ({ ...b }));
    if (parts.lead) {
      if (current > 0)
        blocks[current - 1] = {
          ...blocks[current - 1]!,
          gap: blocks[current - 1]!.gap + parts.lead,
        };
      else lead += parts.lead;
    }
    // Where the caret is, in the parts: past the last one's text is a new block.
    let offset = parts.lead.length,
      index = made.length,
      inner = 0;
    for (const [i, part] of made.entries()) {
      if (at <= offset + part.text.length) {
        index = i;
        inner = at - offset;
        break;
      }
      offset += part.text.length + part.gap.length;
    }
    if (index === made.length) made.push({ ...EMPTY });
    made[made.length - 1]!.gap += old.gap;
    blocks.splice(current, 1, ...made);
    caret.current = [inner, inner];
    moving.current = true;
    setCurrent(current + index);
    commit({ lead, blocks });
  };
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const field = event.currentTarget;
    if (event.nativeEvent.isComposing || current === null) return;
    const text = field.value,
      start = field.selectionStart,
      end = field.selectionEnd;
    const mod = isMac ? event.metaKey : event.ctrlKey;
    const own = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    if (mod && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === "b")
        return (own(), apply(wrapSelection(text, start, end, "**")));
      if (key === "i")
        return (own(), apply(wrapSelection(text, start, end, "*")));
      // ⌘K in a note is a link, before the command palette.
      if (key === "k") return (own(), apply(linkSelection(text, start, end)));
      if (key === "s") return (own(), onSave());
      return;
    }
    const kind = note.blocks[current]!.kind;
    const fenced = kind === "code" || kind === "math";
    if (event.key === "Enter" && !event.shiftKey && !fenced) {
      const list = continueList(text, start, end);
      if (list) return (own(), apply(list));
      const lineStart = text.lastIndexOf("\n", start - 1) + 1;
      const lineEnd = text.indexOf("\n", start);
      const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
      if (start === end && line.trim() === "" && start > 0) {
        own();
        split(text.slice(0, start) + "\n" + text.slice(end), start + 1);
      }
      return;
    }
    if (event.key === "Tab" && !event.altKey) {
      const edit = indentList(text, start, end, event.shiftKey);
      if (edit) return (own(), apply(edit));
      return;
    }
    if (event.key === "Backspace" && start === 0 && end === 0 && current > 0) {
      own();
      // One character back: the last of the gap between the two blocks.
      const prev = note.blocks[current - 1]!;
      const joinedText = prev.text + prev.gap.slice(0, -1) + text;
      const blocks = [...note.blocks];
      blocks.splice(current - 1, 2, {
        ...prev,
        text: joinedText,
        gap: note.blocks[current]!.gap,
      });
      const at = joinedText.length - text.length;
      caret.current = [at, at];
      moving.current = true;
      setCurrent(current - 1);
      commit({ lead: note.lead, blocks });
      return;
    }
    if (
      event.key === "ArrowUp" &&
      !event.shiftKey &&
      !text.slice(0, start).includes("\n") &&
      current > 0
    ) {
      own();
      const prev = note.blocks[current - 1]!.text.length;
      return go(current - 1, [prev, prev]);
    }
    if (
      event.key === "ArrowDown" &&
      !event.shiftKey &&
      !text.slice(end).includes("\n") &&
      current < note.blocks.length - 1
    ) {
      own();
      return go(current + 1, [0, 0]);
    }
    if (event.key === "Escape") {
      own();
      field.blur();
    }
  };
  const paste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const data = event.clipboardData;
    const image = [...data.items].some(
      (item) => item.kind === "file" && item.type.startsWith("image/"),
    );
    if (image) {
      event.preventDefault();
      notify("笔记里不能放图片，可将图片添加为附件");
      return;
    }
    const html = data.getData("text/html");
    if (!html) return;
    const text = htmlToMarkdown(html);
    if (!text) return;
    event.preventDefault();
    const field = event.currentTarget;
    apply({
      from: field.selectionStart,
      to: field.selectionEnd,
      insert: text,
      selection: [
        field.selectionStart + text.length,
        field.selectionStart + text.length,
      ],
    });
  };
  /** A set block pressed: its Markdown, the caret near the press. */
  const press = (index: number, event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    // A link opens in a new browser tab and is not edited.
    if ((event.target as Element).closest("a[href]")) return;
    event.preventDefault();
    const block = event.currentTarget;
    const point = document.caretRangeFromPoint?.(event.clientX, event.clientY);
    let offset = block.textContent?.length ?? 0;
    if (point && block.contains(point.startContainer)) {
      const range = document.createRange();
      range.setStart(block, 0);
      range.setEnd(point.startContainer, point.startOffset);
      offset = range.toString().length;
    }
    const raw = note.blocks[index]!.text;
    const at = caretFor(raw, block.textContent ?? "", offset);
    go(index, [at, at]);
  };
  return (
    <div
      ref={root}
      className="note-editor"
      role="group"
      aria-label={label}
      data-read-only={readOnly || undefined}
      // Below the last block: the caret at the end of it.
      onMouseDown={(event) => {
        if (readOnly || event.target !== event.currentTarget) return;
        event.preventDefault();
        const last = note.blocks.length - 1;
        const length = note.blocks[last]!.text.length;
        go(last, [length, length]);
      }}
    >
      {note.blocks.map((block, index) =>
        index === current ? (
          <textarea
            key={`edit-${index}`}
            ref={box}
            className="note-block note-block-source"
            data-kind={block.kind}
            aria-label={label}
            value={block.text}
            rows={1}
            spellCheck={false}
            placeholder={note.blocks.length === 1 ? "写点什么…" : undefined}
            onChange={(event) => typed(event.target.value)}
            onKeyDown={keys}
            onPaste={paste}
            onBlur={(event) => {
              if (
                moving.current ||
                root.current?.contains(event.relatedTarget as Node | null)
              )
                return;
              leave();
            }}
          />
        ) : block.text ? (
          <div
            key={`set-${index}`}
            className="note-block"
            data-kind={block.kind}
            onMouseDown={readOnly ? undefined : (event) => press(index, event)}
            // Raw markup is escaped, links kept to http(s) (markdown.ts).
            dangerouslySetInnerHTML={{
              __html: markdown.parse(block.text, { async: false }) as string,
            }}
          />
        ) : readOnly ? null : (
          <div
            key={`set-${index}`}
            className="note-block note-block-empty"
            onMouseDown={(event) => {
              event.preventDefault();
              go(index, [0, 0]);
            }}
          >
            写点什么…
          </div>
        ),
      )}
    </div>
  );
}
