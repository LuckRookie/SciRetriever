import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../components/index.js";
import { useApi } from "../data/query.js";
import { paperTitle, readLiterature } from "../data/library.js";
import {
  elapsedText,
  isEnded,
  progress as shellProgress,
  useProgress,
  type ProgressItem,
  type ProgressStore,
} from "../data/progress.js";
import "./progress.css";

/** Seconds tick while anything runs; an ended item keeps its own time. */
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

function Item({
  item,
  now,
  store,
}: {
  item: ProgressItem;
  now: number;
  store: ProgressStore;
}) {
  const ended = isEnded(item);
  const title = useTitle(item);
  const time = elapsedText((item.endedAt ?? now) - item.startedAt);
  const share = item.count
    ? item.count.total > 0
      ? item.count.done / item.count.total
      : 0
    : null;
  return (
    <li className="progress-item" data-state={item.state} aria-label={title}>
      <div className="progress-item-head">
        <span className="progress-item-title">{title}</span>
        {ended ? (
          <button
            type="button"
            className="progress-item-close"
            aria-label={`关闭：${title}`}
            onClick={() => store.dismiss(item.id)}
          >
            ×
          </button>
        ) : null}
      </div>
      <p className="progress-item-stage" role="status">
        <span>
          {item.stage}
          {item.count && !ended
            ? ` ${item.count.done.toLocaleString()} / ${item.count.total.toLocaleString()}`
            : ""}
          {item.detail && !ended ? ` · ${item.detail}` : ""}
        </span>
        {/* A failure says why, not how long it took. */}
        {item.state === "failed" ? null : (
          <span className="progress-item-time">
            {ended ? `用时 ${time}` : time}
          </span>
        )}
      </p>
      {share !== null && !ended ? (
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
      {item.notes.length ? (
        <ul className="progress-item-notes">
          {item.notes.map((note, i) => (
            <li key={`${note}:${i}`}>{note}</li>
          ))}
        </ul>
      ) : null}
      {item.actions.length ? (
        <div className="progress-item-actions">
          {item.actions.map((action) => (
            <Button
              key={action.label}
              size="compact"
              variant={action.primary ? "primary" : "text"}
              disabledReason={action.disabledReason}
              onPress={action.run}
            >
              {action.label}
            </Button>
          ))}
        </div>
      ) : null}
    </li>
  );
}

/**
 * “进行中” at the bottom right (page specs “整体信息架构 → 进行中”): every
 * long action until its end, kept across pages; folded to a chip “进行中 n”.
 * Nothing shows when nothing runs and no result waits to be seen.
 */
export function ProgressArea({
  store = shellProgress,
}: {
  store?: ProgressStore;
}) {
  const { items, collapsed } = useProgress(store);
  const running = items.filter((item) => !isEnded(item)).length;
  const now = useNow(running > 0);
  const visible = items.filter((item) => !(isEnded(item) && item.seen));
  // Batches recognized and waiting for 确认入库: the fold never hides that.
  const deciding = items.filter(
    (item) => item.state === "waiting" && item.kind === "intake",
  ).length;
  const turning = items.some((item) => item.state === "running");
  // Ended items in the open area have been seen; they go when it folds.
  useEffect(() => {
    if (!collapsed) store.markSeen();
  }, [collapsed, items, store]);
  if (!items.length || (collapsed && !visible.length)) return null;
  if (collapsed)
    return (
      <div className="progress-area" data-collapsed="">
        <button
          type="button"
          className="progress-chip"
          aria-expanded={false}
          onClick={() => store.setCollapsed(false)}
        >
          {turning ? (
            <span className="progress-ring" aria-hidden="true" />
          ) : null}
          进行中 {visible.length.toLocaleString()}
          {deciding ? (
            <span className="progress-chip-deciding">
              {` · ${deciding.toLocaleString()} 个批次待确认`}
            </span>
          ) : null}
        </button>
      </div>
    );
  return (
    <section className="progress-area" aria-label="进行中">
      <header className="progress-area-head">
        <h2>进行中</h2>
        <button
          type="button"
          className="progress-fold"
          aria-expanded
          aria-label="收起进行中"
          onClick={() => store.setCollapsed(true)}
        >
          收起
        </button>
      </header>
      <ol className="progress-list">
        {items.map((item) => (
          <Item key={item.id} item={item} now={now} store={store} />
        ))}
      </ol>
    </section>
  );
}
