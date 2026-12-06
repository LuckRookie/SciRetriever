import type { BadgeStatus } from "../components/status.js";

/**
 * One set of words for an intake batch wherever it shows (design core “交互
 * 原则” 2; page specs “进行中” last bullet, “批次记录”): the “进行中” items,
 * the batch rows and the batch page header read their state from here.
 */
export type IntakePhase =
  | "sending"
  | "recognizing"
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
  sending: "正在上传文件",
  recognizing: "正在识别",
  importing: "正在入库",
  discovering: "正在发现",
  imported: "已入库",
  completed: "已完成",
  partial: "部分完成",
  failed: "失败",
  interrupted: "已中断",
  cancelled: "已取消",
  withdrawn: "已撤回",
};
/** Colour by design core rule 5: grey while working, the result once ended. */
export const PHASE_BADGES: Readonly<Record<IntakePhase, BadgeStatus>> = {
  sending: "running",
  recognizing: "running",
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

/** What a batch summary says of its phase. */
export interface PhaseOf {
  readonly batch_id: string;
  readonly kind?: string;
  readonly state: string;
  readonly result: string | null;
  readonly recognition?: { readonly state: string } | null;
}
/**
 * A batch's phase (ADR 0079: a batch runs to its end once started, with no
 * confirmation and no decisions): while it is collecting it is still being
 * sent, or recognized once a preview started that (06 2.1.6
 * `recognition`); a finished recognition is taken in by the service. A
 * batch kept as `awaiting-confirmation` from before reads the same way.
 */
export function batchPhase(batch: PhaseOf): IntakePhase {
  switch (batch.state) {
    case "collecting":
    case "awaiting-confirmation": {
      const recognition = batch.recognition?.state ?? null;
      return recognition === "running"
        ? "recognizing"
        : recognition === "done"
          ? "importing"
          : "sending";
    }
    case "running":
      return batch.kind === "topic" || batch.kind === "citation"
        ? "discovering"
        : "importing";
    case "finished":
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
