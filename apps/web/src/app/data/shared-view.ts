import { useEffect, useRef } from "react";
import type { ApiClient } from "./api.js";

/**
 * 共同视野 (page specs “整体信息架构 → 共同视野”, product interface 4.6):
 * this tab hands the service what it shows now, as objects of the library,
 * never pixels; the service keeps only the latest one per tab.
 *
 * Pages only say their own part (`useSharedViewPart`); this module adds the
 * page and its address, and sends: 500 ms after a change, a heartbeat every
 * 60 s without one, `close` on `pagehide`. When the service answers
 * `{enabled:false}` (the setting is off) it stops until `resumeSharedView`.
 */

/** The library-like pages: what is listed, the paper beside it, the chosen. */
export interface SharedLibrary {
  readonly query: unknown;
  readonly folder_id: string | null;
  readonly batch_id: string | null;
  readonly sort: string | null;
  readonly focused_literature_id: string | null;
  readonly selection: {
    readonly count: number;
    readonly literature_ids: readonly string[];
  };
}
/** A selection or a location, shaped as a mark's anchor (user organization 5.2). */
export interface SharedPdfAnchor {
  readonly sha256: string;
  readonly page: number;
  readonly rects: readonly (readonly [number, number, number, number])[];
}
export interface SharedDocumentAnchor {
  readonly document_version_id: string;
  readonly start_utf8: number;
  readonly end_utf8: number;
}
/** A reading position (reading-experience 4.1) as the service is told it. */
export type SharedReadingAnchor =
  | {
      readonly material: "document";
      readonly document_version_id: string | null;
      readonly start_utf8: number;
      readonly ratio: number;
    }
  | {
      readonly material: "pdf";
      readonly pdf_sha256: string | null;
      readonly page: number;
      readonly ratio: number;
    };
export interface SharedReading {
  readonly literature_id: string;
  readonly material: "pdf" | "document" | null;
  readonly pdf_sha256: string | null;
  readonly document_version_id: string | null;
  readonly view: string;
  readonly layer: string | null;
  readonly language: string | null;
  readonly anchor: SharedReadingAnchor | null;
  readonly visible: {
    readonly from: SharedReadingAnchor;
    readonly to: SharedReadingAnchor;
  } | null;
  readonly selection: {
    readonly quote: string;
    readonly quote_prefix: string;
    readonly quote_suffix: string;
    readonly pdf: SharedPdfAnchor | null;
    readonly document: SharedDocumentAnchor | null;
  } | null;
  readonly focused_mark_id: string | null;
  readonly visible_mark_ids: readonly string[];
}
interface Parts {
  library: SharedLibrary;
  reading: SharedReading;
  /** The settings page: its section's name, no value being filled in. */
  settings: string;
}
export type SharedPartName = keyof Parts;
/** At most this many chosen papers and visible marks (4.6). */
export const SHARED_SELECTION_LIMIT = 1000;
export const SHARED_VISIBLE_MARKS_LIMIT = 200;
export const SHARED_QUOTE_LIMIT = 4000;

const parts = new Map<SharedPartName, () => unknown>();
const listeners = new Set<() => void>();
/** Something on the page changed: the view is read again 500 ms later. */
export function sharedViewChanged(): void {
  for (const listener of listeners) listener();
}
/** A page's own part, read when the view is sent; null leaves it out. */
export function setSharedPart<K extends SharedPartName>(
  name: K,
  collect: (() => Parts[K] | null) | null,
): void {
  if (collect) parts.set(name, collect);
  else parts.delete(name);
  sharedViewChanged();
}
/**
 * A page says its part while it is mounted: `collect` is read when the view
 * is sent; a change of `key` (or `sharedViewChanged`) has it read again.
 */
export function useSharedViewPart<K extends SharedPartName>(
  name: K,
  collect: () => Parts[K] | null,
  key: string,
): void {
  const latest = useRef(collect);
  latest.current = collect;
  useEffect(() => {
    setSharedPart(name, () => latest.current());
    return () => setSharedPart(name, null);
  }, [name]);
  useEffect(() => {
    sharedViewChanged();
  }, [key]);
}

const VIEW_ID_KEY = "sciretriever:shared-view:id";
/** The tab's own number, kept through a reload (sessionStorage). */
function viewId(): string {
  try {
    const kept = sessionStorage.getItem(VIEW_ID_KEY);
    if (kept) return kept;
    const made = crypto.randomUUID();
    sessionStorage.setItem(VIEW_ID_KEY, made);
    return made;
  } catch {
    return (fallbackId ??= crypto.randomUUID());
  }
}
let fallbackId: string | undefined;
/**
 * Parameters of the connection, not of the place: left out of the address.
 * `session` stays: here it is the batch page's batch (page specs, 2026-12-05).
 */
