import type { WebPageData } from "./page.js";

/** A library address: http(s), a host and a port, nothing after it. */
export function normalizeAddress(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new CaptureError(
      "地址格式有误，示例：http://localhost:4174",
      "address",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new CaptureError("地址须以 http:// 或 https:// 开头", "address");
  return url.origin;
}

/** The match pattern a host permission is requested for. */
export const originPattern = (address: string) =>
  `${new URL(address).origin}/*`;

export class CaptureError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "CaptureError";
  }
}

export interface Identifier {
  namespace: "doi" | "arxiv";
  value: string;
}
/** A DOI or arXiv number the user typed when the page had none. */
export function manualIdentifier(text: string): Identifier | null {
  const value = text.trim();
  const doi = /(10\.\d{4,9}\/\S+)/u.exec(value)?.[1];
  if (doi) return { namespace: "doi", value: doi.toLowerCase() };
  const arxiv =
    /^(?:arxiv:\s*)?((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?)$/iu.exec(
      value,
    )?.[1];
  return arxiv ? { namespace: "arxiv", value: arxiv } : null;
}
/** The library's limit on a page, in canonical JSON bytes (`WEB_PAGE_LIMITS.bytes`). */
export const PAGE_BYTES = 512 * 1024;
/** The page's size as the library measures it: JSON of NFC text, in UTF-8. */
export const pageBytes = (page: WebPageData) =>
  new TextEncoder().encode(
    JSON.stringify(page, (_key, value: unknown) =>
      typeof value === "string" ? value.normalize("NFC") : value,
    ),
  ).byteLength;
/**
 * The page with the identifier the user typed, as the tag a publisher would
 * have put there (`citation_doi`, `citation_arxiv_id`); the library reads it
 * like any other. The page stays within the library's limit as `readPage`
 * trims it: the links go first, then JSON-LD, then the page's own `meta`,
 * each from the end; the typed identifier is kept.
 */
export function withIdentifier(
  page: WebPageData,
  identifier: Identifier,
): WebPageData {
  const typed = {
    attribute: "name" as const,
    key: identifier.namespace === "doi" ? "citation_doi" : "citation_arxiv_id",
    content: identifier.value,
  };
  const out: WebPageData = {
    ...page,
    meta: [typed, ...page.meta.slice(0, 499)],
    json_ld: [...page.json_ld],
    ...(page.links ? { links: [...page.links] } : {}),
  };
  while (pageBytes(out) > PAGE_BYTES && out.links?.length) out.links.pop();
  if (out.links?.length === 0) delete out.links;
  while (pageBytes(out) > PAGE_BYTES && out.json_ld.length) out.json_ld.pop();
  while (pageBytes(out) > PAGE_BYTES && out.meta.length > 1) out.meta.pop();
  return out;
}

/**
 * How the library matched the page to an existing paper (2-D4, revoking
 * ADR 0079 §3): only strict identity (`"identity"`, identifier or strict
 * fallback key) merges into an existing literature; similarity-only hits create
 * a new paper and list candidates in `possible_duplicates`.
 */
export type MatchedBy = "identity";
interface PossibleDuplicate {
  literature_id: string;
  title: string | null;
  first_author: string | null;
  publication_year: number | null;
  similarity: number;
}
/**
 * The library's preview of a page (`/api/v1/intake/pages/preview`): what it
 * read from the page, and whether it holds the paper by strict identity.
 * Nothing is written.
 */
export interface Lookup {
  /** In the catalog by strict identity: the library's paper or a candidate (ADR 0067 §2). */
  found: boolean;
  /**
   * Found and in the library; false for a candidate, which collecting takes
   * into the library (ADR 0067 §3). A library that does not say it is
   * taken for collected, as before.
   */
  collected?: boolean;
  /**
   * In the library: the folders it is directly in, not their ancestors. A
   * library before 0.3.1 does not say, and none are shown.
   */
  folder_ids?: string[];
  matched_by: MatchedBy | null;
  literature_id: string | null;
  library_title: string | null;
  possible_duplicates?: PossibleDuplicate[];
  metadata: {
    title: string | null;
    authors: { display_name: string }[];
    publication_year: number | null;
    identifiers: Identifier[];
  };
  has_pdf: boolean;
  pdf_url: string | null;
}
/** The PDF the extension downloaded, as the save reports it. */
export interface PageFile {
  file_name: string;
  size_bytes: number;
  sha256: string;
  /** Where it actually came from, after redirects. */
  source_url: string;
}
export interface Folder {
  folder_id: string;
  parent_id: string | null;
  name: string;
}
/** Every way the library settles a file (`IntakeFileStatus.status`). */
export type FileOutcome =
  | "pending"
  | "uploaded"
  | "existing"
  | "attached"
  | "conflict";
export interface FileStatus {
  file_id: string;
  action: "upload" | "hash";
  status: FileOutcome;
  reason: string | null;
}
/** The receipt of `/api/v1/intake/pages/save`; a PDF goes on through its batch. */
export interface CaptureResult {
  item_id: string;
  batch_id: string;
  literature_id: string | null;
  disposition: "created" | "enriched" | "matched" | "restored" | null;
  /** Already in the library (enriched or matched): how it was found. */
  matched_by: MatchedBy | null;
  /** Already in the library: that paper's title. */
  library_title: string | null;
  /** Newly created paper with similar library candidates (2-D4). */
  possible_duplicates?: PossibleDuplicate[];
  metadata: { status: string; job_id: string | null; code: string | null };
  missing_folder_ids: string[];
  file: FileStatus | null;
  /**
   * What the library goes on to do (page specs “收藏之后”): null or absent
   * when nothing was asked, or the library predates it.
   */
  follow_up?: FollowUpAnswer | null;
}
/** After a capture, the library fetches a PDF the paper lacks, then parses its full text. */
export interface FollowUp {
  acquire_pdf: boolean;
  archive: boolean;
}
/** Each step asked: not decided yet, queued as a task, or not needed; null when not asked. */
type FollowUpState = "pending" | "started" | "skipped";
interface FollowUpAnswer {
  acquire_pdf: FollowUpState | null;
  archive: FollowUpState | null;
}
/**
 * The line under the PDF's (page specs “收藏之后”), of the steps asked: one
 * queued is “已开始”, one the library has not yet decided is “已交给文献库”
 * with “需要时”, one it needs not is left out; none to say, no line. Asked
 * of a library that does not answer, that it is too old to.
 */
const TASKS = "进度见文献库的“任务”。";
export function followUpLine(
  asked: FollowUp | null,
  answer: FollowUpAnswer | null | undefined,
): string {
  if (!asked) return "";
  if (!answer) return "文献库版本较旧，没有接着获取与解析";
  const state = (step: keyof FollowUp) => (asked[step] ? answer[step] : null);
  const pdf = state("acquire_pdf"),
    text = state("archive");
  if (pdf === "started")
    return text === "started"
      ? `已开始获取 PDF，之后解析全文，${TASKS}`
      : text === "pending"
        ? `已开始获取 PDF，之后需要时解析全文，${TASKS}`
        : `已开始获取 PDF，${TASKS}`;
  if (text === "started")
    return pdf === "pending"
      ? `已开始解析全文，需要时获取 PDF 也已交给文献库，${TASKS}`
      : `已开始解析全文，${TASKS}`;
  const waiting = [
    pdf === "pending" ? "获取 PDF" : null,
    text === "pending" ? "解析全文" : null,
  ].filter(Boolean);
  return waiting.length
    ? `已交给文献库：需要时${waiting.join("、")}，${TASKS}`
    : "";
}

/** The account a key belongs to, on a service with accounts (technical 10 §9.4). */
interface Account {
  display_name: string;
  username: string;
}
/** Whether the library would have a newer extension used (technical 10 §9.6). */
type ExtensionUpdate = "none" | "suggested" | "required";
const UPDATES: readonly ExtensionUpdate[] = ["none", "suggested", "required"];
/** `/api/v1/intake/account`: whose key it is, and what the library says of this version. */
export interface AccountAnswer {
  account: Account | null;
  update: ExtensionUpdate;
}
/** `/api/v1/intake/connect/claim`: the key the library made when the person allowed it. */
interface Claimed {
  key: string;
  account: Account | null;
}

/** The library's answer when the key is refused (product interface 2.4.1). */
export const KEY_REFUSED = "login-failed";
/** No allowed request for this secret: not yet allowed, expired, or taken. */
export const REQUEST_UNKNOWN = "extension-request-unknown";
/**
 * The extension's version, put in by the build from the manifest; a
 * client outside the build (the tests of this module) sends none.
 */
declare const EXTENSION_VERSION: string | undefined;
const version =
  typeof EXTENSION_VERSION === "string" ? EXTENSION_VERSION : null;
const MESSAGES: Record<string, string> = {
  [KEY_REFUSED]: "连接已被收回，请重新连接",
  "login-rate-limited": "尝试次数过多，请 1 分钟后重试",
  "agent-key-tier":
    "这把钥匙的档位不够：请取消“获取 PDF”与“解析全文”，或在“设置 → Agent 与扩展”里改档。",
  "credential-in-url": "地址里不能带密钥，请只填写地址。",
  "intake-item-empty": "未在此页面读取到书目，无法收藏。",
  "intake-identity-conflict":
    "该标识在文献库中对应多篇文献，请前往文献库处理。",
  "intake-request-conflict": "本次收藏与之前的请求不一致，请重新打开弹窗。",
  "intake-pdf-invalid": "下载到的文件不是可读的 PDF。",
  "intake-disk-space": "文献库所在磁盘空间不足。",
  "intake-request-too-large": "页面上的书目信息过长，未保存。",
  "intake-file-hash-mismatch": "上传的 PDF 与下载的不一致，请重试。",
  "intake-file-size-mismatch": "上传的 PDF 与下载的不一致，请重试。",
  "intake-upload-cancelled": "PDF 上传中断，请重试。",
};
/** The library refused the request's shape: a field it does not know, from an older library. */
export const INPUT_INVALID = "intake-input-invalid";

const readAccount = (value: unknown): Account | null => {
  const account = (value && typeof value === "object" ? value : {}) as Partial<
    Record<keyof Account, unknown>
  >;
  return typeof account.display_name === "string" &&
    typeof account.username === "string"
    ? { display_name: account.display_name, username: account.username }
    : null;
};

/**
 * The library's intake routes, over the browser's own fetch. Every request
 * carries the key as `Authorization: Bearer` and leaves the page's cookies
 * behind (`credentials: "omit"`): the key is the only credential (ADR 0075,
 * revised 2026-12-04). Only the claim goes without one: it carries the
 * secret the key is handed over against (technical 10 §9.6).
 */
export class LibraryClient {
  constructor(
    readonly address: string,
    private readonly key: string | null,
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
  ) {}
  private async send(
    path: string,
    init: RequestInit,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.address}${path}`, {
        ...init,
        credentials: "omit",
        headers: {
          ...(init.headers as Record<string, string>),
          "X-Sciretriever-Protocol-Version": "1",
          ...(version ? { "X-Sciretriever-Extension-Version": version } : {}),
          ...(this.key ? { Authorization: `Bearer ${this.key}` } : {}),
        },
      });
    } catch {
      throw new CaptureError(`无法连接 ${this.address}`, "unreachable");
    }
    const body = (await response.json().catch(() => null)) as {
      code?: unknown;
      result?: unknown;
    } | null;
    if (!response.ok) {
      const code =
        typeof body?.code === "string" ? body.code : `http-${response.status}`;
      throw new CaptureError(
        MESSAGES[code] ?? `文献库拒绝了请求（${code}）。`,
        code,
      );
    }
    if (!body?.result || typeof body.result !== "object")
      throw new CaptureError("文献库的回复无法识别。", "invalid-reply");
    return body.result as Record<string, unknown>;
  }
  private call(path: string, request: unknown) {
    return this.send(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ protocol_version: 1, request }),
    });
  }
  /** The library reads the page: in the library or not, and with or without a PDF. */
  async lookup(page: WebPageData): Promise<Lookup> {
    return (await this.call("/api/v1/intake/pages/preview", {
      page,
    })) as unknown as Lookup;
  }
  /**
   * Whose key this is (`/api/v1/intake/account`): the account on a service
   * with accounts, null on a single library; and whether this version
   * should give way to a newer one. A value not known here is no update.
   */
  async account(): Promise<AccountAnswer> {
    const result = await this.call("/api/v1/intake/account", {});
    const extension = (
      result.extension && typeof result.extension === "object"
        ? result.extension
        : {}
    ) as { update?: unknown };
    return {
      account: readAccount(result.account),
      update: UPDATES.find((update) => update === extension.update) ?? "none",
    };
  }
  /** Takes the key allowed in the library's page, once, against the secret. */
  async claim(secret: string): Promise<Claimed> {
    const result = await this.call("/api/v1/intake/connect/claim", { secret });
    if (typeof result.key !== "string" || !result.key)
      throw new CaptureError("文献库的回复无法识别。", "invalid-reply");
    return { key: result.key, account: readAccount(result.account) };
  }
  /** The folder tree to file the page into (`/api/v1/intake/folders`). */
  async folders(): Promise<Folder[]> {
    const result = await this.call("/api/v1/intake/folders", {});
    return (Array.isArray(result.items) ? result.items : []) as Folder[];
  }
  async save(request: {
    request_id: string;
    page: WebPageData;
    folder_ids: string[];
    file: PageFile | null;
    /** Sent only when something is asked: a library before it refuses the field. */
    follow_up?: FollowUp;
  }): Promise<CaptureResult> {
    return (await this.call(
      "/api/v1/intake/pages/save",
      request,
    )) as unknown as CaptureResult;
  }
  /** The saved PDF goes through the batch the save formed: its hash, or its bytes. */
  async hash(saved: CaptureResult, sha256: string): Promise<FileStatus> {
    return (await this.call(`${fileRoute(saved)}/hash`, { sha256 }))
      .file as FileStatus;
  }
  async bytes(saved: CaptureResult, file: Blob): Promise<FileStatus> {
    return (
      await this.send(`${fileRoute(saved)}/bytes`, {
        method: "POST",
        headers: { "Content-Type": "application/pdf" },
        body: file,
      })
    ).file as FileStatus;
  }
}
const fileRoute = (saved: CaptureResult) => {
  if (!saved.file)
    throw new CaptureError("本次收藏未登记 PDF。", "invalid-reply");
  return `/api/v1/intake/batches/${encodeURIComponent(saved.batch_id)}/files/${encodeURIComponent(saved.file.file_id)}`;
};

/** Folders in tree order, each with its depth for indentation. */
export function folderTree(
  folders: Folder[],
): { folder: Folder; depth: number }[] {
  const children = new Map<string | null, Folder[]>();
  for (const folder of folders)
    children.set(folder.parent_id, [
      ...(children.get(folder.parent_id) ?? []),
      folder,
    ]);
  const ids = new Set(folders.map((folder) => folder.folder_id));
  const out: { folder: Folder; depth: number }[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const folder of children.get(parent) ?? []) {
      out.push({ folder, depth });
      walk(folder.folder_id, depth + 1);
    }
  };
  walk(null, 0);
  // Folders whose parent is not in the list still show, at the top level.
  for (const folder of folders)
    if (
      folder.parent_id &&
      !ids.has(folder.parent_id) &&
      !out.some((o) => o.folder === folder)
    ) {
      out.push({ folder, depth: 0 });
      walk(folder.folder_id, 1);
    }
  return out;
}

export async function sha256(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** The library's limit on a file name, in UTF-8 bytes (`parseIntakeFileName`). */
const NAME_BYTES = 255;
const utf8 = (text: string) => new TextEncoder().encode(text).byteLength;
/**
 * The address's last path segment as the upload's file name, within the
 * library's rules: no path separators, control or format characters, at
 * most 255 UTF-8 bytes with `.pdf`, cut at whole characters. A name with
 * nothing left is the identifier, or `paper.pdf`.
 */
export function pdfName(url: string, identifiers: Identifier[]): string {
  let name = "";
  try {
    name = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
  } catch {
    name = "";
  }
  const clean = (text: string) =>
    text
      .normalize("NFC")
      .replace(/[\\/:]/gu, "_")
      .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "")
      .trim();
  let stem = clean(name).replace(/\.pdf$/iu, "");
  if (!stem || stem === "." || stem === "..")
    stem = clean(identifiers[0]?.value ?? "") || "paper";
  let out = "";
  for (const character of stem) {
    if (utf8(out + character) + utf8(".pdf") > NAME_BYTES) break;
    out += character;
  }
  return `${out.trim() || "paper"}.pdf`;
}
