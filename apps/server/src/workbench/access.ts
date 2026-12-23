import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  parseStrictJsonObject,
  type AgentKeyTier,
} from "@sciretriever/contracts";
import { createLogger } from "../logging/index.js";
import type { WorkbenchStaticAsset } from "./http.js";
import { isAuthFontPath, staticAssetCacheControl } from "./assets.js";
import { credentialInUrl } from "./machine-http.js";
import { isValidWebKey, resolveWebKeyFile } from "./web-key.js";

export interface WorkbenchAccessOptions {
  readonly host?: string;
  readonly password?: string;
  /** User home directory; persisted sessions live in `<home>/.sciretriever/web-sessions.json`. */
  readonly home?: string;
}
export class WorkbenchAccessError extends Error {
  constructor(readonly code: "web-access-invalid" | "web-password-required") {
    super(code);
  }
}
export const WEB_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const WEB_SESSION_TOUCH_WRITE_INTERVAL_MS = 60 * 60 * 1000;
const SESSION_LIMIT = 64;
const SESSION_STORE_FILE = "web-sessions.json";
const SESSION_STORE_VERSION = 1;
const SESSION_STORE_MAX_BYTES = 256 * 1024;
export const LOGIN_WINDOW_MS = 60_000;
// JSON escaping can expand a valid 1024-byte secret to more than 6 KiB.
export const LOGIN_BODY_BYTES = 8192;
export const AUTH_PUBLIC_ASSETS = new Set(["/auth.js", "/auth.css"]);
const PUBLIC_ASSETS = AUTH_PUBLIC_ASSETS;
const log = createLogger("workbench.access");

export function webSessionsPath(home: string): string {
  return join(resolve(home), ".sciretriever", SESSION_STORE_FILE);
}

export interface WebClientSummary {
  readonly browser: string | null;
  readonly os: string | null;
}

export function formatWebClientSummary(
  summary: WebClientSummary,
): string | null {
  if (summary.browser && summary.os)
    return `${summary.browser} · ${summary.os}`;
  return summary.browser ?? summary.os ?? null;
}

/** Extract only short browser and OS labels; never retain raw User-Agent strings or IPs. */
export function summarizeUserAgent(
  userAgent: string | undefined,
): WebClientSummary {
  if (typeof userAgent !== "string" || !userAgent.trim())
    return { browser: null, os: null };
  const ua = userAgent.slice(0, 512);
  const browser = /Edg(?:A|iOS)?\//u.test(ua)
    ? "Edge"
    : /OPR\/|Opera/u.test(ua)
      ? "Opera"
      : /Firefox\/|FxiOS\//u.test(ua)
        ? "Firefox"
        : /Chrome\/|CriOS\/|Chromium\//u.test(ua)
          ? "Chrome"
          : /Safari\//u.test(ua)
            ? "Safari"
            : null;
  const os = /iPad/u.test(ua)
    ? "iPadOS"
    : /iPhone|iPod/u.test(ua)
      ? "iOS"
      : /Android/u.test(ua)
        ? "Android"
        : /Windows/u.test(ua)
          ? "Windows"
          : /CrOS/u.test(ua)
            ? "ChromeOS"
            : /Mac OS X|Macintosh/u.test(ua)
              ? "macOS"
              : /Linux|X11/u.test(ua)
                ? "Linux"
                : null;
  return { browser, os };
}

export interface WorkbenchWebSessionInfo {
  readonly id: string;
  readonly browser: string | null;
  readonly os: string | null;
  readonly created_at: string;
  readonly last_used_at: string;
  readonly current: boolean;
}

interface StoredWebSession {
  readonly id: string;
  readonly tokenSha256: string;
  readonly actor: string;
  readonly browser: string | null;
  readonly os: string | null;
  readonly createdAt: number;
  lastUsedAt: number;
  lastPersistedAt: number;
}

interface PersistedSessionFile {
  readonly version: number;
  readonly secret_fingerprint: {
    readonly salt: string;
    readonly digest: string;
  };
  readonly sessions: readonly {
    readonly id: string;
    readonly token_sha256: string;
    readonly actor: string;
    readonly browser: string | null;
    readonly os: string | null;
    readonly created_at: string;
    readonly last_used_at: string;
  }[];
}

function isShortLabel(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === "string" &&
      value.length >= 1 &&
      value.length <= 32 &&
      /^[\x20-\x7e]+$/u.test(value))
  );
}

