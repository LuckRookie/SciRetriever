import { storedConnection, type Connection } from "./connect.js";
import type { WebPageData } from "./page.js";
import {
  CaptureError,
  INPUT_INVALID,
  KEY_REFUSED,
  pdfName,
  sha256,
  type CaptureResult,
  type FileOutcome,
  followUpLine,
  type FollowUp,
  type LibraryClient,
  type Lookup,
} from "./capture.js";

/**
 * Collecting a page, done by the service worker so that it finishes when
 * the popup closes (page specs “收藏中”): the popup asks for the PDF's site
 * inside the click and hands the rest over; the worker downloads, saves and
 * uploads, keeping each tab's progress and result in session storage, where
 * the popup reads them. Nothing here touches the DOM.
 */
export interface CollectRequest {
  /** The tab the popup was opened on: its badge, its progress. */
  tabId: number;
  page: WebPageData;
  preview: Lookup;
  folder_ids: string[];
  folderName: string | null;
  /**
   * The PDF the preview names goes with it: chosen, or the page is the PDF.
   * A PDF page is not saved without it (product interface 2.4.2).
   */
  withPdf: boolean;
  /** The browser let the extension reach the PDF's site, asked in the click. */
  pdfAllowed: boolean;
  /** “收藏之后”: what the library goes on to do, by itself. */
  follow_up: FollowUp;
}
export type Step = "download" | "save" | "upload";
/**
 * What the popup shows afterwards. `known`: the paper the preview showed
 * was already in the library; `complete`: nothing the person asked for is
 * missing, so the badge says done rather than “!”.
 */
export type Outcome =
  | {
      kind: "collected";
      known: boolean;
      title: string | null;
      summary: string;
      notes: string[];
      complete: boolean;
    }
  | { kind: "not-collected"; title: string | null; reason: string }
  /** The worker stopped midway (browser closed, extension reloaded). */
  | { kind: "interrupted"; title: string | null }
  /** The key was refused: it is forgotten, and the popup asks to connect. */
  | { kind: "refused" };
export type Capture =
  | {
      state: "running";
      url: string;
      title: string | null;
      step: Step;
      /** The worker instance doing it; another instance means it stopped. */
      worker: string;
    }
  | { state: "done"; url: string; outcome: Outcome };

/** Every way the library settles the PDF (`IntakeFileStatus.status`). */
const FILE_RESULTS: Record<FileOutcome, string> = {
  uploaded: "PDF 已上传。",
  existing: "文献库已有相同的 PDF。",
  attached: "文献库已有另一份 PDF，这份已存为附件。",
  conflict: "文献库已有另一份 PDF，未替换。",
  pending: "PDF 尚未上传，可重试。",
};
/** A reason as one sentence: the library's messages end with “。” already. */
export const sentence = (text: string) => `${text.replace(/[。.]$/u, "")}。`;
const refusedKey = (error: unknown) =>
  error instanceof CaptureError && error.code === KEY_REFUSED;
const failure = (error: unknown, fallback: string) =>
  error instanceof CaptureError ? error.message : fallback;

/** The title the popup showed for the page. */
export const titleOf = (request: Pick<CollectRequest, "page" | "preview">) =>
  request.preview.metadata.title ?? request.page.title;
/** Whether the PDF the preview names is downloaded. */
export const downloads = (
  request: Pick<CollectRequest, "preview" | "withPdf">,
) => request.withPdf && !!request.preview.pdf_url;

/** Downloads with the browser's own network and sign-in; nothing of it goes to the library. */
async function downloadPdf(
  url: string,
): Promise<{ bytes: ArrayBuffer; source_url: string } | { failure: string }> {
  try {
    const response = await fetch(url, {
      credentials: "include",
      redirect: "follow",
    });
    if (!response.ok) return { failure: `网站返回 ${response.status}` };
    const bytes = await response.arrayBuffer();
    const head = new TextDecoder().decode(new Uint8Array(bytes.slice(0, 5)));
    return head === "%PDF-"
      ? { bytes, source_url: response.url || url }
      : { failure: "下载内容不是 PDF，可能需要登录，或无全文权限" };
  } catch {
    return { failure: "网络请求失败，请检查网络后重试" };
  }
}

