import {
  bibliographyEncodingAccepted,
  decodeBibliographyBytes,
  detectBibliographyFormat,
  isIntakeBibliographyFormat,
  type IntakeBibliographyFormat,
} from "@sciretriever/contracts";
import { intakeStrings } from "../strings.js";
import type { ApiClient } from "./api.js";
import { IMPORT_FILE_LIMIT, intakeRoute, readBatch } from "./imports.js";

/**
 * What one drop on the intake page holds (page specs “入库 · 文件”): the
 * files, each with the path it had inside a dropped or chosen folder.
 */
export interface DroppedFile {
  readonly file: File;
  /** `folder/sub/name.pdf` for a file from a folder; null for a loose file. */
  readonly path: string | null;
}
export interface DroppedExport extends DroppedFile {
  /** The whole file decoded; empty for one over the limit or not decodable. */
  readonly text: string;
  /** Null when neither the name nor the content tells the format. */
  readonly format: IntakeBibliographyFormat | null;
  /** How the bytes were read; null when they are neither UTF-8 nor GB18030, or not read. */
  readonly encoding:
    | ReturnType<typeof decodeBibliographyBytes>["encoding"]
    | null;
}
export interface SortedDrop {
  readonly pdfs: readonly DroppedFile[];
  readonly exports: readonly DroppedExport[];
  readonly unknown: readonly DroppedFile[];
}

const extension = (name: string) =>
  name.includes(".") ? (name.toLowerCase().split(".").pop() ?? "") : "";
async function head(file: Blob, bytes: number) {
  return new Uint8Array(await file.slice(0, bytes).arrayBuffer());
}
const isPdfHead = (bytes: Uint8Array) =>
  String.fromCharCode(...bytes.slice(0, 5)) === "%PDF-";
/** The contract's decoding, or null when the bytes are not text it reads. */
function decoded(bytes: Uint8Array) {
  try {
    return decodeBibliographyBytes(bytes);
  } catch {
    return null;
  }
}

/**
 * The recognition rules: `.pdf` or content starting `%PDF-` is a PDF; a file
 * whose name or opening the contract's `detectBibliographyFormat` reads is an
 * export (literature materials 6.4.14). A loose `.xml` it cannot read is an
 * export whose format is chosen by hand; anything else is not recognized.
 */
export async function sortDrop(
  files: readonly DroppedFile[],
): Promise<SortedDrop> {
  const pdfs: DroppedFile[] = [],
    exports: DroppedExport[] = [],
    unknown: DroppedFile[] = [];
  for (const dropped of files) {
    const { file } = dropped,
      ext = extension(file.name);
    if (ext === "pdf" || isPdfHead(await head(file, 5))) {
      // A name the service cannot take is listed rather than sent.
      (acceptedName(file.name) ? pdfs : unknown).push(dropped);
      continue;
    }
    // The opening is enough to tell the format; an export is then read whole
    // (one over the limit is still an export, and the limit is said later).
    // An opening cut inside a character still shows its first line.
    const opening = await head(file, 65536),
      format = detectBibliographyFormat(
        file.name,
        decoded(opening)?.text ?? new TextDecoder().decode(opening),
      );
    if (format || (ext === "xml" && !dropped.path)) {
      const read =
        file.size <= IMPORT_FILE_LIMIT
          ? decoded(new Uint8Array(await file.arrayBuffer()))
          : null;
      exports.push({
        ...dropped,
        text: read?.text ?? "",
        format,
        encoding: read?.encoding ?? null,
      });
    } else unknown.push(dropped);
  }
  return { pdfs, exports, unknown };
}

/**
 * Why the export cannot be read in the chosen format (6.4.14 “编码”), or
 * null when it can.
 */
export function encodingProblem(
  exported: DroppedExport,
  format: string,
): string | null {
  // A file over the limit is not read; `unreadable` says so.
  if (exported.file.size > IMPORT_FILE_LIMIT) return null;
  if (!exported.encoding) return intakeStrings.undecodable;
  return isIntakeBibliographyFormat(format) &&
    !bibliographyEncodingAccepted(format, exported.encoding)
    ? intakeStrings.encodingRefused(intakeStrings.formats[format])
    : null;
}

/**
 * Why an export cannot be read at all, in any format: over the size limit,
 * or text in neither UTF-8 nor GB18030. Only this export is left out; the
 * rest of the drop goes on (technical 03 6.4.19, its last paragraph).
 */
