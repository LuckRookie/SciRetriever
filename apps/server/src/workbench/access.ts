import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";
import { parseStrictJsonObject } from "@sciretriever/contracts";
import type { WorkbenchStaticAsset } from "./http.js";
import { isAuthFontPath, staticAssetCacheControl } from "./assets.js";
import { deviceMaterialInUrl } from "./device-http.js";

export interface WorkbenchAccessOptions {
  readonly host?: string;
  readonly password?: string;
}
export class WorkbenchAccessError extends Error {
  constructor(readonly code: "web-access-invalid" | "web-password-required") {
    super(code);
  }
}
export const WEB_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_LIMIT = 64;
const LOGIN_WINDOW_MS = 60_000;
// JSON escaping can expand a valid 1024-byte secret to more than 6 KiB.
const LOGIN_BODY_BYTES = 8192;
const PUBLIC_ASSETS = new Set(["/auth.js", "/auth.css"]);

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
    options.password !== undefined &&
    (typeof options.password !== "string" ||
      options.password.trim().length < 12 ||
      Buffer.byteLength(options.password) > 1024)
  )
    throw new WorkbenchAccessError("web-password-required");
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}
function digest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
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
}
export type WorkbenchSecretCheck = "ok" | "invalid" | "rate-limited";

/** Single-user transport authentication. It owns no library or persistent facts. */
export class WorkbenchAccess {
  readonly host: string;
  /** Only generated credentials are returned to the startup caller for display. */
  readonly apiKey: string | undefined;
  private readonly salt = randomBytes(16);
  private passwordHash: Buffer | undefined;
  /** HMAC (per-process random key) of a secret already verified by scrypt; lets repeated MCP requests skip scrypt. */
  private readonly verifiedKey = randomBytes(32);
  private verifiedMac: Buffer | undefined;
  private readonly cookieName = `sr_auth_${randomBytes(8).toString("hex")}`;
  private readonly sessions = new Map<
    string,
    { expires: number; actor: string }
  >();
  private readonly attempts = new Map<
    string,
    { start: number; count: number }
  >();
  private windowStart = 0;
  private windowCount = 0;
  private activeLogins = 0;
  private readonly loginWaiters: (() => void)[] = [];
  origin = "";
  listenAddress = "";
  urls: readonly string[] = [];
  private closed = false;

