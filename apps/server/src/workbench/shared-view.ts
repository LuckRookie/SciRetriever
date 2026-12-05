import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import {
  ContractValidationError,
  SHARED_VIEW_LIMITS,
  SharedViewAddressError,
  parseSharedShowRequest,
  parseSharedShowResolveRequest,
  parseSharedViewCloseRequest,
  parseSharedViewQueryRequest,
  parseSharedViewSettings,
  parseSharedViewSettingsUpdateRequest,
  parseSharedViewUpsertRequest,
  parseStrictJsonObject,
  type SharedShow,
  type SharedShowTarget,
  type SharedView,
  type SharedViewPayload,
  type SharedViewQueryResult,
  type SharedViewSettings,
  type SharedViewShowResult,
} from "@sciretriever/contracts";
import type { Application } from "../bootstrap/application.js";
import { LiteratureNotFoundError } from "../literature/query.js";
import { MarkError } from "../literature/marks.js";
import { createLogger } from "../logging/index.js";
import { assertRequestContentType } from "./machine-http.js";

export const SHARED_VIEW_READ_WRITE_INTERVAL_MS = 60_000;
const SETTINGS_STORE_FILE = "web-shared-view.json";
const SETTINGS_STORE_VERSION = 1;
const SETTINGS_STORE_MAX_BYTES = 64 * 1024;
const log = createLogger("workbench.shared-view");

export function webSharedViewPath(home: string): string {
  return join(resolve(home), ".sciretriever", SETTINGS_STORE_FILE);
}

export class SharedViewError extends Error {
  constructor(
    readonly code: string,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "SharedViewError";
  }
}

export type SharedShowValidator = (
  target: SharedShowTarget,
  signal?: AbortSignal,
) => Promise<void>;

/** Verify that a `SharedShow` target exists in the current library without mutating catalog state. */
export function createSharedShowValidator(
  app: Application,
): SharedShowValidator {
  return async (target, signal) => {
    if (target.kind === "address") return;
    if (target.kind === "literature") {
      try {
        await app.library.detail(target.literature_id);
      } catch (error) {
        if (error instanceof LiteratureNotFoundError)
          throw new SharedViewError("literature-not-found", { cause: error });
        throw error;
      }
      if (!target.location) return;
      if ("mark_id" in target.location) {
        const markId = target.location.mark_id;
        const listed = await app.marks.query(
          {
            operation: "list",
            request: { literature_id: target.literature_id },
          },
          signal,
        );
        if (!("items" in listed)) throw new SharedViewError("mark-not-found");
        if (
          !listed.items.some(
            (m) => m.mark_id === markId && m.deleted_at === null,
          )
        )
          throw new SharedViewError("mark-not-found");
        return;
      }
      try {
        await app.marks.checkAnchor(
          target.literature_id,
          target.location,
          signal,
        );
      } catch (error) {
        if (error instanceof MarkError)
          throw new SharedViewError(error.code, { cause: error });
        throw error;
      }
      return;
    }
    if ("folder_id" in target) {
      const listed = (await app.folders.query(
        { operation: "list", request: {} },
        signal,
      )) as { readonly items: readonly { readonly folder_id: string }[] };
      if (!listed.items.some((f) => f.folder_id === target.folder_id))
        throw new SharedViewError("folder-not-found");
      return;
    }
    if ("batch_id" in target) {
      try {
        await app.importSessions.requireOwner(target.batch_id);
      } catch (error) {
        const code =
          error && typeof error === "object" && "code" in error
            ? (error as { code?: unknown }).code
            : undefined;
        if (code === "intake-batch-missing")
          throw new SharedViewError("batch-not-found", { cause: error });
        throw error;
      }
      return;
    }
    if ("filter_id" in target) {
      const listed = (await app.filters.query(
        { operation: "list", request: {} },
        signal,
      )) as { readonly items: readonly { readonly filter_id: string }[] };
      if (!listed.items.some((f) => f.filter_id === target.filter_id))
        throw new SharedViewError("filter-not-found");
    }
  };
}

interface StoredViewEntry {
  readonly view_id: string;
  readonly browser: string | null;
  readonly payload: SharedViewPayload;
  readonly contentFingerprint: string;
  readonly updatedAt: number;
  readonly interactedAt: number;
  readonly seenAt: number;
}

interface StoredShowEntry {
  readonly show_id: string;
  readonly target: SharedShowTarget;
  readonly note: string;
  status: SharedShow["status"];
  readonly createdAt: number;
  readonly createdBy: string;
  resolvedAt: number | null;
  readonly expiresAt: number;
}

