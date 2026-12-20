import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AcquirePdfCounts,
  AcquirePdfSelector,
  LibraryQuery,
  LibrarySort,
  LiteratureId,
} from "@sciretriever/contracts";
import {
  Button,
  Checkbox,
  Dialog,
  Disclosure,
  ErrorNotice,
  TextField,
} from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { previewAcquisition } from "../../data/intake-batches.js";
import { createTask } from "../../data/operations.js";
import {
  openPaperAction,
  paperSubject,
  trackTask,
} from "../../data/progress-tasks.js";
import { SORT_LABELS } from "../../data/library.js";
import { navigate } from "../../data/url.js";
import { useShell } from "../../shell/context.js";
import { randomId } from "../../../browser-platform.js";
import { errorMessage } from "../../strings.js";

/** Where the papers come from: picked rows, or a library filter taken whole. */
export type AcquireScope =
  | { kind: "literatures"; ids: readonly string[]; label: string }
  | {
      kind: "query";
      query: LibraryQuery;
      sort: LibrarySort;
      /** What the filter means to a person: batch name, terms, statuses. */
      label: string;
    };

/**
 * The preview read only the front of a large scope (`count_truncated`,
 * `scan_incomplete`): every count is a lower bound, and none found there
 * does not mean none in the whole scope.
 */
export const previewBounded = (counts: {
  count_truncated?: true;
  scan_incomplete?: true;
}) => counts.count_truncated === true || counts.scan_incomplete === true;

/** “Skipped” as a sentence, leaving out the empty reasons. */
export function skippedText(counts: AcquirePdfCounts) {
  const least = previewBounded(counts) ? "至少 " : "";
  const parts = [
    counts.skipped_has_pdf ? `${counts.skipped_has_pdf} 篇已有 PDF` : "",
    counts.skipped_unavailable
      ? `${counts.skipped_unavailable} 篇已标记没找到 PDF`
      : "",
    counts.over_limit ? `${counts.over_limit} 篇超出本次上限` : "",
  ].filter(Boolean);
  return parts.length ? parts.map((part) => least + part).join(" · ") : "无";
}

