import { useSyncExternalStore } from "react";

/**
 * “进行中” (page specs “整体信息架构 → 进行中”): every action that takes a
 * second or more is followed here to its end, whichever page started it. The
 * store lives at module level, so it outlives page changes; the shell shows
 * it at the bottom right and follows server tasks into it.
 */

/**
 * What can be done on an item (design core “交互原则” 4: the way back is on
 * the item): a destination, or a way back — 取消, 停止, 撤销.
 */
export interface ProgressAction {
  readonly label: string;
  readonly run: () => void | Promise<void>;
  readonly primary?: boolean;
  /** Why it cannot be pressed now; the button is disabled and says so. */
  readonly disabledReason?: string;
  /** Asked once before it runs (停止, 取消 of a batch). */
  readonly confirm?: {
    readonly title: string;
    readonly description: string;
    readonly confirmLabel: string;
  };
  /** 撤销 of an intake batch: the withdrawal's estimate first, then done. */
  readonly withdraw?: { readonly batch: string; readonly label: string };
}
/** A line that opens a list of lines, in groups a title may head. */
export interface ProgressListing {
  readonly summary: string;
  readonly groups: readonly {
    readonly title: string | null;
    readonly lines: readonly string[];
  }[];
  /** One quiet sentence after the list. */
  readonly foot?: string;
}
export type ProgressState =
  /** Working; stage and elapsed time, a bar only from real counts. */
  | "running"
  /**
   * An Agent's “给你看” (page specs “进行中”: 给你看的): no clock, the
   * buttons are in the item. Nothing that runs waits for a person (ADR 0079).
   */
  | "waiting"
  | "done"
  | "failed";
export interface ProgressItem {
  readonly id: string;
  /**
   * What is done and to what, in the person's words: “解析全文 · 《题名》”,
   * “获取 PDF · 12 篇”. With {@link paper} it is the action alone and the
   * paper's title is read to complete it.
   */
  readonly title: string;
  /** The one paper the work is on, when its title is still to be read. */
  readonly paper: string | null;
  /** The intake batch it follows. */
  readonly batch: string | null;
  /** The stage it is in now; the Agent's sentence; the result once it ended. */
  readonly stage: string;
  readonly state: ProgressState;
  /** When an Agent's “给你看” was sent (“HH:mm 发来”). */
  readonly waitingSince: number | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  /** Real counts only (“a / n”); absent when the work has none. */
  readonly count: {
    readonly done: number;
    readonly total: number;
    /** “全文 n” after the count: papers whose full text is published. */
    readonly published?: number;
    /** The count in its own words, in place of the stage and “a / n”. */
    readonly text?: string;
  } | null;
  /** After the count: the step within the stage (“认篇 2 / 5 · 用标题找”). */
  readonly detail: string;
  /** Lines under the stage, such as why exports were not paired. */
  readonly notes: readonly string[];
  /**
   * One line under the stage that opens a list (展开), such as the files a
   * drop skipped: “已跳过 n 个非 PDF 文件 · …”, then each by its path.
   */
  readonly listing: ProgressListing | null;
  readonly actions: readonly ProgressAction[];
  /** The server task it follows, when there is one. */
  readonly taskId: string | null;
  /** The papers it works on: their rows and buttons show it too. */
  readonly literatureIds: readonly string[];
  /** Which kind of work: a starting button asks for its own kind. */
  readonly kind: string;
  /** Started on this page, not found among the server's tasks. */
  readonly local: boolean;
  /** Seen in the expanded area after it ended; goes when the area folds. */
  readonly seen: boolean;
  /**
   * An ended item that stays until one of its buttons is pressed (a batch
   * whose sending stopped: “入库已交的 · 取消”); never folded away.
   */
  readonly held: boolean;
}
export interface ProgressStart {
  readonly title: string;
  readonly paper?: string | null;
  readonly batch?: string | null;
  readonly stage: string;
  readonly kind: string;
  readonly state?: "running" | "waiting";
  readonly waitingSince?: number | null;
  readonly count?: ProgressItem["count"];
  readonly detail?: string;
  readonly taskId?: string | null;
  readonly literatureIds?: readonly string[];
  readonly notes?: readonly string[];
  readonly listing?: ProgressListing | null;
  readonly actions?: readonly ProgressAction[];
  readonly local?: boolean;
  readonly startedAt?: number;
}
export type ProgressPatch = Partial<
  Pick<
    ProgressItem,
    | "title"
    | "stage"
    | "count"
    | "detail"
    | "notes"
    | "listing"
    | "actions"
    | "taskId"
    | "state"
    | "batch"
    | "waitingSince"
  >
