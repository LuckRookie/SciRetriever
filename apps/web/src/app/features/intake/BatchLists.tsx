import { useEffect, useId, useRef } from "react";
import {
  taskInitiator,
  type IntakeBatchSummary,
} from "@sciretriever/contracts";
import {
  BackButton,
  Button,
  ErrorNotice,
  OutcomeList,
} from "../../components/index.js";
import {
  useIntakeBatches,
  useRecentBatches,
} from "../../data/intake-batches.js";
import { isDayBatch } from "../../data/intake-result.js";
import { isEnded, useProgress } from "../../data/progress.js";
import { navigate } from "../../data/url.js";
import { errorMessage } from "../../strings.js";
import { useShell } from "../../shell/context.js";
import { BatchRow } from "./BatchRow.js";

const SHOWN = 5;
/** A few more are read: some of them are not listed (`listed`). */
const READ = 15;
/** Named lines just added are usually found within a second or two. */
const QUICK_MS = 500,
  QUICK_FOR_MS = 10_000,
  SEARCH_MS = 3000;

const LISTS = {
  added: {
    kinds: ["import"],
    title: "最近添加",
    empty: "尚无添加记录",
  },
  searched: {
    kinds: ["topic", "citation"],
    title: "以前的查找",
    empty: "尚无查找记录",
  },
} as const;

/**
 * Left out of 最近添加: files put onto papers already here (补充文件), and a
 * batch cancelled before anything came of it, unless it was made just now.
 */
const listed = (batch: IntakeBatchSummary, fresh: boolean) =>
  !(isDayBatch(batch) && batch.request.format !== "web-page") &&
  (fresh || !(batch.state === "cancelled" && batch.counts.hits === 0));

/**
 * The last batches under the form that makes them (page specs “添加文献 · 最
 * 近添加”): the ones that put papers into the library, or the searches,
 * whose papers go into the pool. One made here since the page opened stands
 * on top on a soft ground, its progress and its result read in place.
 */
export function RecentBatches({
  list,
  onAmend,
}: {
  list: keyof typeof LISTS;
  onAmend: (lines: readonly string[]) => void;
}) {
  const heading = useId();
  const { kinds, title, empty } = LISTS[list];
  const { items } = useProgress();
  const latest = useRef(items);
  latest.current = items;
  const batches = useRecentBatches(kinds, READ, () => {
    const running = latest.current.filter((item) => !isEnded(item));
    if (list === "searched")
      return running.some((item) => item.kind === "discovery")
        ? SEARCH_MS
        : null;
    return running.some(
      (item) =>
        item.kind === "intake" && Date.now() - item.startedAt < QUICK_FOR_MS,
    )
      ? QUICK_MS
      : null;
  });
  const rows = batches.data?.items;
  // What was here when the page opened; anything after it is new.
  const before = useRef<ReadonlySet<string> | null>(null);
  if (rows && !before.current)
    before.current = new Set(rows.map((batch) => batch.batch_id));
  // One this page made while that first read was still on its way is new too.
  const opened = useRef(Date.now()).current;
  const made = useRef(new Set<string>()).current;
  for (const item of items)
    if (item.local && item.batch && item.startedAt >= opened)
      made.add(item.batch);
  // A batch this page makes (added, dropped, a search begun) is read at once.
  const asked = useRef(new Set<string>());
  const refetch = batches.refetch;
  useEffect(() => {
    if (!rows) return;
    const known = new Set<string>(rows.map((batch) => batch.batch_id));
    const missing = items.flatMap((item) =>
      item.local && item.batch && !known.has(item.batch) ? [item.batch] : [],
    );
    if (missing.every((id) => asked.current.has(id))) return;
    for (const id of missing) asked.current.add(id);
    void refetch();
  }, [items, rows, refetch]);
  const shown = (rows ?? [])
    .map((batch) => ({
      batch,
      fresh:
        taskInitiator(batch.initiated_by).kind === "person" &&
        (made.has(batch.batch_id) || !before.current?.has(batch.batch_id)),
    }))
    .filter(({ batch, fresh }) => listed(batch, fresh))
    .slice(0, SHOWN);
  return (
    <section className="intake-recent" aria-labelledby={heading}>
      <header>
        <h2 id={heading}>{title}</h2>
        <Button
          variant="text"
          size="compact"
          onPress={() => navigate({ records: "all" })}
        >
          全部批次记录
        </Button>
      </header>
      {batches.isError ? (
        <ErrorNotice
          message={errorMessage(batches.error)}
          onRetry={() => void refetch()}
        />
      ) : !rows ? (
        <p className="ui-description" role="status">
          正在读取…
        </p>
      ) : shown.length ? (
        <OutcomeList labelledBy={heading}>
          {shown.map(({ batch, fresh }) => (
            <BatchRow
              key={batch.batch_id}
              batch={batch}
              fresh={fresh}
              onAmend={onAmend}
            />
          ))}
        </OutcomeList>
      ) : (
        <p className="ui-description">{empty}</p>
      )}
    </section>
  );
}

/**
 * “全部批次记录” (page specs “批次记录”): every batch, whoever started it,
 * newest first, a page at a time.
 */
export function BatchRecords() {
  const shell = useShell();
  const heading = useId();
  const batches = useIntakeBatches();
  const items = batches.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <section className="intake-recent" aria-labelledby={heading}>
      <BackButton onPress={() => navigate({ records: null })}>
        返回添加文献
      </BackButton>
      <header>
        <h2 id={heading}>批次记录</h2>
      </header>
      {batches.isError ? (
        <ErrorNotice
          message={errorMessage(batches.error)}
          onRetry={() => void batches.refetch()}
        />
      ) : batches.isPending ? (
        <p className="ui-description" role="status">
          正在读取…
        </p>
      ) : items.length ? (
        <OutcomeList labelledBy={heading}>
          {items.map((batch) => (
            <BatchRow
              key={batch.batch_id}
              batch={batch}
              onAmend={(lines) => shell.lookUp(lines.join("\n"))}
            />
          ))}
        </OutcomeList>
      ) : (
        <p className="ui-description">尚无批次记录</p>
      )}
      {batches.hasNextPage ? (
        <Button
          variant="text"
          isPending={batches.isFetchingNextPage}
          onPress={() => void batches.fetchNextPage()}
        >
          更早的批次
        </Button>
      ) : null}
    </section>
  );
}
