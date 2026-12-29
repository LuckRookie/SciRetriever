import type { IntakeBatchSummary } from "@sciretriever/contracts";
import { openBatchPhase } from "./intake-progress.js";
import { PHASE_WORDS, type IntakePhase } from "./intake-words.js";

/**
 * A batch told in one line wherever batches are listed (page specs “添加文
 * 献 · 最近添加”, “批次记录”, “任务 · 已结束”): what it is called, what came
 * of it, and what of that asks for a look.
 */
interface BatchLine {
  readonly phase: IntakePhase;
  /** The name, a paper's title when `literature`. */
  readonly name: string;
  readonly literature: boolean;
  readonly tail?: string;
  /** Beside the name: the years or the direction of a search. */
  readonly note?: string;
  readonly result?: string;
  readonly problem?: string;
  readonly aside?: string;
  readonly progress: { readonly done: number; readonly total: number } | null;
}

const n = (value: number) => value.toLocaleString();
const joined = (parts: readonly (string | false | 0)[]) =>
  parts.filter(Boolean).join(" · ") || undefined;
const DIRECTIONS = {
  references: "参考文献",
  "cited-by": "被引文献",
} as const;

/** A day's open batch (网页收藏, 补充文件): each item is taken in as it comes. */
export const isDayBatch = (batch: IntakeBatchSummary) =>
  batch.confirmation === "per-item";
/** Papers a batch has put into the library, or found for the pool. */
export const takenIn = (batch: IntakeBatchSummary) =>
  batch.state === "withdrawn" ? 0 : batch.counts.hits;
/** Named lines not taken in, to be written again once the batch has ended. */
export const unmatchedLines = (batch: IntakeBatchSummary) =>
  batch.state === "finished" ? (batch.lines?.unmatched ?? 0) : 0;

/** “全部有 PDF”, “有 PDF 3 · 待获取 9”, “PDF 待获取 12”: zeros left out. */
function pdfWords({ pdf }: IntakeBatchSummary): string | false {
  if (pdf.pending === 0 && pdf.unavailable === 0) return "全部有 PDF";
  if (!pdf.has_pdf) return pdf.pending > 0 && `PDF 待获取 ${n(pdf.pending)}`;
  return `有 PDF ${n(pdf.has_pdf)}${pdf.pending ? ` · 待获取 ${n(pdf.pending)}` : ""}`;
}

function named(
  batch: IntakeBatchSummary,
): Pick<BatchLine, "name" | "literature" | "tail" | "note"> {
  const { kind, label, request, counts } = batch;
  if (batch.renamed) return { name: label, literature: false };
  if (kind === "topic") {
    const years =
      request.year_from || request.year_to
        ? `${request.year_from ?? ""}–${request.year_to ?? ""}`
        : undefined;
    return {
      name: request.query ?? label,
      literature: false,
      ...(years ? { note: years } : {}),
    };
  }
  if (kind === "citation")
    return {
      // The service writes the direction after the seed's title.
      name: label.replace(/ · (?:references|cited-by|both)$/u, ""),
      literature: true,
      note: request.direction
        ? DIRECTIONS[request.direction]
        : "参考文献与被引文献",
    };
  if (batch.first_title) {
    const papers = counts.hits,
      count = papers || (batch.lines?.total ?? 0);
    return {
      name: batch.first_title,
      literature: papers > 0,
      ...(count > 1 ? { tail: `等 ${n(count)} ${papers ? "篇" : "行"}` } : {}),
    };
  }
  // The day stands in the time column already.
  return {
    name: isDayBatch(batch) ? label.replace(/ \d{4}-\d{2}-\d{2}$/u, "") : label,
    literature: false,
  };
}

