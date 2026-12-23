import { useEffect, useRef } from "react";
import { randomId } from "../../browser-platform.js";
import {
  parseSharedShow,
  parseSharedViewSettings,
  parseSharedViewUpsertRequest,
  SHARED_VIEW_LIMITS,
  type SharedShow,
  type SharedShowLiteratureLocation,
  type SharedShowResolveAction,
  type SharedViewLibrary,
  type SharedViewPage,
  type SharedViewReading,
  type SharedViewSettings,
  type SharedViewSettingsSection,
  type SharedViewUpsertRequest,
} from "@sciretriever/contracts";
import type { ApiClient } from "./api.js";
import { sections } from "./url.js";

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

interface Parts {
  library: SharedViewLibrary;
  reading: SharedViewReading;
  /** The settings page: its section's id, no value being filled in. */
  settings: SharedViewSettingsSection;
}
export type SharedPartName = keyof Parts;
/** At most this many chosen papers and visible marks (4.6). */
export const SHARED_SELECTION_LIMIT = SHARED_VIEW_LIMITS.selection_literatures;
export const SHARED_VISIBLE_MARKS_LIMIT = SHARED_VIEW_LIMITS.visible_marks;
export const SHARED_QUOTE_LIMIT = SHARED_VIEW_LIMITS.quote;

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
/** The tab's own number, kept through a reload (sessionStorage); plain HTTP has no randomUUID. */
function viewId(): string {
  try {
    const kept = sessionStorage.getItem(VIEW_ID_KEY);
    if (kept) return kept;
    const made = randomId();
    sessionStorage.setItem(VIEW_ID_KEY, made);
    return made;
  } catch {
    return (fallbackId ??= randomId());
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
/** The view as sent, without the time of the last interaction. */
export function collectSharedView(href: string = location.href) {
  const parameters = new URL(href).searchParams;
  const view = parameters.get("view");
  // The page the address opens; a paper open is the reader (4.6 `page`).
  const section = sections.find((p) => p === view) ?? "lib";
  // The writing page shows no object of the library: it has no name here.
  const page: SharedViewPage | null = parameters.get("literature")
    ? "reader"
    : section === "write"
      ? null
      : section;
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
    interactedAt = new Date().toISOString(),
    sentInteraction = 0,
    stopped = false;
  const send = async (force: boolean) => {
    timer = null;
    if (!enabled || stopped) return;
    const content = JSON.stringify(collectSharedView());
    if (
      content === lastSent &&
      !force &&
      Date.parse(interactedAt) <= sentInteraction
    )
      return;
    lastSent = content;
    sentInteraction = Date.parse(interactedAt);
    let request: SharedViewUpsertRequest;
    try {
      // The contract's own check: what it would refuse is not sent.
      request = parseSharedViewUpsertRequest({
        view_id: id,
        view: {
          ...(JSON.parse(content) as object),
          interacted_at: interactedAt,
        },
      });
    } catch {
      return;
    }
    try {
      const answer = await api.request("/api/shared-view", request);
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
export async function readSharedViewSettings(
  api: ApiClient,
  signal?: AbortSignal,
): Promise<SharedViewSettings> {
  return parseSharedViewSettings(
    await api.read("/api/shared-view/settings", signal),
  );
}
export async function writeSharedViewSettings(
  api: ApiClient,
  enabled: boolean,
): Promise<SharedViewSettings> {
  const value = parseSharedViewSettings(
    await api.request("/api/shared-view/settings", { enabled }),
  );
  if (value.enabled) resumeSharedView();
  return value;
}

/** What Agents sent to be shown, newest first; one it cannot read is left out. */
export async function readSharedShows(
  api: ApiClient,
  signal?: AbortSignal,
): Promise<SharedShow[]> {
  const value = await api.read("/api/shared-view/shows", signal);
  return (Array.isArray(value.shows) ? value.shows : []).flatMap((show) => {
    try {
      return [parseSharedShow(show)];
    } catch {
      return [];
    }
  });
}
export async function resolveSharedShow(
  api: ApiClient,
  showId: string,
  action: SharedShowResolveAction,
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
const reveals = new Map<string, SharedShowLiteratureLocation>();
const revealListeners = new Set<() => void>();
export function requestReveal(
  literatureId: string,
  location: SharedShowLiteratureLocation,
) {
  reveals.set(literatureId, location);
  for (const listener of revealListeners) listener();
}
export function pendingReveal(
  literatureId: string,
): SharedShowLiteratureLocation | null {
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
