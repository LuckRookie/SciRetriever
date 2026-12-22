import {
  parseIndexRefreshStatus,
  parseStrictJsonValue,
  type IndexRefreshStatus,
  type LibraryCounts,
} from "@sciretriever/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { Button, CopyDiagnostics } from "../../components/index.js";
import type { ApiClient } from "../../data/api.js";
import { queryKeys, useApi } from "../../data/query.js";
import { pacedInterval } from "../../data/polling.js";
import { record } from "../../data/wire.js";
import { errorMessage, retrievalStrings as t } from "../../strings.js";
import { progress } from "../../data/progress.js";
import { navigate } from "../../data/url.js";
import "./evidence.css";

/** The index operations use the maintenance CSRF contract in both hosted and independent entries. */
async function maintain(
  api: ApiClient,
  operation: string,
  request: unknown,
  signal?: AbortSignal,
) {
  const session = await api.read("/api/v1/maintenance/session", signal);
  if (session.protocol_version !== 1 || typeof session.csrf !== "string")
    throw new Error("维护会话无效，请刷新页面后重试");
  const response = await api.fetch(`/api/v1/maintenance/${operation}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Sciretriever-Protocol-Version": "1",
      "X-Sciretriever-Csrf": session.csrf,
    },
    body: JSON.stringify({ protocol_version: 1, request }),
    ...(signal ? { signal } : {}),
  });
  const value = record(
    parseStrictJsonValue(
      await boundedBytes(response, response.ok ? 1300 * 1024 : 8192),
    ),
    "maintenance response",
  );
  if (value.protocol_version !== 1)
    throw new Error("维护返回的数据无效，请刷新后重试");
  if (!response.ok)
    throw new Error(
      typeof value.reason === "string"
        ? value.reason
        : String(value.code ?? "维护请求未完成，请重试"),
    );
  return value;
}
async function boundedBytes(
  response: Response,
  limit: number,
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("维护响应无效");
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error("维护响应过大");
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Which index the shown results were read from. */
type AnswerIndex = "current" | "stale" | "missing" | "corrupt";
const statusKey = ["retrieval", "index-status"] as const;
export const working = (status: IndexRefreshStatus) =>
  status.status === "scheduled" || status.status === "running";
/** Polls the index state while this page is open; React Query stops on unmount. */
export function useIndexStatus(answer: AnswerIndex | null) {
  const api = useApi();
  return useQuery({
    queryKey: statusKey,
    queryFn: async ({ signal }) =>
      parseIndexRefreshStatus(
        (await api.query("index-status", {}, signal)).result,
      ),
    refetchInterval: (query) => {
      const status = query.state.data;
      // An index that is catching up changes within seconds; a current one
      // only changes when something else publishes.
      return pacedInterval(
        query,
        (status && working(status)) || answer === "stale" ? 2000 : 30000,
      );
    },
    refetchOnWindowFocus: true,
  });
}
/**
 * Queues a background rebuild and shows its accepted status at once; the
 * rebuild is followed in “进行中” with its papers done / total until the
 * index is updated or fails (page specs “进行中”), whichever page is open.
 */
export function useRebuildIndex() {
  const api = useApi(),
    queries = useQueryClient();
  return async () => {
    const item = progress.start({
      title: "重建全文索引",
      stage: "排队中",
      kind: "index",
    });
    try {
      queries.setQueryData(
        statusKey,
        parseIndexRefreshStatus(
          (
            await maintain(api, "rebuild-index", {
              kind: "rebuild",
              background: true,
            })
          ).result,
        ),
      );
    } catch (error) {
      progress.fail(item, `启动失败：${errorMessage(error)}`);
      throw error;
    }
    void followRebuild(api, queries, item);
  };
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Reads the index state until the rebuild ends; each wait doubles a slow read. */
async function followRebuild(
  api: ReturnType<typeof useApi>,
  queries: ReturnType<typeof useQueryClient>,
  item: string,
) {
  let wait = 2000;
  for (;;) {
    await pause(wait);
    const started = Date.now();
    let status: IndexRefreshStatus;
    try {
      status = parseIndexRefreshStatus(
        (await api.query("index-status", {})).result,
      );
    } catch {
      wait = Math.min(30_000, wait * 2);
      continue;
    }
    wait = Math.max(2000, Math.min(30_000, (Date.now() - started) * 2));
    queries.setQueryData(statusKey, status);
    if (working(status)) {
      progress.update(item, {
        stage: status.status === "running" ? "正在重建" : "排队中",
        count: status.progress ?? null,
      });
      continue;
    }
    if (status.status === "failed")
      progress.fail(item, "重建未完成", [
        { label: "重试", run: () => void retryRebuild(api, queries) },
      ]);
    else
      progress.finish(item, "全文索引已重建", [
        {
          label: "打开文献库",
          run: () => navigate({ view: "lib", literature: null }),
        },
      ]);
    return;
  }
}
async function retryRebuild(
  api: ReturnType<typeof useApi>,
  queries: ReturnType<typeof useQueryClient>,
) {
  const item = progress.start({
    title: "重建全文索引",
    stage: "排队中",
    kind: "index",
  });
  try {
    await maintain(api, "rebuild-index", { kind: "rebuild", background: true });
  } catch (error) {
    progress.fail(item, `启动失败：${errorMessage(error)}`);
    return;
  }
  void followRebuild(api, queries, item);
}
/**
 * Rewrites the library search rows with the current text rule (technical 04
 * §9.7), only when asked; the reply comes once every row is written.
 */
export function useRewriteLibrarySearch() {
  const api = useApi(),
    queries = useQueryClient();
  const [state, setState] = useState<
    | { kind: "idle" }
    | { kind: "running" }
    | { kind: "done"; count: number }
    | { kind: "failed"; message: string }
  >({ kind: "idle" });
  const run = async () => {
    setState({ kind: "running" });
    try {
      const result = record(
        (await maintain(api, "rebuild-library-search", { kind: "rebuild" }))
          .result,
        "result",
      );
      setState({ kind: "done", count: Number(result.literatures) || 0 });
    } catch (error) {
      setState({ kind: "failed", message: errorMessage(error) });
    } finally {
      void queries.invalidateQueries({ queryKey: statusKey });
    }
  };
  return { state, run };
}
/** "X / Y 篇" for a running rebuild, or "" before the source count is known. */
export function rebuildProgress(status: IndexRefreshStatus) {
  return status.progress
    ? `已处理 ${status.progress.done.toLocaleString("zh-CN")} / ${status.progress.total.toLocaleString("zh-CN")} 篇`
    : "";
}
/**
 * Marks the index state an answer was read against: the server's last
 * finish time, compared as text so client clocks play no part.
 */
function useIndexMark() {
  const queries = useQueryClient();
  return () => {
    const mark =
      queries.getQueryData<IndexRefreshStatus>(statusKey)?.finished_at ?? null;
    void queries.invalidateQueries({ queryKey: statusKey });
    return mark;
  };
}

/**
 * The index's line under the title of a search (page specs “索引状态”), from
 * what the search's counts say of the index they were read from. The state of
 * the index itself is asked for only here, while a search is shown.
 */
export function SearchIndexLine({
  counts,
}: {
  counts: LibraryCounts | undefined;
}) {
  const queries = useQueryClient(),
    mark = useIndexMark();
  const places = counts?.match_in_counts;
  const answer: AnswerIndex | null = !places
    ? null
    : places.passage.match_index_unavailable
      ? "missing"
      : places.all.match_index_stale
        ? "stale"
        : "current";
  const status = useIndexStatus(answer).data;
  const [read, setRead] = useState<string | null>(null);
  useEffect(() => {
    if (counts) setRead(mark());
    // Once for each answer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [counts]);
  return (
    <>
      <IndexLine
        status={status}
        answer={answer}
        mark={read}
        onSearchAgain={() => {
          void queries.invalidateQueries({ queryKey: ["library"] });
          void queries.invalidateQueries({ queryKey: queryKeys.evidence });
        }}
      />
      {[
        // An index that is there and could not be read this once; one that is
        // missing or damaged has its own line above.
        answer === "missing" && status?.index_state === "ready"
          ? t.textIndexUnavailable
          : null,
        places?.result.match_index_unavailable
          ? t.resultIndexUnavailable
          : null,
      ].map((text) =>
        text ? (
          <p
            key={text}
            role="status"
            className="retrieval-index"
            data-tone="problem"
          >
            {text}
          </p>
        ) : null,
      )}
    </>
  );
}
/** One line, shown only while the full-text index is not current. */
function IndexLine({
  status,
  answer,
  mark,
  onSearchAgain,
}: {
  status: IndexRefreshStatus | undefined;
  /** Index of the shown results, null before the first search. */
  answer: AnswerIndex | null;
  /** `useIndexMark()` taken when the shown results arrived. */
  mark: string | null;
  onSearchAgain: () => void;
}) {
  const api = useApi(),
    queries = useQueryClient(),
    rebuild = useRebuildIndex(),
    library = useRewriteLibrarySearch();
  const canMaintain = !!api.workspace.capabilities.maintenance;
  // A finished update the shown results have not seen yet.
  const caughtUp = status?.status === "updated" && status.finished_at !== mark;
  // Older servers omit index_state; until the index catches up, the last
  // answer still tells missing and corrupt apart.
  const state =
    status?.index_state ??
    (caughtUp || answer === null || answer === "current" || answer === "stale"
      ? "ready"
      : answer);
  const accept = (value: unknown) => {
    queries.setQueryData(statusKey, parseIndexRefreshStatus(value));
  };
  let text: string | null = null,
    action: ReactNode = null,
    tone: "work" | "problem" | "done" = "work";
  if (status && working(status) && status.operation === "rebuild") {
    const done = rebuildProgress(status),
      progress = done && `，${done}`;
    text =
      state === "ready"
        ? `正在重建全文索引${progress}。期间仍可检索，完成后自动生效。`
        : `正在建立全文索引${progress}。可离开本页，完成后自动生效。`;
  } else if (state === "missing") {
    tone = "problem";
    text = canMaintain ? t.indexMissingBuild : t.indexMissing;
    if (canMaintain)
      action = (
        <Button size="compact" onPress={rebuild}>
          建立索引
        </Button>
      );
  } else if (state === "corrupt") {
    tone = "problem";
    text = "全文索引已损坏，重建后可恢复检索。";
    if (canMaintain)
      action = (
        <Button
          size="compact"
          confirm={{
            title: "重建全文索引？",
            description: t.indexCorruptRebuild,
            confirmLabel: "重建索引",
          }}
          onPress={rebuild}
        >
          重建索引
        </Button>
      );
  } else if (status?.rule_current === false) {
    // Spec 9.7: an index built by an older rule, or for another translation
    // language, is not called current; a rebuild brings it up to date.
    tone = "problem";
    text =
      status.rule_reason === "translation-language"
        ? t.languageChanged
        : t.ruleOld;
    if (canMaintain)
      action = (
        <Button
          size="compact"
          confirm={{
            title: t.rebuildTitle,
            description: t.rebuildDescription,
            confirmLabel: t.rebuild,
          }}
          onPress={rebuild}
        >
          {t.rebuild}
        </Button>
      );
  } else if (status && working(status)) {
    const pending = status.pending_literatures;
    text = pending
      ? `全文索引正在更新，另有 ${pending.toLocaleString("zh-CN")} 篇的最新内容暂不可检索。`
      : "全文索引正在更新，最近变化的文献暂不可检索到最新内容。";
  } else if (status?.status === "failed") {
    tone = "problem";
    text =
      "全文索引上次更新未完成，最近变化的文献暂不可检索到最新内容；其余内容仍可检索。";
    if (canMaintain)
      action = (
        <Button
          size="compact"
          onPress={async () =>
            accept(
              (await maintain(api, "index-refresh", { kind: "refresh" }))
                .result,
            )
          }
        >
          重试更新
        </Button>
      );
    // Page specs “索引状态”: the reason code only through this copy.
    const failed = status;
    action = (
      <>
        {action}
        <CopyDiagnostics
          text={() =>
            [
              `index_status: ${failed.status}`,
              `reason: ${failed.technical_details.code ?? "—"}`,
              `requested_revision: ${failed.requested_revision ?? "—"}`,
              `indexed_revision: ${failed.indexed_revision ?? "—"}`,
              `finished_at: ${failed.finished_at ?? "—"}`,
            ].join("\n")
          }
        />
      </>
    );
  } else if (answer === "stale" && !caughtUp) {
    // The server schedules the catch-up when it sees the gap; the next poll
    // shows it running.
    text = "全文索引正在更新，最近变化的文献暂不可检索到最新内容。";
  }
  // The index caught up after the shown results were read from an older one.
  if (!text && caughtUp && answer !== null && answer !== "current") {
    tone = "done";
    text = "全文索引已更新。";
    action = (
      <Button size="compact" onPress={onSearchAgain}>
        重新检索
      </Button>
    );
  }
  // The library search's own rule, on a line of its own (spec 9.7).
  const libraryOld = status?.library_search_rule_current === false;
  const libraryText =
    library.state.kind === "running"
      ? t.libraryRewriting
      : library.state.kind === "done"
        ? t.libraryRewritten(library.state.count)
        : library.state.kind === "failed"
          ? `${t.libraryFailed}${library.state.message}`
          : libraryOld
            ? t.libraryOld
            : null;
  const libraryLine = libraryText ? (
    <p
      role="status"
      className="retrieval-index"
      data-tone={
        library.state.kind === "done"
          ? "done"
          : library.state.kind === "running"
            ? "work"
            : "problem"
      }
      data-testid="retrieval-library-index"
    >
      <span>{libraryText}</span>
      {canMaintain &&
      (library.state.kind === "running" ||
        (libraryOld && library.state.kind !== "done")) ? (
        <Button
          size="compact"
          isPending={library.state.kind === "running"}
          confirm={{
            title: t.libraryRewriteTitle,
            description: t.libraryRewriteDescription,
            confirmLabel: t.libraryRewrite,
          }}
          onPress={library.run}
        >
          {t.libraryRewrite}
        </Button>
      ) : null}
    </p>
  ) : null;
  if (!text) return libraryLine;
  return (
    <>
      <p
        role="status"
        className="retrieval-index"
        data-tone={tone}
        data-testid="retrieval-index"
      >
        <span>{text}</span>
        {action}
      </p>
      {libraryLine}
    </>
  );
}