/**
 * Downloads, saves and uploads; `report` is told each step as it begins.
 * Resolves to what the popup shows; it does not throw.
 */
export async function collect(
  request: CollectRequest,
  client: LibraryClient,
  report: (step: Step) => Promise<void>,
): Promise<Outcome> {
  const { page, preview, folder_ids } = request;
  const title = titleOf(request);
  let pdf: { bytes: ArrayBuffer; sha256: string; source_url: string } | null =
      null,
    pdfFailure: string | null = null;
  if (downloads(request) && preview.pdf_url) {
    if (!request.pdfAllowed)
      pdfFailure = `未获得访问 ${new URL(preview.pdf_url).host} 的权限`;
    else {
      await report("download");
      const downloaded = await downloadPdf(preview.pdf_url);
      if ("bytes" in downloaded)
        pdf = {
          bytes: downloaded.bytes,
          sha256: await sha256(downloaded.bytes),
          source_url: downloaded.source_url,
        };
      else pdfFailure = downloaded.failure;
    }
  }
  // A PDF page without its file is refused by the library: not sent.
  if (page.is_pdf && !pdf)
    return {
      kind: "not-collected",
      title,
      reason: `PDF 未能下载：${pdfFailure ?? "页面上未找到 PDF"}`,
    };
  const asked =
    request.follow_up.acquire_pdf || request.follow_up.archive
      ? request.follow_up
      : null;
  const plain: Parameters<LibraryClient["save"]>[0] = {
    request_id: crypto.randomUUID(),
    page,
    folder_ids,
    file: pdf
      ? {
          file_name: pdfName(pdf.source_url, preview.metadata.identifiers),
          size_bytes: pdf.bytes.byteLength,
          sha256: pdf.sha256,
          source_url: pdf.source_url,
        }
      : null,
  };
  let body = asked ? { ...plain, follow_up: asked } : plain;
  let result: CaptureResult;
  try {
    await report("save");
    try {
      result = await client.save(body);
    } catch (error) {
      // A library before “收藏之后” refuses the whole save for the field it
      // does not know: the same request goes again without it, and the
      // result says nothing more was asked of it.
      if (
        !asked ||
        !(error instanceof CaptureError) ||
        error.code !== INPUT_INVALID
      )
        throw error;
      body = plain;
      result = await client.save(body);
    }
  } catch (error) {
    return refusedKey(error)
      ? { kind: "refused" }
      : {
          kind: "not-collected",
          title,
          reason: failure(error, "收藏失败，请重试"),
        };
  }
  let file = result.file;
  if (pdf && file?.status === "pending") {
    try {
      await report("upload");
      if (file.action === "hash") file = await client.hash(result, pdf.sha256);
      // A different PDF than the library's is asked for in full (ADR 0080).
      if (file.status === "pending" && file.action === "upload")
        file = await client.bytes(
          result,
          new Blob([pdf.bytes], { type: "application/pdf" }),
        );
    } catch (error) {
      if (refusedKey(error)) return { kind: "refused" };
      pdfFailure = failure(error, "PDF 上传失败，请重试。");
    }
  }
  if (page.is_pdf) {
    // The PDF is the item: nothing is in the library until it is accepted.
    if (pdfFailure || !file || file.status === "pending")
      return {
        kind: "not-collected",
        title,
        reason: `PDF 未收藏：${pdfFailure ?? FILE_RESULTS.pending}`,
      };
    // The first receipt came before recognition; the same request now
    // returns what the library made of it.
    // Without it, which paper and which folder are not known: the first
    // receipt says neither, so it is not shown as the result.
    const first = followUpLine(asked, result.follow_up);
    try {
      result = await client.save(body);
    } catch (error) {
      if (refusedKey(error)) return { kind: "refused" };
      return unconfirmed(title, first);
    }
    if (result.literature_id === null) return unconfirmed(title, first);
  } else if (asked && result.follow_up && pdf && !pdfFailure) {
    // “收藏之后” waits on the PDF the page brought: handed over, the same
    // request once more reads what the library now makes of it. Not had,
    // the first answer stands; a refused key is refused as anywhere else.
    try {
      const later = await client.save(body);
      if (later.follow_up) result = { ...result, follow_up: later.follow_up };
    } catch (error) {
      if (refusedKey(error)) return { kind: "refused" };
    }
  }
  return collected(request, result, file, pdfFailure, asked);
}

