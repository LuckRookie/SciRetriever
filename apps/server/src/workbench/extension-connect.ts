import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { inflateRawSync } from "node:zlib";
import {
  importObject,
  intakeAccountResult,
  parseExtensionConnectClaimRequest,
  parseIntakeAccountRequest,
  parseStrictJsonObject,
  type ExtensionConnectClaimResult,
  type ExtensionGrantResponse,
  type IntakeAccount,
  type IntakeExtensionInfo,
} from "@sciretriever/contracts";
import {
  AGENT_KEY_LIMIT,
  AGENT_KEY_NAME_MAX_BYTES,
  type AccountRecord,
  type AccountStore,
} from "./account-store.js";
import {
  assertRequestContentType,
  RequestContentTypeError,
} from "./machine-http.js";

export const EXTENSION_GRANT_PATH = "/api/extension/grant";
export const EXTENSION_CLAIM_PATH = "/api/v1/intake/connect/claim";
export const INTAKE_ACCOUNT_PATH = "/api/v1/intake/account";
export const EXTENSION_VERSION_HEADER = "x-sciretriever-extension-version";
const EXTENSION_GRANT_TTL_MS = 10 * 60 * 1000;
const EXTENSION_REQUEST_RE = /^[A-Za-z0-9_-]{43}$/u;
const EXTENSION_VERSION_RE = /^\d+(?:\.\d+){0,3}$/u;
const DEFAULT_BROWSER = "浏览器";
const MAX_BROWSER_BYTES = 32;
const MAX_PENDING_GRANTS = 256;
const MAX_USED_REQUESTS = 2048;

interface ClaimRateLimiter {
  canAttempt(peer: string): boolean;
  recordFailure(peer: string): void;
}

interface PendingGrant {
  readonly key: string;
  readonly account: IntakeAccount | null;
  readonly expiresAtMs: number;
}

let cachedBundledVersion: string | undefined;

function readManifestVersionFromZip(buf: Buffer): string | null {
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const method = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const dataStart = off + 30 + nameLen + extraLen;
    if (dataStart + compSize > buf.length) break;
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString("utf8");
    if (name === "manifest.json") {
      const slice = buf.subarray(dataStart, dataStart + compSize);
      const raw =
        method === 0 ? slice : method === 8 ? inflateRawSync(slice) : null;
      if (!raw) return null;
      const parsed = JSON.parse(raw.toString("utf8")) as { version?: unknown };
      return typeof parsed.version === "string" ? parsed.version : null;
    }
    off = dataStart + compSize;
  }
  return null;
}

/** Read the bundled browser-extension version from the packaged ZIP manifest (cached in memory). */
function readBundledExtensionVersion(): string {
  if (cachedBundledVersion !== undefined) return cachedBundledVersion;
  const zipCandidates = [
    new URL("../agent-access/browser-extension.zip", import.meta.url),
    ...(import.meta.url.endsWith(".ts")
      ? [
          new URL(
            "../../dist/agent-access/browser-extension.zip",
            import.meta.url,
          ),
        ]
      : []),
  ];
  for (const url of zipCandidates) {
    try {
      const version = readManifestVersionFromZip(readFileSync(url));
      if (version) {
        cachedBundledVersion = version;
        return version;
      }
    } catch {
      /* try next candidate */
    }
  }
  if (import.meta.url.endsWith(".ts")) {
    try {
      const raw = readFileSync(
        new URL(
          "../../../../apps/browser-extension/src/manifest.json",
          import.meta.url,
        ),
        "utf8",
      );
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === "string") {
        cachedBundledVersion = parsed.version;
        return parsed.version;
      }
    } catch {
      /* fallback below */
    }
  }
  cachedBundledVersion = "0.0.0";
  return cachedBundledVersion;
}

function isVersionOlder(client: string, current: string): boolean {
  const a = client.split(".").map(Number);
  const b = current.split(".").map(Number);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0,
      bv = b[i] ?? 0;
    if (av !== bv) return av < bv;
  }
  return false;
}