export function unreadable(exported: DroppedExport): string | null {
  if (exported.file.size > IMPORT_FILE_LIMIT) return intakeStrings.overLimit;
  return exported.encoding ? null : intakeStrings.undecodable;
}
/**
 * Why an export dropped into the window cannot go, with no one there to
 * choose its format (page specs “把文件拖进网页”): not readable, its format
 * not recognized, or its encoding refused by the format recognized.
 */
export function refusedInWindow(exported: DroppedExport): string | null {
  return (
    unreadable(exported) ??
    (exported.format
      ? encodingProblem(exported, exported.format)
      : intakeStrings.formatUnknownInWindow)
  );
}

/** Right before a name in an export: a path separator, `:`, `{` or white space. */
const BEFORE_NAME = /[/\\:{\s]/u;
const AFTER_NAME = /[:;}"'<,)>\]\s]/u;
/** {@link namesFile} on text already in lower case, read once for all names. */
function writtenIn(lowered: string, name: string): boolean {
  const target = name.toLowerCase();
  if (!target) return false;
  for (
    let at = lowered.indexOf(target);
    at >= 0;
    at = lowered.indexOf(target, at + 1)
  )
    if (
      (at === 0 || BEFORE_NAME.test(lowered[at - 1]!)) &&
      (at + target.length === lowered.length ||
        AFTER_NAME.test(lowered[at + target.length]!))
    )
      return true;
  return false;
}
/**
 * The export's text names the file (technical 03 6.4.19 “导出文件写到了本次的
 * 文件”): the file name stands in it as a path's last part, in any case,
 * right after `/`, `\`, `:`, `{`, white space or at the start of a line, and
 * ends where the path or field ends (`:`, `;`, `}`, a quote, `<`, `,`, `)`,
 * `>`, `]`, white space or the end of the text). It
 * only decides which PDFs go with the export; the service pairs (6.4.3).
 */
export const namesFile = (text: string, name: string) =>
  writtenIn(text.toLowerCase(), name);

/** One batch of a drop: an export with the PDFs it names, or the PDFs left. */
export interface PlannedBatch {
  /** The export whose data the batch takes; null for the file batch. */
  readonly export: DroppedExport | null;
  /** Its file items: the PDFs the export names, or all the others. */
  readonly pdfs: readonly DroppedFile[];
  /** The file batch with PDFs from a folder builds its layout (6.4.18). */
  readonly pathFolders: boolean;
}
export interface DropPlan {
  /** The file batch first, if any, then the exports' batches by file name. */
  readonly batches: readonly PlannedBatch[];
  /** Files neither PDF nor export, and not named by the paired export. */
  readonly skipped: readonly DroppedFile[];
  /** Exports inside a folder not used. */
  readonly unused: readonly DroppedExport[];
  /** Exports chosen or dropped on their own that cannot go, with why. */
  readonly refused: readonly {
    readonly file: DroppedFile;
    readonly reason: string;
  }[];
  /** Two or more exports named files of the drop: none is paired. */
  readonly ambiguous: boolean;
}

const fromFolder = (dropped: DroppedFile) => !!dropped.path?.includes("/");
const byName = (a: DroppedFile, b: DroppedFile) =>
  a.file.name < b.file.name ? -1 : a.file.name > b.file.name ? 1 : 0;

/**
 * How one drop is sorted into batches (technical 03 6.4.19): PDFs always go
 * in, nothing else makes the drop fail.
 *
 * 1. Every export dropped or chosen on its own makes a batch of its own.
 * 2. When exactly one export names files of this drop, the PDFs it names go
 *    in its batch, to be paired by the service (6.4.3), with no folder
 *    layout; it is used even inside a folder (a Zotero export with files).
 * 3. The other exports in a folder are not used.
 * 4. The other PDFs make one file batch, building the folder layout when
 *    any came from a folder.
 * 5. Other files the paired export names are not skipped: its batch asks
 *    for them later (6.1 “文件清单”).
 * 6. Everything else is skipped.
 *
 * `refuse` says why an export cannot go at all; it is then skipped, a loose
 * one under its reason, one in a folder as not used.
 */
export function planDrop(
  drop: SortedDrop,
  refuse: (exported: DroppedExport) => string | null = unreadable,
): DropPlan {
  const refused: { file: DroppedFile; reason: string }[] = [],
    unused: DroppedExport[] = [],
    usable: DroppedExport[] = [];
  for (const exported of drop.exports) {
    const reason = refuse(exported);
    if (!reason) usable.push(exported);
    else if (fromFolder(exported)) unused.push(exported);
    else refused.push({ file: exported, reason });
  }
  // The files an export may name: all of the drop but the exports.
  const names = [
    ...new Set(
      [...drop.pdfs, ...drop.unknown].map((d) => d.file.name.toLowerCase()),
    ),
  ];
  const named = new Map<DroppedExport, Set<string>>();
  for (const exported of usable) {
    const lowered = exported.text.toLowerCase();
    const found = names.filter((name) => writtenIn(lowered, name));
    if (found.length) named.set(exported, new Set(found));
  }
  const [paired, pairedNames] =
    named.size === 1 ? [...named][0]! : [null, new Set<string>()];
  const isNamed = (d: DroppedFile) =>
    pairedNames.has(d.file.name.toLowerCase());
  const exportBatches: PlannedBatch[] = [];
  for (const exported of usable)
    if (exported === paired)
      exportBatches.push({
        export: exported,
        pdfs: drop.pdfs.filter(isNamed),
        pathFolders: false,
      });
    else if (!fromFolder(exported))
      exportBatches.push({ export: exported, pdfs: [], pathFolders: false });
    else unused.push(exported);
  exportBatches.sort((a, b) => byName(a.export!, b.export!));
  const left = drop.pdfs.filter((pdf) => !isNamed(pdf));
  return {
    batches: [
      ...(left.length
        ? [{ export: null, pdfs: left, pathFolders: left.some(fromFolder) }]
        : []),
      ...exportBatches,
    ],
    skipped: drop.unknown.filter((d) => !isNamed(d)),
    unused,
    refused,
    ambiguous: named.size > 1,
  };
}

/**
 * The files of a drop not sent, as one line and the list it opens (technical
 * 03 6.4.19 “跳过的文件”).
 */
export interface SkippedListing {
  /** “已跳过 n 个非 PDF 文件 · caj 40 · ppt 12 · 其他 64”. */
  readonly summary: string;
  /** Each file's path in what was dropped, by group; a group may be titled. */
  readonly groups: readonly {
    readonly title: string | null;
    readonly lines: readonly string[];
  }[];
  /** After the list, the one sentence: which formats are taken. */
  readonly foot: string;
}
/**
 * The files counted by extension: the three commonest (more first, then by
 * name), the rest together as 其他; a name without an extension is 其他.
 */
export function extensionCounts(
  names: readonly string[],
): readonly (readonly [string, number])[] {
  const counts = new Map<string, number>();
  let other = 0;
  for (const name of names) {
    const ext = extension(name);
    if (ext) counts.set(ext, (counts.get(ext) ?? 0) + 1);
    else other++;
  }
  const ranked = [...counts].sort(
    (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1),
  );
  for (const [, count] of ranked.slice(3)) other += count;
  return [...ranked.slice(0, 3), ...(other ? [["其他", other] as const] : [])];
}
/**
 * The line and list of what a drop skipped, or null when it skipped
 * nothing: the files not sent, then the unused exports as a group of their
 * own, then each refused export under its reason.
 */
export function skippedListing(plan: DropPlan): SkippedListing | null {
  const where = (d: DroppedFile) => d.path ?? d.file.name;
  const all = [
    ...plan.skipped,
    ...plan.unused,
    ...plan.refused.map((r) => r.file),
  ];
  if (!all.length) return null;
  const reasons = new Map<string, string[]>();
  for (const { file, reason } of plan.refused)
    reasons.set(reason, [...(reasons.get(reason) ?? []), where(file)]);
  const counts = extensionCounts(all.map((d) => d.file.name))
    .map(([ext, count]) => ` · ${ext} ${count.toLocaleString()}`)
    .join("");
  return {
    summary: `已跳过 ${all.length.toLocaleString()} 个非 PDF 文件${counts}`,
    groups: [
      ...(plan.skipped.length
        ? [{ title: null, lines: plan.skipped.map(where) }]
        : []),
      ...(plan.unused.length
        ? [
            {
              title: intakeStrings.unusedExports,
              lines: plan.unused.map(where),
            },
          ]
        : []),
      ...[...reasons].map(([title, lines]) => ({ title, lines })),
    ],
    foot: `${intakeStrings.supported}。`,
  };
}
/**
 * What a drop left out, kept for the batch page of its first batch (page
 * specs “批次页”), by batch.
 */
export const skippedByBatch = new Map<string, SkippedListing>();

const bytes = (value: string) => new TextEncoder().encode(value).length;
/**
 * The headers a file goes with (product interface 2.4.2): its name, and the
 * path inside its folder when that path is one the service accepts — it is
 * only used to pair the file with an export's reference.
 */
export function fileHeaders(dropped: DroppedFile): Record<string, string> {
  const name = dropped.file.name;
  const headers: Record<string, string> = {
    "X-Sciretriever-File-Name": encodeURIComponent(name),
  };
  const path = dropped.path;
  if (path) {
    const parts = path.split("/");
    if (
      bytes(path) <= 1024 &&
      !path.includes("\\") &&
      parts.every((part) => part && part !== "." && part !== "..") &&
      parts.at(-1) === name
    )
      headers["X-Sciretriever-Relative-Path"] = encodeURIComponent(path);
  }
  return headers;
}

/** A file name the service takes: 1–255 bytes, no path separators. */
const acceptedName = (name: string) =>
  bytes(name) >= 1 &&
  bytes(name) <= 255 &&
  !name.includes("/") &&
  !name.includes("\\");

/**
 * System files and folders a folder carries (`.DS_Store`, `.git` and the
 * like) are left out: any part of the path starting with a dot (technical
 * 03 6.4.18).
 */
export const hiddenInFolder = (dropped: DroppedFile) =>
  !!dropped.path &&
  dropped.path.split("/").some((part) => part.startsWith("."));

/** Files from a drag, folders walked level by level. */
export async function droppedFiles(
  transfer: DataTransfer,
): Promise<DroppedFile[]> {
  const entries = [...transfer.items]
    .map((item) => item.webkitGetAsEntry?.() ?? null)
    .filter((entry): entry is FileSystemEntry => !!entry);
  if (!entries.length)
    return [...transfer.files].map((file) => ({ file, path: null }));
  const out: DroppedFile[] = [];
  const walk = async (entry: FileSystemEntry, inFolder: boolean) => {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) =>
        (entry as FileSystemFileEntry).file(resolve, reject),
      );
      out.push({
        file,
        path: inFolder ? entry.fullPath.replace(/^\/+/u, "") : null,
      });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    // A directory reader returns its entries in batches until an empty one.
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
        reader.readEntries(resolve, reject),
      );
      if (!batch.length) break;
      // A hidden folder is not walked at all.
      for (const child of batch)
        if (child.isFile || !child.name.startsWith("."))
          await walk(child, true);
    }
  };
  for (const entry of entries) await walk(entry, false);
  return out;
}
/** Files from “选择文件” or “选择文件夹”, with their folder paths. */
export const pickedFiles = (list: FileList | null): DroppedFile[] =>
  [...(list ?? [])].map((file) => ({
    file,
    path: file.webkitRelativePath || null,
  }));

