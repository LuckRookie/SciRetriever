import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type RefObject,
} from "react";
import type { LiteratureSearchItem } from "@sciretriever/contracts";
import { Button } from "../../components/index.js";
import { LOOKUP_LINE_LIMIT } from "../../data/intake-lookup.js";
import {
  summarize,
  type FindLine,
  type FindSummary,
} from "../library/find-draft.js";
import { HeldLink, useHeldLines } from "../library/find-held.js";
import {
  cleanLine,
  foundLabel,
  lineProblem,
  readLine,
  type FoundLine,
} from "../library/find-lines.js";
import { LookupFailureNotice } from "./LookupFailureNotice.js";

const HINT = "DOI、网址或完整标题，每行一篇";
/** More lines than this are not read one by one; ten batches of 200. */
const LINES_SHOWN = 2000;
/** The library is asked once the lines have rested this long. */
const REST_MS = 300;

/** One line of the box as it stands, blank ones too: they keep their number. */
interface Row {
  readonly text: string;
  readonly found: FoundLine | null;
  readonly repeated: boolean;
}
function readRows(text: string, cache: Map<string, FoundLine>): Row[] {
  const seen = new Set<string>();
  if (cache.size > LINES_SHOWN * 2) cache.clear();
  return text.split("\n").map((raw) => {
    const clean = cleanLine(raw);
    if (!clean) return { text: raw, found: null, repeated: false };
    let found = cache.get(clean);
    if (!found) cache.set(clean, (found = readLine(clean)));
    const repeated = found.kind !== null && seen.has(found.key);
    if (found.kind) seen.add(found.key);
    return { text: raw, found, repeated };
  });
}

/** What the box comes to: the papers to add, and the lines to be changed. */
export interface NamedText extends FindSummary {
  /** The lines nothing can be read from, as written: they stay in the box. */
  readonly bad: readonly string[];
}
function readNamed(text: string): NamedText {
  const lines = text.split("\n").flatMap((raw) => {
    const clean = cleanLine(raw);
    return clean ? [{ text: clean }] : [];
  });
  return {
    ...summarize(lines, ""),
    bad: lines.flatMap((line) =>
      readLine(line.text).kind === null ? [line.text] : [],
    ),
  };
}

const LineCells = memo(function LineCells({
  row,
  number,
  paper,
  hint,
}: {
  row: Row;
  number: number;
  paper: LiteratureSearchItem | undefined;
  hint: boolean;
}) {
  const problem = row.found?.kind === null ? lineProblem(row.found) : null;
  // Named, or the box over these rows would push them under itself.
  const place = { gridRow: number };
  return (
    <li>
      <span className="intake-line-number" style={place} aria-hidden="true">
        {number}
      </span>
      {/* The same words under the box, so each line is as high as there. */}
      <span
        className="intake-line-ghost"
        style={place}
        data-hint={hint || undefined}
        aria-hidden="true"
      >
        {hint ? HINT : row.text || " "}
      </span>
      {row.found ? (
        <span
          className="intake-line-mark"
          style={place}
          data-problem={problem ? "" : undefined}
        >
          <span className="ui-visually-hidden">{`第 ${number} 行：`}</span>
          {problem ? (
            <>
              <span className="intake-line-full">{problem.full}</span>
              <span className="intake-line-short" title={problem.full}>
                {problem.short}
              </span>
            </>
          ) : row.repeated ? (
            "重复"
          ) : paper ? (
            <HeldLink item={paper} className="intake-line-held">
              库里已有
            </HeldLink>
          ) : (
            foundLabel(row.found)
          )}
        </span>
      ) : null}
    </li>
  );
});

/** The papers the library has of the lines, asked once the typing rests. */
function useHeld(rows: readonly Row[], asked: boolean) {
  const [rested, setRested] = useState<readonly FindLine[]>([]);
  useEffect(() => {
    const timer = setTimeout(
      () =>
        setRested(
          rows.flatMap(({ text, found }, id) =>
            found ? [{ id, text, found }] : [],
          ),
        ),
      REST_MS,
    );
    return () => clearTimeout(timer);
  }, [rows]);
  return useHeldLines(rested, asked);
}

/**
 * Pasted at the end, lines are closed by a line break, so the box is ready
 * for the next one and says so. Written as typing is, to be undone as one.
 */
function closePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
  const box = event.currentTarget,
    text = event.clipboardData.getData("text").replace(/\r\n?/gu, "\n");
  if (box.readOnly || !text.trim() || text.endsWith("\n")) return;
  if (box.selectionEnd !== box.value.length) return;
  // Only this call writes into a box and leaves the browser's own undo whole.
  if (document.execCommand("insertText", false, `${text}\n`))
    event.preventDefault();
}