/** Get PDFs for a stated scope: the counts are read before anything is submitted. */
export function AcquireDialog({
  scope,
  onClose,
}: {
  scope: AcquireScope;
  onClose: () => void;
}) {
  const api = useApi(),
    shell = useShell(),
    queries = useQueryClient();
  const [key] = useState(randomId),
    [limitText, setLimitText] = useState(""),
    [limit, setLimit] = useState<number | null>(null),
    [attempts, setAttempts] = useState("1000"),
    [retries, setRetries] = useState("1"),
    [start, setStart] = useState(true),
    [task, setTask] = useState<string | null>(null);
  const guard = useRef(false);
  const limitInvalid =
    limitText.trim() !== "" &&
    !(/^\d+$/.test(limitText.trim()) && Number(limitText) >= 1);
  // The preview follows the cap only after typing settles.
  useEffect(() => {
    const timer = setTimeout(() => {
      if (limitInvalid) return;
      setLimit(limitText.trim() ? Number(limitText) : null);
    }, 300);
    return () => clearTimeout(timer);
  }, [limitText, limitInvalid]);
  const selector: AcquirePdfSelector =
    scope.kind === "query"
      ? { kind: "query", query: scope.query, sort: scope.sort, limit }
      : {
          kind: "literatures",
          literature_ids: [...new Set(scope.ids)] as LiteratureId[],
        };
  const preview = useQuery({
    queryKey: ["library", "acquire-preview", selector],
    queryFn: ({ signal }) => previewAcquisition(api, selector, signal),
    staleTime: 0,
    enabled: !task,
  });
  const counts = preview.data;
  const process = counts?.process ?? 0,
    bounded = !!counts && previewBounded(counts),
    // A cap reached is exact even when the scan stopped early.
    exact =
      !bounded || (selector.kind === "query" && selector.limit === process);
  const submit = useMutation({
    mutationFn: async () => {
      const create = () =>
        createTask(
          {
            api,
            signal: new AbortController().signal,
            notify: shell.notify,
            onTasksChanged: () => {
              void queries.invalidateQueries({ queryKey: ["tasks"] });
              void queries.invalidateQueries({ queryKey: ["library"] });
            },
          },
          {
            kind: "acquire-pdf",
            idempotency_key: key,
            selector,
            policy: {
              max_attempts: Number(attempts),
              max_retries: Number(retries),
            },
          },
          start,
        );
      // A started task is followed in “进行中”; a saved one waits there for
      // nobody until it is started on the task page.
      if (!start) return create();
      const ids = scope.kind === "query" ? [] : [...new Set(scope.ids)];
      return (await trackTask(
        {
          // One paper by its title; several, or a filter, by how many.
          ...(scope.kind === "literatures" && ids.length === 1
            ? paperSubject(
                "获取 PDF",
                ids,
                scope.label.startsWith("《") ? scope.label : null,
              )
            : {
                title: exact
                  ? `获取 PDF · ${(counts?.process ?? ids.length).toLocaleString()} 篇`
                  : "获取 PDF",
              }),
          stage: "排队中",
          kind: "acquire",
          literatureIds: ids,
        },
        create,
        {
          ending: () => ({
            result:
              ids.length === 1
                ? "已取得 PDF"
                : exact
                  ? `已处理 ${(counts?.process ?? ids.length).toLocaleString()} 篇`
                  : "已处理完范围内的文献",
            actions: ids.length === 1 ? [openPaperAction(ids[0]!)] : [],
          }),
        },
      ))!;
    },
    onSuccess: (id) => {
      setTask(id);
    },
    onSettled: () => {
      guard.current = false;
    },
  });
  return (
    <Dialog
      title="获取 PDF"
      isOpen
      onOpenChange={(open) => {
        if (!open && !submit.isPending) onClose();
      }}
      footer={
        task ? (
          <>
            <Button onPress={onClose}>关闭</Button>
            <Button
              variant="primary"
              onPress={() => {
                onClose();
                navigate(
                  { view: "task", task, literature: null },
                  { clearSource: true },
                );
              }}
            >
              查看任务
            </Button>
          </>
        ) : (
          <>
            <Button onPress={onClose} isDisabled={submit.isPending}>
              取消
            </Button>
            <Button
              variant="primary"
              isPending={submit.isPending}
              disabledReason={
                limitInvalid
                  ? "“本次最多”须为正整数，留空表示不限。"
                  : !counts
                    ? "正在核对范围…"
                    : process === 0 && !bounded
                      ? "范围内无待获取 PDF 的文献。"
                      : undefined
              }
              onPress={() => {
                if (guard.current) return;
                guard.current = true;
                submit.mutate();
              }}
            >
              {exact ? `获取 ${process.toLocaleString()} 篇` : "按完整范围获取"}
            </Button>
          </>
        )
      }
    >
      <div className="acquire-form">
        <AcquireCounts
          label={scope.label}
          query={scope.kind === "query"}
          pending={preview.isPending}
          counts={counts}
          exact={exact}
        />
        {preview.isError ? (
          <ErrorNotice
            message={errorMessage(preview.error)}
            onRetry={() => void preview.refetch()}
          />
        ) : null}
        {submit.isError ? (
          <ErrorNotice message={`任务未提交：${errorMessage(submit.error)}`} />
        ) : null}
        {task ? (
          <p role="status">任务已保存；执行进度与结果请查看任务。</p>
        ) : (
          <>
            {scope.kind === "query" ? (
              <div className="acquire-limit">
                <TextField
                  label="本次最多"
                  width="short"
                  value={limitText}
                  onChange={setLimitText}
                  placeholder="不限"
                  {...(limitInvalid
                    ? { errorMessage: "须为正整数，留空表示不限" }
                    : {})}
                />
                <span className="muted">
                  篇，按“{SORT_LABELS[scope.sort]}”顺序取靠前的
                </span>
              </div>
            ) : null}
            <p className="muted">
              将使用已配置的文献来源获取 PDF，必要时调用 Browser
              Agent；范围内的文献在提交时确定，此后入库的文献不会加入。
            </p>
            {/* Design core rule 9: rarely changed parameters, folded. */}
            <Disclosure title="高级选项">
              <div className="acquire-advanced">
                <TextField
                  label="尝试上限"
                  width="short"
                  value={attempts}
                  onChange={setAttempts}
                  description="每篇最多尝试的来源数。调小可更快结束，但可能漏掉靠后的来源。"
                />
                <TextField
                  label="重试上限"
                  width="short"
                  value={retries}
                  onChange={setRetries}
                  description="同一来源出错后的重试次数。调大可提高成功率，但耗时更长。"
                />
                <Checkbox
                  label="保存后立即执行"
                  isSelected={start}
                  onChange={setStart}
                />
              </div>
            </Disclosure>
          </>
        )}
      </div>
    </Dialog>
  );
}

/** The dialog's first block: the scope, how many are fetched and skipped. */
function AcquireCounts({
  label,
  query,
  pending,
  counts,
  exact,
}: {
  label: string;
  query: boolean;
  pending: boolean;
  counts: AcquirePdfCounts | undefined;
  /** False when the preview gives only a lower bound for the papers fetched. */
  exact: boolean;
}) {
  const process = counts?.process ?? 0;
  return (
    <>
      <dl className="acquire-scope">
        <dt>范围</dt>
        <dd>{label}</dd>
        <dt>处理</dt>
        <dd role="status">
          {pending ? (
            "正在核对…"
          ) : counts && !exact && process === 0 ? (
            "提交时确定"
          ) : counts ? (
            <>
              <b>
                {exact ? "" : "至少 "}
                {process.toLocaleString()} 篇
              </b>
              {query ? "尚无 PDF 的文献" : null}
            </>
          ) : (
            "—"
          )}
        </dd>
        <dt>跳过</dt>
        <dd className="acquire-skipped">
          {counts ? skippedText(counts) : "—"}
        </dd>
      </dl>
      {counts && previewBounded(counts) ? (
        <p className="muted" data-testid="acquire-bounded">
          {exact
            ? "范围较大，只核对了前一部分文献，跳过的篇数是下限。"
            : process === 0
              ? "范围较大，只核对了前一部分文献，其中暂时没有待获取 PDF 的；完整范围里可能还有，提交时按完整范围确定。"
              : "范围较大，只核对了前一部分文献，以上篇数是下限；提交时按完整范围确定。"}
        </p>
      ) : null}
    </>
  );
}