/** Where the batch's papers go (2.4.2), and the ways to follow it. */
export interface DropOptions {
  /** The folders the papers go into, kept on the batch. */
  readonly folderIds?: readonly string[];
  /** Stops sending files: 取消 while they go. */
  readonly signal?: AbortSignal;
  /** The batch exists: its id, before any file is sent. */
  readonly onCreated?: (batchId: string) => void;
}
/**
 * One batch of a drop (technical 03 6.4.19): an export goes in as its data
 * and the PDFs it names as file items the service pairs by path (6.4.3); the
 * file batch's PDFs become file-only items. Once all is in, the one preview
 * starts recognition, and the service takes the batch in by itself when it
 * is done (ADR 0079; technical 03 6.4.2). Nothing is written to the library
 * here.
 */
export async function submitBatch(
  api: ApiClient,
  planned: PlannedBatch,
  format: string | null,
  progress: (sent: number, total: number) => void,
  options: DropOptions = {},
): Promise<string> {
  const exported = planned.export;
  if (exported && !format) throw new Error("请选择导出文件的格式。");
  const { batch } = await api.call(
    "/api/v1/intake/batches",
    {
      format: exported ? format : "file",
      source: null,
      scope: exported
        ? `网页上传 ${exported.file.name}`
        : `网页上传 ${planned.pdfs.length} 个 PDF`,
      file_name: exported ? exported.file.name : null,
      // Under the one target folder, or at the top level (6.4.18).
      ...(planned.pathFolders ? { path_folders: true } : {}),
      ...(options.folderIds?.length
        ? { folder_ids: [...options.folderIds] }
        : {}),
    },
    options.signal,
  );
  const id = readBatch(batch).batch_id;
  options.onCreated?.(id);
  if (exported)
    await api.call(intakeRoute(id, "data"), {
      sequence: 0,
      data: exported.text,
    });
  let sent = 0;
  progress(sent, planned.pdfs.length);
  for (const pdf of planned.pdfs) {
    await api.send(
      intakeRoute(id, "file-items"),
      pdf.file,
      options.signal,
      fileHeaders(pdf),
    );
    progress(++sent, planned.pdfs.length);
  }
  await api.call(intakeRoute(id, "preview"), {}, options.signal);
  return id;
}