interface PersistedSettingsFile {
  readonly version: number;
  readonly enabled: boolean;
  readonly last_read_at: string | null;
  readonly last_read_by: string | null;
}

export interface SharedViewServiceOptions {
  readonly home?: string;
  readonly validator?: SharedShowValidator;
  readonly now?: () => number;
}

function parsePersistedSettings(raw: Buffer): SharedViewSettings | null {
  let root: Record<string, unknown>;
  try {
    root = parseStrictJsonObject(raw);
  } catch {
    return null;
  }
  if (root.version !== SETTINGS_STORE_VERSION) return null;
  const keys = Object.keys(root);
  if (
    keys.length !== 4 ||
    !keys.every((k) =>
      ["version", "enabled", "last_read_at", "last_read_by"].includes(k),
    )
  )
    return null;
  try {
    return parseSharedViewSettings({
      enabled: root.enabled,
      last_read_at: root.last_read_at,
      last_read_by: root.last_read_by,
    });
  } catch {
    return null;
  }
}

function contentKey(
  payload: SharedViewPayload,
  browser: string | null,
): string {
  return JSON.stringify({
    browser,
    page: payload.page,
    address: payload.address,
    library: payload.library,
    reading: payload.reading,
    settings: payload.settings,
  });
}

function toPublicShow(entry: StoredShowEntry): SharedShow {
  return {
    show_id: entry.show_id,
    target: entry.target,
    note: entry.note,
    status: entry.status,
    created_at: new Date(entry.createdAt).toISOString(),
    created_by: entry.createdBy,
    resolved_at:
      entry.resolvedAt === null
        ? null
        : new Date(entry.resolvedAt).toISOString(),
    expires_at: new Date(entry.expiresAt).toISOString(),
  };
}

/**
 * In-memory shared view and "show to person" coordinator with a persisted
 * enabled/last-read settings file (`<home>/.sciretriever/web-shared-view.json`).
 */
export class SharedViewService {
  private readonly storePath: string | undefined;
  private readonly validator: SharedShowValidator | undefined;
  private readonly now: () => number;
  private enabled = true;
  private lastReadAt: string | null = null;
  private lastReadBy: string | null = null;
  private lastReadPersistedAt: number | null = null;
  private readonly views = new Map<string, StoredViewEntry>();
  private readonly shows: StoredShowEntry[] = [];
  private writeQueue: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(options: SharedViewServiceOptions) {
    this.storePath =
      options.home === undefined ? undefined : webSharedViewPath(options.home);
    this.validator = options.validator;
    this.now = options.now ?? Date.now;
  }

  static async create(
    options: SharedViewServiceOptions = {},
  ): Promise<SharedViewService> {
    const service = new SharedViewService(options);
    await service.loadSettings();
    return service;
  }

  private async loadSettings(): Promise<void> {
    if (!this.storePath) return;
    let raw: Buffer;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(
        this.storePath,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      const st = await handle.stat();
      if (!st.isFile() || st.size > SETTINGS_STORE_MAX_BYTES) {
        log.warn(
          "Ignoring invalid web-shared-view.json (not a bounded regular file); defaulting to enabled",
        );
        return;
      }
      raw = await handle.readFile();
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      log.warn("Failed to read web-shared-view.json; defaulting to enabled");
      return;
    } finally {
      await handle?.close();
    }
    const parsed = parsePersistedSettings(raw);
    if (!parsed) {
      log.warn("Corrupt web-shared-view.json ignored; defaulting to enabled");
      return;
    }
    this.enabled = parsed.enabled;
    this.lastReadAt = parsed.last_read_at;
    this.lastReadBy = parsed.last_read_by;
    this.lastReadPersistedAt =
      parsed.last_read_at === null ? null : Date.parse(parsed.last_read_at);
  }

