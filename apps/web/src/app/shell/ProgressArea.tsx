import { SHOW_KIND } from "../data/shared-show-progress.js";
import { useEffect, useState, useSyncExternalStore } from "react";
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
import { useNow } from "../data/use-now.js";
import { WithdrawDialog } from "../features/intake/Withdrawal.js";
import { shortTime } from "../strings.js";
import { useProgressPlace } from "./progress-place.js";
export { openProgress } from "./progress-place.js";
import "./progress.css";

/** Only results left: the area folds itself after this long. */
export const FOLD_AFTER_MS = 5000;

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
          {item.count?.text && item.state === "running"
            ? item.count.text
            : item.stage}
          {item.count && !item.count.text && item.state === "running"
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
 * The area folded. Work the sidebar does not count (sent a moment ago, waiting
 * its turn, an index being built) is said without a number.
 */
function Chip({
  turning,
  count,
  active,
  waiting,
  unseen,
  onPress,
}: {
  turning: boolean;
  /** What runs; null on a page that says so itself. */
  count: number | null;
  active: number;
  waiting: number;
  unseen: number;
  onPress: () => void;
}) {
  const text =
    count === null
      ? ""
      : count > 0
        ? `进行中 ${count.toLocaleString()}`
        : active
          ? "进行中"
          : waiting
            ? ""
            : `已完成 ${unseen.toLocaleString()}`;
  return (
    <button
      type="button"
      className="progress-chip"
      aria-expanded={false}
      onClick={onPress}
    >
      {turning ? <span className="progress-ring" aria-hidden="true" /> : null}
      {text}
      {waiting ? (
        <span className="progress-chip-waiting">
          {`${text && " · "}${waiting.toLocaleString()} 项待查看`}
        </span>
      ) : null}
    </button>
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
 * An open side panel (the library's right column, the
 * reader's right panel) keeps its whole height: the area stands to its left
 * (Owner 2026-12-12). Away from the reader it gives way to the operation
 * under way (`useProgressPlace`). 任务 and a task's page list the same work:
 * there it does not show, but for what an Agent asks a person to look at.
 */
export function ProgressArea({
  store = shellProgress,
  reader = false,
  count,
}: {
  store?: ProgressStore;
  /** What runs, as counted beside 任务 in the sidebar: one number for both. */
  count: number;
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
  const place = useProgressPlace(items.length > 0, reader, readerOpen || !slot);
  const collapsed = reader ? !readerOpen : storeCollapsed || place.folded;
  const fold = () => {
    setReaderOpen(false);
    store.setCollapsed(true);
  };
  const unfold = () => {
    if (reader) setReaderOpen(true);
    store.setCollapsed(false);
    place.hold();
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
  const shown = place.told
    ? waiting > 0
    : items.length > 0 && (!collapsed || active > 0 || unseen > 0);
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
      const element = place.panel.current;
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
  }, [onlyResults, undoing, items, store, place.panel]);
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
        style={reader && slot ? undefined : place.style}
      >
        <Chip
          turning={running}
          count={place.told ? null : count}
          active={active - waiting}
          waiting={waiting}
          unseen={unseen}
          onPress={unfold}
        />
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
        ref={place.ref}
        style={place.style}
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
