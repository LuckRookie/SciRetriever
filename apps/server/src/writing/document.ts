import { WRITING_DOC, WRITING_LIMITS } from "@sciretriever/contracts";
import * as Y from "yjs";
import type { Run } from "./changes.js";

/** One file of a manuscript, read out of the shared document. */
export type ManuscriptFile =
  | {
      readonly file_id: string;
      readonly path: string;
      readonly kind: "text";
      readonly text: string;
    }
  | {
      readonly file_id: string;
      readonly path: string;
      readonly kind: "asset";
      readonly sha256: string;
      readonly bytes: number;
    };

export type FileContent =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "asset";
      readonly sha256: string;
      readonly bytes: number;
    };

const filesOf = (doc: Y.Doc) => doc.getMap<Y.Map<unknown>>(WRITING_DOC.files);

/** A file that was deleted stays in the document, so that it can come back. */
export type AnyFile = ManuscriptFile & {
  readonly deleted: { readonly at: string; readonly by: string } | null;
};

export function readAllFiles(doc: Y.Doc): readonly AnyFile[] {
  return [...filesOf(doc)]
    .map(([file_id, file]): AnyFile => {
      const path = String(file.get(WRITING_DOC.path));
      const text = file.get(WRITING_DOC.text);
      const at = file.get(WRITING_DOC.deleted);
      const deleted =
        at === undefined
          ? null
          : { at: String(at), by: String(file.get(WRITING_DOC.deletedBy)) };
      return text instanceof Y.Text
        ? { file_id, path, kind: "text", text: text.toString(), deleted }
        : {
            file_id,
            path,
            kind: "asset",
            sha256: String(file.get(WRITING_DOC.sha256)),
            bytes: Number(file.get(WRITING_DOC.bytes)),
            deleted,
          };
    })
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** The files there are; the deleted ones count nowhere. */
export const readFiles = (doc: Y.Doc): readonly ManuscriptFile[] =>
  readAllFiles(doc).filter((file) => !file.deleted);

export const fileBytes = (file: FileContent): number =>
  file.kind === "text" ? Buffer.byteLength(file.text) : file.bytes;

/** Whether these are more than a manuscript may hold. */
export const tooMuch = (files: readonly FileContent[]): boolean =>
  files.length > WRITING_LIMITS.files ||
  files.reduce((sum, file) => sum + fileBytes(file), 0) >
    WRITING_LIMITS.manuscript_bytes;

export function putFile(
  doc: Y.Doc,
  fileId: string,
  path: string,
  content: FileContent,
): void {
  const files = filesOf(doc);
  const present = files.get(fileId);
  const text = present?.get(WRITING_DOC.text);
  if (content.kind === "text" && text instanceof Y.Text) {
    rewrite(text, 0, text.length, content.text);
    return;
  }
  const file = present ?? new Y.Map<unknown>();
  file.set(WRITING_DOC.path, path);
  file.set(WRITING_DOC.kind, content.kind);
  if (content.kind === "text") {
    file.set(WRITING_DOC.text, new Y.Text(content.text));
    if (present) {
      file.delete(WRITING_DOC.sha256);
      file.delete(WRITING_DOC.bytes);
    }
  } else {
    file.set(WRITING_DOC.sha256, content.sha256);
    file.set(WRITING_DOC.bytes, content.bytes);
    if (present) file.delete(WRITING_DOC.text);
  }
  if (!present) files.set(fileId, file);
}

/** The text of a file; a deleted one has it still. */
export function textIn(doc: Y.Doc, fileId: string): Y.Text | null {
  const text = filesOf(doc).get(fileId)?.get(WRITING_DOC.text);
  return text instanceof Y.Text ? text : null;
}

/** Whether a text would be more than one may be with `added` in it. */
export const textTooLong = (file: FileContent, added: string): boolean =>
  fileBytes(file) + Buffer.byteLength(added) > WRITING_LIMITS.text_bytes;

/** `next` for `length` characters; only what differs is changed, so that cursors and others' edits stay. */
function rewrite(text: Y.Text, at: number, length: number, next: string): void {
  const now = text.toString().slice(at, at + length);
  let head = 0;
  while (head < now.length && head < next.length && now[head] === next[head])
    head++;
  let tail = 0;
  while (
    tail < now.length - head &&
    tail < next.length - head &&
    now[now.length - 1 - tail] === next[next.length - 1 - tail]
  )
    tail++;
  // Never between the halves of a surrogate pair.
  if (/[\uD800-\uDBFF]/u.test(now[head - 1] ?? "")) head--;
  if (/[\uDC00-\uDFFF]/u.test(now[now.length - tail] ?? "")) tail--;
  text.delete(at + head, now.length - tail - head);
  text.insert(at + head, next.slice(head, next.length - tail));
}

export function appendText(doc: Y.Doc, fileId: string, added: string): void {
  const text = textIn(doc, fileId)!;
  text.insert(text.length, added);
}

export function movePath(doc: Y.Doc, fileId: string, path: string): void {
  filesOf(doc).get(fileId)!.set(WRITING_DOC.path, path);
}

export function deleteFile(doc: Y.Doc, fileId: string, by: string): void {
  const file = filesOf(doc).get(fileId)!;
  file.set(WRITING_DOC.deleted, new Date().toISOString());
  file.set(WRITING_DOC.deletedBy, by);
}

export function reviveFile(doc: Y.Doc, fileId: string): void {
  const file = filesOf(doc).get(fileId)!;
  file.delete(WRITING_DOC.deleted);
  file.delete(WRITING_DOC.deletedBy);
}

export function replaceAt(
  doc: Y.Doc,
  fileId: string,
  at: number,
  length: number,
  next: string,
): void {
  rewrite(textIn(doc, fileId)!, at, length, next);
}

/** Undoes `run`, which led to the text as it is, and touches nothing it kept. */
export function takeBack(doc: Y.Doc, fileId: string, run: Run): void {
  const text = textIn(doc, fileId)!;
  let at = 0;
  for (const piece of run) {
    if (piece.kind === "insert") {
      text.delete(at, piece.text.length);
      continue;
    }
    if (piece.kind === "delete") text.insert(at, piece.text);
    at += piece.text.length;
  }
}

/**
 * Whether a change left everything but the characters of the texts alone.
 * Run in `afterTransaction`, before Yjs drops what was deleted.
 */
export function changedOnlyText(
  doc: Y.Doc,
  transaction: Y.Transaction,
): boolean {
  const texts = new Set<unknown>();
  for (const file of filesOf(doc).values())
    texts.add(file.get(WRITING_DOC.text));
  for (const [type, keys] of transaction.changed)
    if (
      !texts.has(type) ||
      [...keys].some((key) => key !== null) ||
      (type as unknown as Y.Text).length > WRITING_LIMITS.text_bytes
    )
      return false;
  for (const [client, structs] of doc.store.clients) {
    const before = transaction.beforeState.get(client) ?? 0;
    for (let i = structs.length - 1; i >= 0; i--) {
      const struct = structs[i]!;
      if (struct.id.clock + struct.length <= before) break;
      if (
        struct instanceof Y.Item &&
        !(struct.content instanceof Y.ContentString) &&
        !(struct.content instanceof Y.ContentDeleted)
      )
        return false;
    }
  }
  return true;
}

/** Text as it is kept: `\n` line ends; null when the bytes are not text. */
export function decodeText(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    return text.includes("\0") ? null : text.replace(/\r\n?/gu, "\n");
  } catch {
    return null;
  }
}
