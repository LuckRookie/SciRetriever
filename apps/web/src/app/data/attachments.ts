import {
  parseAttachmentFileItem,
  parseAttachmentListResult,
  validateAttachmentUrl,
  parseLibraryTrashAttachmentPage,
  type AttachmentFileItem,
  type AttachmentLinkItem,
  type AttachmentListResult,
  type LibraryTrashAttachmentItem,
  type LiteratureNoteSummary,
} from "@sciretriever/contracts";
import { useQuery } from "@tanstack/react-query";
import type { ApiClient } from "./api.js";
import { archiveQuery, archiveWrite } from "./archive.js";
import { useApi } from "./query.js";

/**
 * A paper is a container (ADR 0080; page specs “文献库 · 展开”): its primary
 * PDF and what else it holds — notes, files, links. Read one paper at a
 * time, only when it is opened up or shown (technical 06 2.1.2 “一篇文献是
 * 一个容器”); under the library key, so a change to its materials reads it
 * again.
 */
export const attachmentsKey = (id: string) =>
  ["library", "attachments", id] as const;
export async function listAttachments(
  api: ApiClient,
  literatureId: string,
  signal?: AbortSignal,
): Promise<AttachmentListResult> {
  return parseAttachmentListResult(
    await archiveQuery(
      api,
      "attachments",
      { operation: "list", request: { literature_id: literatureId } },
      signal,
    ),
  );
}
/** One paper's attachments, read while `enabled`. */
export function useAttachments(literatureId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: attachmentsKey(literatureId),
    queryFn: ({ signal }) => listAttachments(api, literatureId, signal),
    enabled: enabled && api.kind === "workspace",
    staleTime: 30_000,
  });
}

/** How many a paper holds besides its primary PDF, by kind. */
export interface AttachmentCounts {
  total: number;
  notes: number;
  files: number;
  links: number;
}
export const attachmentCounts = (
  list: Pick<AttachmentListResult, "notes" | "files" | "links">,
): AttachmentCounts => {
  const notes = list.notes.filter((note) => !note.removed_at).length,
    files = list.files.filter((file) => !file.removed_at).length,
    links = list.links.filter((link) => !link.removed_at).length;
  return { total: notes + files + links, notes, files, links };
};
/**
 * “附件 n（笔记 a · 文件 b · 链接 c）”, a kind at 0 left out (page specs
 * “右栏”, “疑似重复”); null when there is none.
 */
export function attachmentCountText(counts: AttachmentCounts): string | null {
  if (!counts.total) return null;
  const kinds = [
    ["笔记", counts.notes],
    ["文件", counts.files],
    ["链接", counts.links],
  ]
    .filter(([, n]) => Number(n) > 0)
    .map(([name, n]) => `${name} ${Number(n).toLocaleString()}`);
  return `附件 ${counts.total.toLocaleString()}（${kinds.join(" · ")}）`;
}

/** What a paper holds, one row each, in the order the page lists them. */
export type PaperChild =
  | {
      kind: "primary";
      key: string;
      name: string;
      byteSize: number;
    }
  | { kind: "note"; key: string; note: LiteratureNoteSummary }
  | { kind: "file"; key: string; file: AttachmentFileItem }
  | { kind: "link"; key: string; link: AttachmentLinkItem };
/**
 * Page specs “展开”: the primary PDF first, then notes by last change, files
 * by when they were added (newest first), then links; removed ones left out.
 */
export function paperChildren(list: AttachmentListResult): PaperChild[] {
  const newest = <T>(items: readonly T[], at: (item: T) => string) =>
    [...items].sort((a, b) => at(b).localeCompare(at(a)));
  return [
    ...(list.primary_pdf
      ? [
          {
            kind: "primary" as const,
            key: `primary:${list.primary_pdf.asset_id}`,
            // Without a file name the tag “主 PDF” alone names it.
            name: list.primary_pdf.file_name ?? "",
            byteSize: list.primary_pdf.byte_size,
          },
        ]
      : []),
    ...newest(
      list.notes.filter((note) => !note.removed_at),
      (note) => note.updated_at,
    ).map((note) => ({
      kind: "note" as const,
      key: `note:${note.note_id}`,
      note,
    })),
    ...newest(
      list.files.filter((file) => !file.removed_at),
      (file) => file.added_at,
    ).map((file) => ({
      kind: "file" as const,
      key: `file:${file.attachment_id}`,
      file,
    })),
    ...newest(
      list.links.filter((link) => !link.removed_at),
      (link) => link.added_at,
    ).map((link) => ({
      kind: "link" as const,
      key: `link:${link.link_id}`,
      link,
    })),
  ];
}

