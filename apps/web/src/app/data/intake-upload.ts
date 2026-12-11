import { ApiError } from "./api.js";
import { readFile, type BatchFile } from "./imports.js";
import type { JsonRecord } from "./wire.js";
import { errorMessage } from "../strings.js";

/** Files sent at once, as the import scripts send them. */
export const UPLOAD_SLOTS = 4;
/** The waits before a file's second and third attempt. */
export const RETRY_WAITS: readonly number[] = [1000, 2000];

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A failure that may pass by itself: the connection (fetch rejected, or an
 * answer that is not the service's JSON, such as a proxy's error page), the
 * service answering 5xx or 429, intake being unavailable for the moment, or
 * the paper's record changed by its other records being taken in meanwhile
 * (`intake-source-stale`). Any other refusal is the service's answer about
 * this file.
 */
export function transient(error: unknown): boolean {
  if (error instanceof ApiError)
    return (
      error.kind === "retryable" ||
      error.code === "intake-unavailable" ||
      error.code === "intake-source-stale"
    );
  return error instanceof TypeError || error instanceof SyntaxError;
}

/** What can be asked of the service about one owed file. */
export interface FileRoutes {
  /** Sends the file's bytes. */
  bytes: () => Promise<JsonRecord>;
  /** Reports the file's sha256. */
  hash: () => Promise<JsonRecord>;
  /** The file's entry among those still owed; null once it is settled. */
  owed: () => Promise<BatchFile | null>;
}
/**
 * One attempt at a file, keeping what earlier attempts learned. While other
 * files of the same paper are sent, its primary PDF can arrive and the file
 * then only needs its hash: `intake-file-hash-required` turns it to `/hash`
 * once, and a hash the service still wants the bytes for sends them. The
 * service closes such a refused upload early, so the browser may see a lost
 * connection instead: the next attempt first reads the file's entry again and
 * stops if it is settled, else sends what the entry now asks for.
 */
export function fileSender(
  action: BatchFile["action"],
  routes: FileRoutes,
): () => Promise<void> {
  let mode = action,
    recheck = false,
    switched = false;
  const bytes = async (): Promise<void> => {
    try {
      await routes.bytes();
    } catch (error) {
      if (error instanceof TypeError) recheck = true;
      else if (
        error instanceof ApiError &&
        error.code === "intake-file-hash-required" &&
        !switched
      ) {
        switched = true;
        mode = "hash";
        return hash();
      }
      throw error;
    }
  };
  const hash = async (): Promise<void> => {
    const file = readFile((await routes.hash()).file);
    if (file.status === "pending" && file.action === "upload") {
      mode = "upload";
      return bytes();
    }
  };
  return async () => {
    if (recheck) {
      const entry = await routes.owed();
      recheck = false;
      if (!entry) return;
      mode = entry.action;
    }
    return mode === "hash" ? hash() : bytes();
  };
}
/** Failures that end the whole run: the login or this page's connection is gone. */
const stops = (error: unknown) =>
  error instanceof ApiError &&
  (error.kind === "login" || error.code === "client-closed");

/** `work`, tried again after each wait of `RETRY_WAITS` while it fails transiently. */
export async function retrying<T>(
  work: () => Promise<T>,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      const delay = RETRY_WAITS[attempt];
      if (delay === undefined || !transient(error)) throw error;
      await wait(delay);
    }
  }
}

export interface SendEvents<T> {
  /** A file's first attempt starts. */
  started?: (item: T) => void;
  /** A file was received (`received`), or is given up for this run. */
  ended?: (item: T, received: boolean) => void;
}
/**
 * Sends each file at most once, `UPLOAD_SLOTS` at a time, each retried while
 * it fails transiently. A file that still fails is returned with its error and
 * the others go on; only a lost login or connection ends the run, after the
 * files already being sent have settled.
 */
export async function sendEach<T>(
  items: readonly T[],
  send: (item: T) => Promise<unknown>,
  events: SendEvents<T> = {},
  wait: (ms: number) => Promise<void> = sleep,
): Promise<{ item: T; error: unknown }[]> {
  const failed: { item: T; error: unknown }[] = [];
  const stopped: { error?: unknown }[] = [];
  let next = 0;
  const slot = async () => {
    while (!stopped.length && next < items.length) {
      const item = items[next++]!;
      let received = false;
      events.started?.(item);
      try {
        await retrying(() => send(item), wait);
        received = true;
      } catch (error) {
        if (stops(error)) stopped.push({ error });
        else failed.push({ item, error });
      } finally {
        events.ended?.(item, received);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(UPLOAD_SLOTS, items.length) }, slot),
  );
  if (stopped[0]) throw stopped[0].error;
  return failed;
}

/**
 * “n 个文件上传失败：原因”, each distinct reason with its count when there
 * are several; null when none failed.
 */
export function failedLine(
  failed: readonly { error: unknown }[],
): string | null {
  if (!failed.length) return null;
  const reasons = new Map<string, number>();
  for (const { error } of failed) {
    const reason = errorMessage(error);
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  const head = `${failed.length.toLocaleString()} 个文件上传失败：`;
  if (reasons.size === 1) return head + [...reasons.keys()][0];
  return `${head}${[...reasons]
    .map(
      ([reason, count]) =>
        `${reason.replace(/[。.]$/u, "")}（${count.toLocaleString()} 个）`,
    )
    .join("；")}。`;
}