export function resolveExtensionVersionInfo(
  headerValue: string | string[] | undefined,
  currentVersion = readBundledExtensionVersion(),
): IntakeExtensionInfo {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  const client = typeof raw === "string" ? raw.trim() : "";
  if (
    !client ||
    !EXTENSION_VERSION_RE.test(client) ||
    !EXTENSION_VERSION_RE.test(currentVersion)
  )
    return { current: currentVersion, update: "none" };
  return {
    current: currentVersion,
    update: isVersionOlder(client, currentVersion) ? "suggested" : "none",
  };
}

function normalizeExtensionBrowser(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_BROWSER;
  const s = raw.trim().normalize("NFC");
  // eslint-disable-next-line no-control-regex
  if (!s.length || /[\u0000-\u001f\u007f]/u.test(s)) return DEFAULT_BROWSER;
  if (Buffer.byteLength(s, "utf8") > MAX_BROWSER_BYTES) return DEFAULT_BROWSER;
  return s;
}

function parseGrantBody(
  body: Record<string, unknown>,
): { readonly request: string; readonly browser: string } | null {
  const keys = Object.keys(body);
  if (
    !keys.includes("request") ||
    keys.some((k) => k !== "request" && k !== "browser")
  )
    return null;
  if (
    typeof body.request !== "string" ||
    !EXTENSION_REQUEST_RE.test(body.request)
  )
    return null;
  return {
    request: body.request,
    browser: normalizeExtensionBrowser(body.browser),
  };
}

function formatExtensionKeyName(
  browser: string,
  now: Date,
  attempt: number,
): { readonly name: string; readonly nameKey: string } {
  const prefix = "浏览器扩展 · ";
  const suffix = ` · ${now.getMonth() + 1}月${now.getDate()}日${attempt <= 1 ? "" : ` (${attempt})`}`;
  const budget =
    AGENT_KEY_NAME_MAX_BYTES -
    Buffer.byteLength(prefix, "utf8") -
    Buffer.byteLength(suffix, "utf8");
  let fitted = browser;
  if (Buffer.byteLength(fitted, "utf8") > budget) {
    fitted = "";
    for (const ch of browser) {
      if (Buffer.byteLength(fitted + ch, "utf8") > budget) break;
      fitted += ch;
    }
  }
  const name = `${prefix}${fitted}${suffix}`.normalize("NFC");
  return { name, nameKey: name.toLowerCase() };
}

/** In-memory, one-time, TTL-bounded store for browser extension connect grants (technical 10 §9.6). */
export class ExtensionGrantStore {
  private readonly pending = new Map<string, PendingGrant>();
  private readonly used = new Map<string, number>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  private sweep(nowMs: number): void {
    for (const [req, entry] of this.pending)
      if (entry.expiresAtMs <= nowMs) this.pending.delete(req);
  }

  isUsed(request: string): boolean {
    this.sweep(this.now().getTime());
    return this.used.has(request);
  }

  store(
    request: string,
    key: string,
    account: IntakeAccount | null,
  ):
    | { readonly ok: true; readonly expiresAtIso: string }
    | { readonly ok: false; readonly code: "extension-request-used" } {
    const nowMs = this.now().getTime();
    this.sweep(nowMs);
    if (this.used.has(request))
      return { ok: false, code: "extension-request-used" };
    if (this.pending.size >= MAX_PENDING_GRANTS) {
      const oldest = this.pending.keys().next().value;
      if (oldest !== undefined) this.pending.delete(oldest);
    }
    if (this.used.size >= MAX_USED_REQUESTS) {
      const oldest = this.used.keys().next().value;
      if (oldest !== undefined) this.used.delete(oldest);
    }
    const expiresAtMs = nowMs + EXTENSION_GRANT_TTL_MS;
    this.pending.set(request, { key, account, expiresAtMs });
    this.used.set(request, nowMs);
    return { ok: true, expiresAtIso: new Date(expiresAtMs).toISOString() };
  }

