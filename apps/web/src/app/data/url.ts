import { useMemo, useSyncExternalStore } from "react";
import {
  parseLibrarySearchRequest,
  parseLiteratureId,
  type LibraryMatchLocation,
  type LibrarySort,
  type LibraryQuery,
} from "@sciretriever/contracts";
import { viewSort } from "./library.js";

export const sections = [
  "lib",
  "dups",
  "tags",
  "snapshots",
  "disc",
  "write",
  "syn",
  "ext",
  "task",
  "stats",
  "set",
  "lab",
  "gallery",
] as const;
export type Section = (typeof sections)[number];
/** Pages that were removed: their old addresses open the library (`lib`). */
const retiredSections: readonly string[] = ["ins"];
/**
 * 全文检索 was a page (`view=ask`). Its old addresses open what took its
 * place (page specs “搜索结果”): the results by their full text, or the
 * library without words; its list of operator results is in 加工.
 */
function moved(url: URL): URL {
  const next = new URL(url),
    p = next.searchParams;
  if (intoTasks(p)) return next;
  if (p.get("view") !== "ask") {
    namePlace(p);
    return next;
  }
  const results = p.get("results") === "all" && !p.has("literature");
  p.set("view", results ? "ext" : "lib");
  p.delete("results");
  if (results) p.set("tab", "results");
  else namePlace(p, "passage");
  return next;
}
/**
 * 解析待补, 浏览器 and Agent 会话 were pages of their own; all three are part
 * of the task page now (page specs “整体信息架构”): the first is its folded
 * “整理未完成”, the others open the task they name, else the list.
 */
function intoTasks(p: URLSearchParams): boolean {
  const view = p.get("view");
  if (view !== "archive" && view !== "web" && view !== "agent") return false;
  // A paper opened from that page: the reader, as from any other.
  if (p.has("literature") && view === "archive") {
    p.set("view", "lib");
    return false;
  }
  p.set("view", "task");
  if (view === "archive") p.set("open", "incomplete");
  const task = p.get("agentTask") ?? p.get("task"),
    paper = p.get("agentLiterature") ?? p.get("article") ?? p.get("literature");
  for (const key of [
    "agentTask",
    "agentLiterature",
    "agentSession",
    "agentStatus",
    "article",
    "literature",
    "session",
    "task",
  ])
    p.delete(key);
  if (task) p.set("task", task);
  if (task && paper) p.set("focusLiterature", paper);
  return true;
}
/**
 * Search words that name no place are looked for in the bibliographies, as
 * the contract has it (`match_in`), whoever wrote the address, the saved
 * filter or the shared view; the address says so, and 命中位置 with it.
 */
function namePlace(
  parameters: URLSearchParams,
  place: LibraryMatchLocation = "bibliography",
) {
  const view = parameters.get("view");
  if (view !== "lib" && sections.some((section) => section === view)) return;
  try {
    const query = JSON.parse(
      parameters.get("query") ?? "null",
    ) as Partial<LibraryQuery> | null;
    if (query?.text?.trim() && !query.deleted && !query.match_in)
      parameters.set("query", JSON.stringify({ ...query, match_in: place }));
  } catch {
    // What is wrong with the conditions is `parseUrl`'s to say.
  }
}
export type ReaderMode = "pdf" | "doc" | "know" | "edit" | "results";
/**
 * The reading layer of the full text (reading-experience 3.3.1): `layer` in
 * the address, beside `reader=doc`; absent is 全文.
 */
