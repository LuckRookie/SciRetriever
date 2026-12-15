import { CaptureError, LibraryClient, REQUEST_UNKNOWN } from "./capture.js";

/**
 * Connecting by allowing it in the library's page (technical 10 §9.6): the
 * extension keeps a secret S, opens the allow page with the request number
 * R = Base64url(SHA-256(S)), and once the person has allowed it takes the
 * key against S. S stays in the extension's local storage until then, with
 * the library's address and the tab to go back to.
 */
interface Pending {
  secret: string;
  request: string;
  address: string;
  /** The tab the popup was opened on, made active again afterwards. */
  opener: number | null;
  /** When it was asked, in ms: the library forgets it after ten minutes. */
  at: number;
}
const PENDING = "connecting";
const PENDING_MS = 10 * 60 * 1000;

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/u, "");

/** R for S: Base64url of the SHA-256 of S's own text. */
async function requestNumber(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret),
  );
  return base64url(new Uint8Array(digest));
}

/** The browser's brand (Chrome, Edge…), as the key will be named; else “浏览器”. */
function browserName(): string {
  const data = (
    navigator as Navigator & {
      userAgentData?: { brands?: { brand: string }[] };
    }
  ).userAgentData;
  return (
    data?.brands?.find(
      ({ brand }) => !brand.startsWith("Not") && brand !== "Chromium",
    )?.brand ?? "浏览器"
  );
}

export async function readPending(): Promise<Pending | null> {
  const { [PENDING]: value } = await chrome.storage.local.get([PENDING]);
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  return typeof item.secret === "string" &&
    typeof item.request === "string" &&
    typeof item.address === "string" &&
    typeof item.at === "number"
    ? {
        secret: item.secret,
        request: item.request,
        address: item.address,
        opener: typeof item.opener === "number" ? item.opener : null,
        at: item.at,
      }
    : null;
}

/**
 * Keeps a new secret for `address` and opens its allow page. The page is
 * known later by its address and request number, not by its tab: the popup
 * closes as the new tab takes the focus, perhaps before it learns the id.
 */
export async function beginConnect(address: string): Promise<void> {
  const [opener] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  const secret = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const pending: Pending = {
    secret,
    request: await requestNumber(secret),
    address,
    opener: opener?.id ?? null,
    at: Date.now(),
  };
  await chrome.storage.local.set({ address, [PENDING]: pending });
  const page = new URL("/connect/extension", address);
  page.searchParams.set("request", pending.request);
  page.searchParams.set("browser", browserName());
  await chrome.tabs.create({ url: page.toString() });
}

/** The allow page of this request, once allowed (`…&done=1`). */
export function isAllowed(url: string, pending: Pending): boolean {
  try {
    const page = new URL(url);
    return (
      page.origin === pending.address &&
      page.pathname === "/connect/extension" &&
      page.searchParams.get("request") === pending.request &&
      page.searchParams.get("done") === "1"
    );
  } catch {
    return false;
  }
}

/**
 * Takes the key and keeps it where a key typed in earlier versions was
 * kept, so the rest of the extension is the same either way. Not allowed
 * (yet): S is kept for a page still open, and dropped once the library has
 * forgotten it. Resolves to whether the extension is now connected.
 */
export async function claimPending(pending: Pending): Promise<boolean> {
  try {
    const { key } = await new LibraryClient(pending.address, null).claim(
      pending.secret,
    );
    await chrome.storage.local.set({ address: pending.address, key });
    await chrome.storage.local.remove([PENDING]);
    return true;
  } catch (error) {
    if (
      error instanceof CaptureError &&
      error.code === REQUEST_UNKNOWN &&
      Date.now() - pending.at > PENDING_MS
    )
      await chrome.storage.local.remove([PENDING]);
    return false;
  }
}

/**
 * The library's address and its key, kept in the extension's own local
 * storage, never synced (ADR 0075, revised 2026-12-04): the key handed over
 * when allowed in the library's page, or one typed in by an earlier
 * version, kept as it is. A device token kept by an earlier version is no
 * longer accepted and is dropped.
 */
export interface Connection {
  address: string;
  key: string;
}
export async function storedConnection(): Promise<Connection | null> {
  const value = await chrome.storage.local.get(["address", "key", "token"]);
  if (value.token !== undefined) await chrome.storage.local.remove(["token"]);
  return typeof value.address === "string" && typeof value.key === "string"
    ? { address: value.address, key: value.key }
    : null;
}
