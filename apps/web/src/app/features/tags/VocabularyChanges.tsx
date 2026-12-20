import { useInfiniteQuery } from "@tanstack/react-query";
import { Button, Disclosure, ErrorNotice } from "../../components/index.js";
import { archiveQuery } from "../../data/archive.js";
import { useApi } from "../../data/query.js";
import { record } from "../../data/wire.js";
import { errorMessage, serviceMessage, shortTime } from "../../strings.js";

const OPERATIONS: Readonly<Record<string, string>> = {
  create: "新建",
  merge: "合并",
  promote: "收入词表",
  "set-parent": "调整层级",
  "set-category": "修改类别",
  "edit-definition": "修改定义",
  rename: "修改名称",
  "set-lock": "修改锁定",
  undo: "撤销",
};
const ACTORS: Readonly<Record<string, string>> = {
  tagging: "自动添加标签",
  consolidation: "词表整理",
  manual: "人工",
  backfill: "标签回溯",
};

/** 词表变更日志 (page specs “词表”), folded under the list. */
export function VocabularyChanges({
  busy,
  onUndo,
}: {
  busy: boolean;
  /** Reads what undoing this change would also undo, then asks. */
  onUndo: (version: unknown) => void;
}) {
  const api = useApi();
  const changes = useInfiniteQuery({
    queryKey: ["tags", "changes"],
    initialPageParam: 0,
    queryFn: async ({ signal, pageParam }) => {
      const result = await archiveQuery(
        api,
        "tags",
        { operation: "changes", request: { since: pageParam, limit: 100 } },
        signal,
      );
      if (!Array.isArray(result))
        throw new Error("词表变更记录无效，请刷新后重试");
      return result.map((v) => record(v, "change"));
    },
    getNextPageParam: (p) =>
      p.length === 100 ? Number(p.at(-1)!.version) : undefined,
  });
  return (
    <Disclosure title="词表变更日志">
      {changes.error ? (
        <ErrorNotice message={errorMessage(changes.error)} />
      ) : null}
      {changes.data?.pages
        .flatMap((p) => p)
        .map((c) => (
          <article
            aria-label={`词表变更 ${c.version}`}
            className="archive-field"
            key={String(c.version)}
          >
            <strong>
              第 {Number(c.version)} 版 ·{" "}
              {OPERATIONS[String(c.op)] ?? String(c.op)}
            </strong>
            <p>
              <time dateTime={String(c.created_at)}>
                {shortTime(c.created_at)}
              </time>
            </p>
            <p>
              {c.actor === "tagging"
                ? serviceMessage("archive-tagging")
                : String(c.reason)}{" "}
              · {ACTORS[String(c.actor)] ?? String(c.actor)} · 影响{" "}
              {Number(c.affected_literatures)} 篇
            </p>
            <Button
              isDisabled={c.undone_by !== null || c.op === "undo" || busy}
              onPress={() => onUndo(c.version)}
            >
              查看撤销影响
            </Button>
          </article>
        ))}
      {changes.hasNextPage ? (
        <Button onPress={() => changes.fetchNextPage().then(() => {})}>
          加载更多变更
        </Button>
      ) : null}
    </Disclosure>
  );
}
