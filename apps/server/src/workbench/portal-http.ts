import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";
import {
  importObject,
  intakeAccountResult,
  parseIntakeAccountRequest,
  parseStrictJsonObject,
  type AccountLibraryStats,
  type AccountsDataRoot,
  type AccountsDataRootErrorCode,
} from "@sciretriever/contracts";
import type { AccountServiceResetScope } from "../configuration/account-layer.js";
import type {
  ConfigurationServicesSource,
  ModelAssignmentEntry,
  ParsingAssignmentState,
} from "../configuration/owner.js";
import {
  AUTH_PUBLIC_ASSETS,
  LOGIN_BODY_BYTES,
  LoginRateLimiter,
  WEB_SESSION_TTL_MS,
  authCookieName,
  computeListenUrls,
  derivePasswordHash,
  formatAuthCookie,
  parseBrowserRequestAddress,
  parseHostAddress,
  parseSameOriginAddress,
  parseSessionCookieValue,
  summarizeUserAgent,
  type PortalIdentity,
  type WorkbenchSecretCheck,
} from "./access.js";
import {
  ADMIN_LEGACY_KEY_NAME,
  AGENT_KEY_PREFIX,
  AccountStore,
  localYearMonth,
  normalizeAgentKeyName,
  normalizeDisplayName,
  normalizeUsername,
  validateNewPassword,
  validatePasswordForAccount,
  type AccountQuotaCategory,
  type AccountRecord,
  type AccountRole,
  type AccountUsageSummary,
} from "./account-store.js";
import { isAuthFontPath, staticAssetCacheControl } from "./assets.js";
import type { WorkbenchStaticAsset } from "./http.js";
import {
  assertRequestContentType,
  credentialInUrl,
  RequestContentTypeError,
} from "./machine-http.js";
import { PortalProxy } from "./portal-proxy.js";
import { webKeyPath } from "./web-key.js";

const CSP_HEADER =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; font-src 'self' blob:; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' blob:; connect-src 'self'; object-src 'none'; frame-src blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

export type PortalClientVerification =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        | "client-required"
        | "csrf-required"
        | "library-unavailable";
    };

export type PortalLibraryResolution =
  | { readonly ok: true; readonly socketPath: string }
  | {
      readonly ok: false;
      readonly code: "library-unavailable" | "library-capacity";
      readonly failure_code?: string | null;
      readonly failure_reason?: string | null;
    };

export class PortalSystemConfigurationError extends Error {
  readonly code = "system-configuration-invalid" as const;
  constructor(
    readonly reason: string,
    options?: ErrorOptions,
  ) {
    super(`system-configuration-invalid: ${reason}`, options);
    this.name = "PortalSystemConfigurationError";
  }
}

export interface PortalLibraryStatus {
  readonly open: boolean;
  readonly busy: boolean;
  readonly failed: boolean;
  readonly failure_code?: string | null;
  readonly failure_reason?: string | null;
}

export type PortalDataRootUpdateResult =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly previousPath: string;
      readonly dataRoot: AccountsDataRoot;
    }
  | {
      readonly ok: false;
      readonly code: AccountsDataRootErrorCode;
      readonly reason: string;
    };

export interface PortalAccountManager {
  getLibraryStatus(accountId: string): Promise<PortalLibraryStatus>;
  getLibraryStats?(accountId: string): AccountLibraryStats;
  scheduleAllLibraryStats?(accountIds: readonly string[]): void;
  requestDiskMeasure?(accountId: string): AccountLibraryStats;
  getDataRoot?(): Promise<AccountsDataRoot>;
  setDataRoot?(path: string): Promise<PortalDataRootUpdateResult>;
  prepareNewMemberLibrary(
    accountId: string,
  ): Promise<
    | { readonly ok: true; readonly libraryHome: string }
    | { readonly ok: false; readonly code: "accounts-data-root-unsupported" }
  >;
  cleanupFailedLibraryDir(libraryHome: string): Promise<void>;
  closeLibraryNow(accountId: string): Promise<void>;
  reopenLibrary(accountId: string): Promise<PortalLibraryStatus>;
  resetAccountServices?(
    accountId: string,
    category: AccountServiceResetScope,
  ): Promise<
    | { readonly ok: true; readonly library: PortalLibraryStatus }
    | {
        readonly ok: false;
        readonly code: "account-not-found" | "system-library-not-resettable";
      }
  >;
}

export interface PortalAccountUsagePayload extends AccountUsageSummary {
  readonly services: ConfigurationServicesSource;
  readonly assignments?: readonly ModelAssignmentEntry[];
  readonly parsing?: ParsingAssignmentState;
}

export interface PortalHttpOptions {
  readonly home: string;
  readonly host: string;
  readonly port: number;
  readonly store: AccountStore;
  readonly adminKey: string;
  readonly adminKeyFile?: string;
  readonly authAssets: ReadonlyMap<string, WorkbenchStaticAsset>;
  readonly resolveLibrarySocket: (
    accountId: string,
  ) => Promise<string | null | PortalLibraryResolution>;
  readonly verifyClient: (
    accountId: string,
    sessionId: string,
    clientId: string,
    csrf?: string,
  ) => Promise<PortalClientVerification>;
  readonly onSessionRevoked: (accountId: string, sessionId: string) => void;
  readonly accounts?: PortalAccountManager;
  readonly getAccountUsage?: (
    accountId: string,
  ) => Promise<PortalAccountUsagePayload | null>;
  readonly onQuotaChanged?: (
    accountId: string,
    categories: readonly AccountQuotaCategory[],
  ) => void | Promise<void>;
  /** Injectable wall clock for monthly usage and usage-history windows. */
  readonly now?: () => Date;
}

export interface PortalHttpServer {
  readonly server: Server;
  readonly port: number;
  readonly host: string;
  readonly listenAddress: string;
  readonly origin: string;
  readonly urls: readonly string[];
  readonly cookieName: string;
  revokeSession(accountId: string, sessionId: string): void;
  revokeAgentKey(keyId: string): void;
  stopAccepting(): Promise<void>;
  close(): Promise<void>;
}

/**
 * In-memory constant-time verifier for the admin's legacy Web key ("原 web 钥匙", spec §7).
 * Never stores the plaintext key; keeps only a salted scrypt hash and a per-process HMAC cache.
 */
class MemoryWebKeyVerifier {
  private readonly salt = randomBytes(16);
  private hash: Buffer | undefined;
  private readonly macKey = randomBytes(32);
  private verifiedMac: Buffer | undefined;
  private hasSraPrefix = false;
  private closed = false;

  private constructor(private readonly limiter: LoginRateLimiter) {}

  static async create(
    key: string,
    limiter: LoginRateLimiter,
  ): Promise<MemoryWebKeyVerifier> {
    const verifier = new MemoryWebKeyVerifier(limiter);
    verifier.hasSraPrefix = key.startsWith(AGENT_KEY_PREFIX);
    verifier.hash = await derivePasswordHash(key, verifier.salt);
    return verifier;
  }

  private mac(secret: string): Buffer {
    return createHmac("sha256", this.macKey).update(secret).digest();
  }

