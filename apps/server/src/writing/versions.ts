import { createHash } from "node:crypto";
import {
  WRITING_DOC,
  type WritingChange,
  type WritingFileChange,
} from "@sciretriever/contracts";
import * as Y from "yjs";
import {
  compose,
  isChanged,
  lengthAfter,
  settled,
  stepsOf,
  type Run,
  type Step,
} from "./changes.js";
import { fileBytes, readAllFiles, type AnyFile } from "./document.js";

/** A file as it was at some moment, deleted ones too. */
export interface FileThen {
  readonly path: string;
  readonly kind: "text" | "asset";
  /** Of its content. */
  readonly sha256: string;
  readonly bytes: number;
  readonly deleted: boolean;
}

/** A file in a version that changed it. */
export interface FileVersion extends FileThen {
  readonly file_id: string;
  /** Who moved, replaced, deleted or restored it, when someone did. */
  readonly by: string | null;
  /** From the text it had in the version before, none when there was none. */
  readonly steps: readonly Step[];
}

export interface NewFileVersion {
  readonly file: FileVersion;
  /** Its content, when that is a text. */
  readonly text: string | null;
  /** What a page is shown of it. */
  readonly change: WritingFileChange | null;
}

/** An update as it is stored, and whose it is. */
export interface AuthoredUpdate {
  readonly account_id: string;
  readonly data: Uint8Array;
}

/** Updates of one account that are applied together. */
const AT_ONCE = 100;

const then = (file: AnyFile): FileThen => ({
  path: file.path,
  kind: file.kind,
  sha256:
    file.kind === "text"
      ? createHash("sha256").update(file.text).digest("hex")
      : file.sha256,
  bytes: fileBytes(file),
  deleted: file.deleted !== null,
});

/**
 * Applies the updates to `doc` one after another and tells which files came
 * to differ, and whose each character is. `known` is false for the first
 * version: then what `doc` has already is new too, and nobody's.
 */
export function* replay(
  doc: Y.Doc,
  known: boolean,
  updates: readonly AuthoredUpdate[],
): Generator<void, readonly NewFileVersion[]> {
  const before = new Map(
    (known ? readAllFiles(doc) : []).map((file) => [file.file_id, file]),
  );
  const runs = new Map<string, Run>();
  for (const file of readAllFiles(doc))
    if (file.kind === "text" && file.text)
      runs.set(file.file_id, [
        { kind: known ? "keep" : "insert", text: file.text, by: null },
      ]);
  const movedBy = new Map<string, string>();
  const files = doc.getMap<Y.Map<unknown>>(WRITING_DOC.files);
  let by = "";
  const add = (fileId: string, steps: readonly Step[]) =>
    runs.set(fileId, compose(runs.get(fileId) ?? [], steps));
  /** The file is new, or has another text than the one it had. */
  const rewritten = (fileId: string) => {
    const text = files.get(fileId)?.get(WRITING_DOC.text);
    add(fileId, [
      { kind: "delete", length: lengthAfter(runs.get(fileId) ?? []), by },
      ...(text instanceof Y.Text
        ? [{ kind: "insert" as const, text: text.toString(), by }]
        : []),
    ]);
  };
  files.observeDeep((events) => {
    for (const event of events) {
      const fileId = event.path[0] as string | undefined;
      if (event.target instanceof Y.Text) {
        add(
          fileId!,
          event.delta.map((change) => stepOf(change, by)),
        );
        continue;
      }
      const { keys } = event.changes;
      for (const id of fileId === undefined ? keys.keys() : [fileId])
        movedBy.set(id, by);
      if (fileId === undefined) for (const id of keys.keys()) rewritten(id);
      else if (keys.has(WRITING_DOC.text)) rewritten(fileId);
    }
  });

  for (let i = 0, next; i < updates.length; i = next) {
    by = updates[i]!.account_id;
    next = i + 1;
    while (next < i + AT_ONCE && updates[next]?.account_id === by) next++;
    const together = updates.slice(i, next);
    doc.transact(() => {
      for (const update of together) Y.applyUpdate(doc, update.data);
    });
    yield;
  }

  return readAllFiles(doc).flatMap((file) => {
    const was = before.get(file.file_id);
    const run = settled(runs.get(file.file_id) ?? []);
    const [old, now] = [was && then(was), then(file)];
    if (
      old &&
      !isChanged(run) &&
      old.path === now.path &&
      old.sha256 === now.sha256 &&
      old.deleted === now.deleted
    )
      return [];
    const version: FileVersion = {
      file_id: file.file_id,
      ...now,
      by: movedBy.get(file.file_id) ?? null,
      steps: stepsOf(run),
    };
    return [
      {
        file: version,
        text: file.kind === "text" ? file.text : null,
        change: compareFile(old, was?.kind === "text" ? was.text : "", [
          version,
        ]),
      },
    ];
  });
}

function stepOf(change: Y.YTextEvent["delta"][number], by: string): Step {
  if (typeof change.insert === "string")
    return { kind: "insert", text: change.insert, by };
  return change.delete === undefined
    ? { kind: "keep", length: change.retain! }
    : { kind: "delete", length: change.delete, by };
}

/** What became of the text a file had, over the versions after it. */
export const runOver = (
  text: string,
  later: readonly FileVersion[],
  first: Pick<WritingChange, "kind" | "by"> = { kind: "keep", by: null },
): Run =>
  later.reduce(
    (run, version) => compose(run, version.steps),
    text ? [{ ...first, text }] : ([] as Run),
  );

/**
 * What a page is shown of a file between two versions; null when it is the
 * same in both. `was` is missing when there was no such file yet.
 */
export function compareFile(
  was: FileThen | undefined,
  text: string,
  later: readonly FileVersion[],
): WritingFileChange | null {
  const now = later.at(-1);
  if (!now) return null;
  const [there, here] = [was?.deleted === false, !now.deleted];
  if (!there && !here) return null;
  /** Who last deleted it, or brought it back. */
  let turnedBy: string | null = null;
  for (const [i, version] of later.entries())
    if (version.deleted !== (later[i - 1] ?? was)?.deleted)
      turnedBy = version.by;
  // All of the text of a deleted file is gone, and comes back with it.
  let run = runOver(
    text,
    later,
    there ? undefined : { kind: "insert", by: turnedBy },
  );
  if (!here)
    run = compose(run, [
      { kind: "delete", length: lengthAfter(run), by: turnedBy },
    ]);
  run = settled(run);
  const shown = here ? now : was!;
  if (
    there &&
    here &&
    was!.path === now.path &&
    was!.kind === now.kind &&
    (now.kind === "asset" ? was!.sha256 === now.sha256 : !isChanged(run))
  )
    return null;
  return {
    file_id: now.file_id,
    path: shown.path,
    path_before: there && here && was!.path !== now.path ? was!.path : null,
    kind: shown.kind,
    state: there ? (here ? "changed" : "deleted") : "added",
    changes: shown.kind === "text" ? run : null,
  };
}