function parsePersistedFile(raw: Buffer): PersistedSessionFile | null {
  let root: Record<string, unknown>;
  try {
    root = parseStrictJsonObject(raw);
  } catch {
    return null;
  }
  if (
    root.version !== SESSION_STORE_VERSION ||
    !root.secret_fingerprint ||
    typeof root.secret_fingerprint !== "object" ||
    Array.isArray(root.secret_fingerprint) ||
    !Array.isArray(root.sessions) ||
    root.sessions.length > SESSION_LIMIT
  )
    return null;
  const fp = root.secret_fingerprint as Record<string, unknown>;
  if (
    typeof fp.salt !== "string" ||
    !/^[0-9a-f]{32}$/u.test(fp.salt) ||
    typeof fp.digest !== "string" ||
    !/^[0-9a-f]{64}$/u.test(fp.digest)
  )
    return null;
  const seenIds = new Set<string>();
  const seenTokens = new Set<string>();
  const sessions: PersistedSessionFile["sessions"][number][] = [];
  for (const item of root.sessions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.id !== "string" ||
      !/^[0-9a-f-]{36}$/iu.test(entry.id) ||
      seenIds.has(entry.id) ||
      typeof entry.token_sha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(entry.token_sha256) ||
      seenTokens.has(entry.token_sha256) ||
      typeof entry.actor !== "string" ||
      !entry.actor.startsWith("web-session:") ||
      entry.actor.length > 128 ||
      !isShortLabel(entry.browser) ||
      !isShortLabel(entry.os) ||
      typeof entry.created_at !== "string" ||
      !Number.isFinite(Date.parse(entry.created_at)) ||
      typeof entry.last_used_at !== "string" ||
      !Number.isFinite(Date.parse(entry.last_used_at))
    )
      return null;
    seenIds.add(entry.id);
    seenTokens.add(entry.token_sha256);
    sessions.push({
      id: entry.id,
      token_sha256: entry.token_sha256,
      actor: entry.actor,
      browser: entry.browser,
      os: entry.os,
      created_at: entry.created_at,
      last_used_at: entry.last_used_at,
    });
  }
  return {
    version: SESSION_STORE_VERSION,
    secret_fingerprint: { salt: fp.salt, digest: fp.digest },
    sessions,
  };
}

export function authCookieName(home: string | undefined): string {
  if (home === undefined) return `sr_auth_${randomBytes(8).toString("hex")}`;
  const suffix = createHash("sha256")
    .update(`sciretriever-web-auth-cookie\0${resolve(home)}`)
    .digest("hex")
    .slice(0, 16);
  return `sr_auth_${suffix}`;
}

/**
 * Header budget for browser-facing servers. Browsers send every cookie set
 * for `localhost` to every port, so other local tools can push the Cookie
 * header past Node's old 8 KiB default and every page fails with 431.
 */
export const BROWSER_MAX_HEADER_BYTES = 65_536;

export function formatAuthCookie(
  cookieName: string,
  token: string,
  maxAgeSeconds: number,
): string {
  return `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
}

export function parseSessionCookieValue(
  cookieHeader: string | undefined,
  cookieName: string,
): string | null {
  const prefix = `${cookieName}=`;
  const value = (cookieHeader ?? "")
    .split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(prefix))
    ?.slice(prefix.length);
  if (!value || !/^[a-f0-9]{64}$/u.test(value)) return null;
  return value;
}

export function stripCookieByName(
  cookieHeader: string | undefined,
  cookieName: string,
): string | undefined {
  if (!cookieHeader) return undefined;
  const prefix = `${cookieName}=`;
  const kept = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith(prefix));
  return kept.length ? kept.join("; ") : undefined;
}

export function computeListenUrls(
  host: string,
  port: number,
): {
  readonly listenAddress: string;
  readonly origin: string;
  readonly urls: readonly string[];
} {
  const listenAddress = `${host}:${port}`;
  const origin = new URL(
    `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`,
  ).origin;
  const addresses =
    host === "0.0.0.0"
      ? Object.values(networkInterfaces()).flatMap((entries) =>
          (entries ?? [])
            .filter((entry) => entry.family === "IPv4" && !entry.internal)
            .map((entry) => entry.address),
        )
      : [host];
  const urls = [
    ...new Set([
      ...addresses.map((h) => `${new URL(`http://${h}:${port}`).origin}/`),
      `${origin}/`,
    ]),
  ];
  return { listenAddress, origin, urls };
}

export function parseHostAddress(
  request: IncomingMessage,
): { origin: string; host: string } | null {
  // A literal IP (including NAT addresses) or localhost can name this service.
  // Host selects the request's origin, never grants authentication. Do not
  // trust forwarding headers or arbitrary DNS names (DNS rebinding).
  const host = request.headers.host;
  if (!host || !/^(?:localhost|[0-9.]+)(?::[0-9]{1,5})?$/u.test(host))
    return null;
  let url: URL;
  try {
    url = new URL(`http://${host}`);
  } catch {
    return null;
  }
  if (
    (host.split(":")[0] !== "localhost" && isIP(host.split(":")[0]!) !== 4) ||
    url.hostname === "0.0.0.0"
  )
    return null;
  return { origin: url.origin, host: url.host };
}