>;
/** At most this many ended items are kept (page specs “进行中”). */
export const KEPT_RESULTS = 10;

export interface ProgressSnapshot {
  readonly items: readonly ProgressItem[];
  /** The area is folded to its chip “进行中 n”. */
  readonly collapsed: boolean;
}

/** A store of its own: the shell's, and one per test. */
export function createProgressStore(now: () => number = Date.now) {
  let snapshot: ProgressSnapshot = { items: [], collapsed: false };
  let serial = 0;
  const listeners = new Set<() => void>();
  const emit = (next: ProgressSnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const ended = (item: ProgressItem) =>
    item.state === "done" || item.state === "failed";
  /** Newest first; the oldest ended items beyond the limit go. */
  const trim = (items: readonly ProgressItem[]) => {
    let kept = 0;
    return items.filter(
      (item) => !ended(item) || item.held || ++kept <= KEPT_RESULTS,
    );
  };
  const change = (id: string, patch: (item: ProgressItem) => ProgressItem) =>
    emit({
      ...snapshot,
      items: trim(
        snapshot.items.map((item) => (item.id === id ? patch(item) : item)),
      ),
    });
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    get: () => snapshot,
    /** Adds an item at once, before any answer; it opens the area. */
    start(input: ProgressStart): string {
      const id = `progress-${++serial}`;
      const item: ProgressItem = {
        id,
        title: input.title,
        stage: input.stage,
        state: input.state ?? "running",
        waitingSince:
          input.state === "waiting" ? (input.waitingSince ?? now()) : null,
        startedAt: input.startedAt ?? now(),
        endedAt: null,
        count: input.count ?? null,
        detail: input.detail ?? "",
        notes: input.notes ?? [],
        listing: input.listing ?? null,
        actions: input.actions ?? [],
        taskId: input.taskId ?? null,
        paper: input.paper ?? null,
        batch: input.batch ?? null,
        literatureIds: input.literatureIds ?? [],
        kind: input.kind,
        local: input.local ?? true,
        seen: false,
        held: false,
      };
      emit({
        items: trim([item, ...snapshot.items]),
        collapsed: item.local ? false : snapshot.collapsed,
      });
      return id;
    },
    update(id: string, patch: ProgressPatch) {
      change(id, (item) => {
        if (ended(item)) return item;
        const next = { ...item, ...patch };
        // Waiting starts a clock of its own; working again ends it.
        return next.state === "waiting"
          ? {
              ...next,
              waitingSince:
                patch.waitingSince ??
                (item.state === "waiting" ? item.waitingSince : now()),
            }
          : { ...next, waitingSince: null };
      });
    },
    /**
     * It ended well: one line of result and where to go; `held` keeps it
     * until one of its buttons is pressed.
     */
    finish(
      id: string,
      result: string,
      actions: readonly ProgressAction[] = [],
      held = false,
    ) {
      change(id, (item) => ({
        ...item,
        state: "done",
        stage: result,
        actions,
        count: held ? null : item.count,
        detail: "",
        waitingSince: null,
        endedAt: now(),
        seen: false,
        held,
      }));
    },
    /** An ended item's result told anew (after 撤销, say). */
    retell(
      id: string,
      result: string,
      actions: readonly ProgressAction[] = [],
    ) {
      change(id, (item) =>
        ended(item) ? { ...item, stage: result, actions, seen: false } : item,
      );
    },
    /** It failed: why, and what to do next. */
    fail(id: string, reason: string, actions: readonly ProgressAction[] = []) {
      change(id, (item) => ({
        ...item,
        state: "failed",
        stage: reason,
        actions,
        count: null,
        detail: "",
        waitingSince: null,
        endedAt: now(),
        seen: false,
        held: false,
      }));
    },
    dismiss(id: string) {
      emit({
        ...snapshot,
        items: snapshot.items.filter((item) => item.id !== id),
      });
    },
    /** The item following this intake batch, if any. */
    byBatch(batch: string): ProgressItem | undefined {
      return snapshot.items.find((item) => item.batch === batch);
    },
    /** The item following this server task, if any. */
    byTask(taskId: string): ProgressItem | undefined {
      return snapshot.items.find((item) => item.taskId === taskId);
    },
    /** Folding the area puts away the results the person has seen. */
    setCollapsed(collapsed: boolean) {
      emit({
        collapsed,
        items: collapsed
          ? snapshot.items.filter(
              (item) => !(ended(item) && item.seen && !item.held),
            )
          : snapshot.items,
      });
    },
    /** The expanded area shows the ended items: they count as seen. */
    markSeen() {
      if (!snapshot.items.some((item) => ended(item) && !item.seen)) return;
      emit({
        ...snapshot,
        items: snapshot.items.map((item) =>
          ended(item) ? { ...item, seen: true } : item,
        ),
      });
    },
  };
}
export type ProgressStore = ReturnType<typeof createProgressStore>;