/** A PDF page's PDF is in the library, its final receipt not had. */
const unconfirmed = (title: string | null, followUp: string): Outcome => ({
  kind: "collected",
  known: false,
  title,
  summary:
    "PDF 已收进文献库，暂时没能确认是哪一篇和是否放入文件夹，可在文献库查看。",
  notes: [followUp].filter(Boolean),
  complete: false,
});

/** The result of a save, in the words of page specs “收藏结果”. */
function collected(
  request: CollectRequest,
  result: CaptureResult,
  file: CaptureResult["file"],
  pdfFailure: string | null,
  asked: FollowUp | null,
): Outcome {
  const { preview, folderName, withPdf } = request;
  // Already in the library before this: the paper the preview showed, not
  // a candidate. A new paper or a collected candidate is newly collected.
  const existing =
    result.disposition !== null && result.disposition !== "created";
  const known =
    existing &&
    preview.found &&
    preview.collected !== false &&
    result.literature_id === preview.literature_id;
  const shown = (existing ? result.library_title : null) ?? titleOf(request);
  const named = `《${shown ?? "无标题"}》`;
  const filed = folderName && !result.missing_folder_ids.length;
  // The folder chosen was one the preview said it was in: nothing moved.
  const there = request.folder_ids.some((id) =>
    preview.folder_ids?.includes(id),
  );
  const added =
    file && (file.status === "uploaded" || file.status === "attached");
  const duplicate = !existing ? result.possible_duplicates?.[0] : undefined;
  const summary = known
    ? filed
      ? there
        ? `${named}已在文件夹「${folderName}」中。`
        : `已将${named}放入文件夹「${folderName}」。`
      : added && !pdfFailure
        ? `已为${named}添加 PDF。`
        : `文献库已有${named}。`
    : duplicate
      ? `已新建；与库里《${duplicate.title ?? "无标题"}》可能是同一篇的不同版本，可在疑似重复中处理${filed ? `，并放入文件夹「${folderName}」` : ""}。`
      : // The library forms one batch of collected pages per day, named by
        // its own date.
        `已收藏到当天的「网页收藏」${filed ? `，并放入文件夹「${folderName}」` : ""}。`;
  const pdfLine = pdfFailure
    ? `PDF 未收藏：${sentence(pdfFailure)}`
    : file
      ? FILE_RESULTS[file.status]
      : withPdf
        ? ""
        : "仅收藏书目。";
  return {
    kind: "collected",
    known,
    title: shown,
    summary,
    notes: [
      result.missing_folder_ids.length ? "所选文件夹已不存在，未放入。" : "",
      pdfLine,
      followUpLine(asked, result.follow_up),
    ].filter(Boolean),
    complete: !pdfFailure && file?.status !== "pending",
  };
}

const captureKey = (tabId: number) => `capture:${tabId}`;
/** Session storage holds only what this extension wrote: checked, not parsed. */
function isCapture(value: unknown): value is Capture {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<Record<keyof Capture, unknown>>;
  return (
    typeof item.url === "string" &&
    (item.state === "running" || item.state === "done")
  );
}
export async function readCapture(tabId: number): Promise<Capture | null> {
  const key = captureKey(tabId);
  const { [key]: value } = await chrome.storage.session.get([key]);
  return isCapture(value) ? value : null;
}
/** Every tab's capture, for the worker when it starts. */
export async function readCaptures(): Promise<[number, Capture][]> {
  const all = await chrome.storage.session.get(null);
  return Object.entries(all).flatMap(([key, value]) => {
    const tabId = Number(key.slice("capture:".length));
    return key.startsWith("capture:") &&
      Number.isInteger(tabId) &&
      isCapture(value)
      ? [[tabId, value] as [number, Capture]]
      : [];
  });
}
/** The capture of `tabId` as it changes, while the popup is open. */
export function onCapture(
  tabId: number,
  listener: (capture: Capture) => void,
): void {
  const key = captureKey(tabId);
  chrome.storage.session.onChanged.addListener((changes) => {
    const value = changes[key]?.newValue;
    if (isCapture(value)) listener(value);
  });
}

