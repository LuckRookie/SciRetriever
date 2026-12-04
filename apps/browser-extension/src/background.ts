import { LibraryClient } from "./capture.js";
import {
  UPLOAD_KEY,
  uploadPending,
  uploadRecord,
  zoteroSource,
  type UploadRecord,
} from "./upload.js";

/**
 * The extension's background (Manifest V3 service worker): uploads a
 * confirmed batch's files (plan 28 block 16.5). The browser may stop it at
 * any time; whatever wakes it (starting, the periodic alarm, a change of the
 * stored connection, a message) reads the stored record and goes on from the
 * library's list of files it still waits for.
 */
const ALARM = "upload";
let running: Promise<void> | null = null;

/** Goes on with the stored upload, once at a time in this background. */
function resume(): Promise<void> {
  running ??= work().finally(() => {
    running = null;
  });
  return running;
}

async function work(): Promise<void> {
  const stored = await chrome.storage.local.get([
    "address",
    "token",
    UPLOAD_KEY,
  ]);
  const record = uploadRecord(stored[UPLOAD_KEY]);
  if (!record || record.done) {
    await chrome.alarms.clear(ALARM);
    return;
  }
  // Without a token the upload waits for the user to connect again.
  if (typeof stored.address !== "string" || typeof stored.token !== "string")
    return;
  if (record.paused) await save({ ...record, paused: null });
  const outcome = await uploadPending({
    client: new LibraryClient(stored.address, stored.token),
    batch: record.batch_id,
    source: zoteroSource(record.zotero, record.library),
  }).catch(() => ({ kind: "waiting" as const, code: "upload-failed" }));
  switch (outcome.kind) {
    case "done":
      await save({ ...record, paused: null, done: true });
      await chrome.alarms.clear(ALARM);
      return;
    case "reconnect":
      // As the popup does: the token is gone; the popup asks to connect again.
      await chrome.storage.local.remove(["token"]);
      await save({ ...record, paused: outcome.code });
      return;
    case "ended":
      await chrome.storage.local.remove([UPLOAD_KEY]);
      await chrome.alarms.clear(ALARM);
      return;
    case "waiting":
      // The alarm wakes the background again.
      return;
  }
}
const save = (record: UploadRecord) =>
  chrome.storage.local.set({ [UPLOAD_KEY]: record });

/** Starts uploading a confirmed batch's files (sent by the import page). */
async function start(record: UploadRecord) {
  await save({ ...record, paused: null, done: false });
  await chrome.alarms.create(ALARM, { periodInMinutes: 1 });
  await resume();
}

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  const record =
    message && typeof message === "object" && message.type === "upload-start"
      ? uploadRecord(message)
      : null;
  if (!record) return false;
  void start(record).then(() => reply({ started: true }));
  return true;
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) void resume();
});
chrome.storage.onChanged.addListener((changes, area) => {
  // Connected again: the paused upload goes on.
  if (area === "local" && "token" in changes && changes.token?.newValue)
    void resume();
});
chrome.runtime.onStartup.addListener(() => void resume());
// Woken for any reason, the background goes on where the library says.
void resume();