  async verify(
    secret: string,
    peer: string,
    options?: { readonly recordFailure?: boolean },
  ): Promise<WorkbenchSecretCheck> {
    const recordFailure = options?.recordFailure ?? true;
    if (this.closed || !this.hash) return "invalid";
    if (!this.limiter.canAttempt(peer)) return "rate-limited";
    if (
      this.verifiedMac &&
      typeof secret === "string" &&
      Buffer.byteLength(secret) <= 1024
    ) {
      const mac = this.mac(secret);
      const ok = timingSafeEqual(mac, this.verifiedMac);
      mac.fill(0);
      if (ok) return "ok";
    }
    if (
      typeof secret !== "string" ||
      !secret.length ||
      Buffer.byteLength(secret) > 1024
    ) {
      if (recordFailure) this.limiter.recordFailure(peer);
      return "invalid";
    }
    if (secret.startsWith(AGENT_KEY_PREFIX) && !this.hasSraPrefix) {
      if (recordFailure) this.limiter.recordFailure(peer);
      return "invalid";
    }
    const result = await this.limiter.runScrypt(peer, undefined, async () => {
      if (this.closed || !this.hash) return false;
      let candidate: Buffer | undefined;
      try {
        candidate = await derivePasswordHash(secret, this.salt);
        const ok =
          !this.closed && !!this.hash && timingSafeEqual(candidate, this.hash);
        if (ok) this.verifiedMac ??= this.mac(secret);
        return ok;
      } finally {
        candidate?.fill(0);
      }
    });
    if (result.rateLimited) return "rate-limited";
    if (!result.value) {
      if (recordFailure) this.limiter.recordFailure(peer);
      return "invalid";
    }
    return "ok";
  }

  close(): void {
    this.closed = true;
    this.hash?.fill(0);
    this.hash = undefined;
    this.verifiedMac?.fill(0);
    this.verifiedMac = undefined;
    this.macKey.fill(0);
  }
}

function setPortalSecurityHeaders(response: ServerResponse): void {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Content-Security-Policy", CSP_HEADER);
}

function json(response: ServerResponse, status: number, value: unknown): void {
  if (response.headersSent || response.destroyed) return;
  setPortalSecurityHeaders(response);
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  response.end(body);
}

function redirect(response: ServerResponse, location: string): void {
  if (response.headersSent || response.destroyed) return;
  setPortalSecurityHeaders(response);
  response.writeHead(303, { Location: location });
  response.end();
}

function isJsonContentType(value: string | undefined): boolean {
  return (
    typeof value === "string" &&
    /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/iu.test(
      value,
    )
  );
}

async function readBoundedJsonBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly status: 400 | 413 }
> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > maxBytes) return { ok: false, status: 413 };
    chunks.push(bytes);
  }
  try {
    return { ok: true, value: parseStrictJsonObject(Buffer.concat(chunks)) };
  } catch {
    return { ok: false, status: 400 };
  }
}

function isBearerAllowedPath(pathname: string): boolean {
  return pathname === "/mcp" || pathname.startsWith("/api/v1/intake/");
}

function normalizeApiPath(pathname: string): string {
  return pathname.startsWith("/api/v1/")
    ? `/api/${pathname.slice("/api/v1/".length)}`
    : pathname;
}

function accountPayload(account: AccountRecord) {
  return {
    id: account.account_id,
    username: account.username,
    display_name: account.display_name,
    role: account.role,
    must_change_password: account.must_change_password,
  };
}

const INTAKE_ACCOUNT_PATH = "/api/v1/intake/account";

/**
 * `POST /api/v1/intake/account` with a key: the display name and username
 * of the account the key belongs to, so the browser extension can show
 * whose library it collects into (technical 10 §9.4). Read-only; no other
 * account and nothing of the key goes out. The envelope is checked as the
 * library checks its intake requests.
 */
async function answerIntakeAccount(
  request: IncomingMessage,
  response: ServerResponse,
  account: AccountRecord,
): Promise<void> {
  const refuse = (status: number, code: string) =>
    json(response, status, { protocol_version: 1, code });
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
  const body = await readBoundedJsonBody(request, 4096);
  if (!body.ok)
    return body.status === 413
      ? refuse(413, "intake-request-too-large")
      : refuse(400, "intake-input-invalid");
  try {
    const envelope = importObject(body.value, ["protocol_version", "request"]);
    if (envelope.protocol_version !== 1) throw new Error("protocol_version");
    parseIntakeAccountRequest(envelope.request);
  } catch {
    return refuse(400, "intake-input-invalid");
  }
  json(response, 200, {
    protocol_version: 1,
    result: intakeAccountResult(account),
  });
}

function sessionActor(accountId: string, sessionId: string): string {
  return `account:${accountId}/web-session:${sessionId}`;
}

function legacyKeyActor(accountId: string): string {
  return `account:${accountId}/agent:${ADMIN_LEGACY_KEY_NAME}`;
}

function agentKeyActor(accountId: string, keyName: string): string {
  return `account:${accountId}/agent:${keyName}`;
}

