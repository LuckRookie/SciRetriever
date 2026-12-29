import type { IntakeBatchSummary } from "@sciretriever/contracts";
import { openBatchPhase } from "./intake-progress.js";
import { PHASE_WORDS, type IntakePhase } from "./intake-words.js";
import type { ProgressItem } from "./progress.js";
import type { ResultPart } from "./task-text.js";

const n = (value: number) => value.toLocaleString();
type Count = ProgressItem["count"];

/** An import among the tasks (page specs “任务”): its step, or what it came to. */
export function batchText(
  batch: IntakeBatchSummary,
  { stopped, here, sent }: { stopped: boolean; here: boolean; sent: Count },
): {
  readonly phase: IntakePhase;
  readonly parts: readonly ResultPart[];
  readonly count: Count;
} {
  const phase = stopped && !here ? "interrupted" : openBatchPhase(batch, here);
  const { counts, recognition, progress } = batch;
  if (phase === "sending" || phase === "recognizing" || phase === "importing") {
    const count =
      phase === "sending"
        ? sent
        : phase === "recognizing"
          ? recognition && {
              done: recognition.recognized,
              total: recognition.total,
            }
          : progress && {
              done: progress.processed_items,
              total: progress.total_items,
            };
    return {
      phase,
      parts: [
        {
          text: count?.total
            ? `${PHASE_WORDS[phase]} ${n(count.done)} / ${n(count.total)}`
            : PHASE_WORDS[phase],
        },
      ],
      count: count ?? null,
    };
  }
  const taken = batch.state === "withdrawn" ? 0 : counts.hits;
  const broken = phase === "failed" || phase === "interrupted";
  return {
    phase,
    parts: [
      ...(taken ? [{ text: `已入库 ${n(taken)} 篇` }] : []),
      ...(broken
        ? [
            {
              text: stopped ? "文件未传完，网页已关闭" : PHASE_WORDS[phase],
              tone: "problem" as const,
            },
          ]
        : phase === "completed"
          ? taken
            ? []
            : [{ text: "未入库" }]
          : [{ text: PHASE_WORDS[phase] }]),
      ...(counts.conflicts
        ? [
            {
              text: `${n(counts.conflicts)} 项冲突`,
              tone: "problem" as const,
            },
          ]
        : []),
    ],
    count: null,
  };
}
/** Under way: its row says how long it has been, not when it began. */
export const batchRuns = (phase: IntakePhase) =>
  phase === "sending" || phase === "recognizing" || phase === "importing";
