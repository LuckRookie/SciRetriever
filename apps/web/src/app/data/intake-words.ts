import type { BadgeStatus } from "../components/status.js";
import { confirmationOf, extrasOf } from "./intake-mode.js";

/**
 * One set of words for an intake batch wherever it shows (design core “交互
 * 原则” 2; page specs “进行中” last bullet, “批次记录”): the “进行中” items,
 * the batch rows and the batch page header read their state from here.
 */
export type IntakePhase =
  | "sending"
  | "recognizing"
  | "confirming"
  | "deciding"
  | "importing"
  | "discovering"
  | "imported"
  | "completed"
  | "partial"
  | "failed"
  | "interrupted"
  | "cancelled"
  | "withdrawn";
export const PHASE_WORDS: Readonly<Record<IntakePhase, string>> = {
  sending: "正在交文件",
  recognizing: "正在认篇",
  confirming: "等你确认",
  deciding: "等你决定",
  importing: "正在入库",
  discovering: "正在发现",
  imported: "已入库",
  completed: "完成",
  partial: "部分完成",
  failed: "失败",
  interrupted: "中断",
  cancelled: "已取消",
  withdrawn: "已撤回",
};
/** Colour by design core rule 5: grey while working, the pen while it waits for you. */
export const PHASE_BADGES: Readonly<Record<IntakePhase, BadgeStatus>> = {
  sending: "running",
  recognizing: "running",
  confirming: "pdf",
  deciding: "pdf",
  importing: "running",
  discovering: "running",
  imported: "completed",
  completed: "completed",
  partial: "partial",
  failed: "failed",
  interrupted: "failed",
  cancelled: "metadata",
  withdrawn: "metadata",
};
/** The phases a person is waiting on: no timer, the pen's rule. */
export const WAITING_PHASES: ReadonlySet<IntakePhase> = new Set([
  "confirming",
  "deciding",
]);

/** What a batch summary says of its phase. */
export interface PhaseOf {
  readonly batch_id: string;
  readonly kind?: string;
  readonly state: string;
  readonly result: string | null;
  readonly confirmation: string | null;
  readonly counts: { readonly pending_decision: number };
}
/**
 * A batch's phase: collecting is still sending files; recognition running
 * before confirmation is 正在认篇 (06 2.1.6 `recognition`); a batch
 * confirmed after recognition is taken in by the service once recognition
 * is done, and before any preview it is still being sent; a stopped
 * recognition, or a batch confirmed by a person, waits for you; a
 * confirmed batch with items left to decide waits for you.
 */
export function batchPhase(batch: PhaseOf): IntakePhase {
  switch (batch.state) {
    case "collecting":
      return "sending";
    case "awaiting-confirmation": {
      const recognition = extrasOf(batch.batch_id)?.recognition?.state;
      if (recognition === "running") return "recognizing";
      if (confirmationOf(batch) !== "after-recognition") return "confirming";
      return recognition === "done"
        ? "importing"
        : recognition === "cancelled"
          ? "confirming"
          : recognition === "idle"
            ? "sending"
            : // Without the field (an older service), it is being recognized.
              "recognizing";
    }
    case "running":
      return batch.kind === "topic" || batch.kind === "citation"
        ? "discovering"
        : "importing";
    case "finished":
      if (batch.counts.pending_decision > 0) return "deciding";
      return batch.result === "partial"
        ? "partial"
        : batch.result === "failed"
          ? "failed"
          : batch.result === "interrupted"
            ? "interrupted"
            : "completed";
    case "withdrawn":
      return "withdrawn";
    default:
      return "cancelled";
  }
}
export const phaseWord = (batch: PhaseOf) => PHASE_WORDS[batchPhase(batch)];
