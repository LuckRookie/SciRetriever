/**
 * How far a task is, in the words every place writes it with: “进行中”, the
 * task list, a task's details (page specs “进行中”, “任务”).
 */
import {
  PARSER_PAUSE_NOTE,
  parserPaused,
  parseTask,
  taskStateLabel,
} from "./tasks.js";

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : {};

/**
 * The papers whose full text is published, as “全文 n” after a task's count
 * (page specs “任务”; technical 04 6.5 “两道”): only on a task that reports
 * it (an archive build) and only when it says more than the count, that is,
 * when it differs from the papers done in both lanes.
 */
function publishedCount(progress: unknown, done: number): number | null {
  const value =
    progress && typeof progress === "object"
      ? (progress as Json).published
      : undefined;
  return typeof value === "number" && Number.isFinite(value) && value !== done
    ? value
    : null;
}
/**
 * The papers translated so far, on a parse task that translates (ADR 0089);
 * null on every other.
 */
function translatedCount(job: Json): number | null {
  const value = object(job.progress).translated;
  return parseTask(job) && typeof value === "number" && Number.isFinite(value)
    ? value
    : null;
}
/**
 * How far a task over several papers is, as every place writes it. Papers
 * parsed and translated go through two lanes: “全文 8 · 已译 5 / 20”, the
 * bar by the papers translated. Any other task: “5 / 20”, with “全文 n”
 * after it where the full texts published differ. Null without a total or
 * over a single target, which has no count worth a bar.
 */
export function taskCount(job: Json): {
  done: number;
  total: number;
  published?: number;
  text?: string;
} | null {
  const value = object(job.progress);
  const total = Number(value.total),
    done = Number(value.done);
  if (!(Number.isFinite(total) && Number.isFinite(done) && total > 1))
    return null;
  const translated = translatedCount(job);
  if (translated !== null) {
    const shown = Math.min(translated, total),
      published = Math.min(Number(value.published) || 0, total);
    return {
      done: shown,
      total,
      text: `全文 ${published.toLocaleString()} · 已译 ${shown.toLocaleString()} / ${total.toLocaleString()}`,
    };
  }
  const count = Math.min(done, total),
    published = publishedCount(value, count);
  return published === null
    ? { done: count, total }
    : { done: count, total, published };
}
/**
 * A target's stage while it runs, as “进行中” writes it (page specs: a
 * single-paper task by its stage, “排队 → 获取中 …”).
 */
const TARGET_STAGES: Readonly<Record<string, string>> = {
  queued: "排队中",
  acquisition: "正在获取",
  parsing: "正在解析 PDF",
  analysis: "正在处理",
  literature: "正在保存结果",
};
/**
 * What a running target is doing, from its detail: “正在解析 PDF”, then
 * “全文可读，正在翻译 12 / 40 段” (the target's `translation`: how many
 * paragraphs there are and how many are done). Null for a stage that is no
 * work of its own.
 */
export function targetPhrase(target: Json): string | null {
  const stage = String(target.stage);
  if (stage !== "translating") return TARGET_STAGES[stage] ?? null;
  const { units, translated } = object(target.translation);
  return typeof units === "number" && units > 0
    ? `全文可读，正在翻译 ${(Number(translated) || 0).toLocaleString()} / ${units.toLocaleString()} 段`
    : "全文可读，正在翻译";
}
/** A task's stage from the list: queued, paused, or running (detail says more). */
export const taskStage = (job: Json) =>
  job.status === "queued"
    ? "排队中"
    : job.status === "running"
      ? "进行中"
      : parserPaused(job)
        ? PARSER_PAUSE_NOTE
        : taskStateLabel(job);
