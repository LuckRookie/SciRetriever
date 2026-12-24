import { queryOptions } from "@tanstack/react-query";
import type {
  WritingCiteResult,
  WritingCompileStatus,
  WritingCreateRequest,
  WritingErrorCode,
  WritingFile,
  WritingFileOperation,
  WritingImportResult,
  WritingManuscript,
  WritingManuscriptList,
  WritingManuscriptSummary,
  WritingPdfPlace,
  WritingSourceAnswer,
  WritingStatus,
  WritingUpdateRequest,
} from "@sciretriever/contracts";
import { ApiError, type ApiClient } from "./api.js";
import { toLogin } from "./login.js";

/**
 * Manuscripts (technical 11 section 6), asked of the writing process
 * directly: no library is behind it, so nothing here waits for one or
 * carries its grant.
 */
const ROOT = "/api/writing";
const failures: Record<WritingErrorCode, string> = {
  "writing-unavailable": "写作服务暂时打不开，请稍后重试。",
  "writing-not-found": "这份稿件已删除，或你不能再打开它。",
  "writing-forbidden": "你只能看这份稿件，不能修改。",
  "writing-input-invalid": "填写的内容无效，请检查后重试。",
  "writing-path-invalid":
    "这个文件名不能用：不能以点开头，不能含反斜杠，每一级都要有名字；新建的只能是文本文件。",
  "writing-path-taken": "这个位置已有同名文件，请换一个名字。",
  "writing-too-large": "超出大小上限，没有保存。",
  "writing-archive-invalid":
    "这个 zip 打不开：可能已损坏、有密码，或超出大小上限。没有导入任何内容。",
  "writing-no-main-file":
    "没有找到主文件：要有一个 .tex 含 \\documentclass 与 \\begin{document}。",
  "writing-main-file-needed": "主文件必须是 .tex 文件。",
  "writing-compile-unavailable": "服务器不能编译，请管理员安装所缺的程序。",
  "writing-citation-invalid": "这篇文献的书目不完整，没有写进稿子。",
  "writing-person-not-found": "这个账号已停用或不存在，没有加进来。",
  "writing-owner-needed": "拥有者要先把稿件转交给别人，才能退出。",
  "writing-version-not-found": "没有这一版历史。",
  "writing-changed-since": "这一处后来又改过，没有撤回；可以恢复整个文件。",
  "writing-note-not-found": "这条批注已删除。",
};

async function send(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(ROOT + path, init).catch((error: unknown) => {
    if (init.signal?.aborted) throw error;
    throw new ApiError("连不上服务器，请稍后重试。", "offline", "retryable", {
      cause: error,
    });
  });
  if (response.ok) return response;
  const code = await response
    .json()
    .then((value: { code?: unknown }) => String(value?.code ?? ""))
    .catch(() => "");
  if (response.status === 401) {
    void toLogin();
    throw new ApiError("登录已过期，请重新登录。", "login-required", "login");
  }
  throw new ApiError(
    failures[code as WritingErrorCode] ?? "操作没有完成，请重试。",
    code || `http-${response.status}`,
    response.status >= 500 ? "retryable" : "business",
  );
}
const read = async <T>(path: string, signal?: AbortSignal): Promise<T> =>
  (await send(path, signal ? { signal } : {})).json() as Promise<T>;
const post = async <T>(path: string, body: unknown = {}): Promise<T> =>
  (
    await send(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  ).json() as Promise<T>;
const bytes = (method: string, body: Blob): RequestInit => ({
  method,
  headers: { "Content-Type": "application/octet-stream" },
  body,
});
const of = (id: string, rest = "") => `/manuscripts/${id}${rest}`;

export const writingKeys = {
  all: ["writing"],
  list: ["writing", "list"],
  manuscript: (id: string) => ["writing", "manuscript", id],
} as const;
export const writingStatusQuery = queryOptions({
  queryKey: ["writing", "status"],
  queryFn: ({ signal }) => read<WritingStatus>("/status", signal),
  staleTime: 60_000,
});
export const manuscriptsQuery = (deleted: boolean) =>
  queryOptions({
    queryKey: [...writingKeys.list, deleted],
    queryFn: async ({ signal }) =>
      (
        await read<WritingManuscriptList>(
          `/manuscripts${deleted ? "?deleted=1" : ""}`,
          signal,
        )
      ).manuscripts,
  });
export const manuscriptQuery = (id: string) =>
  queryOptions({
    queryKey: writingKeys.manuscript(id),
    queryFn: ({ signal }) => read<WritingManuscript>(of(id), signal),
  });
export const createManuscript = (request: WritingCreateRequest) =>
  post<WritingManuscript>("/manuscripts", request);
export const importManuscript = async (file: File) =>
  (
    await send(
      `/manuscripts/import?title=${encodeURIComponent(file.name.replace(/\.zip$/iu, "") || "导入的稿件")}`,
      bytes("POST", file),
    )
  ).json() as Promise<WritingImportResult>;
export const updateManuscript = (id: string, request: WritingUpdateRequest) =>
  post<WritingManuscript>(of(id), request);
export const deleteManuscript = (id: string) =>
  post<WritingManuscriptSummary>(of(id, "/delete"));
export const restoreManuscript = (id: string) =>
  post<WritingManuscriptSummary>(of(id, "/restore"));
export const exportManuscript = async (id: string) =>
  (await send(of(id, "/export"))).blob();
export const changeFiles = (id: string, operation: WritingFileOperation) =>
  post<WritingManuscript>(of(id, "/files"), operation);
export const uploadFile = async (id: string, path: string, file: Blob) =>
  (
    await send(
      of(id, `/files?path=${encodeURIComponent(path)}`),
      bytes("PUT", file),
    )
  ).json() as Promise<WritingFile>;
export const readFile = async (
  id: string,
  fileId: string,
  signal?: AbortSignal,
) =>
  (
    await send(of(id, `/files/${fileId}`), signal ? { signal } : {})
  ).arrayBuffer();
export const compileNow = (id: string) =>
  post<WritingCompileStatus>(of(id, "/compile"));
export const readPdf = async (
  id: string,
  compileId: string,
  signal?: AbortSignal,
) =>
  (
    await send(of(id, `/pdf/${compileId}`), signal ? { signal } : {})
  ).arrayBuffer();
export const placeInPdf = (
  id: string,
  compileId: string,
  fileId: string,
  line: number,
) =>
  read<WritingPdfPlace>(
    of(id, `/place?compile_id=${compileId}&file_id=${fileId}&line=${line}`),
  );
export const placeInSource = (
  id: string,
  compileId: string,
  page: number,
  x: number,
  y: number,
) =>
  read<WritingSourceAnswer>(
    of(
      id,
      `/source?compile_id=${compileId}&page=${page}&x=${x.toFixed(2)}&y=${y.toFixed(2)}`,
    ),
  );
export function syncAddress(id: string): string {
  const url = new URL(`${ROOT}${of(id, "/sync")}`, location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

/** The library's own BibTeX of a paper, then into the manuscript (11, 5). */
export async function citePaper(
  api: ApiClient,
  id: string,
  literatureId: string,
): Promise<WritingCiteResult> {
  const response = await api.fetch("/api/library/bibliography", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ literature_id: literatureId, format: "bibtex" }),
  });
  if (!response.ok) throw new Error("没有取到这篇文献的书目，请重试。");
  return post<WritingCiteResult>(of(id, "/cite"), {
    bibtex: await response.text(),
  });
}
