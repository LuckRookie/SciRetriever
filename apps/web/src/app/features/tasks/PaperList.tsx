import { useEffect, useRef, useState } from "react";
import type { TaskPaper, TaskSummary } from "@sciretriever/contracts";
import {
  Button,
  Checkbox,
  RichTitle,
  Skeleton,
} from "../../components/index.js";
import { metadataTitleParts } from "../../data/library.js";
import { duration } from "../../data/live-steps.js";
import { paperState } from "../../data/process-text.js";
import type { useTaskPapers } from "../../data/task-page.js";
import { useNow } from "../../data/use-now.js";

/**
 * The papers of a task (page specs “任务详情 · 文献”), those without success
 * first. On a phone it folds to the chosen one.
 */
export function PaperList({
  query,
  papers,
  kind,
  selected,
  watched,
  only,
  onOnly,
  onSelect,
}: {
  query: ReturnType<typeof useTaskPapers>;
  papers: readonly TaskPaper[];
  kind: TaskSummary["kind"];
  selected: string | null;
  watched: ReadonlySet<string>;
  /** Only those without success are listed. */
  only: boolean;
  onOnly: (only: boolean) => void;
  onSelect: (target: string) => void;
}) {
  const [folded, setFolded] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  const running = papers.some(({ state }) => state === "running"),
    now = useNow(running);
  const counts = query.data?.pages[0];
  // The row of the chosen one may come after it is chosen.
  const there = papers.some(({ target_id }) => target_id === selected);
  useEffect(() => {
    list.current
      ?.querySelector('[aria-current="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [selected, there]);
  const some =
    !!counts && counts.unsuccessful > 0 && counts.unsuccessful < counts.total;
  return (
    <section
      className="paper-list"
      aria-label="文献"
      data-folded={folded || undefined}
    >
      {counts && (only || (some && counts.total > 8)) ? (
        <Checkbox isSelected={only} onChange={onOnly}>
          只看未成功的 {counts.unsuccessful.toLocaleString()} 篇
        </Checkbox>
      ) : null}
      {query.isPending ? <Skeleton label="正在读取文献" rows={5} /> : null}
      {only && counts && !papers.length ? (
        <p className="process-note">没有未成功的文献</p>
      ) : null}
      <ul ref={list}>
        {papers.map((paper) => {
          const { text, tone } = paperState(
            paper,
            kind,
            watched.has(paper.literature_id ?? ""),
          );
          const spent =
            paper.elapsed_ms +
            (paper.state === "running"
              ? Math.max(0, now - query.dataUpdatedAt)
              : 0);
          return (
            <li key={paper.target_id}>
              <button
                type="button"
                aria-current={selected === paper.target_id || undefined}
                data-paper={paper.target_id}
                onClick={() => {
                  setFolded(true);
                  onSelect(paper.target_id);
                }}
              >
                <strong>
                  <RichTitle parts={metadataTitleParts(paper.title)} />
                </strong>
                <span data-tone={tone}>{text}</span>
                {paper.state === "queued" || paper.skipped ? null : (
                  <small>{duration(spent)}</small>
                )}
              </button>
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
      <Button
        variant="text"
        size="compact"
        className="paper-list-unfold"
        aria-expanded={!folded}
        onPress={() => setFolded(!folded)}
      >
        {folded
          ? `全部 ${(counts?.total ?? papers.length).toLocaleString()} 篇`
          : "收起"}
      </Button>
    </section>
  );
}
