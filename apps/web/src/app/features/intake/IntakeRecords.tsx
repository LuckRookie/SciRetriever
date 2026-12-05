import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { IntakeBatchSummary } from "@sciretriever/contracts";
import {
  Button,
  EmptyState,
  ErrorNotice,
  TextField,
} from "../../components/index.js";
import { useApi } from "../../data/query.js";
import {
  renameIntakeBatch,
  useIntakeBatches,
} from "../../data/intake-batches.js";
import { initiator, intakeRoute } from "../../data/imports.js";
import { filesOf } from "../../data/intake-mode.js";
import { batchPhase, PHASE_WORDS } from "../../data/intake-words.js";
import { confirmBatch, openDecisions } from "../../data/intake-progress.js";
import { openBatch } from "../library/Folders.js";
import { navigate } from "../../data/url.js";
import { errorMessage, shortTime } from "../../strings.js";
import { BatchBadge, Counts, PartsBar } from "./batch-parts.js";

/** What the batch covered, in a few words: years, direction, file, sources. */
export function requestText(batch: IntakeBatchSummary) {
  const r = batch.request;
  const years =
    r.year_from || r.year_to ? `${r.year_from ?? ""}–${r.year_to ?? ""}` : "";
  return [
    years,
    r.direction ? (r.direction === "references" ? "参考文献" : "被引文献") : "",
    r.file_name ?? "",
    r.providers?.length ? r.providers.join("、") : "",
  ].filter(Boolean);
}
export function timeText(batch: IntakeBatchSummary) {
  if (batch.kind !== "legacy") return shortTime(batch.created_at);
  return `${shortTime(batch.created_at)} 起`;
}
/** Who started it; the batch formed from earlier papers names that instead. */
export function startedBy(batch: IntakeBatchSummary) {
  return batch.kind === "legacy"
    ? "迁移前已有，没有逐次记录"
    : initiator(batch);
}
/** “新增 · 已在库 · 恢复 · 冲突 · 等你决定 · 未接纳”, zeros left out. */
export const recordCounts = (c: IntakeBatchSummary["counts"]) =>
  [
    ["新增", c.created],
    ["已在库", c.matched + c.enriched],
    ["恢复", c.restored],
    ["冲突", c.conflicts],
    [PHASE_WORDS.deciding, c.pending_decision],
    ["未接纳", c.rejected],
  ] as const;