export function parseSameOriginAddress(
  request: IncomingMessage,
): { origin: string; host: string } | null {
  const address = parseHostAddress(request);
  if (!address) return null;
  const origin = address.origin;
  if (
    (request.headers.origin !== undefined &&
      request.headers.origin !== origin) ||
    ["cross-site", "same-site"].includes(
      String(request.headers["sec-fetch-site"]),
    )
  )
    return null;
  return address;
}

/**
 * Browser top-level document navigation to a page shell (ADR 0035 2026-12-10).
 * Never relaxes Host, explicit Origin, or Bearer checks.
 */
export function isCrossSitePageNavigation(
  request: IncomingMessage,
  pathname: string,
  allowedPaths: readonly string[] = ["/", "/auth"],
): boolean {
  return (
    (request.method === "GET" || request.method === "HEAD") &&
    request.headers.authorization === undefined &&
    request.headers["sec-fetch-mode"] === "navigate" &&
    request.headers["sec-fetch-dest"] === "document" &&
    allowedPaths.includes(pathname)
  );
}

/** Pages the sign-in assets serve: signing in, and allowing what asks for a key. */
export const AUTH_PAGE_PATHS: readonly string[] = [
  "/auth",
  "/connect/extension",
  "/connect/agent",
];

/**
 * Validates Host, request URL origin, explicit Origin header, and Fetch
 * Metadata, allowing cross-site browser page navigations only for page shells.
 */
export function parseBrowserRequestAddress(
  request: IncomingMessage,
  allowedCrossSitePagePaths: readonly string[] = ["/", ...AUTH_PAGE_PATHS],
): { origin: string; host: string; url: URL } | null {
  const address = parseHostAddress(request);
  if (!address) return null;
  let url: URL;
  try {
    url = new URL(request.url ?? "/", address.origin);
  } catch {
    return null;
  }
  if (url.origin !== address.origin) return null;
  if (
    request.headers.origin !== undefined &&
    request.headers.origin !== address.origin
  )
    return null;
  if (
    ["cross-site", "same-site"].includes(
      String(request.headers["sec-fetch-site"]),
    ) &&
    !isCrossSitePageNavigation(request, url.pathname, allowedCrossSitePagePaths)
  )
    return null;
  return { ...address, url };
}

export const PORTAL_KEY_TIER_HEADER = "x-sciretriever-key-tier";
export const PORTAL_DISPLAY_NAME_HEADER = "x-sciretriever-display-name";
export const PORTAL_IDENTITY_HEADERS = [
  "x-sciretriever-account",
  "x-sciretriever-role",
  "x-sciretriever-actor",
  "x-sciretriever-session",
  "x-sciretriever-bearer",
  PORTAL_KEY_TIER_HEADER,
  PORTAL_DISPLAY_NAME_HEADER,
] as const;

export const PORTAL_IDENTITY_HEADER_SET: ReadonlySet<string> = new Set(
  PORTAL_IDENTITY_HEADERS,
);