  claim(secret: string): {
    readonly key: string;
    readonly account: IntakeAccount | null;
  } | null {
    const nowMs = this.now().getTime();
    this.sweep(nowMs);
    const request = createHash("sha256")
      .update(secret, "utf8")
      .digest("base64url");
    const entry = this.pending.get(request);
    if (!entry) return null;
    this.pending.delete(request);
    if (entry.expiresAtMs <= nowMs) return null;
    return { key: entry.key, account: entry.account };
  }

  clear(): void {
    this.pending.clear();
    this.used.clear();
  }
}

export function grantExtensionForAccount(input: {
  readonly account: AccountRecord;
  readonly body: Record<string, unknown>;
  readonly store: AccountStore;
  readonly grants: ExtensionGrantStore;
  readonly now: Date;
}): {
  readonly status: number;
  readonly body: ExtensionGrantResponse | { readonly code: string };
} {
  const parsed = parseGrantBody(input.body);
  if (!parsed)
    return { status: 400, body: { code: "extension-grant-invalid" } };
  if (input.grants.isUsed(parsed.request))
    return { status: 409, body: { code: "extension-request-used" } };
  for (let attempt = 1; attempt <= AGENT_KEY_LIMIT + 1; attempt++) {
    const { name, nameKey } = formatExtensionKeyName(
      parsed.browser,
      input.now,
      attempt,
    );
    const created = input.store.createAgentKey({
      accountId: input.account.account_id,
      name,
      nameKey,
    });
    if (!created.ok) {
      if (created.code === "agent-key-name-exists") continue;
      return { status: 409, body: { code: created.code } };
    }
    const stored = input.grants.store(parsed.request, created.key, {
      display_name: input.account.display_name,
      username: input.account.username,
    });
    if (!stored.ok) return { status: 409, body: { code: stored.code } };
    input.store.recordAudit({
      actorAccountId: input.account.account_id,
      action: "account.extension-grant",
      targetAccountId: input.account.account_id,
      detail: {
        key_id: created.key_id,
        key_name: created.name,
        browser: parsed.browser,
        summary: `为浏览器扩展建钥匙 ${created.name}`,
      },
    });
    return {
      status: 200,
      body: {
        granted: true,
        key_name: created.name,
        expires_at: stored.expiresAtIso,
      },
    };
  }
  return { status: 409, body: { code: "agent-key-limit" } };
}

export function grantExtensionForSingleLibrary(
  body: unknown,
  webKey: string | undefined,
  grants: ExtensionGrantStore,
): {
  readonly status: number;
  readonly body: ExtensionGrantResponse | { readonly code: string };
} {
  const parsed =
    body && typeof body === "object" && !Array.isArray(body)
      ? parseGrantBody(body as Record<string, unknown>)
      : null;
  if (!parsed)
    return { status: 400, body: { code: "extension-grant-invalid" } };
  if (!webKey) return { status: 503, body: { code: "library-unavailable" } };
  const stored = grants.store(parsed.request, webKey, null);
  if (!stored.ok) return { status: 409, body: { code: stored.code } };
  return {
    status: 200,
    body: { granted: true, key_name: null, expires_at: stored.expiresAtIso },
  };
}

async function readClaimEnvelope(
  request: IncomingMessage,
  maxBytes: number,
): Promise<
  | { readonly ok: true; readonly secret: string }
  | { readonly ok: false; readonly status: number; readonly code: string }
> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.byteLength;
    if (total > maxBytes) {
      request.resume();
      return { ok: false, status: 413, code: "intake-request-too-large" };
    }
    chunks.push(b);
  }
  try {
    const raw = parseStrictJsonObject(Buffer.concat(chunks).toString("utf8"));
    const envelope = importObject(raw, ["protocol_version", "request"]);
    if (envelope.protocol_version !== 1) throw new Error("protocol_version");
    const { secret } = parseExtensionConnectClaimRequest(envelope.request);
    return { ok: true, secret };
  } catch {
    return { ok: false, status: 400, code: "intake-input-invalid" };
  }
}