  private persist(): Promise<void> {
    if (!this.storePath || this.closed) return Promise.resolve();
    const run = async () => {
      if (!this.storePath || this.closed) return;
      const payload: PersistedSettingsFile = {
        version: SETTINGS_STORE_VERSION,
        enabled: this.enabled,
        last_read_at: this.lastReadAt,
        last_read_by: this.lastReadBy,
      };
      const dirPath = dirname(this.storePath);
      let temporary: string | undefined;
      try {
        await mkdir(dirPath, { recursive: true, mode: 0o700 });
        temporary = join(dirPath, `.web-shared-view-${randomUUID()}.tmp`);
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
          // Best-effort directory fsync.
        }
      } catch {
        log.warn("Failed to persist web-shared-view.json");
      } finally {
        if (temporary) await unlink(temporary).catch(() => {});
      }
    };
    const next = this.writeQueue.then(run, run);
    this.writeQueue = next.catch(() => {});
    return next;
  }

  private sweepViews(now: number): void {
    for (const [id, entry] of this.views) {
      if (now - entry.seenAt >= SHARED_VIEW_LIMITS.view_ttl_ms)
        this.views.delete(id);
    }
  }

  private expireShows(now: number): void {
    for (const entry of this.shows) {
      if (entry.status === "waiting" && now >= entry.expiresAt)
        entry.status = "expired";
    }
  }

  private evictOldestView(): void {
    let victim: StoredViewEntry | undefined;
    for (const entry of this.views.values()) {
      if (
        !victim ||
        entry.interactedAt < victim.interactedAt ||
        (entry.interactedAt === victim.interactedAt &&
          (entry.updatedAt < victim.updatedAt ||
            (entry.updatedAt === victim.updatedAt &&
              entry.view_id.localeCompare(victim.view_id) < 0)))
      )
        victim = entry;
    }
    if (victim) this.views.delete(victim.view_id);
  }

  upsertView(
    rawRequest: unknown,
    browser: string | null,
  ): { readonly enabled: boolean } {
    const req = parseSharedViewUpsertRequest(rawRequest);
    if (!this.enabled) return { enabled: false };
    const now = this.now();
    this.sweepViews(now);
    const existing = this.views.get(req.view_id);
    if (!existing && this.views.size >= SHARED_VIEW_LIMITS.views)
      this.evictOldestView();
    const fingerprint = contentKey(req.view, browser);
    const interactedAt =
      req.view.interacted_at === null
        ? now
        : Date.parse(req.view.interacted_at);
    const updatedAt =
      existing && existing.contentFingerprint === fingerprint
        ? existing.updatedAt
        : now;
    this.views.set(req.view_id, {
      view_id: req.view_id,
      browser,
      payload: req.view,
      contentFingerprint: fingerprint,
      updatedAt,
      interactedAt,
      seenAt: now,
    });
    return { enabled: true };
  }

  closeView(rawRequest: unknown): { readonly closed: true } {
    const req = parseSharedViewCloseRequest(rawRequest);
    this.views.delete(req.view_id);
    return { closed: true };
  }

  getSettings(): SharedViewSettings {
    return {
      enabled: this.enabled,
      last_read_at: this.lastReadAt,
      last_read_by: this.lastReadBy,
    };
  }

  async updateSettings(rawRequest: unknown): Promise<SharedViewSettings> {
    const req = parseSharedViewSettingsUpdateRequest(rawRequest);
    this.enabled = req.enabled;
    if (!this.enabled) this.views.clear();
    await this.persist();
    return this.getSettings();
  }

  listShows(): { readonly shows: readonly SharedShow[] } {
    this.expireShows(this.now());
    return { shows: this.shows.map(toPublicShow) };
  }

  resolveShow(rawRequest: unknown): { readonly show: SharedShow } {
    const req = parseSharedShowResolveRequest(rawRequest);
    const now = this.now();
    this.expireShows(now);
    const entry = this.shows.find((s) => s.show_id === req.show_id);
    if (!entry) throw new SharedViewError("shared-view-show-not-found");
    if (entry.status === "waiting") {
      entry.status = req.action;
      entry.resolvedAt = now;
    }
    return { show: toPublicShow(entry) };
  }

  async queryViews(
    rawRequest: unknown,
    actor: string,
  ): Promise<SharedViewQueryResult> {
    parseSharedViewQueryRequest(rawRequest);
    const now = this.now();
    this.lastReadAt = new Date(now).toISOString();
    this.lastReadBy = actor;
    if (
      this.lastReadPersistedAt === null ||
      now - this.lastReadPersistedAt >= SHARED_VIEW_READ_WRITE_INTERVAL_MS
    ) {
      this.lastReadPersistedAt = now;
      await this.persist();
    }
    this.sweepViews(now);
    this.expireShows(now);
    const sortedViews: SharedView[] = this.enabled
      ? [...this.views.values()]
          .sort((a, b) => {
            if (b.interactedAt !== a.interactedAt)
              return b.interactedAt - a.interactedAt;
            if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
            return a.view_id.localeCompare(b.view_id);
          })
          .map((entry, index) => ({
            view_id: entry.view_id,
            browser: entry.browser,
            current: index === 0,
            updated_at: new Date(entry.updatedAt).toISOString(),
            interacted_at: new Date(entry.interactedAt).toISOString(),
            page: entry.payload.page,
            address: entry.payload.address,
            library: entry.payload.library,
            reading: entry.payload.reading,
            settings: entry.payload.settings,
          }))
      : [];
    return {
      enabled: this.enabled,
      views: sortedViews,
      shows: this.shows.map(toPublicShow),
    };
  }

  async createShow(
    rawRequest: unknown,
    actor: string,
    signal?: AbortSignal,
  ): Promise<SharedViewShowResult> {
    const req = parseSharedShowRequest(rawRequest);
    if (this.validator) await this.validator(req.target, signal);
    const now = this.now();
    this.sweepViews(now);
    this.expireShows(now);
    const showId = randomUUID();
    this.shows.unshift({
      show_id: showId,
      target: req.target,
      note: req.note,
      status: "waiting",
      createdAt: now,
      createdBy: actor,
      resolvedAt: null,
      expiresAt: now + SHARED_VIEW_LIMITS.show_ttl_ms,
    });
    if (this.shows.length > SHARED_VIEW_LIMITS.shows)
      this.shows.length = SHARED_VIEW_LIMITS.shows;
    return {
      show_id: showId,
      open_pages: this.enabled ? this.views.size : 0,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.writeQueue.catch(() => {});
  }
}

