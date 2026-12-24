import {
  WRITING_TEXT_EXTENSIONS,
  type WritingChange,
  type WritingFileChange,
  type WritingPerson,
  type WritingVersion,
} from "@sciretriever/contracts";
import { shortTime } from "../../strings.js";

/** What the history shows, worked out from its versions (page specs “历史”). */

type FileCount = WritingVersion["files"][number];
/** One line of the list: a version, or several that were written in one go. */
export interface HistoryEntry {
  /** The version before it, and its last one: what it changed is between them. */
  readonly from: number;
  readonly to: number;
  readonly began: string;
  readonly at: string;
  readonly name: string | null;
  readonly reason: WritingVersion["reason"];
  readonly restored: WritingVersion["restored"];
  /** Nobody known: written before anyone was noted. */
  readonly by: readonly WritingPerson[];
  readonly files: readonly FileCount[];
}

const TOGETHER_MS = 30 * 60_000;
const dayOf = (at: string) => new Date(at).toDateString();
const plain = (entry: { name: string | null; reason: string }) =>
  entry.name === null && entry.reason === "written";

/** A file's changes in one version and in the next, as one. */
function joined(
  before: readonly FileCount[],
  after: readonly FileCount[],
): FileCount[] {
  const files = new Map(before.map((file) => [file.file_id, file]));
  for (const file of after) {
    const old = files.get(file.file_id);
    if (!old) files.set(file.file_id, file);
    else if (old.state === "added" && file.state === "deleted")
      files.delete(file.file_id);
    else
      files.set(file.file_id, {
        ...file,
        state:
          old.state === "added"
            ? "added"
            : file.state === "added"
              ? "changed"
              : file.state,
        inserted: old.inserted + file.inserted,
        deleted: old.deleted + file.deleted,
      });
  }
  return [...files.values()];
}

/**
 * Versions newest first, as the list has them: those less than half an hour
 * apart on one day are one line, unless named, restored, or the first. One
 * that left no file otherwise than it was is not listed.
 */
export function historyEntries(
  versions: readonly WritingVersion[],
): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  for (const version of [...versions].reverse()) {
    const last = entries.at(-1);
    if (
      last &&
      plain(last) &&
      plain(version) &&
      dayOf(last.at) === dayOf(version.at) &&
      Date.parse(version.from) - Date.parse(last.at) < TOGETHER_MS
    ) {
      entries[entries.length - 1] = {
        ...last,
        to: version.version,
        at: version.at,
        by: [
          ...last.by,
          ...version.by.filter(
            (one) => !last.by.some((by) => by.account_id === one.account_id),
          ),
        ],
        files: joined(last.files, version.files),
      };
      continue;
    }
    const { at, name, reason, restored, by, files } = version;
    entries.push({
      from: version.version - 1,
      to: version.version,
      began: version.from,
      at,
      name,
      reason,
      restored,
      by,
      files,
    });
  }
  return entries
    .filter((entry) => !plain(entry) || entry.files.length)
    .reverse();
}

const clock = (at: string) => {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};
/** “14:28”, or “14:02–14:28” for what took a while. */
export function entryTime({ began, at }: HistoryEntry): string {
  const start = clock(began),
    end = clock(at);
  return dayOf(began) === dayOf(at) && start !== end ? `${start}–${end}` : end;
}
/** “今天”, “昨天”, “12月20日”, “2025年12月20日”. */
function dayName(at: string, now = new Date()): string {
  const date = new Date(at),
    yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === now.toDateString()) return "今天";
  if (date.toDateString() === yesterday.toDateString()) return "昨天";
  const day = `${date.getMonth() + 1}月${date.getDate()}日`;
  return date.getFullYear() === now.getFullYear()
    ? day
    : `${date.getFullYear()}年${day}`;
}
export function byDay(
  entries: readonly HistoryEntry[],
): { day: string; entries: HistoryEntry[] }[] {
  const days: { day: string; entries: HistoryEntry[] }[] = [];
  for (const entry of entries) {
    const last = days.at(-1);
    if (last && dayOf(last.entries[0]!.at) === dayOf(entry.at))
      last.entries.push(entry);
    else days.push({ day: dayName(entry.at), entries: [entry] });
  }
  return days;
}

const isText = (path: string) =>
  (WRITING_TEXT_EXTENSIONS as readonly string[]).includes(
    /[^.]*$/u.exec(path)![0].toLowerCase(),
  );
/** “加 120 字，删 8 字”; empty where no character came or went. */
export const countsLine = (inserted: number, deleted: number): string =>
  [
    inserted ? `加 ${inserted.toLocaleString()} 字` : "",
    deleted ? `删 ${deleted.toLocaleString()} 字` : "",
  ]
    .filter(Boolean)
    .join("，");
