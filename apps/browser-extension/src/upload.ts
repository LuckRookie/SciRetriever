import {
  CaptureError,
  sha256,
  type LibraryClient,
  type PendingFile,
} from "./capture.js";

/**
 * Background upload of a confirmed batch's files (literature and materials
 * 6.4.9 “文件”“续传”; plan 28 block 16.5). The library's list of files it
 * still waits for is the only progress: nothing of it is kept here, so a
 * background the browser stopped reads the list again and goes on. One file
 * at a time; a file whose action is `upload` goes as bytes, one whose action
 * is `hash` only as its sha256.
 */

/** What the extension keeps for an upload (6.4.9 “续传”): the batch, the library, Zotero's address. */
export interface UploadRecord {
  batch_id: string;
  /** `user` or `group:<id>`, as the import chose it. */
  library: string;
  zotero: string;
  /** Set when the upload waits for the user: the library refused the token. */
  paused?: string | null;
  /** Every file the library waited for has been handed over. */
  done?: boolean;
}
export const UPLOAD_KEY = "upload";
export function uploadRecord(value: unknown): UploadRecord | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  return typeof v.batch_id === "string" &&
    typeof v.library === "string" &&
    typeof v.zotero === "string"
    ? {
        batch_id: v.batch_id,
        library: v.library,
        zotero: v.zotero,
        paused: typeof v.paused === "string" ? v.paused : null,
        done: v.done === true,
      }
    : null;
}

/** Where a file's bytes come from; a reason when it has none. */
export interface FileSource {
  read(file: PendingFile): Promise<Blob | { reason: string }>;
}
/** The source cannot be reached at all (Zotero closed): the upload waits. */
export class SourceUnavailable extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "SourceUnavailable";
  }
}

/** The library refused the device: it must be connected again. */
export const RECONNECT_CODES = new Set([
  "device-token-invalid",
  "device-revoked",
  "device-purpose-forbidden",
]);
const reconnect = (error: unknown) =>
  error instanceof CaptureError &&
  (RECONNECT_CODES.has(error.code) || error.status === 401);
/** Worth trying again shortly: the library did not answer, or asked to wait. */
const transient = (error: unknown) =>
  error instanceof CaptureError &&
  (error.code === "unreachable" ||
    error.status === 408 ||
    error.status === 429 ||
    (error.status !== null && error.status >= 500));

export type UploadOutcome =
  /** Nothing more is waited for, or what is left could not be found here. */
  | { kind: "done"; delivered: number; failed: Map<string, string> }
  /** The library or Zotero cannot be reached now: try again later. */
  | { kind: "waiting"; code: string; delivered: number }
  /** The library refused the token: stop until the user connects again. */
  | { kind: "reconnect"; code: string; delivered: number }
  /** The batch will take no files: cancelled, withdrawn, or not confirmed. */
  | { kind: "ended"; code: string; delivered: number };

/**
 * Hands over every file the batch waits for, one at a time, as the library's
 * list gives them. A file tried in this run is not tried again in it; the
 * list is read again after a pass that wrote, since a write whose reply was
 * lost is no longer waited for.
 */