/**
 * A day as the rows write when a file was added (page specs “各行的写法”:
 * 加入日期): “12月7日”, with the year when it is not this one.
 */
export function dayText(value: string, now: Date = new Date()): string {
  const day = new Date(value);
  if (Number.isNaN(day.getTime())) return "";
  const date = `${day.getMonth() + 1}月${day.getDate()}日`;
  return day.getFullYear() === now.getFullYear()
    ? date
    : `${day.getFullYear()}年${date}`;
}
/** “1.2 MB”, “830 KB”: a file's size in a line of small text. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes.toLocaleString()} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}
/**
 * A file's type in words (page specs “附件 · 各行的写法”): PDF, 网页快照,
 * 图片, otherwise its extension in capitals.
 */
export function fileType(
  file: Pick<AttachmentFileItem, "label" | "media_type">,
) {
  const type = file.media_type.toLowerCase();
  if (type === "application/pdf") return "PDF";
  if (type === "text/html" || type === "application/xhtml+xml")
    return "网页快照";
  if (type.startsWith("image/") && type !== "image/svg+xml") return "图片";
  const extension = /\.([A-Za-z0-9]{1,10})$/u.exec(file.label)?.[1];
  return extension ? extension.toUpperCase() : "文件";
}
/** A link's host, its second line (page specs “附件 · 各行的写法”). */
export function linkHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
/** A note's name: its title, else its first line. */
export const noteName = (note: LiteratureNoteSummary) =>
  note.display_title ?? (note.body_preview.split("\n")[0] || "无标题笔记");

/** 最近删除 · 附件与笔记: one page, the last removed first. */
export async function listRemovedAttachments(
  api: ApiClient,
  cursor: string | null,
  signal?: AbortSignal,
) {
  return parseLibraryTrashAttachmentPage(
    await archiveQuery(
      api,
      "library-trash",
      { operation: "list-attachments", request: { limit: 50, cursor } },
      signal,
    ),
  );
}
/** Brings a removed file, link or note back to its paper. */
export async function restoreAttachment(
  api: ApiClient,
  item: Pick<LibraryTrashAttachmentItem, "kind" | "id">,
) {
  if (item.kind === "note")
    await archiveWrite(api, "notes", {
      operation: "restore",
      request: { note_id: item.id },
    });
  else
    await archiveWrite(api, "attachments", {
      operation: "restore",
      request: {
        attachment:
          item.kind === "file"
            ? { kind: "file", attachment_id: item.id }
            : { kind: "link", link_id: item.id },
      },
    });
}

// ── F2: what a file is on the desk, its bytes, and the writes ──

/**
 * What a file becomes on the desk (reading-experience 3.10; page specs “附件
 * · 打开”): a PDF, a web snapshot, an image (png, jpeg, gif, webp), a
 * previewable text (UTF-8, at most 5 MB), or a file card for the rest (SVG
 * among them).
 */
export type LeafKind = "pdf" | "snapshot" | "image" | "text" | "other";
export type TextKind = "md" | "txt" | "json" | "csv" | "tsv";
const TEXT_LIMIT = 5 * 1024 * 1024;
const IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
export function textKind(
  file: Pick<AttachmentFileItem, "label" | "byte_size">,
): TextKind | null {
  const extension = /\.([A-Za-z0-9]{1,10})$/u
    .exec(file.label)?.[1]
    ?.toLowerCase();
  return file.byte_size <= TEXT_LIMIT &&
    (extension === "md" ||
      extension === "txt" ||
      extension === "json" ||
      extension === "csv" ||
      extension === "tsv")
    ? extension
    : null;
}
export function leafKind(
  file: Pick<AttachmentFileItem, "label" | "media_type" | "byte_size">,
): LeafKind {
  const type = file.media_type.toLowerCase();
  if (type === "application/pdf") return "pdf";
  if (type === "text/html" || type === "application/xhtml+xml")
    return "snapshot";
  if (IMAGE_TYPES.has(type)) return "image";
  return textKind(file) ? "text" : "other";
}
/** Only these can stand beside the paper's own text (page specs “打开”). */
export const canBeside = (kind: LeafKind) => kind !== "other";