function fileLine({ path, state, inserted, deleted }: FileCount): string {
  if (state === "added") return `加了 ${path}`;
  if (state === "deleted") return `删了 ${path}`;
  const counts = countsLine(inserted, deleted);
  return counts
    ? `${path} ${counts}`
    : `${isText(path) ? "移动了" : "换了"} ${path}`;
}
const weight = ({ inserted, deleted }: FileCount) => inserted + deleted;
/** The most changed first. */
export const mostChanged = <T extends FileCount>(files: readonly T[]): T[] =>
  [...files].sort((a, b) => weight(b) - weight(a));

/** What an entry changed, in a line. */
export function entryLine(
  { reason, restored, files }: HistoryEntry,
  versions: readonly WritingVersion[],
): string {
  if (reason === "created") return "新建";
  if (reason === "imported") return "从 Overleaf 导入";
  if (reason === "restored" && restored) {
    const path = files.find((one) => one.file_id === restored.file_id)?.path;
    if (restored.change)
      return path ? `撤回了 ${path} 的一处改动` : "撤回了一处改动";
    const source = versions.find((one) => one.version === restored.version),
      time = source
        ? source.name
          ? `“${source.name}”`
          : shortTime(source.at)
        : "早先的一版";
    return `${path ? `${path} ` : ""}恢复到 ${time}`;
  }
  const all = mostChanged(files);
  if (!all.length) return "没有留下改动";
  return all.length > 2
    ? `${all[0]!.path} 等 ${all.length} 个文件`
    : all.map(fileLine).join("；");
}

/** The counts of what is really there once several versions are put together. */
export const countOf = (file: WritingFileChange): FileCount => {
  let inserted = 0,
    deleted = 0;
  for (const { kind, text } of file.changes ?? [])
    if (kind === "insert") inserted += text.length;
    else if (kind === "delete") deleted += text.length;
  return { ...file, inserted, deleted };
};

/** One place that changed: runs next to each other, from and to in all the text shown. */
export interface ChangedPlace {
  readonly from: number;
  readonly to: number;
  /** The number of its first run, by which the server knows it. */
  readonly index: number;
}
interface ShownRun extends WritingChange {
  readonly from: number;
  readonly to: number;
}
/** The text as shown, what was deleted left in its place, and where each run is. */
export function shownText(changes: readonly WritingChange[]) {
  const runs: ShownRun[] = [],
    places: ChangedPlace[] = [];
  let at = 0;
  for (const [index, change] of changes.entries()) {
    const to = at + change.text.length;
    runs.push({ ...change, from: at, to });
    if (change.kind !== "keep") {
      const last = places.at(-1);
      if (last?.to === at) places[places.length - 1] = { ...last, to };
      else places.push({ from: at, to, index });
    }
    at = to;
  }
  return { text: changes.map(({ text }) => text).join(""), runs, places };
}

/**
 * For each line shown, its number in the text as it became; null for one that
 * is gone, and for what is left of a line whose number stands above it.
 */
export function lineNumbers(runs: readonly ShownRun[]): (number | null)[] {
  const numbers: (number | null)[] = [];
  let number = 1,
    given = false,
    /** Something of the line now read is in the text as it became. */
    stays = false;
  const end = () => {
    numbers.push(stays && !given ? number : null);
    given ||= stays;
    stays = false;
  };
  for (const { kind, text } of runs) {
    let from = 0;
    for (;;) {
      const next = text.indexOf("\n", from);
      if (kind !== "delete" && (next < 0 ? text.length > from : true))
        stays = true;
      if (next < 0) break;
      end();
      if (kind !== "delete") {
        number++;
        given = false;
      }
      from = next + 1;
    }
  }
  // The last line has no break after it; an empty one still has its number.
  stays ||= runs.at(-1)?.kind !== "delete";
  end();
  return numbers;
}

/** Lines left around a change, and the fewest worth folding away. */
const AROUND = 3,
  WORTH = 8;
/** Runs of whole lines, by number from 0, that nothing changed in and that are long enough to fold. */
export function unchangedLines(
  text: string,
  places: readonly ChangedPlace[],
): { first: number; last: number }[] {
  const folds: { first: number; last: number }[] = [];
  let line = 0,
    at = 0,
    free = 0;
  const lineAt = (to: number) => {
    for (;;) {
      const next = text.indexOf("\n", at);
      if (next < 0 || next >= to) return line;
      at = next + 1;
      line++;
    }
  };
  const fold = (first: number, last: number) => {
    if (last - first + 1 >= WORTH) folds.push({ first, last });
  };
  for (const { from, to } of places) {
    const first = lineAt(from);
    fold(free ? free + AROUND : 0, first - 1 - AROUND);
    free = lineAt(to) + 1;
  }
  fold(free ? free + AROUND : 0, lineAt(Infinity));
  return folds;
}