export async function uploadPending(options: {
  client: LibraryClient;
  batch: string;
  source: FileSource;
  /** Pauses between tries of a transient failure (tests pass a quick one). */
  sleep?: (ms: number) => Promise<void>;
  tries?: number;
  /** After each file handed over. */
  onDelivered?: (file: PendingFile, status: string) => void;
}): Promise<UploadOutcome> {
  const { client, batch, source } = options;
  const sleep =
    options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const tries = options.tries ?? 3;
  const failed = new Map<string, string>();
  const tried = new Set<string>();
  let delivered = 0;
  /** A request, tried again after a short wait when the library is busy or away. */
  const patient = async <T>(request: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await request();
      } catch (error) {
        if (!transient(error) || attempt + 1 >= tries) throw error;
        await sleep(1000 * 2 ** attempt);
      }
    }
  };
  try {
    for (;;) {
      const current = await patient(() => client.batch(batch));
      if (["collecting", "awaiting-confirmation"].includes(current.state))
        return { kind: "ended", code: "intake-not-confirmed", delivered };
      if (["cancelled", "withdrawn"].includes(current.state))
        return {
          kind: "ended",
          code: `intake-batch-${current.state}`,
          delivered,
        };
      if (current.state === "finished") break;
      let cursor: string | null = null,
        wrote = false;
      do {
        const page = await patient(() => client.pendingFiles(batch, cursor));
        for (const file of page.items) {
          if (tried.has(file.file_id)) continue;
          tried.add(file.file_id);
          wrote = true;
          const reason = await deliver(file);
          if (reason) failed.set(file.file_id, reason);
        }
        cursor = page.next_cursor;
      } while (cursor);
      // Metadata still being read may add files; a pass that wrote reads the
      // list once more, so a write whose reply was lost is not sent again.
      const after = await patient(() => client.batch(batch));
      const reading =
        after.state === "running" && after.progress?.phase === "metadata";
      if (reading) {
        await sleep(2000);
        continue;
      }
      if (!wrote) break;
    }
  } catch (error) {
    if (error instanceof SourceUnavailable)
      return { kind: "waiting", code: error.code, delivered };
    if (reconnect(error))
      return {
        kind: "reconnect",
        code: (error as CaptureError).code,
        delivered,
      };
    if (transient(error))
      return { kind: "waiting", code: (error as CaptureError).code, delivered };
    throw error;
  }
  return { kind: "done", delivered, failed };

  /** One file: its bytes or its hash; a reason when it was not handed over. */
  async function deliver(file: PendingFile): Promise<string | null> {
    if (file.action !== "upload" && file.action !== "hash")
      return "file-action-invalid";
    const found = await source.read(file);
    if (!(found instanceof Blob)) return found.reason;
    if (file.size_bytes !== null && found.size !== file.size_bytes)
      return "size-mismatch";
    // The bytes are read for the hash only when it is needed.
    const digest =
      file.action === "hash" || file.expected_sha256
        ? await sha256(await found.arrayBuffer())
        : null;
    if (file.expected_sha256 && digest !== file.expected_sha256)
      return "sha256-mismatch";
    let status: string;
    try {
      status = (
        file.action === "hash"
          ? await patient(() => client.fileHash(batch, file.file_id, digest!))
          : await patient(() => client.fileBytes(batch, file.file_id, found))
      ).status;
    } catch (error) {
      if (reconnect(error) || transient(error)) throw error;
      return error instanceof CaptureError ? error.code : "file-request-failed";
    }
    if (status === "uploaded" || status === "existing") {
      delivered++;
      options.onDelivered?.(file, status);
      return null;
    }
    return status === "conflict"
      ? "intake-file-conflict"
      : "file-reply-invalid";
  }
}

/**
 * Zotero's local API as the files' source (6.4.9 “文件” 1): `/items/<key>/file`
 * answering with the bytes. A redirect to a `file://` address cannot be
 * followed from the extension; that file waits for the data folder (16.6).
 * The paths follow the Web API v3 under `/api` (to be confirmed by block 14).
 */
export function zoteroSource(
  address: string,
  library: string,
  fetcher: typeof fetch = (...args) => fetch(...args),
): FileSource {
  const base = `${address.replace(/\/+$/u, "")}/api${
    library === "user" ? "/users/0" : `/groups/${library.split(":", 2)[1]}`
  }`;
  return {
    async read(file) {
      if (!/^[A-Z0-9]{8}$/u.test(file.external_id))
        return { reason: "file-reference-not-zotero" };
      let response: Response;
      try {
        response = await fetcher(`${base}/items/${file.external_id}/file`, {
          credentials: "omit",
          redirect: "manual",
          headers: {
            "Zotero-API-Version": "3",
            "Zotero-Allowed-Request": "1",
          },
        });
      } catch {
        throw new SourceUnavailable("zotero-unreachable");
      }
      if (
        response.type === "opaqueredirect" ||
        [301, 302, 303, 307, 308].includes(response.status)
      )
        return { reason: "zotero-file-elsewhere" };
      if (response.status !== 200)
        return { reason: `zotero-file-${response.status}` };
      return await response.blob();
    },
  };
}
