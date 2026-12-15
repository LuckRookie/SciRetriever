import { LibraryClient } from "./capture.js";
import {
  collect,
  downloads,
  dropCapture,
  isMessage,
  keepCapture,
  markKeyRefused,
  readCaptures,
  rememberFolder,
  titleOf,
  type Capture,
  type CollectRequest,
  type Outcome,
  type Step,
} from "./collect.js";
import {
  claimPending,
  isAllowed,
  readPending,
  storedConnection,
} from "./connect.js";

/**
 * The extension's service worker (technical 10 §9.6): when the library's
 * allow page says it was allowed, the key is taken at once, the page is
 * closed and the tab the popup was opened on comes back. The URL of a tab
 * is visible here only on the library's own address, the one host the
 * person let the extension reach when connecting; no other permission.
 * A worker the browser stopped meanwhile misses this; the popup then
 * takes the key the next time it opens.
 */
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url) void allowed(tabId, change.url);
});

async function allowed(tabId: number, url: string) {
  const pending = await readPending();
  if (!pending || !isAllowed(url, pending)) return;
  if (!(await claimPending(pending))) return;
  await chrome.tabs.remove(tabId).catch(() => undefined);
  if (pending.opener !== null)
    await chrome.tabs
      .update(pending.opener, { active: true })
      .catch(() => undefined);
}

/**
 * Collecting runs here, not in the popup, so it finishes when the popup
 * closes (page specs “收藏中”). Each run is marked with this instance: a
 * capture still “running” under another instance was cut off when the
 * browser stopped the worker, and is marked interrupted before anything
 * else is answered.
 */
const WORKER = crypto.randomUUID();
const ready = (async () => {
  for (const [tabId, capture] of await readCaptures())
    if (capture.state === "running" && capture.worker !== WORKER)
      await keepCapture(tabId, {
        state: "done",
        url: capture.url,
        outcome: { kind: "interrupted", title: capture.title },
      });
})().catch(() => undefined);

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (!isMessage(message)) return undefined;
  void ready
    .then(() =>
      message.type === "collect" ? begin(message.request) : undefined,
    )
    .then(respond, () => respond(false));
  return true;
});
chrome.tabs.onRemoved.addListener((tabId) => void dropCapture(tabId));

/** Tabs collecting in this instance: one capture per tab at a time. */
const running = new Set<number>();
async function begin(request: CollectRequest): Promise<boolean> {
  const { tabId } = request;
  if (running.has(tabId)) return false;
  running.add(tabId);
  const base = { url: request.page.url, title: titleOf(request) };
  const connection = await storedConnection().catch(() => null);
  // Disconnected or connected anew since this capture began: it no longer
  // belongs to the connection kept, and writes nothing more, its badge gone.
  const own = async () => {
    const kept = await storedConnection();
    return (
      connection !== null &&
      kept?.address === connection.address &&
      kept.key === connection.key
    );
  };
  const publish = async (capture: Capture) => {
    if (await own()) await keepCapture(tabId, capture);
    else await dropCapture(tabId);
  };
  const progress = (step: Step) =>
    publish({ state: "running", ...base, step, worker: WORKER });
  try {
    if (!connection) {
      await keepCapture(tabId, {
        state: "done",
        url: base.url,
        outcome: {
          kind: "not-collected",
          title: base.title,
          reason: "这次收藏所用的连接已被收回",
        },
      });
      running.delete(tabId);
      return true;
    }
    await progress(
      downloads(request) && request.pdfAllowed ? "download" : "save",
    );
  } catch (error) {
    running.delete(tabId);
    throw error;
  }
  void awake(async () => {
    try {
      let outcome: Outcome;
      try {
        outcome = await collect(
          request,
          new LibraryClient(connection.address, connection.key),
          progress,
        );
      } catch {
        outcome = {
          kind: "not-collected",
          title: base.title,
          reason: "收藏失败，请重试",
        };
      }
      const done: Capture = { state: "done", url: base.url, outcome };
      // Refused: the key is forgotten only when it is still the one kept,
      // and only then is it said; a newer connection is left alone.
      if (outcome.kind === "refused") {
        if (await markKeyRefused(connection)) await keepCapture(tabId, done);
        else await dropCapture(tabId);
        return;
      }
      if (!(await own())) return void (await dropCapture(tabId));
      const [folder] = request.folder_ids;
      if (outcome.kind === "collected" && folder)
        await rememberFolder(folder).catch(() => undefined);
      await keepCapture(tabId, done);
    } catch {
      await dropCapture(tabId).catch(() => undefined);
    } finally {
      running.delete(tabId);
    }
  });
  return true;
}

/**
 * Chrome stops a worker idle for 30 seconds; since Chrome 110 every
 * extension API call starts that count again. A long download or upload
 * is kept alive with a trivial call every 20 seconds, as Chrome's own
 * guide does, and only while something runs.
 */
let working = 0;
let timer: ReturnType<typeof setInterval> | undefined;
async function awake(work: () => Promise<void>) {
  if (working++ === 0)
    timer = setInterval(() => void chrome.runtime.getPlatformInfo(), 20_000);
  try {
    await work();
  } finally {
    if (--working === 0) clearInterval(timer);
  }
}
