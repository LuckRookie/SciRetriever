import { SHOW_KIND } from "../data/shared-show-progress.js";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import type { IntakeBatchId } from "@sciretriever/contracts";
import { useQuery } from "@tanstack/react-query";
import { Button, FoldLine, FoldList } from "../components/index.js";
import { useApi } from "../data/query.js";
import { navigate } from "../data/url.js";
import { paperTitle, readLiterature } from "../data/library.js";
import {
  elapsedText,
  isEnded,
  progress as shellProgress,
  readerProgressSlot,
  useProgress,
  type ProgressAction,
  type ProgressItem,
  type ProgressStore,
} from "../data/progress.js";
import { PHASE_WORDS } from "../data/intake-words.js";
import { WithdrawDialog } from "../features/intake/Withdrawal.js";
import { shortTime } from "../strings.js";
import "./progress.css";

/** Only results left: the area folds itself after this long. */
export const FOLD_AFTER_MS = 5000;

/**
 * The panels that stand at the window's right edge over the page: the
 * library's right column, the task detail panel, the reader's right panel.
 */
const SIDE_PANELS = ".library-preview, .task-panel, .reader-information";
/** The area's width and its two margins: less room than this beside a panel, and it stays put. */
const AREA_ROOM = 340 + 2 * 16;

/** How far from the window's right edge the open side panels reach, in px. */
function sidePanelWidth(): number {
  const right = document.documentElement.clientWidth;
  let width = 0;
  for (const panel of document.querySelectorAll<HTMLElement>(SIDE_PANELS)) {
    if (panel.hidden) continue;
    const box = panel.getBoundingClientRect();
    if (!box.width || !box.height || box.right < right - 1) continue;
    width = Math.max(width, right - box.left);
  }
  // A panel over the whole of a narrow window leaves no main area to stand in.
  return right - width >= AREA_ROOM ? Math.round(width) : 0;
}

/**
 * The open side panel's width, followed as panels open, close, are dragged
 * wider or the window changes (page specs “进行中 → 位置与开合”): the area
 * stands left of the panel, at the main area's bottom right, never over it.
 */
function useSidePanelWidth(enabled: boolean): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!enabled) {
      setWidth(0);
      return;
    }
    let frame = 0;
    const sizes = new ResizeObserver(() => schedule());
    const measure = () => {
      frame = 0;
      sizes.disconnect();
      for (const panel of document.querySelectorAll(SIDE_PANELS))
        sizes.observe(panel);
      setWidth(sidePanelWidth());
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    // Panels come and go with the page, or are hidden in place.
    const changes = new MutationObserver(schedule);
    changes.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden"],
    });
    addEventListener("resize", schedule);
    document.addEventListener("transitionend", schedule, true);
    document.addEventListener("animationend", schedule, true);
    measure();
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      changes.disconnect();
      removeEventListener("resize", schedule);
      document.removeEventListener("transitionend", schedule, true);
      document.removeEventListener("animationend", schedule, true);
    };
  }, [enabled]);
  return width;
}