const CONNECTION_PARAMETERS = ["client_id"];
/** The page's own relative address, without connection parameters. */
export function sharedAddress(href: string = location.href): string {
  const url = new URL(href);
  for (const key of CONNECTION_PARAMETERS) url.searchParams.delete(key);
  const search = url.searchParams.toString();
  return `/${search ? `?${search}` : ""}`;
}
/** The view as sent, without its two times. */
export function collectSharedView(href: string = location.href) {
  const page = new URL(href).searchParams.get("view") ?? "lib";
  const read = <K extends SharedPartName>(name: K) => {
    try {
      return (parts.get(name)?.() ?? null) as Parts[K] | null;
    } catch {
      return null;
    }
  };
  return {
    page,
    address: sharedAddress(href),
    library: read("library"),
    reading: read("reading"),
    settings: read("settings"),
  };
}

const DEBOUNCE_MS = 500;
const HEARTBEAT_MS = 60_000;
/** An interaction counts as news at most this often: who is current. */
const INTERACTION_MS = 10_000;
let resume: (() => void) | null = null;
/** The setting was turned on here: sending starts again. */
export function resumeSharedView(): void {
  resume?.();
}
/**
 * Sends this tab's view until stopped. Failures are quiet: the next change
 * or heartbeat tries again; a service without the routes stops it.
 */
export function startSharedView(api: ApiClient): () => void {
  const id = viewId();
  let enabled = true,
    timer: ReturnType<typeof setTimeout> | null = null,
    beat: ReturnType<typeof setInterval> | null = null,
    lastSent = "",
    updatedAt = new Date().toISOString(),
    interactedAt = updatedAt,
    sentInteraction = 0,
    stopped = false;
  const send = async (force: boolean) => {
    timer = null;
    if (!enabled || stopped) return;
    const content = JSON.stringify(collectSharedView());
    if (content !== lastSent) updatedAt = new Date().toISOString();
    else if (!force && Date.parse(interactedAt) <= sentInteraction) return;
    lastSent = content;
    sentInteraction = Date.parse(interactedAt);
    try {
      const answer = await api.request("/api/shared-view", {
        view_id: id,
        view: {
          ...(JSON.parse(content) as object),
          updated_at: updatedAt,
          interacted_at: interactedAt,
        },
      });
      if (answer.enabled === false) pause();
    } catch (error) {
      // An older service has no shared view: nothing to send to.
      const code = (error as { code?: unknown }).code;
      if (code === "endpoint-not-found" || code === "http-404") pause();
      else lastSent = "";
    }
  };
  const schedule = () => {
    if (!enabled || stopped || timer) return;
    timer = setTimeout(() => void send(false), DEBOUNCE_MS);
  };
  const interacted = () => {
    const now = Date.now();
    interactedAt = new Date(now).toISOString();
    if (now - sentInteraction >= INTERACTION_MS) schedule();
  };
  const close = () => {
    if (!enabled) return;
    void api
      .fetch("/api/shared-view/close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ view_id: id }),
        keepalive: true,
      })
      .catch(() => undefined);
  };
  const pause = () => {
    enabled = false;
    lastSent = "";
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const start = () => {
    enabled = true;
    lastSent = "";
    void send(true);
  };
  listeners.add(schedule);
  window.addEventListener("popstate", schedule);
  window.addEventListener("sciretriever:react-navigation", schedule);
  window.addEventListener("pointerdown", interacted, { capture: true });
  window.addEventListener("keydown", interacted, { capture: true });
  window.addEventListener("pagehide", close);
  beat = setInterval(() => void send(true), HEARTBEAT_MS);
  resume = start;
  void send(true);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (beat) clearInterval(beat);
    listeners.delete(schedule);
    window.removeEventListener("popstate", schedule);
    window.removeEventListener("sciretriever:react-navigation", schedule);
    window.removeEventListener("pointerdown", interacted, { capture: true });
    window.removeEventListener("keydown", interacted, { capture: true });
    window.removeEventListener("pagehide", close);
    if (resume === start) resume = null;
  };
}

/** 设置 → Agent 与扩展 → 共同视野. */
export interface SharedViewSettings {
  readonly enabled: boolean;
  readonly last_read_at: string | null;
  readonly last_read_by: string | null;
}
const text = (v: unknown) => (typeof v === "string" && v ? v : null);
function readSettings(value: Record<string, unknown>): SharedViewSettings {
  return {
    // A broken record reads as the default, on (4.6).
    enabled: value.enabled !== false,
    last_read_at: text(value.last_read_at),
    last_read_by: text(value.last_read_by),
  };
}
export async function readSharedViewSettings(
  api: ApiClient,
  signal?: AbortSignal,
): Promise<SharedViewSettings> {
  return readSettings(await api.read("/api/shared-view/settings", signal));
}
export async function writeSharedViewSettings(
  api: ApiClient,
  enabled: boolean,
): Promise<SharedViewSettings> {
  const value = readSettings(
    await api.request("/api/shared-view/settings", { enabled }),
  );
  if (value.enabled) resumeSharedView();
  return value;
}