/** The route of a file's bytes; the client id goes with it (api.ts). */
export const attachmentBytesPath = (
  file: Pick<AttachmentFileItem, "attachment_id" | "sha256">,
) =>
  `/api/v1/query/attachment-bytes/${encodeURIComponent(file.attachment_id)}/${encodeURIComponent(file.sha256)}`;
/** A file's bytes, read whole (images, snapshots, texts, downloads). */
export async function readAttachmentBlob(
  api: ApiClient,
  file: Pick<AttachmentFileItem, "attachment_id" | "sha256">,
  signal?: AbortSignal,
): Promise<Blob> {
  const response = await api.fetch(attachmentBytesPath(file), {
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error("无法读取此附件");
  return response.blob();
}
/** Saves a file under its name (“下载”, “下载此附件”). */
export async function downloadAttachment(
  api: ApiClient,
  file: Pick<AttachmentFileItem, "attachment_id" | "sha256" | "label">,
) {
  const blob = await readAttachmentBlob(api, file);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = file.label;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** The selector a write names a file or a link by. */
const selectorOf = (item: { kind: "file" | "link"; id: string }) =>
  item.kind === "file"
    ? { kind: "file", attachment_id: item.id }
    : { kind: "link", link_id: item.id };
export const renameAttachment = (
  api: ApiClient,
  item: { kind: "file" | "link"; id: string },
  label: string,
) =>
  archiveWrite(api, "attachments", {
    operation: "rename",
    request: { attachment: selectorOf(item), label },
  });
export const addLink = (
  api: ApiClient,
  literatureId: string,
  url: string,
  label: string | null,
) =>
  archiveWrite(api, "attachments", {
    operation: "add-link",
    request: {
      literature_id: literatureId,
      url,
      ...(label ? { label } : {}),
    },
  });
export const updateLink = (api: ApiClient, linkId: string, url: string) =>
  archiveWrite(api, "attachments", {
    operation: "update-link",
    request: { link_id: linkId, url },
  });
/** 移除: a file, link or note leaves its paper, kept in 最近删除. */
export async function removeAttachment(
  api: ApiClient,
  item: { kind: "file" | "link" | "note"; id: string },
) {
  if (item.kind === "note")
    await archiveWrite(api, "notes", {
      operation: "remove",
      request: { note_id: item.id },
    });
  else
    await archiveWrite(api, "attachments", {
      operation: "remove",
      request: { attachment: selectorOf({ kind: item.kind, id: item.id }) },
    });
}
export const setPrimaryPdf = (api: ApiClient, attachmentId: string) =>
  archiveWrite(api, "attachments", {
    operation: "set-primary",
    request: { attachment_id: attachmentId },
  });
/**
 * One file added to a paper (product interface “附件与笔记”): raw bytes, no
 * batch; the same bytes already on the paper come back as that attachment.
 */
export async function uploadAttachment(
  api: ApiClient,
  literatureId: string,
  file: File,
  signal?: AbortSignal,
): Promise<AttachmentFileItem> {
  const result = await api.send(
    `/api/v1/intake/literatures/${encodeURIComponent(literatureId)}/attachments`,
    file,
    signal,
    { "X-Sciretriever-File-Name": encodeURIComponent(file.name) },
  );
  return parseAttachmentFileItem(result.attachment);
}
/**
 * “地址须以 http:// 或 https:// 开头”, “地址超过 2,048 个字符” (page specs
 * “添加链接…”); null when the address is fine or still empty.
 */
export function linkProblem(url: string): string | null {
  const value = url.trim();
  if (!value) return null;
  if (value.length > 2048) return "地址超过 2,048 个字符";
  return validateAttachmentUrl(value) === null
    ? "地址须以 http:// 或 https:// 开头"
    : null;
}