/** What a batch still under way is doing, with its count. */
function working(
  batch: IntakeBatchSummary,
  phase: IntakePhase,
  sent: BatchLine["progress"],
): Pick<BatchLine, "result" | "problem" | "aside" | "progress"> {
  const { lines, recognition, progress: written } = batch;
  if (phase === "interrupted")
    return {
      problem: batch.file_items
        ? `已上传 ${n(batch.file_items)} 个文件后中断`
        : "上传文件中途中断",
      progress: null,
    };
  const progress =
    phase === "sending"
      ? sent
      : phase === "recognizing"
        ? lines
          ? { done: lines.settled, total: lines.total }
          : recognition && {
              done: recognition.recognized,
              total: recognition.total,
            }
        : written && {
            done: written.processed_items,
            total: written.total_items,
          };
  const counted = progress && progress.total > 0 ? progress : null;
  return {
    result: counted
      ? `${PHASE_WORDS[phase]} ${n(counted.done)} / ${n(counted.total)}`
      : PHASE_WORDS[phase],
    ...(phase === "discovering" && batch.counts.hits
      ? { aside: `已命中 ${n(batch.counts.hits)} 篇` }
      : {}),
    progress: counted,
  };
}

/** What a batch that has ended came to; no “已完成”, the numbers say it. */
function ended(
  batch: IntakeBatchSummary,
  phase: IntakePhase,
): Pick<BatchLine, "result" | "problem" | "aside" | "progress"> {
  const { counts } = batch;
  const stopped =
    phase === "failed" || phase === "interrupted" ? PHASE_WORDS[phase] : false;
  if (phase === "withdrawn")
    return { result: PHASE_WORDS.withdrawn, progress: null };
  if (batch.kind === "topic" || batch.kind === "citation")
    return {
      result: joined([
        phase === "cancelled" && PHASE_WORDS.cancelled,
        counts.hits
          ? `命中 ${n(counts.hits)} 篇 · 文献池新增 ${n(counts.created)} 篇`
          : !stopped && phase !== "cancelled" && "无结果",
      ])!,
      ...(stopped ? { problem: stopped } : {}),
      progress: null,
    };
  const matched = counts.matched + counts.enriched,
    unmatched = unmatchedLines(batch);
  const problem = joined([
    stopped,
    unmatched && `${n(unmatched)} 行未识别`,
    counts.conflicts && `${n(counts.conflicts)} 项冲突`,
    !batch.lines && counts.rejected && `${n(counts.rejected)} 项未入库`,
  ]);
  const result = joined([
    phase === "cancelled" && PHASE_WORDS.cancelled,
    counts.hits
      ? `已入库 ${n(counts.hits)} 篇`
      : phase !== "cancelled" && !stopped && "未入库",
  ]);
  const aside = counts.hits
    ? joined([
        batch.kind !== "legacy" &&
          matched &&
          (matched === counts.hits ? "原已在库" : `${n(matched)} 篇原已在库`),
        counts.restored && `恢复 ${n(counts.restored)} 篇`,
        counts.possible_duplicates &&
          `疑似重复 ${n(counts.possible_duplicates)} 篇`,
        pdfWords(batch),
      ])
    : undefined;
  return {
    ...(result ? { result } : {}),
    ...(problem ? { problem } : {}),
    ...(aside ? { aside } : {}),
    progress: null,
  };
}

/**
 * `sent` is how far this page's own sending of the batch's files is; null
 * when it is not the one sending (`here` false), as after a reload.
 */
export function batchLine(
  batch: IntakeBatchSummary,
  {
    here,
    sent,
  }: { readonly here: boolean; readonly sent: BatchLine["progress"] },
): BatchLine {
  const phase =
    isDayBatch(batch) && batch.state === "running"
      ? "completed"
      : openBatchPhase(batch, here);
  const open =
    batch.state === "collecting" ||
    batch.state === "awaiting-confirmation" ||
    (batch.state === "running" && !isDayBatch(batch));
  return {
    phase,
    ...named(batch),
    ...(open ? working(batch, phase, sent) : ended(batch, phase)),
  };
}
/** Under way: its row says how long it has been, not when it began. */
export const isUnderWay = ({ phase }: Pick<BatchLine, "phase">) =>
  phase === "sending" ||
  phase === "recognizing" ||
  phase === "importing" ||
  phase === "discovering";