/** Where an Agent's “给你看” points (4.6 `SharedShow.target`). */
export type SharedLocation =
  | { readonly mark_id: string }
  | { readonly pdf: SharedPdfAnchor }
  | { readonly document: SharedDocumentAnchor };
export type SharedShowTarget =
  | {
      readonly kind: "literature";
      readonly literature_id: string;
      readonly location: SharedLocation | null;
    }
  | {
      readonly kind: "scope";
      readonly folder_id: string | null;
      readonly batch_id: string | null;
      readonly filter_id: string | null;
      readonly query: unknown;
    }
  | { readonly kind: "address"; readonly address: string };
export interface SharedShow {
  readonly show_id: string;
  readonly target: SharedShowTarget;
  readonly note: string;
  readonly state: "waiting" | "opened" | "dismissed" | "expired";
  readonly created_at: string;
}
const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
const count = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
function readRects(v: unknown): SharedPdfAnchor["rects"] | null {
  if (!Array.isArray(v) || !v.length) return null;
  const rects = v.flatMap((r) =>
    Array.isArray(r) &&
    r.length === 4 &&
    r.every((n) => typeof n === "number" && Number.isFinite(n))
      ? [r as unknown as readonly [number, number, number, number]]
      : [],
  );
  return rects.length === v.length ? rects : null;
}
function readLocation(v: unknown): SharedLocation | null {
  const r = record(v);
  if (!r) return null;
  if (text(r.mark_id)) return { mark_id: r.mark_id as string };
  const pdf = record(r.pdf),
    doc = record(r.document);
  if (pdf && text(pdf.sha256) && count(pdf.page) && readRects(pdf.rects))
    return {
      pdf: {
        sha256: pdf.sha256 as string,
        page: pdf.page as number,
        rects: readRects(pdf.rects)!,
      },
    };
  if (
    doc &&
    text(doc.document_version_id) &&
    count(doc.start_utf8) !== null &&
    count(doc.end_utf8) !== null
  )
    return {
      document: {
        document_version_id: doc.document_version_id as string,
        start_utf8: doc.start_utf8 as number,
        end_utf8: doc.end_utf8 as number,
      },
    };
  return null;
}
function readTarget(v: unknown): SharedShowTarget | null {
  const r = record(v);
  if (!r) return null;
  if (r.kind === "literature" && text(r.literature_id))
    return {
      kind: "literature",
      literature_id: r.literature_id as string,
      location: readLocation(r.location),
    };
  if (r.kind === "scope") {
    const scope = {
      kind: "scope" as const,
      folder_id: text(r.folder_id),
      batch_id: text(r.batch_id),
      filter_id: text(r.filter_id),
      query: record(r.query),
    };
    return scope.folder_id || scope.batch_id || scope.filter_id || scope.query
      ? scope
      : null;
  }
  // Only this workbench's own relative addresses (4.6).
  if (
    r.kind === "address" &&
    typeof r.address === "string" &&
    /^\/(?:\?|$)/u.test(r.address)
  )
    return { kind: "address", address: r.address };
  return null;
}
const SHOW_STATES = ["waiting", "opened", "dismissed", "expired"] as const;
function readShow(v: unknown): SharedShow | null {
  const r = record(v);
  const target = readTarget(r?.target);
  if (!r || !text(r.show_id) || !target) return null;
  const state = SHOW_STATES.find((s) => s === r.state) ?? "waiting";
  return {
    show_id: r.show_id as string,
    target,
    // Shown as written, one line of plain text (4.6: at most 200 characters).
    note: typeof r.note === "string" ? r.note.slice(0, 200) : "",
    state,
    created_at: typeof r.created_at === "string" ? r.created_at : "",
  };
}
/** What Agents sent to be shown, newest first as the service keeps them. */
export async function readSharedShows(
  api: ApiClient,
  signal?: AbortSignal,
): Promise<SharedShow[]> {
  const value = await api.read("/api/shared-view/shows", signal);
  return (Array.isArray(value.shows) ? value.shows : []).flatMap((show) => {
    const read = readShow(show);
    return read ? [read] : [];
  });
}
export async function resolveSharedShow(
  api: ApiClient,
  showId: string,
  action: "opened" | "dismissed",
): Promise<void> {
  await api.request("/api/shared-view/shows/resolve", {
    show_id: showId,
    action,
  });
}

/**
 * A place in a paper to show once its reader is up (4.4's jump and flash):
 * set by 打开, taken by the reader of that paper.
 */
const reveals = new Map<string, SharedLocation>();
const revealListeners = new Set<() => void>();
export function requestReveal(literatureId: string, location: SharedLocation) {
  reveals.set(literatureId, location);
  for (const listener of revealListeners) listener();
}
export function pendingReveal(literatureId: string): SharedLocation | null {
  return reveals.get(literatureId) ?? null;
}
export function takeReveal(literatureId: string): void {
  reveals.delete(literatureId);
}
export function onReveal(listener: () => void): () => void {
  revealListeners.add(listener);
  return () => {
    revealListeners.delete(listener);
  };
}