/** The shell's store. */
export const progress = createProgressStore();

/**
 * On the reader page “进行中” folds to its chip right above the 读 and 译
 * balls (Owner 2026-12-07): the reader hands over that place here, the shell
 * reads it. Null where the page shows no balls.
 */
let readerSlot: HTMLElement | null = null;
const readerSlotListeners = new Set<() => void>();
export const readerProgressSlot = {
  set(element: HTMLElement | null) {
    if (readerSlot === element) return;
    readerSlot = element;
    for (const listener of readerSlotListeners) listener();
  },
  get: (): HTMLElement | null => readerSlot,
  subscribe(listener: () => void) {
    readerSlotListeners.add(listener);
    return () => void readerSlotListeners.delete(listener);
  },
};

export const isEnded = (item: ProgressItem) =>
  item.state === "done" || item.state === "failed";

export function useProgress(store: ProgressStore = progress): ProgressSnapshot {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
/**
 * The running item of this kind on this paper, for its starting button and
 * its row (“翻译中”, the stage in the material cell); null when none. One on
 * this paper alone says more of it than one over several.
 */
export function useProgressOf(
  literatureId: string | null | undefined,
  kind?: string,
  store: ProgressStore = progress,
): ProgressItem | null {
  const select = () => {
    if (!literatureId) return null;
    const on = store
      .get()
      .items.filter(
        (item) =>
          !isEnded(item) &&
          item.literatureIds.includes(literatureId) &&
          (kind === undefined || item.kind === kind),
      );
    return on.find((item) => item.literatureIds.length === 1) ?? on[0] ?? null;
  };
  return useSyncExternalStore(store.subscribe, select, select);
}

/** “1 分 05 秒”, “12 秒”: the time an item has taken. */
export function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60)
    return `${minutes} 分 ${String(seconds % 60).padStart(2, "0")} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${String(minutes % 60).padStart(2, "0")} 分`;
}

/**
 * Runs a promise as an item: added at once, ended with the result line the
 * caller makes of the answer, or failed with the error's words.
 */
export async function track<T>(
  input: ProgressStart,
  work: (id: string) => Promise<T>,
  ended: (
    value: T,
    id: string,
  ) => {
    result: string;
    actions?: readonly ProgressAction[];
  } | null,
  failure: (error: unknown) => {
    reason: string;
    actions?: readonly ProgressAction[];
  },
  store: ProgressStore = progress,
): Promise<T | undefined> {
  const id = store.start(input);
  try {
    const value = await work(id);
    const end = ended(value, id);
    if (end) store.finish(id, end.result, end.actions);
    return value;
  } catch (error) {
    const fail = failure(error);
    store.fail(id, fail.reason, fail.actions);
    return undefined;
  }
}