/** Percent-encode non-ASCII/space/% bytes so HTTP/1.1 headers stay strictly ASCII while remaining reversible. */
export function encodePortalHeaderValue(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  let out = "";
  for (const byte of bytes) {
    if (byte >= 0x21 && byte <= 0x7e && byte !== 0x25) {
      out += String.fromCharCode(byte);
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

export function decodePortalHeaderValue(raw: string): string {
  return decodeURIComponent(raw);
}

export interface PortalIdentity {
  readonly accountId: string;
  readonly role: "admin" | "member";
  readonly actor: string;
  readonly sessionId?: string;
  readonly displayName?: string;
  /** Set for a request that came with a key, and what the key may do. */
  readonly keyTier?: AgentKeyTier;
  /** Portal-internal tracking id for active streams opened with an agent key; never forwarded upstream. */
  readonly agentKeyId?: string;
}

export function isLoopbackPeer(request: IncomingMessage): boolean {
  return ["127.0.0.1", "::ffff:127.0.0.1"].includes(
    request.socket.remoteAddress ?? "",
  );
}

/** Validate before Application assembly can create or open a library. */
export function validateWorkbenchAccess(options: WorkbenchAccessOptions): void {
  const host = options.host ?? "0.0.0.0";
  if (isIP(host) !== 4) throw new WorkbenchAccessError("web-access-invalid");
  if (
    options.home !== undefined &&
    (typeof options.home !== "string" || !options.home.trim())
  )
    throw new WorkbenchAccessError("web-access-invalid");
  if (
    options.password !== undefined &&
    (typeof options.password !== "string" || !isValidWebKey(options.password))
  )
    throw new WorkbenchAccessError("web-password-required");
}

export function derivePasswordHash(
  password: string,
  salt: Buffer,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}
const derive = derivePasswordHash;
export function sha256Hex(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
export function sha256Buffer(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}
const digest = sha256Hex;

/** Bounded login rate limiter shared by single-library access and portal authentication. */
export class LoginRateLimiter {
  private readonly ipAttempts = new Map<
    string,
    { start: number; count: number }
  >();
  private readonly userAttempts = new Map<
    string,
    { start: number; count: number }
  >();
  private windowStart = 0;
  private windowCount = 0;
  private active = 0;
  private readonly waiters: (() => void)[] = [];
  private closed = false;

  private prune(
    map: Map<string, { start: number; count: number }>,
    now: number,
  ) {
    for (const [key, bucket] of map)
      if (now - bucket.start >= LOGIN_WINDOW_MS) map.delete(key);
  }

  private checkWindow(now: number) {
    if (now - this.windowStart >= LOGIN_WINDOW_MS) {
      this.windowStart = now;
      this.windowCount = 0;
    }
  }

  private bucket(
    map: Map<string, { start: number; count: number }>,
    key: string,
    now: number,
    maxKeys: number,
  ): { start: number; count: number } | null {
    this.prune(map, now);
    let entry = map.get(key);
    if (!entry) {
      if (map.size >= maxKeys) return null;
      entry = { start: now, count: 0 };
      map.set(key, entry);
    }
    if (entry.count >= 10) return null;
    return entry;
  }

  canAttempt(peer: string, usernameKey?: string): boolean {
    if (this.closed) return false;
    const now = Date.now();
    this.checkWindow(now);
    if (this.windowCount >= 60) return false;
    if (!this.bucket(this.ipAttempts, peer, now, 256)) return false;
    if (
      usernameKey !== undefined &&
      !this.bucket(this.userAttempts, usernameKey, now, 1024)
    )
      return false;
    return true;
  }

  isBusy(): boolean {
    return this.active >= 2;
  }

  recordFailure(peer: string, usernameKey?: string): void {
    const now = Date.now();
    this.checkWindow(now);
    const ipBucket = this.bucket(this.ipAttempts, peer, now, 256);
    if (ipBucket) ipBucket.count++;
    if (usernameKey !== undefined) {
      const userBucket = this.bucket(this.userAttempts, usernameKey, now, 1024);
      if (userBucket) userBucket.count++;
    }
    this.windowCount++;
  }

  async runScrypt<T>(
    peer: string,
    usernameKey: string | undefined,
    action: () => Promise<T>,
  ): Promise<
    | { readonly rateLimited: true }
    | { readonly rateLimited: false; readonly value: T }
  > {
    if (!this.canAttempt(peer, usernameKey)) return { rateLimited: true };
    if (this.active >= 2) {
      if (this.waiters.length >= 16) return { rateLimited: true };
      await new Promise<void>((resolve) => this.waiters.push(resolve));
      if (this.closed || !this.canAttempt(peer, usernameKey))
        return { rateLimited: true };
    }
    this.active++;
    try {
      return { rateLimited: false, value: await action() };
    } finally {
      this.active--;
      this.waiters.shift()?.();
    }
  }

  close(): void {
    this.closed = true;
    while (this.waiters.length) this.waiters.shift()!();
    this.ipAttempts.clear();
    this.userAttempts.clear();
  }
}
function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(value));
}
function redirect(response: ServerResponse, location: string) {
  response.writeHead(303, { Location: location });
  response.end();
}

export interface WorkbenchAccessGrant {
  readonly origin: string;
  readonly sessionId: string;
  readonly actor: string;
  readonly browser: string | null;
}
export type WorkbenchSecretCheck = "ok" | "invalid" | "rate-limited";

/** Single-user transport authentication. Persists only salted secret fingerprint and session digests in `<home>/.sciretriever/web-sessions.json`. */
export class WorkbenchAccess {
  readonly host: string;
  /** Only generated credentials are returned to in-process callers (tests/preview); CLI startup prints keyFile instead. */
  readonly apiKey: string | undefined;
  /** Path to `<home>/.sciretriever/web-key` when `home` is provided. */
  readonly keyFile: string | undefined;
  private webSecret: string | undefined;
  private readonly salt = randomBytes(16);
  private passwordHash: Buffer | undefined;
  private fingerprintSalt: Buffer | undefined;
  private fingerprintDigest: Buffer | undefined;
  /** HMAC (per-process random key) of a secret already verified by scrypt; lets repeated MCP requests skip scrypt. */
  private readonly verifiedKey = randomBytes(32);
  private verifiedMac: Buffer | undefined;
  private readonly cookieName: string;
  private readonly storePath: string | undefined;
  private readonly sessions = new Map<string, StoredWebSession>();
  private readonly limiter = new LoginRateLimiter();
  private writeQueue: Promise<void> = Promise.resolve();
  origin = "";
  listenAddress = "";
  urls: readonly string[] = [];
  private closed = false;

  private constructor(
    options: WorkbenchAccessOptions,
    private readonly revoked: (id: string) => void,
    apiKey: string | undefined,
    keyFile: string | undefined,
  ) {
    this.host = options.host ?? "0.0.0.0";
    this.apiKey = apiKey;
    this.keyFile = keyFile;
    this.cookieName = authCookieName(options.home);
    this.storePath =
      options.home === undefined ? undefined : webSessionsPath(options.home);
  }
  static async create(
    options: WorkbenchAccessOptions,
    revoked: (id: string) => void,
  ) {
    validateWorkbenchAccess(options);
    let secret: string;
    let apiKey: string | undefined;
    let keyFile: string | undefined;
    if (options.home !== undefined) {
      const resolved = await resolveWebKeyFile(options.home, options.password);
      secret = resolved.key;
      apiKey = options.password === undefined ? resolved.key : undefined;
      keyFile = resolved.keyFile;
    } else {
      apiKey =
        options.password === undefined
          ? randomBytes(32).toString("base64url")
          : undefined;
      secret = options.password ?? apiKey!;
    }
    const access = new WorkbenchAccess(options, revoked, apiKey, keyFile);
    access.webSecret = secret;
    access.passwordHash = await derive(secret, access.salt);
    access.fingerprintSalt = Buffer.from(access.salt);
    access.fingerprintDigest = Buffer.from(access.passwordHash);
    if (access.storePath !== undefined)
      await access.loadPersistedSessions(secret);
    return access;
  }
  private async loadPersistedSessions(secret: string): Promise<void> {
    if (!this.storePath) return;
    let raw: Buffer;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(
        this.storePath,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > SESSION_STORE_MAX_BYTES) {
        log.warn(
          "Ignoring invalid web-sessions.json (not a bounded regular file); all web sessions cleared",
        );
        return;
      }
      raw = await handle.readFile();
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      log.warn(
        "Failed to read web-sessions.json; starting with no persisted web sessions",
      );
      return;
    } finally {
      await handle?.close();
    }
    const parsed = parsePersistedFile(raw);
    if (!parsed) {
      log.warn(
        "Corrupt web-sessions.json ignored; starting with no persisted web sessions",
      );
      return;
    }
    const storedSalt = Buffer.from(parsed.secret_fingerprint.salt, "hex");
    const storedDigest = Buffer.from(parsed.secret_fingerprint.digest, "hex");
    let candidate: Buffer | undefined;
    let matches = false;
    try {
      candidate = await derive(secret, storedSalt);
      matches =
        candidate.length === storedDigest.length &&
        timingSafeEqual(candidate, storedDigest);
    } finally {
      candidate?.fill(0);
    }
    if (!matches) {
      log.info("Web login secret changed; invalidated persisted web sessions");
      await this.persist();
      return;
    }
    this.fingerprintSalt?.fill(0);
    this.fingerprintDigest?.fill(0);
    this.fingerprintSalt = storedSalt;
    this.fingerprintDigest = storedDigest;
    const now = Date.now();
    let pruned = false;
    for (const entry of parsed.sessions) {
      const createdAt = Date.parse(entry.created_at);
      const lastUsedAt = Date.parse(entry.last_used_at);
      if (lastUsedAt + WEB_SESSION_TTL_MS <= now) {
        pruned = true;
        continue;
      }
      this.sessions.set(entry.token_sha256, {
        id: entry.id,
        tokenSha256: entry.token_sha256,
        actor: entry.actor,
        browser: entry.browser,
        os: entry.os,
        createdAt,
        lastUsedAt,
        lastPersistedAt: lastUsedAt,
      });
    }
    if (pruned) await this.persist();
  }
  private persist(): Promise<void> {
    if (!this.storePath || this.closed) return Promise.resolve();
    const run = async () => {
      if (
        !this.storePath ||
        this.closed ||
        !this.fingerprintSalt ||
        !this.fingerprintDigest
      )
        return;
      const payload: PersistedSessionFile = {
        version: SESSION_STORE_VERSION,
        secret_fingerprint: {
          salt: this.fingerprintSalt.toString("hex"),
          digest: this.fingerprintDigest.toString("hex"),
        },
        sessions: [...this.sessions.values()].map((s) => ({
          id: s.id,
          token_sha256: s.tokenSha256,
          actor: s.actor,
          browser: s.browser,
          os: s.os,
          created_at: new Date(s.createdAt).toISOString(),
          last_used_at: new Date(s.lastUsedAt).toISOString(),
        })),
      };
      const dirPath = dirname(this.storePath);
      let temporary: string | undefined;
      try {
        await mkdir(dirPath, { recursive: true, mode: 0o700 });
        temporary = join(dirPath, `.web-sessions-${randomUUID()}.tmp`);
        const staged = await open(
          temporary,
          constants.O_WRONLY |
            constants.O_CREAT |
            constants.O_EXCL |
            constants.O_NOFOLLOW,
          0o600,
        );
        try {
          await staged.chmod(0o600);
          await staged.writeFile(`${JSON.stringify(payload, null, 2)}\n`);
          await staged.sync();
        } finally {
          await staged.close();
        }
        await rename(temporary, this.storePath);
        temporary = undefined;
        try {
          const dir = await open(
            dirPath,
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
          );
          try {
            await dir.sync();
          } finally {
            await dir.close();
          }
        } catch {
          // Directory fsync is best-effort on filesystems that reject O_RDONLY dir sync.
        }
      } catch {
        log.warn("Failed to persist web-sessions.json");
      } finally {
        if (temporary) await unlink(temporary).catch(() => {});
      }
    };
    const next = this.writeQueue.then(run, run);
    this.writeQueue = next.catch(() => {});
    return next;
  }
  listening(port: number): void {
    const info = computeListenUrls(this.host, port);
    this.listenAddress = info.listenAddress;
    this.origin = info.origin;
    this.urls = info.urls;
  }
  hostAddress(
    request: IncomingMessage,
  ): { origin: string; host: string } | null {
    return parseHostAddress(request);
  }
  address(request: IncomingMessage): { origin: string; host: string } | null {
    return parseSameOriginAddress(request);
  }
  /** WebSocket upgrade requires an explicit same-Origin header and the existing login. */
  authenticateWebSocket(request: IncomingMessage): string | null {
    if (
      request.headers.authorization !== undefined ||
      credentialInUrl(request.url ?? "")
    )
      return null;
    const address = this.address(request);
    if (this.closed || !address || request.headers.origin !== address.origin)
      return null;
    const session = this.sessionToken(request);
    if (!session) return null;
    void this.touch(session.id);
    return session.id;
  }
  private sessionToken(
    request: IncomingMessage,
  ): { readonly id: string; readonly token: string } | null {
    const value = parseSessionCookieValue(
      request.headers.cookie,
      this.cookieName,
    );
    if (!value) return null;
    const id = digest(value);
    return this.valid(id) ? { id, token: value } : null;
  }
  private async touch(
    id: string,
    rawToken?: string,
    response?: ServerResponse,
  ): Promise<void> {
    const session = this.sessions.get(id);
    if (!session || this.closed) return;
    const now = Date.now();
    if (now > session.lastUsedAt) session.lastUsedAt = now;
    if (now - session.lastPersistedAt >= WEB_SESSION_TOUCH_WRITE_INTERVAL_MS) {
      session.lastPersistedAt = now;
      if (rawToken && response && !response.headersSent)
        response.appendHeader(
          "Set-Cookie",
          this.cookie(rawToken, WEB_SESSION_TTL_MS / 1000),
        );
      await this.persist();
    }
  }
  valid(id: string): boolean {
    const session = this.sessions.get(id);
    if (
      session !== undefined &&
      session.lastUsedAt + WEB_SESSION_TTL_MS > Date.now() &&
      !this.closed
    )
      return true;
    if (session !== undefined) {
      this.sessions.delete(id);
      this.revoked(id);
      void this.persist();
    }
    return false;
  }
  sweep(): void {
    const now = Date.now();
    let removed = false;
    for (const [id, session] of this.sessions) {
      if (session.lastUsedAt + WEB_SESSION_TTL_MS <= now || this.closed) {
        this.sessions.delete(id);
        this.revoked(id);
        removed = true;
      }
    }
    if (removed) void this.persist();
  }
  listSessions(currentTokenSha256: string): readonly WorkbenchWebSessionInfo[] {
    this.sweep();
    return [...this.sessions.values()]
      .sort((a, b) => {
        const aCurrent = a.tokenSha256 === currentTokenSha256 ? 0 : 1;
        const bCurrent = b.tokenSha256 === currentTokenSha256 ? 0 : 1;
        if (aCurrent !== bCurrent) return aCurrent - bCurrent;
        if (b.lastUsedAt !== a.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
        if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
        return a.id.localeCompare(b.id);
      })
      .map((s) => ({
        id: s.id,
        browser: s.browser,
        os: s.os,
        created_at: new Date(s.createdAt).toISOString(),
        last_used_at: new Date(s.lastUsedAt).toISOString(),
        current: s.tokenSha256 === currentTokenSha256,
      }));
  }
  async revokeSession(
    publicId: string,
    currentTokenSha256: string,
  ): Promise<{ readonly found: boolean; readonly current: boolean }> {
    this.sweep();
    for (const [tokenSha256, session] of this.sessions) {
      if (session.id === publicId) {
        this.sessions.delete(tokenSha256);
        this.revoked(tokenSha256);
        await this.persist();
        return { found: true, current: tokenSha256 === currentTokenSha256 };
      }
    }
    return { found: false, current: false };
  }
  async revokeAllSessions(): Promise<number> {
    this.sweep();
    const ids = [...this.sessions.keys()];
    this.sessions.clear();
    for (const id of ids) this.revoked(id);
    await this.persist();
    return ids.length;
  }
  currentWebKey(): string | undefined {
    return this.closed ? undefined : this.webSecret;
  }
  canAttempt(address: string): boolean {
    return !this.closed && this.limiter.canAttempt(address);
  }
  recordFailure(address: string): void {
    this.limiter.recordFailure(address);
  }
  clearCookieHeader(): string {
    return this.cookie("", 0);
  }
  /** Shared constant-time verification (scrypt + timingSafeEqual) and lockout for Web login and HTTP MCP. */
  async verifySecret(
    secret: string,
    address: string,
  ): Promise<WorkbenchSecretCheck> {
    if (this.closed || !this.passwordHash) return "invalid";
    if (!this.limiter.canAttempt(address)) return "rate-limited";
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
    const run = await this.limiter.runScrypt(address, undefined, async () => {
      if (this.closed || !this.passwordHash) return "invalid" as const;
      if (
        typeof secret !== "string" ||
        !secret.length ||
        Buffer.byteLength(secret) > 1024
      ) {
        this.limiter.recordFailure(address);
        return "invalid" as const;
      }
      let candidate: Buffer | undefined;
      try {
        candidate = await derive(secret, this.salt);
        const ok =
          !this.closed &&
          !!this.passwordHash &&
          timingSafeEqual(candidate, this.passwordHash);
        if (!ok) {
          this.limiter.recordFailure(address);
          return "invalid" as const;
        }
        this.verifiedMac ??= this.mac(secret);
        return "ok" as const;
      } finally {
        candidate?.fill(0);
      }
    });
    return run.rateLimited ? "rate-limited" : run.value;
  }
  private mac(secret: string): Buffer {
    return createHmac("sha256", this.verifiedKey).update(secret).digest();
  }
  private cookie(token: string, maxAge: number): string {
    return formatAuthCookie(this.cookieName, token, maxAge);
  }
  async authorize(
    request: IncomingMessage,
    response: ServerResponse,
    assets: ReadonlyMap<string, WorkbenchStaticAsset>,
  ): Promise<WorkbenchAccessGrant | null> {
    const address = parseBrowserRequestAddress(request);
    if (this.closed || !address) {
      json(response, 403, { code: "origin-not-allowed" });
      return null;
    }
    const { url } = address;
    const session = this.sessionToken(request);
    const id = session?.id ?? null;
    if (
      url.pathname === "/auth/status" &&
      request.method === "GET" &&
      !url.search
    ) {
      if (session) await this.touch(session.id, session.token, response);
      json(response, 200, {
        required: true,
        authenticated: id !== null,
        ...(id ? { actor: this.sessions.get(id)!.actor } : {}),
      });
      return null;
    }
    if (
      request.method === "GET" &&
      !url.search &&
      (PUBLIC_ASSETS.has(url.pathname) ||
        (isAuthFontPath(url.pathname) &&
          assets.get(url.pathname)?.contentType === "font/woff2"))
    ) {
      const asset = assets.get(url.pathname);
      if (asset) {
        response.setHeader(
          "Cache-Control",
          staticAssetCacheControl(url.pathname),
        );
        response.writeHead(200, { "Content-Type": asset.contentType });
        response.end(asset.body);
      } else json(response, 404, { code: "ui-unavailable" });
      return null;
    }
    if (
      AUTH_PAGE_PATHS.includes(url.pathname) &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      const asset = assets.get("/auth");
      if (asset) {
        response.writeHead(200, { "Content-Type": asset.contentType });
        response.end(request.method === "HEAD" ? undefined : asset.body);
      } else json(response, 404, { code: "ui-unavailable" });
      return null;
    }
    if (["/auth/login", "/auth/logout"].includes(url.pathname)) {
      if (
        request.method !== "POST" ||
        url.search ||
        request.headers.origin !== address.origin ||
        request.headers["x-workbench-init"] !== "1" ||
        request.headers["content-type"] !== "application/json"
      ) {
        json(response, 403, { code: "csrf-required" });
        return null;
      }
      if (url.pathname === "/auth/logout") {
        if (id) {
          this.sessions.delete(id);
          this.revoked(id);
          await this.persist();
        }
        response.setHeader("Set-Cookie", this.cookie("", 0));
        json(response, 200, { authenticated: false });
        return null;
      }
      const peer = request.socket.remoteAddress ?? "unknown";
      if (!this.limiter.canAttempt(peer) || this.limiter.isBusy()) {
        response.setHeader("Retry-After", "60");
        json(response, 429, { code: "login-rate-limited" });
        return null;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        const bytes = Buffer.from(chunk as Uint8Array);
        size += bytes.length;
        if (size > LOGIN_BODY_BYTES) {
          this.limiter.recordFailure(peer);
          json(response, 413, { code: "login-input-invalid" });
          return null;
        }
        chunks.push(bytes);
      }
      let value: Record<string, unknown>;
      try {
        value = parseStrictJsonObject(Buffer.concat(chunks));
      } catch {
        this.limiter.recordFailure(peer);
        json(response, 400, { code: "login-input-invalid" });
        return null;
      }
      if (
        Object.keys(value).length !== 1 ||
        typeof value.password !== "string" ||
        Buffer.byteLength(value.password) > 1024
      ) {
        this.limiter.recordFailure(peer);
        json(response, 400, { code: "login-input-invalid" });
        return null;
      }
      const check = await this.verifySecret(value.password, peer);
      if (check === "rate-limited") {
        response.setHeader("Retry-After", "60");
        json(response, 429, { code: "login-rate-limited" });
        return null;
      }
      if (check !== "ok") {
        json(response, 401, { code: "login-failed" });
        return null;
      }
      this.sweep();
      if (id) {
        this.sessions.delete(id);
        this.revoked(id);
      }
      if (this.sessions.size >= SESSION_LIMIT) {
        json(response, 429, { code: "login-session-limit" });
        return null;
      }
      const token = randomBytes(32).toString("hex");
      const tokenSha256 = digest(token);
      const now = Date.now();
      const { browser, os } = summarizeUserAgent(request.headers["user-agent"]);
      this.sessions.set(tokenSha256, {
        id: randomUUID(),
        tokenSha256,
        actor: `web-session:${new Date(now).toISOString()}:${randomUUID()}`,
        browser,
        os,
        createdAt: now,
        lastUsedAt: now,
        lastPersistedAt: now,
      });
      await this.persist();
      response.setHeader(
        "Set-Cookie",
        this.cookie(token, WEB_SESSION_TTL_MS / 1000),
      );
      json(response, 200, { authenticated: true });
      return null;
    }
    if (session === null) {
      if (
        (request.method === "GET" || request.method === "HEAD") &&
        url.pathname === "/"
      )
        redirect(
          response,
          `/auth?next=${encodeURIComponent(`${url.pathname}${url.search}`)}`,
        );
      else json(response, 401, { code: "login-required" });
      return null;
    }
    await this.touch(session.id, session.token, response);
    const active = this.sessions.get(session.id);
    if (!active) {
      json(response, 401, { code: "login-required" });
      return null;
    }
    return {
      origin: address.origin,
      sessionId: session.id,
      actor: active.actor,
      browser: formatWebClientSummary(active),
    };
  }
  async close(): Promise<void> {
    this.closed = true;
    this.webSecret = undefined;
    this.limiter.close();
    for (const id of this.sessions.keys()) this.revoked(id);
    this.sessions.clear();
    await this.writeQueue.catch(() => {});
    for (const b of [
      this.passwordHash,
      this.fingerprintSalt,
      this.fingerprintDigest,
      this.verifiedMac,
      this.verifiedKey,
    ])
      b?.fill(0);
    this.verifiedMac = undefined;
  }
}