/**
 * The badge on the extension's button, on that tab only: “…” while
 * collecting, “✓” when done, “!” when nothing or not the PDF was collected.
 * The colours are design core rule 5's in progress (grey), done (green)
 * and failed (red), as the default theme gives them.
 */
const BADGES = {
  running: { text: "…", color: "#605e58" },
  done: { text: "✓", color: "#2f5a40" },
  problem: { text: "!", color: "#9a3a32" },
} as const;
function badgeOf(capture: Capture) {
  if (capture.state === "running") return BADGES.running;
  return capture.outcome.kind === "collected" && capture.outcome.complete
    ? BADGES.done
    : BADGES.problem;
}
/**
 * Keeps the capture and shows its badge. Resolves to false when the tab is
 * gone: the browser refuses a badge for a tab it does not have, and the
 * capture is then dropped.
 */
export async function keepCapture(
  tabId: number,
  capture: Capture,
): Promise<boolean> {
  const { text, color } = badgeOf(capture);
  const shown = await chrome.action
    .setBadgeBackgroundColor({ tabId, color })
    .then(() => chrome.action.setBadgeText({ tabId, text }))
    .then(
      () => true,
      () => false,
    );
  if (shown) await chrome.storage.session.set({ [captureKey(tabId)]: capture });
  else await dropCapture(tabId);
  return shown;
}
/**
 * The folders chosen in the last captures collected, newest first, at most
 * three (page specs “选文件夹”), in the extension's own storage. The popup
 * lists only those still in the library's folder list.
 */
const RECENT = "recent-folders";
export async function recentFolders(): Promise<string[]> {
  const { [RECENT]: value } = await chrome.storage.local.get([RECENT]);
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string")
    : [];
}
export async function rememberFolder(id: string): Promise<void> {
  const kept = (await recentFolders()).filter((other) => other !== id);
  await chrome.storage.local.set({ [RECENT]: [id, ...kept].slice(0, 3) });
}

/**
 * Disconnecting or connecting again: every tab's capture and badge go, so
 * that no result of the library left behind shows under the new one.
 */
export async function dropCaptures(): Promise<void> {
  for (const [tabId] of await readCaptures()) await dropCapture(tabId);
}
/** A result once shown, or one for another page: gone, with its badge. */
export async function dropCapture(tabId: number): Promise<void> {
  await chrome.storage.session.remove([captureKey(tabId)]);
  await chrome.action.setBadgeText({ tabId, text: "" }).catch(() => undefined);
}

/**
 * The key was refused during a capture in the background: forgotten only
 * when it is still the one kept, so a connection made meanwhile stays; the
 * next popup, on any tab, then says so when it asks to connect again.
 * Resolves to whether the kept key was the one refused.
 */
const KEY_TAKEN_BACK = "key-refused";
export async function markKeyRefused(used: Connection): Promise<boolean> {
  const kept = await storedConnection();
  if (kept?.address !== used.address || kept.key !== used.key) return false;
  await chrome.storage.local.remove(["key"]);
  await chrome.storage.session.set({ [KEY_TAKEN_BACK]: true });
  return true;
}
export async function takeKeyRefused(): Promise<boolean> {
  const { [KEY_TAKEN_BACK]: value } = await chrome.storage.session.get([
    KEY_TAKEN_BACK,
  ]);
  if (value === undefined) return false;
  await chrome.storage.session.remove([KEY_TAKEN_BACK]);
  return value === true;
}

/** What the popup sends the worker. */
type Message =
  | { type: "collect"; request: CollectRequest }
  /** Answered once the worker has looked at what an earlier one left. */
  | { type: "ready" };
export function isMessage(value: unknown): value is Message {
  if (!value || typeof value !== "object") return false;
  const message = value as { type?: unknown; request?: unknown };
  return (
    message.type === "ready" ||
    (message.type === "collect" &&
      !!message.request &&
      typeof message.request === "object")
  );
}