/** Seconds tick while anything runs; waiting and ended items keep still. */
function useNow(running: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

/**
 * The item's title; with a paper still to be read, the action and the
 * paper's title once read (“解析全文 · 《题名》”), “1 篇” until then. The
 * read is the one every other place showing the paper shares.
 */
function useTitle(item: ProgressItem): string {
  const api = useApi();
  const paper = useQuery({
    queryKey: ["literature", item.paper],
    queryFn: ({ signal }) => readLiterature(api, item.paper!, signal),
    enabled: !!item.paper,
    staleTime: 60_000,
  });
  if (!item.paper) return item.title;
  return `${item.title} · ${paper.data ? `《${paperTitle(paper.data)}》` : "1 篇"}`;
}

/** 给你看的, 在跑的, 做完的 (page specs “进行中”), in that order. */
const group = (item: ProgressItem) =>
  item.state === "waiting" ? 0 : isEnded(item) ? 2 : 1;
const KIND = ["waiting", "running", "ended"] as const;

function Item({
  item,
  now,
  store,
  onUndo,
}: {
  item: ProgressItem;
  now: number;
  store: ProgressStore;
  onUndo: (action: NonNullable<ProgressAction["withdraw"]>) => void;
}) {
  const ended = isEnded(item);
  const title = useTitle(item);
  const kind = KIND[group(item)];
  const share =
    item.count && !ended && item.state === "running"
      ? item.count.total > 0
        ? item.count.done / item.count.total
        : 0
      : null;
  return (
    <li
      className="progress-item"
      data-kind={kind}
      data-state={item.state}
      aria-label={title}
    >
      <div className="progress-item-line">
        <span className="progress-item-title">{title}</span>
        <span className="progress-item-actions">
          {item.actions.map((action, index) => [
            index ? (
              <span
                key={`${action.label}:sep`}
                className="progress-sep"
                aria-hidden="true"
              >
                ·
              </span>
            ) : null,
            <Button
              key={action.label}
              size="inline"
              variant="text"
              {...(action.primary ? { className: "progress-action-main" } : {})}
              disabledReason={action.disabledReason}
              {...(action.confirm ? { confirm: action.confirm } : {})}
              onPress={() =>
                action.withdraw ? onUndo(action.withdraw) : action.run()
              }
            >
              {action.label}
            </Button>,
          ])}
          {ended && !item.held ? (
            <button
              type="button"
              className="progress-item-close"
              aria-label={`关闭：${title}`}
              onClick={() => store.dismiss(item.id)}
            >
              ×
            </button>
          ) : null}
        </span>
      </div>
      <p className="progress-item-status" role="status">
        <span>
          {item.stage}
          {item.count && item.state === "running"
            ? ` ${item.count.done.toLocaleString()} / ${item.count.total.toLocaleString()}${
                item.count.published !== undefined
                  ? ` · 全文 ${item.count.published.toLocaleString()}`
                  : ""
              }`
            : ""}
          {item.detail && item.state === "running" ? ` · ${item.detail}` : ""}
        </span>
        {/* Only what runs counts its time; waiting and results keep still. */}
        {item.state === "running" ? (
          <span className="progress-item-time">
            {elapsedText(now - item.startedAt)}
          </span>
        ) : null}
      </p>
      {share !== null ? (
        <span
          className="progress-bar"
          role="progressbar"
          aria-label={title}
          aria-valuemin={0}
          aria-valuemax={item.count!.total}
          aria-valuenow={item.count!.done}
        >
          <i style={{ transform: `scaleX(${Math.min(1, share)})` }} />
        </span>
      ) : null}
      {item.state === "waiting" &&
      item.kind === SHOW_KIND &&
      item.waitingSince ? (
        // An Agent's “给你看”: when it was sent (design core rule 6).
        <p className="progress-item-since">
          {`${shortTime(new Date(item.waitingSince))} 发来`}
        </p>
      ) : null}
      {item.notes.length ? (
        <ul className="progress-item-notes">
          {item.notes.map((note, i) => (
            <li key={`${note}:${i}`}>{note}</li>
          ))}
        </ul>
      ) : null}
      {item.listing ? (
        // One line however many: the list opens under it (展开).
        <div className="progress-item-listing">
          <FoldLine summary={item.listing.summary}>
            <FoldList
              groups={item.listing.groups}
              {...(item.listing.foot ? { foot: item.listing.foot } : {})}
              label={item.listing.summary}
            />
          </FoldLine>
        </div>
      ) : null}
    </li>
  );
}

/**
 * “进行中” at the bottom right (page specs “整体信息架构 → 进行中”): what
 * an Agent shows you first, then what runs, then what is done, each with its way
 * back; kept across pages; folded to a chip, by itself 5 s after only
 * results are left. Nothing shows when nothing runs or waits and no result
 * is unseen.
 *
 * On the reader page (Owner 2026-12-07) it stays folded to its chip, set
 * right above the 读 and 译 balls: work added there only changes the
 * chip's number. Pressed, it opens over the balls; 收起 or Esc folds it
 * again. Away from the reader the rules above hold.
 *
 * An open side panel (the library's right column, a task's details, the
 * reader's right panel) keeps its whole height: the area stands to its left
 * (Owner 2026-12-12).
 */
export function ProgressArea({
  store = shellProgress,
  reader = false,
}: {
  store?: ProgressStore;
  /** The reader page shows: folded unless opened here. */
  reader?: boolean;
}) {
  const { items, collapsed: storeCollapsed } = useProgress(store);
  const slot = useSyncExternalStore(
    readerProgressSlot.subscribe,
    readerProgressSlot.get,
    () => null,
  );
  // Opened by the person on the reader page; leaving it forgets that.
  const [readerOpen, setReaderOpen] = useState(false);
  if (!reader && readerOpen) setReaderOpen(false);
  const collapsed = reader ? !readerOpen : storeCollapsed;
  const fold = () => {
    setReaderOpen(false);
    store.setCollapsed(true);
  };
  const unfold = () => {
    if (reader) setReaderOpen(true);
    store.setCollapsed(false);
  };
  const running = items.some((item) => item.state === "running");
  const now = useNow(running);
  const waiting = items.filter((item) => item.state === "waiting").length;
  const active = items.filter((item) => !isEnded(item)).length;
  // A held result counts until one of its buttons is pressed.
  const unseen = items.filter(
    (item) => isEnded(item) && (!item.seen || item.held),
  ).length;
  // Shown at the window's corner: not hidden, not the chip above the balls.
  const shown = items.length > 0 && (!collapsed || active > 0 || unseen > 0);
  const clear = useSidePanelWidth(shown && !(collapsed && reader && slot));
  const place = { "--progress-clear": `${clear}px` } as CSSProperties;
  const panel = useRef<HTMLElement>(null);
  const [undoing, setUndoing] = useState<{
    item: string;
    batch: string;
    label: string;
  } | null>(null);
  // Ended items in the open area have been seen; they go when it folds.
  useEffect(() => {
    if (!collapsed) store.markSeen();
  }, [collapsed, items, store]);
  // Only results left: fold after a while; not while the pointer or the
  // focus is on it, nor while 撤销 asks.
  const onlyResults = !collapsed && active === 0 && items.length > 0;
  useEffect(() => {
    if (!onlyResults || undoing) return;
    let timer = 0;
    const foldLater = () => {
      const element = panel.current;
      if (
        element?.matches(":hover") ||
        element?.contains(document.activeElement)
      )
        timer = window.setTimeout(foldLater, 1000);
      else {
        setReaderOpen(false);
        store.setCollapsed(true);
      }
    };
    timer = window.setTimeout(foldLater, FOLD_AFTER_MS);
    return () => clearTimeout(timer);
  }, [onlyResults, undoing, items, store]);
  // Opened on the reader page: Esc folds it back to the chip.
  useEffect(() => {
    if (!reader || !readerOpen) return;
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      setReaderOpen(false);
      store.setCollapsed(true);
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [reader, readerOpen, store]);
  const dialog = undoing ? (
    <WithdrawDialog
      batch={{ batch_id: undoing.batch as IntakeBatchId, label: undoing.label }}
      onClose={() => setUndoing(null)}
      onDone={(report) =>
        store.retell(
          undoing.item,
          "remove" in report
            ? `${PHASE_WORDS.withdrawn} ${report.remove.literatures.toLocaleString()} 篇`
            : PHASE_WORDS.withdrawn,
          [
            {
              label: "恢复",
              run: () =>
                navigate({
                  view: "disc",
                  literature: null,
                  session: undoing.batch,
                }),
            },
          ],
        )
      }
    />
  ) : null;
  if (!shown) return dialog;
  if (collapsed) {
    const chip = (
      <div
        className={reader && slot ? "progress-reader-chip" : "progress-area"}
        data-collapsed=""
        style={reader && slot ? undefined : place}
      >
        <button
          type="button"
          className="progress-chip"
          aria-expanded={false}
          onClick={unfold}
        >
          {running ? (
            <span className="progress-ring" aria-hidden="true" />
          ) : null}
          {active
            ? `进行中 ${active.toLocaleString()}`
            : `已完成 ${unseen.toLocaleString()}`}
          {waiting ? (
            <span className="progress-chip-waiting">
              {` · ${waiting.toLocaleString()} 项待查看`}
            </span>
          ) : null}
        </button>
      </div>
    );
    return (
      <>
        {reader && slot ? createPortal(chip, slot) : chip}
        {dialog}
      </>
    );
  }
  const ordered = [...items].sort((a, b) => group(a) - group(b));
  return (
    <>
      <section
        className="progress-area"
        aria-label="进行中"
        ref={panel}
        style={place}
      >
        <header className="progress-area-head">
          <h2>进行中</h2>
          <button
            type="button"
            className="progress-fold"
            aria-expanded
            aria-label="收起进行中"
            onClick={fold}
          >
            收起
          </button>
        </header>
        <ol className="progress-list">
          {ordered.map((item) => (
            <Item
              key={item.id}
              item={item}
              now={now}
              store={store}
              onUndo={(withdraw) => setUndoing({ item: item.id, ...withdraw })}
            />
          ))}
        </ol>
      </section>
      {dialog}
    </>
  );
}