export type ReaderLayer = "map" | "overview" | "outline" | "full";
const readerLayers: readonly ReaderLayer[] = ["map", "overview", "outline"];
const eventName = "sciretriever:react-navigation";
export const sourceParameterKeys = [
  "focusLiterature",
  // The task page: of the task open beside the list the paper shown, the
  // step whose picture shows, and the picture large on its own page; the
  // list's filter and search; “整理未完成” opened (page specs “任务”).
  "paper",
  "papers",
  "step",
  "wide",
  "taskStatus",
  "taskKind",
  "taskBy",
  "taskText",
  "open",
  "rerun",
  "rerunHash",
  "source",
  "document",
  "task",
  "from",
  "asset",
  "assetHash",
  "representation",
  "start",
  "end",
  "result",
  "resultHash",
  "record",
  "returnReader",
  "collection",
  // The words 算子结果 is opened with (page specs “右栏”).
  "words",
  "page",
  "region",
  // The reader's side panel tab, and the attachment on the desk: a leaf
  // alone in the text's place, or `leaf=beside` it (ADR 0080; tab close
  // records and a reload bring it back, reading-experience 1.8.3).
  "side",
  "attachment",
  "leaf",
  // The manuscript open on the writing page (page specs “写作”).
  "manuscript",
  // 添加文献: 按主题查找 or 从引用关系扩展, and 全部批次记录.
  "way",
  "records",
] as const;
export interface UrlState {
  section: Section;
  literature: string | null;
  /** The manuscript the writing page shows; null on its list and elsewhere. */
  manuscript: string | null;
  reader: ReaderMode;
  /** The full text's reading layer; 全文 unless the address names another. */
  layer: ReaderLayer;
  /** The address names the view; otherwise the reader picks it (spec 6.4). */
  readerChosen: boolean;
  query: LibraryQuery;
  /** Without one in the address, the view's own (page specs “文献库”). */
  sort: LibrarySort;
  parameters: URLSearchParams;
  error: string | null;
  warning?: string | null;
}
export function parseUrl(search: string): UrlState {
  const parameters = moved(new URL(search, "http://localhost/")).searchParams;
  const view = parameters.get("view");
  const section = sections.find((item) => item === view) ?? "lib";
  const reader = parameters.get("reader");
  let error: string | null = null,
    warning: string | null = null;
  const fallback = parseLibrarySearchRequest({
    query: {},
    sort: "collected-desc",
    limit: 50,
    cursor: null,
  });
  let query = fallback.query,
    sort = fallback.sort,
    literature: string | null = null,
    manuscript: string | null = null;
  try {
    const raw: unknown = JSON.parse(parameters.get("query") ?? "{}");
    if (raw && typeof raw === "object" && !Array.isArray(raw))
      for (const key of ["document_type", "document_types"]) {
        if (Object.hasOwn(raw, key)) {
          delete (raw as Record<string, unknown>)[key];
          warning = "旧的文献类型筛选已忽略，请使用出版形式和文章性质。";
        }
      }
    const parsed = parseLibrarySearchRequest({
      query: raw,
      limit: 50,
      cursor: null,
    }).query;
    const request = parseLibrarySearchRequest({
      query: parsed,
      sort: parameters.get("sort") ?? viewSort(parsed),
      limit: 50,
      cursor: null,
    });
    query = request.query;
    sort = request.sort;
    if (parameters.has("literature"))
      literature = parseLiteratureId(parameters.get("literature"));
    if (section === "write" && !literature && parameters.has("manuscript"))
      manuscript = parseManuscriptId(parameters.get("manuscript"));
    if (
      view &&
      !sections.includes(view as Section) &&
      !retiredSections.includes(view)
    )
      throw new Error("未知页面");
    if (reader && !["pdf", "doc", "know", "edit", "results"].includes(reader))
      throw new Error("未知阅读视图");
  } catch {
    error = "链接中的筛选或材料标识无效。请返回文献库重新选择。";
  }
  return {
    section,
    warning,
    literature,
    manuscript,
    reader:
      reader === "doc" ||
      reader === "know" ||
      reader === "edit" ||
      reader === "results"
        ? reader
        : "pdf",
    layer:
      readerLayers.find((item) => item === parameters.get("layer")) ?? "full",
    readerChosen: !!reader,
    query,
    sort,
    parameters,
    error,
  };
}
const MANUSCRIPT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
function parseManuscriptId(value: string | null): string {
  if (!value || !MANUSCRIPT_ID.test(value)) throw new Error("未知稿件");
  return value;
}
type NavigationGuard = () => Promise<boolean>;
const guards = new Set<NavigationGuard>();
const listeners = new Set<() => void>();
const historyIndexKey = "sciretriever:react-history-index";
let committedUrl: string | null = null;
let committedIndex = 0;
let restoreUrl: string | null = null;
let navigationSequence = 0;
let checking: Promise<boolean> | null = null;
function historyIndex(state: unknown): number | null {
  if (!state || typeof state !== "object" || !(historyIndexKey in state))
    return null;
  const index = state[historyIndexKey];
  return typeof index === "number" && Number.isSafeInteger(index)
    ? index
    : null;
}
function publish(url: string, index: number) {
  committedUrl = url;
  committedIndex = index;
  for (const listener of listeners) listener();
}
function checkGuards(): Promise<boolean> {
  if (!checking)
    checking = (async () => {
      for (const guard of guards) if (!(await guard())) return false;
      return true;
    })().finally(() => {
      checking = null;
    });
  return checking;
}
function initializeNavigation() {
  if (committedUrl !== null) return;
  committedUrl = moved(new URL(location.href)).href;
  committedIndex = historyIndex(history.state) ?? 0;
  history.replaceState(
    { ...history.state, [historyIndexKey]: committedIndex },
    "",
    committedUrl,
  );
  window.addEventListener("popstate", () => {
    if (restoreUrl === location.href) {
      restoreUrl = null;
      return;
    }
    restoreUrl = null;
    const target = location.href,
      index = historyIndex(history.state);
    const sequence = ++navigationSequence;
    if (!guards.size) {
      publish(target, index ?? committedIndex);
      return;
    }
    void checkGuards().then((allowed) => {
      if (sequence !== navigationSequence) return;
      if (allowed) publish(target, index ?? committedIndex);
      else if (index !== null && index !== committedIndex) {
        restoreUrl = committedUrl;
        history.go(committedIndex - index);
      } else {
        // Unmanaged same-document entries have no delta. Preserve the active
        // resource and URL instead of exposing an unconfirmed route.
        history.replaceState(
          { ...history.state, [historyIndexKey]: committedIndex },
          "",
          committedUrl,
        );
      }
    });
  });
}
/** The active Browser viewer may require a confirmed release before navigation. */
export function registerNavigationGuard(guard: NavigationGuard): () => void {
  initializeNavigation();
  guards.add(guard);
  return () => {
    guards.delete(guard);
  };
}
function subscribe(listener: () => void) {
  initializeNavigation();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
/** Whether leaving now is allowed; an unsaved editor asks its own question. */
export function navigationAllowed(): Promise<boolean> {
  return guards.size ? checkGuards() : Promise.resolve(true);
}
/** Where `navigate` would go: a link's own address, for a tab of its own. */
export function addressOf(
  parameters: Record<string, string | null>,
  options: { clearSource?: boolean } = {},
): URL {
  initializeNavigation();
  const url = moved(new URL(committedUrl ?? location.href));
  if (options.clearSource)
    for (const key of sourceParameterKeys) url.searchParams.delete(key);
  for (const [key, value] of Object.entries(parameters)) {
    if (value === null) url.searchParams.delete(key);
    else url.searchParams.set(key, value);
  }
  namePlace(url.searchParams);
  return url;
}
export function navigate(
  parameters: Record<string, string | null>,
  options: {
    replace?: boolean;
    clearSource?: boolean;
    /** The guards were already asked (`navigationAllowed`). */
    force?: boolean;
  } = {},
) {
  const url = addressOf(parameters, options);
  const commit = () => {
    const index = committedIndex + (options.replace ? 0 : 1);
    if (options.replace)
      history.replaceState(
        { ...history.state, [historyIndexKey]: index },
        "",
        url,
      );
    else history.pushState({ [historyIndexKey]: index }, "", url);
    publish(url.href, index);
    window.dispatchEvent(new Event(eventName));
  };
  const sequence = ++navigationSequence;
  if (!guards.size || options.force) commit();
  else
    void checkGuards().then((allowed) => {
      if (allowed && sequence === navigationSequence) commit();
    });
}
export function useUrlState(): UrlState {
  const search = useSyncExternalStore(
    subscribe,
    () => new URL(committedUrl ?? location.href).search,
  );
  return useMemo(() => parseUrl(search), [search]);
}
