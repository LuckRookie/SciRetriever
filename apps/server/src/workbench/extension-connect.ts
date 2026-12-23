import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  importObject,
  intakeAccountResult,
  isAgentKeyTier,
  parseExtensionConnectClaimRequest,
  parseIntakeAccountRequest,
  parseStrictJsonObject,
  type AgentGrantResponse,
  type AgentKeyTier,
  type ExtensionConnectClaimResult,
  type ExtensionGrantResponse,
  type IntakeAccount,
  type IntakeExtensionInfo,
} from "@sciretriever/contracts";
import {
  AGENT_KEY_LIMIT,
  AGENT_KEY_NAME_MAX_BYTES,
  normalizeAgentKeyName,
  type AccountRecord,
  type AccountStore,
} from "./account-store.js";
import {
  assertRequestContentType,
  RequestContentTypeError,
} from "./machine-http.js";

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

/** `{"version": …}` of a JSON file, or null when it cannot be read. */
export function versionIn(url: URL): string | null {
  try {
    const parsed = JSON.parse(readFileSync(url, "utf8")) as {
      version?: unknown;
    };
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

/**
 * The browser-extension version this service carries (cached): the file the
 * build writes beside the package; from source, the extension's manifest;
 * "0.0.0" when neither can be read.
 */
function readBundledExtensionVersion(): string {
  cachedBundledVersion ??=
    versionIn(
      new URL(
        "../agent-access/browser-extension.version.json",
        import.meta.url,
      ),
    ) ??
    (import.meta.url.endsWith(".ts")
      ? versionIn(
          new URL(
            "../../../../apps/browser-extension/src/manifest.json",
            import.meta.url,
          ),
        )
      : null) ??
    "0.0.0";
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

/** The request being allowed, or null when the body has anything but it and these. */
function requestOf(
  { request, ...rest }: Record<string, unknown>,
  others: readonly string[],
): string | null {
  return typeof request === "string" &&
    EXTENSION_REQUEST_RE.test(request) &&
    Object.keys(rest).every((key) => others.includes(key))
    ? request
    : null;
}

/** `name` cut to leave room for the rest, with a number from the second attempt on. */
function fitKeyName(
  prefix: string,
  name: string,
  suffix: string,
  attempt: number,
): { readonly name: string; readonly nameKey: string } {
  const tail = `${suffix}${attempt <= 1 ? "" : ` (${attempt})`}`;
  const budget =
    AGENT_KEY_NAME_MAX_BYTES - Buffer.byteLength(prefix + tail, "utf8");
  let fitted = "";
  for (const ch of name) {
    if (Buffer.byteLength(fitted + ch, "utf8") > budget) break;
    fitted += ch;
  }
  const whole = `${prefix}${fitted}${tail}`.normalize("NFC");
  return { name: whole, nameKey: whole.toLowerCase() };
}

/** The key to make for an account that allows a request. */
interface GrantPlan {
  readonly request: string;
  readonly tier: AgentKeyTier;
  readonly nameAt: (attempt: number) => { name: string; nameKey: string };
  readonly auditDetail: (keyName: string) => Record<string, unknown>;
}

/** What allowing the extension and allowing an Agent do differently. */
interface GrantKind {
  readonly invalid: "extension-grant-invalid" | "agent-grant-invalid";
  readonly used: "extension-request-used" | "agent-request-used";
  readonly auditAction: "account.extension-grant" | "account.agent-grant";
  readonly singleLibraryFields: readonly string[];
  readonly answersTier: boolean;
  readonly plan: (body: Record<string, unknown>, now: Date) => GrantPlan | null;
}

const EXTENSION_GRANT: GrantKind = {
  invalid: "extension-grant-invalid",
  used: "extension-request-used",
  auditAction: "account.extension-grant",
  singleLibraryFields: ["browser"],
  answersTier: false,
  plan: (body, now) => {
    const request = requestOf(body, ["browser"]);
    if (!request) return null;
    const browser = normalizeExtensionBrowser(body.browser);
    const day = ` · ${now.getMonth() + 1}月${now.getDate()}日`;
    return {
      request,
      // It can also fetch the PDF and parse the text after a capture.
      tier: "network-process",
      nameAt: (attempt) => fitKeyName("浏览器扩展 · ", browser, day, attempt),
      auditDetail: (keyName) => ({
        browser,
        summary: `为浏览器扩展建钥匙 ${keyName}`,
      }),
    };
  },
};

const AGENT_GRANT: GrantKind = {
  invalid: "agent-grant-invalid",
  used: "agent-request-used",
  auditAction: "account.agent-grant",
  singleLibraryFields: [],
  answersTier: true,
  plan: (body) => {
    const request = requestOf(body, ["name", "tier"]);
    const { tier } = body;
    const named =
      typeof body.name === "string" ? normalizeAgentKeyName(body.name) : null;
    if (!request || !named || !isAgentKeyTier(tier)) return null;
    return {
      request,
      tier,
      nameAt: (attempt) => fitKeyName("", named.name, "", attempt),
      auditDetail: (keyName) => ({
        tier,
        summary: `允许 Agent 连接，建钥匙 ${keyName}`,
      }),
    };
  },
};

/** What a signed-in page allows by a POST to this path, if anything. */
export function grantKindAt(pathname: string): GrantKind | null {
  if (pathname === "/api/extension/grant") return EXTENSION_GRANT;
  return pathname === "/api/agent/grant" ? AGENT_GRANT : null;
}

/** In-memory, one-time, TTL-bounded store for keys allowed on the page (technical 10 §9.6). */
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

  /** When the key will be dropped, or null when the request was allowed before. */
  store(
    request: string,
    key: string,
    account: IntakeAccount | null,
  ): string | null {
    const nowMs = this.now().getTime();
    this.sweep(nowMs);
    if (this.used.has(request)) return null;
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
    return new Date(expiresAtMs).toISOString();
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

type GrantReply = {
  readonly status: number;
  readonly body:
    | ExtensionGrantResponse
    | AgentGrantResponse
    | { readonly code: string };
};
const refuse = (status: number, code: string): GrantReply => ({
  status,
  body: { code },
});

/** Makes the signed-in account a key and keeps it for whoever holds the secret. */
export function grantForAccount(input: {
  readonly kind: GrantKind;
  readonly account: AccountRecord;
  readonly body: Record<string, unknown>;
  readonly store: AccountStore;
  readonly grants: ExtensionGrantStore;
  readonly now: Date;
}): GrantReply {
  const { kind, account, store, grants } = input;
  const plan = kind.plan(input.body, input.now);
  if (!plan) return refuse(400, kind.invalid);
  if (grants.isUsed(plan.request)) return refuse(409, kind.used);
  for (let attempt = 1; attempt <= AGENT_KEY_LIMIT + 1; attempt++) {
    const created = store.createAgentKey({
      accountId: account.account_id,
      ...plan.nameAt(attempt),
      tier: plan.tier,
    });
    if (!created.ok) {
      if (created.code === "agent-key-name-exists") continue;
      return refuse(409, created.code);
    }
    const expiresAt = grants.store(plan.request, created.key, {
      display_name: account.display_name,
      username: account.username,
    });
    if (!expiresAt) return refuse(409, kind.used);
    store.recordAudit({
      actorAccountId: account.account_id,
      action: kind.auditAction,
      targetAccountId: account.account_id,
      detail: {
        key_id: created.key_id,
        key_name: created.name,
        ...plan.auditDetail(created.name),
      },
    });
    return {
      status: 200,
      body: {
        granted: true,
        key_name: created.name,
        ...(kind.answersTier ? { tier: plan.tier } : {}),
        expires_at: expiresAt,
      },
    };
  }
  return refuse(409, "agent-key-limit");
}

/** Keeps the service's own Web key for whoever holds the secret. */
export function grantForSingleLibrary(
  kind: GrantKind,
  body: unknown,
  webKey: string | undefined,
  grants: ExtensionGrantStore,
): GrantReply {
  const request =
    body && typeof body === "object" && !Array.isArray(body)
      ? requestOf(body as Record<string, unknown>, kind.singleLibraryFields)
      : null;
  if (!request) return refuse(400, kind.invalid);
  if (!webKey) return refuse(503, "library-unavailable");
  const expiresAt = grants.store(request, webKey, null);
  if (!expiresAt) return refuse(409, kind.used);
  return {
    status: 200,
    body: {
      granted: true,
      key_name: null,
      ...(kind.answersTier ? { tier: null } : {}),
      expires_at: expiresAt,
    },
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
  tier: AgentKeyTier,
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
      tier,
    ),
  });
}