/** “可识别 3 行 · 1 行需修改”; past one batch, how many batches it takes. */
function countWords(named: NamedText): string {
  if (named.over)
    return `共 ${named.total.toLocaleString()} 行，将分 ${Math.ceil(named.entries.length / LOOKUP_LINE_LIMIT)} 批加入`;
  return [
    `可识别 ${named.entries.length.toLocaleString()} 行`,
    ...(named.repeated ? [`${named.repeated.toLocaleString()} 行重复`] : []),
  ].join(" · ");
}

/**
 * “指定文献” (page specs “添加文献”): one box, a paper a line, each line saying
 * at its end what it was read as, by the rules of the library's 找 ball
 * (`find-lines.ts`), or that the library has it; a line nothing can be read
 * from says what to write instead. A line is always a title, never guessed
 * to be a topic: a lone title may be searched for as one, when asked.
 */
export function NamedLines({
  text,
  onText,
  box,
  sending,
  failure,
  someIn,
  onAdd,
  onTopic,
}: {
  text: string;
  onText: (text: string) => void;
  box: RefObject<HTMLTextAreaElement | null>;
  sending: boolean;
  failure: unknown;
  /** Of several batches, the first ones went in before the failure. */
  someIn: boolean;
  onAdd: (named: NamedText) => void;
  onTopic: (topic: string) => void;
}) {
  const cache = useRef(new Map<string, FoundLine>()).current;
  const named = useMemo(() => readNamed(text), [text]);
  const tooMany = named.total > LINES_SHOWN;
  const rows = useMemo(
    () => (tooMany ? [] : readRows(text, cache)),
    [text, tooMany, cache],
  );
  const held = useHeld(rows, named.total > 0 && !named.over);
  /** Each press goes to the next line to be changed, round again at the end. */
  const toProblem = () => {
    const area = box.current;
    if (!area) return;
    const starts = rows.flatMap((row, at) =>
      row.found?.kind === null
        ? [rows.slice(0, at).reduce((sum, { text }) => sum + text.length, at)]
        : [],
    );
    const start =
      starts.find((offset) => offset > area.selectionStart) ?? starts[0];
    if (start === undefined) return;
    const end = text.indexOf("\n", start);
    area.focus();
    area.setSelectionRange(start, end < 0 ? text.length : end);
    // The box does not scroll itself; the lines around it do.
    const row = text.slice(0, start).split("\n").length - 1;
    area
      .closest(".intake-lines")
      ?.querySelectorAll("li")
      .item(row)
      ?.firstElementChild?.scrollIntoView({ block: "nearest" });
  };
  const ready = tooMany ? 0 : named.entries.length;
  return (
    <div className="intake-card">
      <div
        className="intake-lines"
        // The numbers and the space around the words are the box's too.
        onClick={(event) => {
          if (!(event.target as Element).closest("a, textarea"))
            box.current?.focus();
        }}
      >
        <div className="intake-lines-grid" data-plain={tooMany || undefined}>
          <div
            className="intake-lines-box"
            style={tooMany ? undefined : { gridRowEnd: `span ${rows.length}` }}
          >
            <textarea
              ref={box}
              aria-label={HINT}
              aria-describedby="intake-lines-count"
              placeholder={HINT}
              spellCheck={false}
              autoComplete="off"
              readOnly={sending}
              value={text}
              onChange={(event) => onText(event.target.value)}
              onPaste={closePaste}
            />
          </div>
          {tooMany ? null : (
            <ol aria-label="逐行识别结果">
              {rows.map((row, at) => (
                <LineCells
                  key={at}
                  row={row}
                  number={at + 1}
                  paper={row.found?.kind ? held.get(row.found.key) : undefined}
                  hint={at > 0 && at === rows.length - 1 && !row.text}
                />
              ))}
            </ol>
          )}
        </div>
      </div>
      {failure ? (
        <div className="intake-card-notice">
          <LookupFailureNotice error={failure} someIn={someIn} />
        </div>
      ) : null}
      <footer>
        <p id="intake-lines-count" className="intake-card-note" role="status">
          {tooMany
            ? `最多 ${LINES_SHOWN.toLocaleString()} 行，请分次加入`
            : named.total
              ? countWords(named)
              : null}
          {!tooMany && named.unread ? (
            <>
              {" · "}
              <button
                type="button"
                className="intake-lines-bad"
                onClick={toProblem}
              >
                {`${named.unread.toLocaleString()} 行需修改`}
              </button>
            </>
          ) : null}
        </p>
        {named.topic ? (
          <Button
            variant="text"
            size="compact"
            isDisabled={sending}
            onPress={() => onTopic(named.topic!)}
          >
            按主题查找这一行
          </Button>
        ) : null}
        <Button
          variant="primary"
          isPending={sending}
          disabledReason={
            ready
              ? undefined
              : tooMany
                ? "行数超过上限"
                : named.total
                  ? "尚无可识别的行"
                  : "请填写要添加的文献"
          }
          onPress={() => onAdd(named)}
        >
          {ready ? `加入 ${ready.toLocaleString()} 篇` : "加入"}
        </Button>
      </footer>
    </div>
  );
}
