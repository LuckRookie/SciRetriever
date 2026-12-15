import { claimPending, isAllowed, readPending } from "./connect.js";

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