function rejectSocket(socket: Duplex, statusLine: string): void {
  if (socket.destroyed) return;
  socket.end(
    `HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

/**
 * Portal HTTP + WebSocket server: owns the single public TCP listener, account
 * authentication/session lifecycle, portal-owned account/session routes, and
 * streaming proxy to per-account library Unix sockets (spec §§3–5).
 */
export async function startPortalHttp(
  options: PortalHttpOptions,
): Promise<PortalHttpServer> {
  const cookieName = authCookieName(options.home);
  const adminKeyFile = options.adminKeyFile ?? webKeyPath(options.home);
  const limiter = new LoginRateLimiter();
  const keyVerifier = await MemoryWebKeyVerifier.create(
    options.adminKey,
    limiter,
  );
  const proxy = new PortalProxy(cookieName);
  const pending = new Set<Promise<void>>();
  let accepting = true;
  let closed = false;

  const revokeSession = (accountId: string, sessionId: string): void => {
    proxy.revokeSession(sessionId);
    options.onSessionRevoked(accountId, sessionId);
  };
  const revokeAgentKey = (keyId: string): void => {
    proxy.revokeAgentKey(keyId);
  };

  const clearCookie = () => formatAuthCookie(cookieName, "", 0);
  const issueCookie = (token: string) =>
    formatAuthCookie(cookieName, token, WEB_SESSION_TTL_MS / 1000);

  const sweepTimer = setInterval(() => {
    if (closed) return;
    for (const expired of options.store.sweepExpiredSessions()) {
      revokeSession(expired.accountId, expired.sessionId);
    }
  }, 60_000);
  sweepTimer.unref();

  function normalizeResolution(
    raw: string | null | PortalLibraryResolution,
  ): PortalLibraryResolution {
    if (raw === null) return { ok: false, code: "library-unavailable" };
    if (typeof raw === "string") return { ok: true, socketPath: raw };
    return raw;
  }

  function sendLibraryResolutionError(
    response: ServerResponse,
    resolution: Extract<PortalLibraryResolution, { readonly ok: false }>,
  ): void {
    if (resolution.code === "library-capacity") {
      response.setHeader("Retry-After", "60");
      json(response, 503, {
        code: "library-capacity",
        message: "同时打开的文献库已满，请稍后再试",
      });
      return;
    }
    json(response, 503, {
      code: "library-unavailable",
      ...(resolution.failure_code
        ? {
            failure_code: resolution.failure_code,
            ...(resolution.failure_reason
              ? { failure_reason: resolution.failure_reason }
              : {}),
          }
        : {}),
    });
  }

  function managedAccountPayload(
    account: AccountRecord,
    library: PortalLibraryStatus,
    usage?: PortalAccountUsagePayload | null,
    libraryStats?: AccountLibraryStats | null,
  ) {
    return {
      id: account.account_id,
      username: account.username,
      display_name: account.display_name,
      role: account.role,
      status: account.status,
      created_at: account.created_at,
      last_login_at: account.last_login_at,
      library,
      ...(usage ? { usage } : {}),
      ...(libraryStats ? { library_stats: libraryStats } : {}),
    };
  }

  const EMPTY_LIBRARY_STATS: AccountLibraryStats = Object.freeze({
    literatures: null,
    literatures_at: null,
    disk_bytes: null,
    disk_at: null,
    measuring: false,
  });
  const getNow = options.now ?? (() => new Date());

  async function resolveAccountUsage(
    accountId: string,
  ): Promise<PortalAccountUsagePayload> {
    if (options.getAccountUsage) {
      const resolved = await options.getAccountUsage(accountId);
      if (resolved) return resolved;
    }
    return {
      ...options.store.getUsageSummary(accountId, localYearMonth(getNow()), {
        agents: null,
        parsing: null,
      }),
      services: { parsing: "system", agents: "system" },
    };
  }

  async function forwardToLibrary(
    request: IncomingMessage,
    response: ServerResponse,
    accountId: string,
    identity: PortalIdentity | null,
  ): Promise<void> {
    const resolved = normalizeResolution(
      await options.resolveLibrarySocket(accountId),
    );
    if (!resolved.ok) {
      // The workbench page itself goes to the sign-in page, which says why
      // and, for a member's broken own services, offers the reset (spec 10).
      const path = new URL(request.url ?? "/", "http://portal.invalid")
        .pathname;
      if (
        (request.method === "GET" || request.method === "HEAD") &&
        path === "/" &&
        identity?.sessionId
      ) {
        redirect(response, `/auth?next=%2F&library=${resolved.code}`);
        return;
      }
      sendLibraryResolutionError(response, resolved);
      return;
    }
    await proxy.forwardHttp(request, response, resolved.socketPath, identity);
  }

  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!accepting || closed) {
      json(response, 503, { code: "workbench-closing" });
      return;
    }
    if (credentialInUrl(request.url ?? "/")) {
      json(response, 400, { protocol_version: 1, code: "credential-in-url" });
      return;
    }
    const hostAddress = parseHostAddress(request);
    if (!hostAddress) {
      json(response, 403, { code: "origin-not-allowed" });
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url ?? "/", hostAddress.origin);
    } catch {
      json(response, 403, { code: "origin-not-allowed" });
      return;
    }
    if (url.origin !== hostAddress.origin) {
      json(response, 403, { code: "origin-not-allowed" });
      return;
    }

    // 1. Public unauthenticated agent setup artifacts -> forward to admin library (spec §5.1).
    if (
      url.pathname === "/agent/install.md" ||
      url.pathname === "/agent/connection.py"
    ) {
      const admin = options.store.findAdminAccount();
      if (!admin) {
        json(response, 503, { code: "library-unavailable" });
        return;
      }
      await forwardToLibrary(request, response, admin.account_id, null);
      return;
    }

    // 2. Bearer / /mcp path handling (spec §5.1).
    const authorizationHeader = request.headers.authorization;
    const isMcp = url.pathname === "/mcp";
    if (authorizationHeader !== undefined || isMcp) {
      if (!isBearerAllowedPath(url.pathname)) {
        json(response, 403, {
          protocol_version: 1,
          code: "bearer-not-allowed",
        });
        return;
      }
      if (url.search) {
        json(response, 400, { protocol_version: 1, code: "credential-in-url" });
        return;
      }
      const bearer = /^Bearer ([^\r\n]+)$/u.exec(
        authorizationHeader ?? "",
      )?.[1];
      if (!bearer) {
        json(response, 401, { protocol_version: 1, code: "login-failed" });
        return;
      }
      const peer = request.socket.remoteAddress ?? "unknown";
      // The portal itself answers whose key this is (technical 10 §9.4).
      const accountRequest =
        url.pathname === INTAKE_ACCOUNT_PATH && request.method === "POST";
      // Spec §9.2: verify legacy web key first, then sra_ agent keys by SHA-256.
      const legacyCheck = await keyVerifier.verify(bearer, peer, {
        recordFailure: false,
      });
      if (legacyCheck === "rate-limited") {
        response.setHeader("Retry-After", "60");
        json(response, 429, {
          protocol_version: 1,
          code: "login-rate-limited",
        });
        return;
      }
      if (legacyCheck === "ok") {
        const admin = options.store.findAdminAccount();
        if (!admin || admin.status !== "active") {
          limiter.recordFailure(peer);
          json(response, 401, { protocol_version: 1, code: "login-failed" });
          return;
        }
        if (accountRequest) {
          await answerIntakeAccount(request, response, admin);
          return;
        }
        await forwardToLibrary(request, response, admin.account_id, {
          accountId: admin.account_id,
          role: admin.role,
          actor: legacyKeyActor(admin.account_id),
          bearer: true,
        });
        return;
      }
      if (bearer.startsWith(AGENT_KEY_PREFIX)) {
        const keyLookup = options.store.lookupAgentKey(bearer);
        if (keyLookup.state === "ok") {
          const { key, account } = keyLookup.authenticated;
          options.store.touchAgentKeyIfDue(key.key_id);
          if (accountRequest) {
            await answerIntakeAccount(request, response, account);
            return;
          }
          await forwardToLibrary(request, response, account.account_id, {
            accountId: account.account_id,
            role: account.role,
            actor: agentKeyActor(account.account_id, key.name),
            bearer: true,
            agentKeyId: key.key_id,
          });
          return;
        }
      }
      limiter.recordFailure(peer);
      json(response, 401, { protocol_version: 1, code: "login-failed" });
      return;
    }

    // 3. Same-origin check for browser/session traffic (allows cross-site page navigations to / and /auth).
    const address = parseBrowserRequestAddress(request);
    if (!address) {
      json(response, 403, { code: "origin-not-allowed" });
      return;
    }

    // Read session cookie once via prepared statement (spec §8).
    const rawToken = parseSessionCookieValue(
      request.headers.cookie,
      cookieName,
    );
    const lookup = rawToken ? options.store.lookupSession(rawToken) : null;
    if (lookup?.state === "expired" && lookup.expiredSession) {
      revokeSession(
        lookup.expiredSession.accountId,
        lookup.expiredSession.sessionId,
      );
    }
    const auth = lookup?.state === "ok" ? lookup.authenticated : null;

    // 4. Auth status (same contract as single-library mode, spec §4.1).
    if (
      url.pathname === "/auth/status" &&
      request.method === "GET" &&
      !url.search
    ) {
      if (auth && rawToken) {
        if (options.store.touchSessionIfDue(auth.session.session_id)) {
          response.appendHeader("Set-Cookie", issueCookie(rawToken));
        }
      }
      json(response, 200, {
        required: true,
        accounts: true,
        authenticated: auth !== null,
        ...(auth
          ? {
              actor: sessionActor(
                auth.account.account_id,
                auth.session.session_id,
              ),
              must_change_password: auth.account.must_change_password,
            }
          : {}),
      });
      return;
    }

    // 5. Public login page and its static assets (spec §4.1).
    if (
      request.method === "GET" &&
      !url.search &&
      (AUTH_PUBLIC_ASSETS.has(url.pathname) ||
        (isAuthFontPath(url.pathname) &&
          options.authAssets.get(url.pathname)?.contentType === "font/woff2"))
    ) {
      const asset = options.authAssets.get(url.pathname);
      if (asset) {
        setPortalSecurityHeaders(response);
        response.setHeader(
          "Cache-Control",
          staticAssetCacheControl(url.pathname),
        );
        response.writeHead(200, { "Content-Type": asset.contentType });
        response.end(asset.body);
      } else {
        json(response, 404, { code: "ui-unavailable" });
      }
      return;
    }
    if (
      url.pathname === "/auth" &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      const asset = options.authAssets.get("/auth");
      if (asset) {
        setPortalSecurityHeaders(response);
        response.writeHead(200, { "Content-Type": asset.contentType });
        response.end(request.method === "HEAD" ? undefined : asset.body);
      } else {
        json(response, 404, { code: "ui-unavailable" });
      }
      return;
    }

    // 6. POST /auth/login and POST /auth/logout (spec §4.1).
    if (url.pathname === "/auth/login" || url.pathname === "/auth/logout") {
      if (
        request.method !== "POST" ||
        url.search ||
        request.headers.origin !== address.origin ||
        request.headers["x-workbench-init"] !== "1" ||
        !isJsonContentType(request.headers["content-type"])
      ) {
        json(response, 403, { code: "csrf-required" });
        return;
      }
      if (url.pathname === "/auth/logout") {
        if (auth) {
          options.store.deleteSession(auth.session.session_id);
          revokeSession(auth.account.account_id, auth.session.session_id);
        }
        response.setHeader("Set-Cookie", clearCookie());
        json(response, 200, { authenticated: false });
        return;
      }
      const peer = request.socket.remoteAddress ?? "unknown";
      if (!limiter.canAttempt(peer) || limiter.isBusy()) {
        response.setHeader("Retry-After", "60");
        json(response, 429, { code: "login-rate-limited" });
        return;
      }
      const parsedBody = await readBoundedJsonBody(request, LOGIN_BODY_BYTES);
      if (!parsedBody.ok) {
        limiter.recordFailure(peer);
        json(response, parsedBody.status, { code: "login-input-invalid" });
        return;
      }
      const keys = Object.keys(parsedBody.value);
      const rawUsername = parsedBody.value.username;
      const rawPassword = parsedBody.value.password;
      const normalized =
        typeof rawUsername === "string" ? normalizeUsername(rawUsername) : null;
      if (
        keys.length !== 2 ||
        !normalized ||
        typeof rawPassword !== "string" ||
        Buffer.byteLength(rawPassword, "utf8") > 1024
      ) {
        limiter.recordFailure(peer, normalized?.usernameKey);
        json(response, 400, { code: "login-input-invalid" });
        return;
      }
      if (!limiter.canAttempt(peer, normalized.usernameKey)) {
        response.setHeader("Retry-After", "60");
        json(response, 429, { code: "login-rate-limited" });
        return;
      }
      const account = options.store.findAccountByUsername(normalized.username);
      const verifyResult = await limiter.runScrypt(
        peer,
        normalized.usernameKey,
        () => options.store.verifyAccountPassword(account, rawPassword),
      );
      if (verifyResult.rateLimited) {
        response.setHeader("Retry-After", "60");
        json(response, 429, { code: "login-rate-limited" });
        return;
      }
      if (!verifyResult.value || !account) {
        limiter.recordFailure(peer, normalized.usernameKey);
        json(response, 401, { code: "login-failed" });
        return;
      }
      if (auth) {
        options.store.deleteSession(auth.session.session_id);
        revokeSession(auth.account.account_id, auth.session.session_id);
      }
      const { browser, os } = summarizeUserAgent(request.headers["user-agent"]);
      const created = options.store.createSession({
        accountId: account.account_id,
        browser,
        os,
      });
      if (!created.ok) {
        json(response, 429, { code: created.code });
        return;
      }
      response.setHeader("Set-Cookie", issueCookie(created.token));
      json(response, 200, {
        authenticated: true,
        must_change_password: account.must_change_password,
      });
      return;
    }

    // 7. Unauthenticated requests (spec §5.1).
    if (!auth) {
      if (
        (request.method === "GET" || request.method === "HEAD") &&
        url.pathname === "/"
      ) {
        redirect(
          response,
          `/auth?next=${encodeURIComponent(`${url.pathname}${url.search}`)}`,
        );
      } else {
        json(response, 401, { code: "login-required" });
      }
      return;
    }

    // Touch sliding session at most once per WEB_SESSION_TOUCH_WRITE_INTERVAL_MS.
    if (rawToken && options.store.touchSessionIfDue(auth.session.session_id)) {
      response.appendHeader("Set-Cookie", issueCookie(rawToken));
    }

    const pathname = normalizeApiPath(url.pathname);

    // 8. Must-change-password gate (spec §4.2).
    if (auth.account.must_change_password) {
      const allowed =
        (request.method === "GET" && pathname === "/api/account") ||
        (request.method === "POST" && pathname === "/api/account/password");
      if (!allowed) {
        // The workbench page itself goes to the sign-in page's change step;
        // API calls get the code the workbench reacts to.
        if (
          (request.method === "GET" || request.method === "HEAD") &&
          url.pathname === "/"
        ) {
          redirect(
            response,
            `/auth?next=${encodeURIComponent(`${url.pathname}${url.search}`)}`,
          );
          return;
        }
        json(response, 403, { code: "password-change-required" });
        return;
      }
    }

    // 9. Portal-owned account & session routes (spec §4.3).
    if (pathname === "/api/account") {
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        json(response, 405, { code: "method-not-allowed" });
        return;
      }
      const library = options.accounts
        ? await options.accounts.getLibraryStatus(auth.account.account_id)
        : undefined;
      json(response, 200, {
        ...accountPayload(auth.account),
        ...(library ? { library } : {}),
      });
      return;
    }

    if (pathname === "/api/account/password") {
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");
        json(response, 405, { code: "method-not-allowed" });
        return;
      }
      if (
        request.headers.origin !== address.origin ||
        !isJsonContentType(request.headers["content-type"])
      ) {
        json(response, 403, { code: "csrf-required" });
        return;
      }
      const clientId = url.searchParams.get("client_id") ?? "";
      const csrfHeader = request.headers["x-workbench-csrf"];
      const hasClientCredentials =
        clientId.length > 0 || csrfHeader !== undefined;
      if (auth.account.must_change_password && !hasClientCredentials) {
        if (request.headers["x-workbench-init"] !== "1") {
          json(response, 403, { code: "csrf-required" });
          return;
        }
      } else {
        if (!clientId) {
          json(response, 401, { code: "client-required" });
          return;
        }
        if (typeof csrfHeader !== "string" || !csrfHeader) {
          json(response, 403, { code: "csrf-required" });
          return;
        }
        const verified = await options.verifyClient(
          auth.account.account_id,
          auth.session.session_id,
          clientId,
          csrfHeader,
        );
        if (!verified.ok) {
          json(
            response,
            verified.reason === "client-required"
              ? 401
              : verified.reason === "csrf-required"
                ? 403
                : 503,
            { code: verified.reason },
          );
          return;
        }
      }

      const peer = request.socket.remoteAddress ?? "unknown";
      if (
        !limiter.canAttempt(peer, auth.account.username_key) ||
        limiter.isBusy()
      ) {
        response.setHeader("Retry-After", "60");
        json(response, 429, { code: "login-rate-limited" });
        return;
      }
      const parsedBody = await readBoundedJsonBody(request, LOGIN_BODY_BYTES);
      if (!parsedBody.ok) {
        json(response, parsedBody.status, { code: "invalid-command" });
        return;
      }
      const keys = Object.keys(parsedBody.value);
      const currentPassword = parsedBody.value.current_password;
      const newPassword = parsedBody.value.new_password;
      if (
        keys.length !== 2 ||
        typeof currentPassword !== "string" ||
        typeof newPassword !== "string" ||
        Buffer.byteLength(currentPassword, "utf8") > 1024
      ) {
        json(response, 400, { code: "password-invalid" });
        return;
      }
      const checkCurrent = await limiter.runScrypt(
        peer,
        auth.account.username_key,
        () =>
          options.store.verifyAccountPassword(auth.account, currentPassword),
      );
      if (checkCurrent.rateLimited) {
        response.setHeader("Retry-After", "60");
        json(response, 429, { code: "login-rate-limited" });
        return;
      }
      if (!checkCurrent.value) {
        limiter.recordFailure(peer, auth.account.username_key);
        json(response, 401, { code: "current-password-invalid" });
        return;
      }
      if (
        !validateNewPassword(
          newPassword,
          auth.account.username,
          auth.account.username_key,
          currentPassword,
        )
      ) {
        json(response, 400, { code: "password-invalid" });
        return;
      }
      const revokedIds = await options.store.changePassword({
        accountId: auth.account.account_id,
        currentSessionId: auth.session.session_id,
        newPassword,
      });
      for (const sid of revokedIds) {
        revokeSession(auth.account.account_id, sid);
      }
      json(response, 200, {
        changed: true,
        must_change_password: false,
        revoked_other_sessions: revokedIds.length,
      });
      return;
    }

    // 9a-0. Self-service account service reset (portal-handled so members are
    // never locked out when a broken account-layer config prevents library boot).
    if (pathname === "/api/account/services/reset") {
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");
        json(response, 405, { code: "method-not-allowed" });
        return;
      }
      if (!options.accounts?.resetAccountServices) {
        json(response, 503, { code: "account-management-unavailable" });
        return;
      }
      if (
        request.headers.origin !== address.origin ||
        !isJsonContentType(request.headers["content-type"])
      ) {
        json(response, 403, { code: "csrf-required" });
        return;
      }
      const clientId = url.searchParams.get("client_id") ?? "";
      const csrfHeader = request.headers["x-workbench-csrf"];
      const hasInitHeader = request.headers["x-workbench-init"] === "1";
      if (clientId) {
        if (typeof csrfHeader !== "string" || !csrfHeader) {
          json(response, 403, { code: "csrf-required" });
          return;
        }
        const verified = await options.verifyClient(
          auth.account.account_id,
          auth.session.session_id,
          clientId,
          csrfHeader,
        );
        if (!verified.ok) {
          if (verified.reason !== "library-unavailable" || !hasInitHeader) {
            json(
              response,
              verified.reason === "client-required"
                ? 401
                : verified.reason === "csrf-required"
                  ? 403
                  : 503,
              { code: verified.reason },
            );
            return;
          }
        }
      } else if (!hasInitHeader) {
        json(response, 403, { code: "csrf-required" });
        return;
      }
      const parsedBody = await readBoundedJsonBody(request, LOGIN_BODY_BYTES);
      if (!parsedBody.ok) {
        json(response, parsedBody.status, { code: "invalid-command" });
        return;
      }
      const bodyKeys = Object.keys(parsedBody.value);
      const rawCategory = parsedBody.value.category;
      if (
        bodyKeys.length !== 1 ||
        (rawCategory !== "agents" &&
          rawCategory !== "parsing" &&
          rawCategory !== "all")
      ) {
        json(response, 400, { code: "invalid-command" });
        return;
      }
      const resetResult = await options.accounts.resetAccountServices(
        auth.account.account_id,
        rawCategory,
      );
      if (!resetResult.ok) {
        json(response, resetResult.code === "account-not-found" ? 404 : 400, {
          code: resetResult.code,
        });
        return;
      }
      options.store.recordAudit({
        actorAccountId: auth.account.account_id,
        action: "account.service-reset",
        targetAccountId: auth.account.account_id,
        detail: { category: rawCategory },
      });
      json(response, 200, {
        reset: true,
        category: rawCategory,
        library: resetResult.library,
      });
      return;
    }

    // 9a. Per-account Agent keys and audit log routes (spec §9.3).
    if (
      pathname === "/api/account/keys" ||
      pathname.startsWith("/api/account/keys/")
    ) {
      const clientId = url.searchParams.get("client_id") ?? "";
      if (!clientId) {
        json(response, 401, { code: "client-required" });
        return;
      }
      if (pathname === "/api/account/keys" && request.method === "GET") {
        const verified = await options.verifyClient(
          auth.account.account_id,
          auth.session.session_id,
          clientId,
        );
        if (!verified.ok) {
          json(
            response,
            verified.reason === "client-required"
              ? 401
              : verified.reason === "csrf-required"
                ? 403
                : 503,
            { code: verified.reason },
          );
          return;
        }
        const primaryAdmin = options.store.findAdminAccount();
        const isPrimaryAdmin =
          primaryAdmin !== null &&
          primaryAdmin.account_id === auth.account.account_id;
        const agentKeys = options.store
          .listAgentKeysForAccount(auth.account.account_id)
          .map((item) => ({
            key_id: item.key_id,
            kind: "agent-key" as const,
            name: item.name,
            revocable: true,
            created_at: item.created_at,
            last_used_at: item.last_used_at,
          }));
        const keys = isPrimaryAdmin
          ? [
              {
                key_id: null,
                kind: "key-file" as const,
                name: ADMIN_LEGACY_KEY_NAME,
                key_file: adminKeyFile,
                revocable: false,
                created_at: null,
                last_used_at: null,
              },
              ...agentKeys,
            ]
          : agentKeys;
        json(response, 200, { keys });
        return;
      }
      if (request.method !== "POST") {
        response.setHeader(
          "Allow",
          pathname === "/api/account/keys" ? "GET, POST" : "POST",
        );
        json(response, 405, { code: "method-not-allowed" });
        return;
      }
      const csrfHeader = request.headers["x-workbench-csrf"];
      if (
        request.headers.origin !== address.origin ||
        !isJsonContentType(request.headers["content-type"]) ||
        typeof csrfHeader !== "string" ||
        !csrfHeader
      ) {
        json(response, 403, { code: "csrf-required" });
        return;
      }
      const verified = await options.verifyClient(
        auth.account.account_id,
        auth.session.session_id,
        clientId,
        csrfHeader,
      );
      if (!verified.ok) {
        json(
          response,
          verified.reason === "client-required"
            ? 401
            : verified.reason === "csrf-required"
              ? 403
              : 503,
          { code: verified.reason },
        );
        return;
      }
      const parsedBody = await readBoundedJsonBody(request, LOGIN_BODY_BYTES);
      if (!parsedBody.ok) {
        json(response, parsedBody.status, { code: "invalid-command" });
        return;
      }
      if (pathname === "/api/account/keys") {
        const bodyKeys = Object.keys(parsedBody.value);
        const rawName = parsedBody.value.name;
        const normalized =
          typeof rawName === "string" ? normalizeAgentKeyName(rawName) : null;
        if (bodyKeys.length !== 1 || !normalized) {
          json(response, 400, { code: "agent-key-input-invalid" });
          return;
        }
        const created = options.store.createAgentKey({
          accountId: auth.account.account_id,
          name: normalized.name,
          nameKey: normalized.nameKey,
        });
        if (!created.ok) {
          json(response, 409, { code: created.code });
          return;
        }
        json(response, 201, {
          key_id: created.key_id,
          name: created.name,
          key: created.key,
          created_at: created.created_at,
        });
        return;
      }
      const revokeMatch =
        /^\/api\/account\/keys\/([0-9a-f-]{36})\/revoke$/iu.exec(pathname);
      if (!revokeMatch) {
        json(response, 404, { code: "endpoint-not-found" });
        return;
      }
      if (Object.keys(parsedBody.value).length !== 0) {
        json(response, 400, { code: "invalid-command" });
        return;
      }
      const keyId = revokeMatch[1]!;
      const revoked = options.store.revokeAgentKey({
        accountId: auth.account.account_id,
        keyId,
      });
      if (!revoked.found) {
        json(response, 404, { code: "agent-key-not-found" });
        return;
      }
      revokeAgentKey(keyId);
      json(response, 200, { revoked: true, key_id: keyId });
      return;
    }

    if (pathname === "/api/account/usage") {
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        json(response, 405, { code: "method-not-allowed" });
        return;
      }
      const usage = await resolveAccountUsage(auth.account.account_id);
      json(response, 200, usage);
      return;
    }

    if (pathname === "/api/account/audit") {
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        json(response, 405, { code: "method-not-allowed" });
        return;
      }
      const clientId = url.searchParams.get("client_id") ?? "";
      if (!clientId) {
        json(response, 401, { code: "client-required" });
        return;
      }
      const verified = await options.verifyClient(
        auth.account.account_id,
        auth.session.session_id,
        clientId,
      );
      if (!verified.ok) {
        json(
          response,
          verified.reason === "client-required"
            ? 401
            : verified.reason === "csrf-required"
              ? 403
              : 503,
          { code: verified.reason },
        );
        return;
      }
      const rawLimit = url.searchParams.get("limit");
      if (rawLimit !== null && !/^[0-9]{1,3}$/u.test(rawLimit)) {
        json(response, 400, { code: "audit-query-invalid" });
        return;
      }
      const limit = rawLimit === null ? 20 : Number(rawLimit);
      const cursor = url.searchParams.get("cursor");
      const pageResult = options.store.listAuditForAccount(
        auth.account.account_id,
        { limit, cursor },
      );
      if (!pageResult.ok) {
        json(response, 400, { code: pageResult.code });
        return;
      }
      json(response, 200, pageResult.page);
      return;
    }

    if (
      pathname === "/api/auth/sessions" ||
      pathname === "/api/auth/sessions/revoke" ||
      pathname === "/api/auth/sessions/revoke-all"
    ) {
      const clientId = url.searchParams.get("client_id") ?? "";
      if (!clientId) {
        json(response, 401, { code: "client-required" });
        return;
      }
      if (pathname === "/api/auth/sessions") {
        if (request.method !== "GET") {
          response.setHeader("Allow", "GET");
          json(response, 405, { code: "method-not-allowed" });
          return;
        }
        const verified = await options.verifyClient(
          auth.account.account_id,
          auth.session.session_id,
          clientId,
        );
        if (!verified.ok) {
          json(
            response,
            verified.reason === "client-required"
              ? 401
              : verified.reason === "csrf-required"
                ? 403
                : 503,
            { code: verified.reason },
          );
          return;
        }
        json(response, 200, {
          sessions: options.store.listSessionsForAccount(
            auth.account.account_id,
            auth.session.session_id,
          ),
        });
        return;
      }
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");
        json(response, 405, { code: "method-not-allowed" });
        return;
      }
      const csrfHeader = request.headers["x-workbench-csrf"];
      if (
        request.headers.origin !== address.origin ||
        typeof csrfHeader !== "string" ||
        !csrfHeader
      ) {
        json(response, 403, { code: "csrf-required" });
        return;
      }
      const verified = await options.verifyClient(
        auth.account.account_id,
        auth.session.session_id,
        clientId,
        csrfHeader,
      );
      if (!verified.ok) {
        json(
          response,
          verified.reason === "client-required"
            ? 401
            : verified.reason === "csrf-required"
              ? 403
              : 503,
          { code: verified.reason },
        );
        return;
      }
      const parsedBody = await readBoundedJsonBody(request, LOGIN_BODY_BYTES);
      if (!parsedBody.ok) {
        json(response, parsedBody.status, { code: "invalid-command" });
        return;
      }
      if (pathname === "/api/auth/sessions/revoke") {
        const keys = Object.keys(parsedBody.value);
        const targetId = parsedBody.value.id;
        if (
          keys.length !== 1 ||
          typeof targetId !== "string" ||
          !targetId.length ||
          targetId.length > 128
        ) {
          json(response, 400, { code: "invalid-command" });
          return;
        }
        const result = options.store.revokeSessionForAccount(
          auth.account.account_id,
          targetId,
          auth.session.session_id,
        );
        if (!result.found) {
          json(response, 404, { code: "auth-session-not-found" });
          return;
        }
        revokeSession(auth.account.account_id, targetId);
        if (result.current) response.appendHeader("Set-Cookie", clearCookie());
        json(response, 200, { revoked: true, current: result.current });
        return;
      }
      // /api/auth/sessions/revoke-all
      if (Object.keys(parsedBody.value).length !== 0) {
        json(response, 400, { code: "invalid-command" });
        return;
      }
      const revokedIds = options.store.revokeAllSessionsForAccount(
        auth.account.account_id,
      );
      for (const sid of revokedIds) {
        revokeSession(auth.account.account_id, sid);
      }
      response.appendHeader("Set-Cookie", clearCookie());
      json(response, 200, { revoked: revokedIds.length, authenticated: false });
      return;
    }

    // 9b. Admin-only account management routes (spec §6).
    if (pathname === "/api/accounts" || pathname.startsWith("/api/accounts/")) {
      if (auth.account.role !== "admin") {
        json(response, 403, { code: "admin-only" });
        return;
      }
      if (!options.accounts) {
        json(response, 503, { code: "accounts-management-unavailable" });
        return;
      }
      const clientId = url.searchParams.get("client_id") ?? "";
      if (!clientId) {
        json(response, 401, { code: "client-required" });
        return;
      }
      const usageHistoryMatch =
        /^\/api\/accounts\/([0-9a-f-]{36})\/usage-history$/iu.exec(pathname);
      if (
        request.method === "GET" &&
        (pathname === "/api/accounts" ||
          pathname === "/api/accounts/data-root" ||
          usageHistoryMatch !== null)
      ) {
        const verified = await options.verifyClient(
          auth.account.account_id,
          auth.session.session_id,
          clientId,
        );
        if (!verified.ok) {
          json(
            response,
            verified.reason === "client-required"
              ? 401
              : verified.reason === "csrf-required"
                ? 403
                : 503,
            { code: verified.reason },
          );
          return;
        }
        if (pathname === "/api/accounts") {
          const accounts = options.store.listAccounts();
          options.accounts.scheduleAllLibraryStats?.(
            accounts.map((a) => a.account_id),
          );
          const items = await Promise.all(
            accounts.map(async (item) =>
              managedAccountPayload(
                item,
                await options.accounts!.getLibraryStatus(item.account_id),
                await resolveAccountUsage(item.account_id),
                options.accounts!.getLibraryStats?.(item.account_id) ??
                  EMPTY_LIBRARY_STATS,
              ),
            ),
          );
          json(response, 200, { accounts: items });
          return;
        }
        if (pathname === "/api/accounts/data-root") {
          if (!options.accounts.getDataRoot) {
            json(response, 503, { code: "accounts-management-unavailable" });
            return;
          }
          json(response, 200, await options.accounts.getDataRoot());
          return;
        }
        const targetAccountId = usageHistoryMatch![1]!;
        const target = options.store.findAccountById(targetAccountId);
        if (!target) {
          json(response, 404, { code: "account-not-found" });
          return;
        }
        json(
          response,
          200,
          options.store.getUsageHistory(targetAccountId, getNow()),
        );
        return;
      }

      if (usageHistoryMatch !== null) {
        response.setHeader("Allow", "GET");
        json(response, 405, { code: "method-not-allowed" });
        return;
      }

      if (request.method !== "POST") {
        response.setHeader(
          "Allow",
          pathname === "/api/accounts" || pathname === "/api/accounts/data-root"
            ? "GET, POST"
            : "POST",
        );
        json(response, 405, { code: "method-not-allowed" });
        return;
      }
      const csrfHeader = request.headers["x-workbench-csrf"];
      if (
        request.headers.origin !== address.origin ||
        !isJsonContentType(request.headers["content-type"]) ||
        typeof csrfHeader !== "string" ||
        !csrfHeader
      ) {
        json(response, 403, { code: "csrf-required" });
        return;
      }
      const verified = await options.verifyClient(
        auth.account.account_id,
        auth.session.session_id,
        clientId,
        csrfHeader,
      );
      if (!verified.ok) {
        json(
          response,
          verified.reason === "client-required"
            ? 401
            : verified.reason === "csrf-required"
              ? 403
              : 503,
          { code: verified.reason },
        );
        return;
      }
      const parsedBody = await readBoundedJsonBody(request, LOGIN_BODY_BYTES);
      if (!parsedBody.ok) {
        json(response, parsedBody.status, { code: "invalid-command" });
        return;
      }

      if (pathname === "/api/accounts") {
        const keys = Object.keys(parsedBody.value);
        const rawUsername = parsedBody.value.username;
        const rawDisplayName = parsedBody.value.display_name;
        const rawRole = parsedBody.value.role;
        const rawInitialPassword = parsedBody.value.initial_password;
        const normalized =
          typeof rawUsername === "string"
            ? normalizeUsername(rawUsername)
            : null;
        const displayName =
          typeof rawDisplayName === "string"
            ? normalizeDisplayName(rawDisplayName)
            : null;
        const role: AccountRole | null =
          rawRole === "admin" || rawRole === "member" ? rawRole : null;
        if (
          keys.length !== 4 ||
          !normalized ||
          !displayName ||
          !role ||
          typeof rawInitialPassword !== "string"
        ) {
          json(response, 400, { code: "account-input-invalid" });
          return;
        }
        if (
          !validatePasswordForAccount(
            rawInitialPassword,
            normalized.username,
            normalized.usernameKey,
          )
        ) {
          json(response, 400, { code: "password-invalid" });
          return;
        }
        const accountId = randomUUID();
        const prepared =
          await options.accounts.prepareNewMemberLibrary(accountId);
        if (!prepared.ok) {
          json(response, 400, { code: prepared.code });
          return;
        }
        try {
          const created = await options.store.createAccount({
            accountId,
            username: normalized.username,
            usernameKey: normalized.usernameKey,
            displayName,
            role,
            libraryHome: prepared.libraryHome,
            initialPassword: rawInitialPassword,
            actorAccountId: auth.account.account_id,
          });
          if (!created.ok) {
            await options.accounts.cleanupFailedLibraryDir(
              prepared.libraryHome,
            );
            json(response, 409, { code: created.code });
            return;
          }
          json(response, 201, {
            account: {
              ...managedAccountPayload(created.account, {
                open: false,
                busy: false,
                failed: false,
              }),
              must_change_password: created.account.must_change_password,
            },
          });
        } catch (error) {
          await options.accounts.cleanupFailedLibraryDir(prepared.libraryHome);
          throw error;
        }
        return;
      }

      if (pathname === "/api/accounts/data-root") {
        if (!options.accounts.setDataRoot) {
          json(response, 503, { code: "accounts-management-unavailable" });
          return;
        }
        const bodyKeys = Object.keys(parsedBody.value);
        const rawPath = parsedBody.value.path;
        if (bodyKeys.length !== 1 || typeof rawPath !== "string") {
          json(response, 400, { code: "invalid-command" });
          return;
        }
        const updated = await options.accounts.setDataRoot(rawPath);
        if (!updated.ok) {
          json(response, 400, { code: updated.code });
          return;
        }
        if (updated.changed) {
          options.store.recordAudit({
            actorAccountId: auth.account.account_id,
            action: "accounts.set-data-root",
            targetAccountId: null,
            detail: {
              previous_path: updated.previousPath,
              path: updated.dataRoot.path,
            },
          });
        }
        json(response, 200, updated.dataRoot);
        return;
      }

      const subMatch =
        /^\/api\/accounts\/([0-9a-f-]{36})\/(disable|enable|reset-password|reopen|reset-services|quota|measure-disk)$/iu.exec(
          pathname,
        );
      if (!subMatch) {
        json(response, 404, { code: "endpoint-not-found" });
        return;
      }
      const targetAccountId = subMatch[1]!;
      const action = subMatch[2]!;

      if (action === "disable") {
        if (Object.keys(parsedBody.value).length !== 0) {
          json(response, 400, { code: "invalid-command" });
          return;
        }
        const result = options.store.disableAccount({
          targetAccountId,
          actorAccountId: auth.account.account_id,
        });
        if (!result.ok) {
          json(response, result.code === "account-not-found" ? 404 : 409, {
            code: result.code,
          });
          return;
        }
        for (const sid of result.revokedSessionIds) {
          revokeSession(targetAccountId, sid);
        }
        // Spec §9.2: sever any active streams opened with this account's agent keys immediately.
        proxy.revokeAccount(targetAccountId);
        // Spec §6: close the disabled account's library process immediately even if busy.
        await options.accounts.closeLibraryNow(targetAccountId);
        const library =
          await options.accounts.getLibraryStatus(targetAccountId);
        json(response, 200, {
          account: managedAccountPayload(result.account, library),
          revoked_sessions: result.revokedSessionIds.length,
        });
        return;
      }

      if (action === "enable") {
        if (Object.keys(parsedBody.value).length !== 0) {
          json(response, 400, { code: "invalid-command" });
          return;
        }
        const result = options.store.enableAccount({
          targetAccountId,
          actorAccountId: auth.account.account_id,
        });
        if (!result.ok) {
          json(response, 404, { code: result.code });
          return;
        }
        const library =
          await options.accounts.getLibraryStatus(targetAccountId);
        json(response, 200, {
          account: managedAccountPayload(result.account, library),
        });
        return;
      }

      if (action === "reset-password") {
        const keys = Object.keys(parsedBody.value);
        const newPassword = parsedBody.value.new_password;
        if (keys.length !== 1 || typeof newPassword !== "string") {
          json(response, 400, { code: "password-invalid" });
          return;
        }
        const result = await options.store.resetAccountPassword({
          targetAccountId,
          actorAccountId: auth.account.account_id,
          newPassword,
        });
        if (!result.ok) {
          json(response, result.code === "account-not-found" ? 404 : 400, {
            code: result.code,
          });
          return;
        }
        for (const sid of result.revokedSessionIds) {
          revokeSession(targetAccountId, sid);
        }
        json(response, 200, {
          reset: true,
          must_change_password: true,
          revoked_sessions: result.revokedSessionIds.length,
        });
        return;
      }

      if (action === "reset-services") {
        if (!options.accounts.resetAccountServices) {
          json(response, 503, { code: "account-management-unavailable" });
          return;
        }
        const bodyKeys = Object.keys(parsedBody.value);
        const rawCategory =
          bodyKeys.length === 0 ? "all" : parsedBody.value.category;
        if (
          bodyKeys.length > 1 ||
          (bodyKeys.length === 1 && bodyKeys[0] !== "category") ||
          (rawCategory !== "agents" &&
            rawCategory !== "parsing" &&
            rawCategory !== "all")
        ) {
          json(response, 400, { code: "invalid-command" });
          return;
        }
        const target = options.store.findAccountById(targetAccountId);
        if (!target) {
          json(response, 404, { code: "account-not-found" });
          return;
        }
        const resetResult = await options.accounts.resetAccountServices(
          targetAccountId,
          rawCategory,
        );
        if (!resetResult.ok) {
          json(response, resetResult.code === "account-not-found" ? 404 : 400, {
            code: resetResult.code,
          });
          return;
        }
        options.store.recordAudit({
          actorAccountId: auth.account.account_id,
          action: "account.service-reset",
          targetAccountId,
          detail: { category: rawCategory },
        });
        json(response, 200, {
          reset: true,
          category: rawCategory,
          library: resetResult.library,
        });
        return;
      }

      if (action === "quota") {
        const body = parsedBody.value;
        const bodyKeys = Object.keys(body);
        const allowedKeys = new Set(["agents", "parsing", "reset"]);
        if (
          bodyKeys.length === 0 ||
          bodyKeys.some((key) => !allowedKeys.has(key))
        ) {
          json(response, 400, { code: "quota-input-invalid" });
          return;
        }
        const parseQuotaValue = (
          value: unknown,
        ):
          | { readonly ok: true; readonly value: number | null }
          | { readonly ok: false } => {
          if (value === null) return { ok: true, value: null };
          if (
            typeof value === "number" &&
            Number.isSafeInteger(value) &&
            value >= 0
          ) {
            return { ok: true, value };
          }
          return { ok: false };
        };
        let agents: number | null | undefined;
        let parsing: number | null | undefined;
        let reset: AccountQuotaCategory[] | undefined;
        if (Object.hasOwn(body, "agents")) {
          const parsed = parseQuotaValue(body.agents);
          if (!parsed.ok) {
            json(response, 400, { code: "quota-input-invalid" });
            return;
          }
          agents = parsed.value;
        }
        if (Object.hasOwn(body, "parsing")) {
          const parsed = parseQuotaValue(body.parsing);
          if (!parsed.ok) {
            json(response, 400, { code: "quota-input-invalid" });
            return;
          }
          parsing = parsed.value;
        }
        if (Object.hasOwn(body, "reset")) {
          if (!Array.isArray(body.reset)) {
            json(response, 400, { code: "quota-input-invalid" });
            return;
          }
          reset = [];
          for (const entry of body.reset) {
            if (entry !== "agents" && entry !== "parsing") {
              json(response, 400, { code: "quota-input-invalid" });
              return;
            }
            if (
              (entry === "agents" && agents !== undefined) ||
              (entry === "parsing" && parsing !== undefined)
            ) {
              json(response, 400, { code: "quota-input-invalid" });
              return;
            }
            if (!reset.includes(entry)) reset.push(entry);
          }
        }
        if (
          agents === undefined &&
          parsing === undefined &&
          (!reset || reset.length === 0)
        ) {
          json(response, 400, { code: "quota-input-invalid" });
          return;
        }
        const updated = options.store.setAccountQuotas({
          targetAccountId,
          actorAccountId: auth.account.account_id,
          ...(agents !== undefined ? { agents } : {}),
          ...(parsing !== undefined ? { parsing } : {}),
          ...(reset && reset.length > 0 ? { reset } : {}),
        });
        if (!updated.ok) {
          json(response, 404, { code: updated.code });
          return;
        }
        await options.onQuotaChanged?.(targetAccountId, updated.changed);
        const usage = await resolveAccountUsage(targetAccountId);
        json(response, 200, { account_id: targetAccountId, usage });
        return;
      }

      if (action === "measure-disk") {
        if (Object.keys(parsedBody.value).length !== 0) {
          json(response, 400, { code: "invalid-command" });
          return;
        }
        if (!options.accounts.requestDiskMeasure) {
          json(response, 503, { code: "accounts-management-unavailable" });
          return;
        }
        const target = options.store.findAccountById(targetAccountId);
        if (!target) {
          json(response, 404, { code: "account-not-found" });
          return;
        }
        const libraryStats =
          options.accounts.requestDiskMeasure(targetAccountId);
        json(response, 200, { queued: true, library_stats: libraryStats });
        return;
      }

      // action === "reopen"
      if (Object.keys(parsedBody.value).length !== 0) {
        json(response, 400, { code: "invalid-command" });
        return;
      }
      const target = options.store.findAccountById(targetAccountId);
      if (!target) {
        json(response, 404, { code: "account-not-found" });
        return;
      }
      const library = await options.accounts.reopenLibrary(targetAccountId);
      options.store.recordAudit({
        actorAccountId: auth.account.account_id,
        action: "account.reopen",
        targetAccountId,
        detail: {},
      });
      json(response, 200, { reopened: true, library });
      return;
    }

    // 10. Forward authenticated session request to the account's library process (spec §5).
    await forwardToLibrary(request, response, auth.account.account_id, {
      accountId: auth.account.account_id,
      role: auth.account.role,
      actor: sessionActor(auth.account.account_id, auth.session.session_id),
      sessionId: auth.session.session_id,
    });
  }

  const server = createServer(
    { requestTimeout: 0, headersTimeout: 5000, maxHeaderSize: 8192 },
    (request, response) => {
      const task = handle(request, response).catch((error: unknown) => {
        if (!response.headersSent && !response.destroyed) {
          if (error instanceof PortalSystemConfigurationError) {
            json(response, 503, {
              code: error.code,
              reason: error.reason,
            });
          } else {
            json(response, 502, { code: "portal-error" });
          }
        } else if (!response.destroyed) {
          response.destroy();
        }
      });
      pending.add(task);
      void task.finally(() => {
        pending.delete(task);
      });
    },
  );

  server.on(
    "upgrade",
    (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (!accepting || closed) {
        rejectSocket(socket, "503 Service Unavailable");
        return;
      }
      if (
        request.headers.authorization !== undefined ||
        credentialInUrl(request.url ?? "")
      ) {
        rejectSocket(socket, "403 Forbidden");
        return;
      }
      const address = parseSameOriginAddress(request);
      if (!address || request.headers.origin !== address.origin) {
        rejectSocket(socket, "403 Forbidden");
        return;
      }
      const rawToken = parseSessionCookieValue(
        request.headers.cookie,
        cookieName,
      );
      const lookup = rawToken ? options.store.lookupSession(rawToken) : null;
      if (lookup?.state === "expired" && lookup.expiredSession) {
        revokeSession(
          lookup.expiredSession.accountId,
          lookup.expiredSession.sessionId,
        );
      }
      if (lookup?.state !== "ok") {
        rejectSocket(socket, "401 Unauthorized");
        return;
      }
      const auth = lookup.authenticated;
      if (auth.account.must_change_password) {
        rejectSocket(socket, "403 Forbidden");
        return;
      }
      options.store.touchSessionIfDue(auth.session.session_id);
      const identity: PortalIdentity = {
        accountId: auth.account.account_id,
        role: auth.account.role,
        actor: sessionActor(auth.account.account_id, auth.session.session_id),
        sessionId: auth.session.session_id,
      };
      void options.resolveLibrarySocket(auth.account.account_id).then(
        (raw) => {
          const resolved = normalizeResolution(raw);
          if (!resolved.ok || closed || !accepting) {
            const isCapacity =
              !resolved.ok && resolved.code === "library-capacity";
            const body = JSON.stringify(
              isCapacity
                ? {
                    code: "library-capacity",
                    message: "同时打开的文献库已满，请稍后再试",
                  }
                : { code: "library-unavailable" },
            );
            if (!socket.destroyed) {
              socket.end(
                `HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json; charset=utf-8\r\n${isCapacity ? "Retry-After: 60\r\n" : ""}Connection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
              );
            }
            return;
          }
          proxy.forwardWebSocket(
            request,
            socket,
            head,
            resolved.socketPath,
            identity,
          );
        },
        () => {
          rejectSocket(socket, "503 Service Unavailable");
        },
      );
    },
  );

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("portal listen failed");
  }
  const listenInfo = computeListenUrls(options.host, addr.port);

  let stopAcceptingCalled = false;
  let closeServerDone: Promise<void> | undefined;
  const stopAccepting = (): Promise<void> => {
    if (stopAcceptingCalled) return Promise.resolve();
    stopAcceptingCalled = true;
    accepting = false;
    proxy.close();
    closeServerDone = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    server.closeIdleConnections?.();
    return Promise.resolve();
  };

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closed = true;
      clearInterval(sweepTimer);
      limiter.close();
      keyVerifier.close();
      proxy.close();
      accepting = false;
      const done =
        closeServerDone ??
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      server.closeAllConnections();
      await done;
      await Promise.allSettled([...pending]);
    })();
    return closePromise;
  };

  return {
    server,
    port: addr.port,
    host: options.host,
    listenAddress: listenInfo.listenAddress,
    origin: listenInfo.origin,
    urls: listenInfo.urls,
    cookieName,
    revokeSession,
    revokeAgentKey,
    stopAccepting,
    close,
  };
}