class PayloadTooLargeError extends Error {
  readonly code = "request-too-large" as const;
}

function sendJson(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(value));
}

async function readSharedViewBody(request: IncomingMessage): Promise<unknown> {
  assertRequestContentType(request);
  if (request.headers["content-encoding"] !== undefined)
    throw new ContractValidationError(["shared-view"]);
  const declared = Number(request.headers["content-length"] ?? 0);
  if (
    Number.isFinite(declared) &&
    declared > SHARED_VIEW_LIMITS.request_bytes
  ) {
    request.resume();
    throw new PayloadTooLargeError();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > SHARED_VIEW_LIMITS.request_bytes) {
      request.resume();
      throw new PayloadTooLargeError();
    }
    chunks.push(bytes);
  }
  return parseStrictJsonObject(Buffer.concat(chunks));
}

function respondError(response: ServerResponse, error: unknown): void {
  if (error instanceof PayloadTooLargeError) {
    sendJson(response, 413, { code: error.code });
    return;
  }
  if (error instanceof SharedViewAddressError) {
    sendJson(response, 400, { code: error.code });
    return;
  }
  if (error instanceof SharedViewError) {
    const status = error.code.endsWith("-not-found") ? 404 : 400;
    sendJson(response, status, { code: error.code });
    return;
  }
  if (error instanceof ContractValidationError) {
    sendJson(response, 400, { code: "invalid-command" });
    return;
  }
  throw error;
}

export function handleSharedViewGet(
  pathname: string,
  response: ServerResponse,
  sharedView: SharedViewService,
): boolean {
  if (pathname === "/api/shared-view/settings") {
    sendJson(response, 200, sharedView.getSettings());
    return true;
  }
  if (pathname === "/api/shared-view/shows") {
    sendJson(response, 200, sharedView.listShows());
    return true;
  }
  return false;
}

export async function handleSharedViewPost(
  pathname: string,
  request: IncomingMessage,
  response: ServerResponse,
  sharedView: SharedViewService,
  browser: string | null,
): Promise<boolean> {
  if (
    ![
      "/api/shared-view",
      "/api/shared-view/close",
      "/api/shared-view/settings",
      "/api/shared-view/shows/resolve",
    ].includes(pathname)
  )
    return false;
  try {
    const raw = await readSharedViewBody(request);
    if (pathname === "/api/shared-view") {
      sendJson(response, 200, sharedView.upsertView(raw, browser));
      return true;
    }
    if (pathname === "/api/shared-view/close") {
      sendJson(response, 200, sharedView.closeView(raw));
      return true;
    }
    if (pathname === "/api/shared-view/settings") {
      sendJson(response, 200, await sharedView.updateSettings(raw));
      return true;
    }
    sendJson(response, 200, sharedView.resolveShow(raw));
    return true;
  } catch (error) {
    respondError(response, error);
    return true;
  }
}