/** Unauthenticated `POST /api/v1/intake/connect/claim` shared by portal and single-library servers. */
export async function handleExtensionClaimHttp(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  grants: ExtensionGrantStore,
  limiter: ClaimRateLimiter,
): Promise<void> {
  const reply = (
    status: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => {
    if (response.headersSent || response.destroyed) return;
    const text = JSON.stringify(body);
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Length": Buffer.byteLength(text),
      ...extraHeaders,
    });
    response.end(text);
  };
  if (request.method !== "POST") {
    reply(
      405,
      { protocol_version: 1, code: "method-not-allowed" },
      { Allow: "POST" },
    );
    return;
  }
  if (url.search) {
    request.resume();
    reply(400, { protocol_version: 1, code: "credential-in-url" });
    return;
  }
  try {
    assertRequestContentType(request);
  } catch (error) {
    request.resume();
    reply(error instanceof RequestContentTypeError ? 415 : 400, {
      protocol_version: 1,
      code:
        error instanceof RequestContentTypeError
          ? error.code
          : "intake-input-invalid",
    });
    return;
  }
  if (
    request.headers["x-sciretriever-protocol-version"] !== "1" ||
    request.headers["content-encoding"] !== undefined
  ) {
    request.resume();
    reply(400, { protocol_version: 1, code: "intake-input-invalid" });
    return;
  }
  const peer = request.socket.remoteAddress ?? "unknown";
  if (!limiter.canAttempt(peer)) {
    request.resume();
    reply(
      429,
      { protocol_version: 1, code: "login-rate-limited" },
      { "Retry-After": "60" },
    );
    return;
  }
  const parsed = await readClaimEnvelope(request, 4096);
  if (!parsed.ok) {
    reply(parsed.status, { protocol_version: 1, code: parsed.code });
    return;
  }
  const claimed = grants.claim(parsed.secret);
  if (!claimed) {
    limiter.recordFailure(peer);
    reply(404, { protocol_version: 1, code: "extension-request-unknown" });
    return;
  }
  const result: ExtensionConnectClaimResult = {
    key: claimed.key,
    account: claimed.account,
  };
  reply(200, { protocol_version: 1, result });
}

/** `POST /api/v1/intake/account` on portal: answers key's account and extension version status. */
export async function answerPortalIntakeAccount(
  request: IncomingMessage,
  response: ServerResponse,
  account: IntakeAccount,
  sendJson: (res: ServerResponse, status: number, body: unknown) => void,
): Promise<void> {
  const refuse = (status: number, code: string) =>
    sendJson(response, status, { protocol_version: 1, code });
  try {
    assertRequestContentType(request);
  } catch (error) {
    request.resume();
    if (error instanceof RequestContentTypeError)
      return refuse(415, error.code);
    throw error;
  }
  if (
    request.headers["x-sciretriever-protocol-version"] !== "1" ||
    request.headers["content-encoding"] !== undefined
  ) {
    request.resume();
    return refuse(400, "intake-input-invalid");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.byteLength;
    if (total > 4096) {
      request.resume();
      return refuse(413, "intake-request-too-large");
    }
    chunks.push(b);
  }
  try {
    const raw = parseStrictJsonObject(Buffer.concat(chunks).toString("utf8"));
    const envelope = importObject(raw, ["protocol_version", "request"]);
    if (envelope.protocol_version !== 1) throw new Error("protocol_version");
    parseIntakeAccountRequest(envelope.request);
  } catch {
    return refuse(400, "intake-input-invalid");
  }
  sendJson(response, 200, {
    protocol_version: 1,
    result: intakeAccountResult(
      account,
      resolveExtensionVersionInfo(request.headers[EXTENSION_VERSION_HEADER]),
    ),
  });
}
