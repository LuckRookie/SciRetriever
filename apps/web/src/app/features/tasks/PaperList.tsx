import { useEffect, useRef, type ReactNode } from "react";
import type { TaskSummary } from "@sciretriever/contracts";
import {
  Button,
  Checkbox,
  RichTitle,
  Skeleton,
} from "../../components/index.js";
import { sourceName } from "../../data/acquisition-wording.js";
import { metadataTitleParts } from "../../data/library.js";
import { duration } from "../../data/live-steps.js";
import { paperState } from "../../data/process-text.js";
import { BROWSER_WORK } from "../../data/task-text.js";
import type { PaperFilter } from "../../data/task-page.js";
import { useNow } from "../../data/use-now.js";
import type { useWalk } from "./use-walk.js";

/**
 * The papers of a task (page specs “任务详情 · 文献”), those without success
 * first. On the wide page a press chooses one; beside the list of tasks it
 * unfolds the paper in place (`unfolded`), another press folds it.
 */
export function PaperList({
  walk: { query, papers, filter, chosen, select, narrow },
  kind,
  watched,
  unfolded,
  onPress,
}: {
  walk: ReturnType<typeof useWalk>;
  kind: TaskSummary["kind"];
  watched: ReadonlySet<string>;
  /** Under the row of the chosen paper. */
  unfolded?: ReactNode;
  /** Before the choice changes. */
  onPress?: (target: string) => void;
}) {
  const inPlace = unfolded !== undefined;
  const list = useRef<HTMLUListElement>(null);
  const running = papers.some(({ state }) => state === "running"),
    now = useNow(running);
  const counts = query.data?.pages[0];
  // The row of the chosen one may come after it is chosen.
  const there = papers.some(({ target_id }) => target_id === chosen);
  useEffect(() => {
    if (!inPlace)
      list.current
        ?.querySelector('[aria-current="true"]')
        ?.scrollIntoView({ block: "nearest" });
  }, [chosen, there, inPlace]);
  return (
    <section className="paper-list" aria-label="文献">
      {inPlace ? <h3>文献</h3> : null}
      {counts ? (
        <Narrowed
          filter={filter}
          total={counts.total}
          unsuccessful={counts.unsuccessful}
          onNarrow={narrow}
        />
      ) : null}
      {query.isPending ? <Skeleton label="正在读取文献" rows={5} /> : null}
      {filter && counts && !papers.length ? (
        <p className="process-note">
          {"via" in filter ? "没有由此来源获取的文献" : "没有未成功的文献"}
        </p>
      ) : null}
      <ul ref={list}>
        {papers.map((paper) => {
          const { text, tone } = paperState(
              paper,
              kind,
              watched.has(paper.literature_id ?? ""),
            ),
            { target_id: target } = paper,
            current = chosen === target;
          // Not known where it stands in line, or stopped with the service.
          const spent =
            paper.elapsed_ms === null
              ? null
              : paper.elapsed_ms +
                (paper.state === "running"
                  ? Math.max(0, now - query.dataUpdatedAt)
                  : 0);
          return (
            <li key={target} data-open={(inPlace && current) || undefined}>
              <button
                type="button"
                aria-current={current || undefined}
                {...(inPlace ? { "aria-expanded": current } : {})}
                data-paper={target}
                onClick={() => {
                  onPress?.(target);
                  select(inPlace && current ? null : target);
                }}
              >
                <strong>
                  <RichTitle parts={metadataTitleParts(paper.title)} />
                </strong>
                <span data-tone={tone}>{text}</span>
                {paper.state === "queued" ||
                paper.skipped ||
                spent === null ? null : (
                  <small>{duration(spent)}</small>
                )}
              </button>
              {current ? unfolded : null}
            </li>
          );
        })}
      </ul>
      {query.hasNextPage ? (
        <Button
          variant="text"
          size="compact"
          className="paper-list-more"
          isPending={query.isFetchingNextPage}
          onPress={async () => {
            await query.fetchNextPage();
          }}
        >
          更多文献
        </Button>
      ) : null}
    </section>
  );
}

/** What the list is narrowed to, and the way out of it. */
function Narrowed({
  filter,
  total,
  unsuccessful,
  onNarrow,
}: {
  filter: PaperFilter;
  total: number;
  unsuccessful: number;
  onNarrow: (filter: PaperFilter) => void;
}) {
  if (filter && "via" in filter)
    return (
      <Checkbox isSelected onChange={() => onNarrow(null)}>
        只看由{" "}
        {filter.via === "browser" ? BROWSER_WORK : sourceName(filter.via)}{" "}
        获取的
      </Checkbox>
    );
  const some = unsuccessful > 0 && unsuccessful < total && total > 8;
  return filter || some ? (
    <Checkbox
      isSelected={!!filter}
      onChange={(only) => onNarrow(only ? { unsuccessful: true } : null)}
    >
      只看未成功的 {unsuccessful.toLocaleString()} 篇
    </Checkbox>
  ) : null;
}
