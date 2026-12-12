import {
  parseReadingMark,
  type LibraryQuery,
  type SharedShow,
  type SharedShowLiteratureLocation,
  type SharedShowTarget,
} from "@sciretriever/contracts";
import { archiveQuery } from "./archive.js";
import { conditionWords } from "../features/library/conditions.js";
import type { ApiClient } from "./api.js";
import { emptyQuery, readLiterature } from "./library.js";
import { readIntakeBatch } from "./intake-batches.js";
import { listFilters } from "./saved-filters.js";
import { navigate, sections, type ReaderMode } from "./url.js";
import { progress as shellProgress, type ProgressStore } from "./progress.js";
import { requestReveal, resolveSharedShow } from "./shared-view.js";
import { errorMessage, sectionLabels } from "../strings.js";

/**
 * “Agent 给你看” in “进行中” (page specs “进行中”, last bullet; “共同视野”):
 * a kind of waiting item — “Agent 给你看 · 对象”, the Agent's sentence as
 * written, “HH:mm 发来”; “打开 · 不用了”. The page never goes anywhere by
 * itself; one tab's answer folds the item in every tab (the next read no
 * longer lists it as waiting).
 */
export const SHOW_KIND = "show";

/** What the shell gives the item to name and open its object. */
export interface ShowContext {
  readonly api: ApiClient;
  readonly folderName: (id: string) => string | null;
  readonly openPaper: (id: string, mode?: ReaderMode) => void;
  /** After 打开 or 不用了: the shows are read again. */
  readonly changed: () => void;
  readonly store?: ProgressStore;
}
/** Each show's item, by show. */
const items = new Map<string, string>();
/** Relative addresses are read against a base of no consequence. */
const BASE = "http://workbench.invalid";

/** The object's name, as far as it is known without reading (“文献”). */
function firstName(target: SharedShowTarget, ctx: ShowContext): string {
  if (target.kind === "literature") return "文献";
  if (target.kind === "address") return addressPage(target.address);
  if ("folder_id" in target)
    return ctx.folderName(target.folder_id) ?? "文件夹";
  if ("batch_id" in target) return "批次";
  if ("filter_id" in target) return "保存的筛选";
  return scopeWords(target.query, ctx, "…");
}
/**
 * A set of conditions in the words of the library page's condition bar
 * (“文献库 · 有全文 · 起始年份：2020”); none: “文献库”. A folder in it is
 * named first, in place of “文献库”.
 */
function scopeWords(
  query: LibraryQuery,
  ctx: ShowContext,
  batch: string,
): string {
  const where = query.folder
    ? (ctx.folderName(query.folder.id) ?? "文件夹")
    : query.recently_opened
      ? "最近读过"
      : query.deleted
        ? "最近删除"
        : "文献库";
  return [where, ...conditionWords(query, batch)].join(" · ");
}
/** The page an address opens, by the workbench's own names. */
function addressPage(address: string): string {
  const parameters = new URL(address, BASE).searchParams;
  if (parameters.get("literature")) return "阅读页";
  const view = parameters.get("view");
  const section = sections.find((s) => s === view) ?? "lib";
  return sectionLabels[section] ?? "文献库";
}
/** The name read from the library: a paper's title, a batch's or filter's name. */
async function readName(
  target: SharedShowTarget,
  ctx: ShowContext,
): Promise<string | null> {
  if (target.kind === "literature") {
    const detail = await readLiterature(ctx.api, target.literature_id);
    const title = detail.literature.metadata.title;
    return title ? `《${title}》` : "未命名文献";
  }
  if (target.kind !== "scope") return null;
  if ("batch_id" in target)
    return (await readIntakeBatch(ctx.api, target.batch_id)).label;
  if ("filter_id" in target)
    return (
      (await listFilters(ctx.api)).find((f) => f.filter_id === target.filter_id)
        ?.name ?? null
    );
  // One batch among the conditions: by its name, as the chip shows it.
  if ("query" in target && target.query.intake_batch_ids.length === 1)
    return scopeWords(
      target.query,
      ctx,
      (await readIntakeBatch(ctx.api, target.query.intake_batch_ids[0]!)).label,
    );
  return null;
}

/**
 * The material a place is on (page specs “共同视野”): only a PDF anchor opens
 * the PDF, only a full-text anchor the full text; both, or a mark that cannot
 * be read, the reader's usual choice.
 */