  private constructor(
    options: WorkbenchAccessOptions,
    private readonly revoked: (id: string) => void,
  ) {
    this.host = options.host ?? "0.0.0.0";
    this.apiKey =
      options.password === undefined
        ? randomBytes(32).toString("base64url")
        : undefined;
  }
  static async create(
    options: WorkbenchAccessOptions,
    revoked: (id: string) => void,
  ) {
    validateWorkbenchAccess(options);
    const access = new WorkbenchAccess(options, revoked);
    access.passwordHash = await derive(
      options.password ?? access.apiKey!,
      access.salt,
    );
    return access;
  }
  listening(port: number): void {
    this.listenAddress = `${this.host}:${port}`;
    this.origin = new URL(
      `http://${this.host === "0.0.0.0" ? "127.0.0.1" : this.host}:${port}`,
    ).origin;
    const addresses =
      this.host === "0.0.0.0"
        ? Object.values(networkInterfaces()).flatMap((entries) =>
            (entries ?? [])
              .filter((entry) => entry.family === "IPv4" && !entry.internal)
              .map((entry) => entry.address),
          )
        : [this.host];
    this.urls = [
      ...new Set([
        ...addresses.map(
          (host) => `${new URL(`http://${host}:${port}`).origin}/`,
        ),
        `${this.origin}/`,
      ]),
    ];
  }
  hostAddress(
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
  address(request: IncomingMessage): { origin: string; host: string } | null {
    const address = this.hostAddress(request);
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
  /** WebSocket upgrade requires an explicit same-Origin header and the existing login. */
  authenticateWebSocket(request: IncomingMessage): string | null {
    if (
      request.headers.authorization !== undefined ||
      deviceMaterialInUrl(request.url ?? "")
    )
      return null;
    const address = this.address(request);
    if (this.closed || !address || request.headers.origin !== address.origin)
      return null;
    return this.sessionId(request);
  }
  private sessionId(request: IncomingMessage): string | null {
    const prefix = `${this.cookieName}=`;
    const value = (request.headers.cookie ?? "")
      .split(";")
      .map((s) => s.trim())
      .find((s) => s.startsWith(prefix))
      ?.slice(prefix.length);
    if (!value || !/^[a-f0-9]{64}$/u.test(value)) return null;
    const id = digest(value);
    return this.valid(id) ? id : null;
  }
  valid(id: string): boolean {
    const expiry = this.sessions.get(id);
    if (expiry !== undefined && expiry.expires > Date.now() && !this.closed)
      return true;
    if (expiry !== undefined) {
      this.sessions.delete(id);
      this.revoked(id);
    }
    return false;
  }
  sweep(): void {
    for (const id of this.sessions.keys()) this.valid(id);
  }
  private loginBucket(
    address: string,
  ): { start: number; count: number } | null {
    const now = Date.now();
    if (now - this.windowStart >= LOGIN_WINDOW_MS) {
      this.windowStart = now;
      this.windowCount = 0;
    }
    for (const [ip, bucket] of this.attempts)
      if (now - bucket.start >= LOGIN_WINDOW_MS) this.attempts.delete(ip);
    let bucket = this.attempts.get(address);
    if (!bucket) {
      if (this.attempts.size >= 256) return null;
      bucket = { start: now, count: 0 };
      this.attempts.set(address, bucket);
    }
    if (bucket.count >= 10 || this.windowCount >= 60) return null;
    return bucket;
  }
  private recordFailedAttempt(address: string): void {
    const bucket = this.loginBucket(address);
    if (!bucket) return;
    bucket.count++;
    this.windowCount++;
  }
  /** Shared constant-time verification (scrypt + timingSafeEqual) and lockout for Web login and HTTP MCP. */
  async verifySecret(
    secret: string,
    address: string,
  ): Promise<WorkbenchSecretCheck> {
    if (this.closed || !this.passwordHash) return "invalid";
    if (!this.loginBucket(address)) return "rate-limited";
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
    if (this.activeLogins >= 2) {
      if (this.loginWaiters.length >= 16) return "rate-limited";
      await new Promise<void>((resolve) => this.loginWaiters.push(resolve));
      if (this.closed || !this.passwordHash) return "invalid";
      if (!this.loginBucket(address)) return "rate-limited";
    }
    if (
      typeof secret !== "string" ||
      !secret.length ||
      Buffer.byteLength(secret) > 1024
    ) {
      this.recordFailedAttempt(address);
      return "invalid";
    }
    this.activeLogins++;
    let candidate: Buffer | undefined;
    try {
      candidate = await derive(secret, this.salt);
      const ok =
        !this.closed &&
        !!this.passwordHash &&
        timingSafeEqual(candidate, this.passwordHash);
      if (!ok) {
        this.recordFailedAttempt(address);
        return "invalid";
      }
      this.verifiedMac ??= this.mac(secret);
      return "ok";
    } finally {
      candidate?.fill(0);
      this.activeLogins--;
      this.loginWaiters.shift()?.();
    }
  }
  private mac(secret: string): Buffer {
    return createHmac("sha256", this.verifiedKey).update(secret).digest();
  }
  private cookie(token: string, maxAge: number): string {
    return `${this.cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
  }
  async authorize(
    request: IncomingMessage,
    response: ServerResponse,
    assets: ReadonlyMap<string, WorkbenchStaticAsset>,
  ): Promise<WorkbenchAccessGrant | null> {
    const address = this.address(request);
    if (this.closed || !address) {
      json(response, 403, { code: "origin-not-allowed" });
      return null;
    }
    const url = new URL(request.url ?? "/", address.origin);
    if (url.origin !== address.origin) {
      json(response, 403, { code: "origin-not-allowed" });
      return null;
    }
    const id = this.sessionId(request);
    if (
      url.pathname === "/auth/status" &&
      request.method === "GET" &&
      !url.search
    ) {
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
    if (url.pathname === "/auth" && request.method === "GET") {
      const asset = assets.get("/auth");
      if (asset) {
        response.writeHead(200, { "Content-Type": asset.contentType });
        response.end(asset.body);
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
        }
        response.setHeader("Set-Cookie", this.cookie("", 0));
        json(response, 200, { authenticated: false });
        return null;
      }
      const peer = request.socket.remoteAddress ?? "unknown";
      if (!this.loginBucket(peer) || this.activeLogins >= 2) {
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
          this.recordFailedAttempt(peer);
          json(response, 413, { code: "login-input-invalid" });
          return null;
        }
        chunks.push(bytes);
      }
      let value: Record<string, unknown>;
      try {
        value = parseStrictJsonObject(Buffer.concat(chunks));
      } catch {
        this.recordFailedAttempt(peer);
        json(response, 400, { code: "login-input-invalid" });
        return null;
      }
      if (
        Object.keys(value).length !== 1 ||
        typeof value.password !== "string" ||
        Buffer.byteLength(value.password) > 1024
      ) {
        this.recordFailedAttempt(peer);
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
      this.sessions.set(digest(token), {
        expires: Date.now() + WEB_SESSION_TTL_MS,
        actor: `web-session:${new Date().toISOString()}:${randomUUID()}`,
      });
      response.setHeader(
        "Set-Cookie",
        this.cookie(token, WEB_SESSION_TTL_MS / 1000),
      );
      json(response, 200, { authenticated: true });
      return null;
    }
    if (id === null) {
      if (request.method === "GET" && url.pathname === "/")
        redirect(
          response,
          `/auth?next=${encodeURIComponent(`${url.pathname}${url.search}`)}`,
        );
      else json(response, 401, { code: "login-required" });
      return null;
    }
    return {
      origin: address.origin,
      sessionId: id,
      actor: this.sessions.get(id)!.actor,
    };
  }
  close(): void {
    this.closed = true;
    while (this.loginWaiters.length) this.loginWaiters.shift()!();
    for (const id of this.sessions.keys()) this.revoked(id);
    this.sessions.clear();
    this.attempts.clear();
    this.passwordHash?.fill(0);
    this.verifiedMac?.fill(0);
    this.verifiedMac = undefined;
    this.verifiedKey.fill(0);
  }
}