/** “有 PDF n · 待获取 n”, zeros left out; “全部有 PDF” when all have one. */
export function pdfSentence(batch: IntakeBatchSummary) {
  const pdf = batch.pdf;
  if (pdf.pending === 0 && pdf.unavailable === 0) return "全部有 PDF";
  return [
    pdf.has_pdf ? `有 PDF ${pdf.has_pdf.toLocaleString()}` : "",
    pdf.pending ? `待获取 ${pdf.pending.toLocaleString()}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Every intake batch, one kind of row whoever started it (page specs “入库
 * 记录”), newest first a page at a time; refreshed while one is open.
 */
export function IntakeRecords({
  highlight,
  submitting = false,
}: {
  highlight: string | null;
  submitting?: boolean;
}) {
  const batches = useIntakeBatches(submitting);
  const items = batches.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <section className="intake-records" aria-labelledby="intake-records-title">
      <h2 id="intake-records-title">批次记录</h2>
      {batches.isError ? (
        <ErrorNotice
          message={errorMessage(batches.error)}
          onRetry={() => void batches.refetch()}
        />
      ) : batches.isPending ? (
        <p role="status">正在读取批次记录…</p>
      ) : items.length ? (
        <ol className="intake-record-list">
          {items.map((batch) => (
            <Record
              key={batch.batch_id}
              batch={batch}
              open={batch.batch_id === highlight}
            />
          ))}
        </ol>
      ) : (
        <EmptyState
          title="还没有批次记录"
          description="用上方的检索、文件、Zotero 或网页带进文献后，每一批都会在这里留下一条记录。"
        />
      )}
      {batches.hasNextPage ? (
        <Button
          variant="text"
          isPending={batches.isFetchingNextPage}
          onPress={() => void batches.fetchNextPage()}
        >
          加载更早的记录
        </Button>
      ) : null}
    </section>
  );
}

function Record({ batch, open }: { batch: IntakeBatchSummary; open: boolean }) {
  const api = useApi(),
    queries = useQueryClient();
  const [editing, setEditing] = useState(false),
    [name, setName] = useState(batch.label);
  const rename = useMutation({
    mutationFn: (label: string | null) =>
      renameIntakeBatch(api, batch.batch_id, label),
    onSuccess: () => {
      setEditing(false);
      void queries.invalidateQueries({
        queryKey: ["library", "intake-batches"],
      });
    },
  });
  const legacy = batch.kind === "legacy";
  return (
    <li className="intake-record" data-open={open || undefined}>
      <div className="intake-record-main">
        {editing ? (
          <form
            className="intake-record-rename"
            onSubmit={(event) => {
              event.preventDefault();
              if (name.trim()) rename.mutate(name.trim());
            }}
          >
            <TextField
              label="批次名称"
              value={name}
              onChange={setName}
              maxLength={120}
            />
            <Button
              type="submit"
              variant="primary"
              isPending={rename.isPending}
            >
              保存
            </Button>
            {batch.renamed ? (
              <Button
                variant="text"
                isDisabled={rename.isPending}
                onPress={() => rename.mutate(null)}
              >
                恢复默认名
              </Button>
            ) : null}
            <Button
              variant="text"
              onPress={() => {
                setName(batch.label);
                setEditing(false);
              }}
            >
              取消
            </Button>
          </form>
        ) : (
          <div className="intake-record-title">
            {/* The name is the row's title and opens the batch. */}
            <button
              type="button"
              className="intake-record-name"
              aria-label={`打开批次：${batch.label}`}
              onClick={() => navigate({ session: batch.batch_id })}
            >
              {batch.label}
            </button>
            {!legacy ? (
              <Button
                variant="text"
                size="compact"
                className="intake-record-edit"
                aria-label={`改名：${batch.label}`}
                onPress={() => setEditing(true)}
              >
                改名
              </Button>
            ) : null}
          </div>
        )}
        {rename.isError ? (
          <ErrorNotice message={errorMessage(rename.error)} />
        ) : null}
        <div className="intake-record-meta">
          {[timeText(batch), startedBy(batch), ...requestText(batch)].join(
            " · ",
          )}
        </div>
      </div>
      <RecordSide batch={batch} />
    </li>
  );
}

/**
 * The row's state and what follows it (page specs “批次记录”): line 1 is
 * the state in the words “进行中” uses, in a column of its own, then one
 * sentence of counts; line 2, at the right, the PDF sentence (and bar, for
 * more than one) only when the batch has members, and only the buttons
 * that apply, 取消 and 停止 asked once. Placed on the row's grid
 * (pages.css).
 */
function RecordSide({ batch }: { batch: IntakeBatchSummary }) {
  const api = useApi(),
    queries = useQueryClient();
  const phase = batchPhase(batch);
  // A withdrawn batch has nothing left in the library to look at.
  const members = phase === "withdrawn" ? 0 : batch.counts.hits;
  const files =
    phase === "sending" || phase === "recognizing" || phase === "confirming"
      ? filesOf(batch.batch_id)
      : null;
  const changed = () => {
    void queries.invalidateQueries({ queryKey: ["library"] });
  };
  const cancel = async () => {
    await api.call(intakeRoute(batch.batch_id, "cancel"), {});
    changed();
  };
  const pdf = batch.pdf;
  return (
    <div className="intake-record-side">
      <div className="intake-record-state">
        <BatchBadge batch={batch} />
        <span className="intake-record-counts">
          {files ? (
            `${files.toLocaleString()} 个文件`
          ) : (
            <Counts items={recordCounts(batch.counts)} />
          )}
          {batch.source_failures ? (
            <span className="intake-record-quiet">
              {batch.source_failures} 个来源未完整返回
            </span>
          ) : null}
        </span>
      </div>
      <div className="intake-record-next">
        {members > 0 ? (
          <span className="intake-record-pdf">
            {members > 1 ? (
              <PartsBar
                total={members}
                label={`有 PDF ${pdf.has_pdf} 篇，没找到 PDF ${pdf.unavailable} 篇，待获取 ${pdf.pending} 篇`}
                parts={[
                  { part: "has", tone: "pdf", value: pdf.has_pdf },
                  {
                    part: "unavailable",
                    tone: "other",
                    value: pdf.unavailable,
                  },
                ]}
              />
            ) : null}
            {pdfSentence(batch)}
          </span>
        ) : null}
        <span className="intake-record-actions">
          {phase === "confirming" ? (
            <Button
              variant="text"
              size="compact"
              onPress={() =>
                confirmBatch(api, batch.batch_id, batch.label, changed)
              }
            >
              确认
            </Button>
          ) : null}
          {phase === "sending" ||
          phase === "recognizing" ||
          phase === "confirming" ? (
            <Button
              variant="text"
              size="compact"
              confirm={{
                title: "取消这次导入？",
                description: "交来的文件删除，文献库里什么也不留。",
                scope: batch.label,
                confirmLabel: "取消导入",
              }}
              onPress={cancel}
            >
              取消
            </Button>
          ) : null}
          {phase === "importing" || phase === "discovering" ? (
            <Button
              variant="text"
              size="compact"
              confirm={{
                title: "停止这一批？",
                description: "已经入库的文献留下，其余的不再入库。",
                scope: batch.label,
                confirmLabel: "停止",
              }}
              onPress={cancel}
            >
              停止
            </Button>
          ) : null}
          {phase === "deciding" ? (
            <Button
              variant="text"
              size="compact"
              onPress={() => openDecisions(batch.batch_id)}
            >
              决定
            </Button>
          ) : null}
          {members > 0 ? (
            <Button
              variant="text"
              size="compact"
              aria-label={`在文献库查看：${batch.label}`}
              onPress={() => openBatch(batch.batch_id)}
            >
              查看
            </Button>
          ) : null}
        </span>
      </div>
    </div>
  );
}