async function materialOf(
  literatureId: string,
  location: SharedShowLiteratureLocation | undefined,
  api: ApiClient,
): Promise<ReaderMode | undefined> {
  if (!location) return undefined;
  if ("pdf" in location) return "pdf";
  if ("document" in location) return "doc";
  try {
    const listed = (await archiveQuery(api, "marks", {
      operation: "list",
      request: { literature_id: literatureId },
    })) as { items?: unknown };
    const mark = (Array.isArray(listed.items) ? listed.items : [])
      .map(parseReadingMark)
      .find((m) => m.mark_id === location.mark_id);
    if (!mark || !!mark.pdf === !!mark.document) return undefined;
    return mark.pdf ? "pdf" : "doc";
  } catch {
    return undefined;
  }
}

/** 打开: to the object; never before the person asks. */
async function open(target: SharedShowTarget, ctx: ShowContext) {
  if (target.kind === "literature") {
    const location = target.location;
    const mode = await materialOf(target.literature_id, location, ctx.api);
    if (location) requestReveal(target.literature_id, location);
    ctx.openPaper(target.literature_id, mode);
    return;
  }
  if (target.kind === "address") {
    // The workbench's own route: the address's parameters, as a link here.
    const parameters = new URL(target.address, BASE).searchParams;
    const next: Record<string, string | null> = {
      view: null,
      literature: null,
      query: null,
      sort: null,
      reader: null,
      layer: null,
    };
    for (const [key, value] of parameters)
      if (key !== "client_id") next[key] = value;
    navigate(next, { clearSource: true });
    return;
  }
  let query: LibraryQuery,
    sort: string | null = null;
  if ("folder_id" in target)
    query = {
      ...emptyQuery(),
      folder: { id: target.folder_id, include_descendants: true },
    };
  else if ("batch_id" in target)
    query = { ...emptyQuery(), intake_batch_ids: [target.batch_id] };
  else if ("filter_id" in target) {
    const filter = (await listFilters(ctx.api)).find(
      (f) => f.filter_id === target.filter_id,
    );
    if (!filter) throw new Error("该保存的筛选已不存在。");
    query = filter.query;
    sort = filter.sort;
  } else query = target.query;
  navigate(
    {
      view: "lib",
      literature: null,
      query: JSON.stringify(query),
      sort,
    },
    { clearSource: true },
  );
}

/**
 * The shows read with “进行中”'s refresh: a waiting one not yet listed
 * becomes an item; an item whose show is no longer waiting (answered in
 * another tab, expired) leaves.
 */
export function syncSharedShows(
  shows: readonly SharedShow[],
  ctx: ShowContext,
): void {
  const store = ctx.store ?? shellProgress;
  const waiting = new Map(
    shows.filter((s) => s.status === "waiting").map((s) => [s.show_id, s]),
  );
  for (const [showId, itemId] of items) {
    const item = store.get().items.find((i) => i.id === itemId);
    if (!item || !waiting.has(showId)) {
      if (item) store.dismiss(itemId);
      items.delete(showId);
    }
  }
  for (const show of waiting.values()) {
    if (items.has(show.show_id)) continue;
    const title = (name: string) => `Agent 展示 · ${name}`;
    const item = store.start({
      title: title(firstName(show.target, ctx)),
      stage: show.note,
      kind: SHOW_KIND,
      state: "waiting",
      waitingSince: Date.parse(show.created_at) || Date.now(),
      local: false,
    });
    items.set(show.show_id, item);
    const answer = async (action: "opened" | "dismissed") => {
      await resolveSharedShow(ctx.api, show.show_id, action);
      items.delete(show.show_id);
      store.dismiss(item);
      ctx.changed();
    };
    store.update(item, {
      actions: [
        {
          label: "打开",
          primary: true,
          run: async () => {
            try {
              await open(show.target, ctx);
            } catch (error) {
              store.update(item, { notes: [errorMessage(error)] });
              return;
            }
            await answer("opened");
          },
        },
        { label: "忽略", run: () => answer("dismissed") },
      ],
    });
    void readName(show.target, ctx)
      .then((name) => {
        if (name) store.update(item, { title: title(name) });
      })
      .catch(() => undefined);
  }
}
