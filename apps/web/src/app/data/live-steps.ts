import { archiveStrings } from "../strings.js";
import type { ApiClient } from "./api.js";
import { archiveQuery, rows } from "./archive.js";
import { metadataTitleParts } from "./library.js";
import { record, type JsonRecord } from "./wire.js";
import type { TitlePart } from "../../reading/title.js";

/**
 * The step a paper is on while it is parsed, proofread and translated, in
 * one set of words for “进行中”, the task page and its rows (design core
 * “交互原则” 2).
 */
const count = new Intl.NumberFormat("zh-CN");

/** “38 秒”, “4 分 7 秒”, “1 小时 3 分”: as precise as a person needs. */
export function duration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const s = Math.round(ms / 1000);
  if (s < 1) return "不到 1 秒";
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} 分 ${s % 60} 秒` : `${m} 分`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} 小时 ${m % 60} 分` : `${h} 小时`;
}

/** `translate-ja` is a translation like any other. */
export const canonicalStep = (step: unknown) =>
  String(step).replace(/^(translate|align)-.+$/u, "$1");
/** A step's own name, “校对”. */
export const stepName = (step: string): string =>
  archiveStrings.steps[step as keyof typeof archiveStrings.steps] ?? "处理";
/** A step as “正在 …” says it, where its own name is a noun (“译文对应”). */
const LIVE_NAMES: Readonly<Record<string, string>> = {
  parse: "解析 PDF",
  render: "发布全文",
  metadata: "补全书目",
  references: "关联引用",
  tags: "标注标签",
  layers: "生成概览与脉络",
  align: "对应译文",
};
export const liveName = (step: string): string =>
  LIVE_NAMES[step] ?? stepName(step);
/** Where the step running now is (page specs “进行中”). */
export interface LiveStep {
  /** The step's own name, “校对”, without its page count. */
  readonly name: string;
  /** Pages accepted and pages to do, for a step that goes page by page. */
  readonly pages: { readonly done: number; readonly total: number } | null;
  /** When this try of the step began: its row is written once as it starts. */
  readonly since: number | null;
}

/** Page n of the step: the accepted pages and one, never past the last. */
const page = (pages: NonNullable<LiveStep["pages"]>) =>
  Math.min(pages.done + 1, pages.total);

/**
 * “正在校对 · 第 5 / 18 页”, “正在整理 · 已 38 秒” (page specs “进行中”);
 * steps running together each said, without seconds: “正在翻译 · 正在对应译文”.
 * `now` null leaves the seconds out, where the place counts its own.
 */
export function livePhrase(
  lives: readonly LiveStep[],
  now: number | null,
): string {
  const [live] = lives;
  if (!live) return "";
  if (lives.length > 1)
    return lives
      .map(
        (l) =>
          `正在${l.name}${l.pages ? ` 第 ${count.format(page(l.pages))} / ${count.format(l.pages.total)} 页` : ""}`,
      )
      .join(" · ");
  if (live.pages)
    return `正在${live.name} · 第 ${count.format(page(live.pages))} / ${count.format(live.pages.total)} 页`;
  const spent = live.since === null || now === null ? 0 : now - live.since;
  return spent >= 1000
    ? `正在${live.name} · 已 ${duration(spent)}`
    : `正在${live.name}`;
}

/** “校对 5 / 18 页” or “整理”: a paper's step in the line of papers in progress. */
export function liveShort(live: LiveStep): string {
  return live.pages
    ? `${live.name} ${count.format(page(live.pages))} / ${count.format(live.pages.total)} 页`
    : live.name;
}

/**
 * A target at work as task-run's first page names it for the whole task
 * (`active.items`): its title and every step it is on (`steps`; one `step`
 * from servers before them), the first one timed from when it began.
 */
export function activeLive(entry: JsonRecord): {
  title: TitlePart[];
  lives: LiveStep[];
} {
  const since = Date.parse(String(entry.started_at));
  const steps =
    Array.isArray(entry.steps) && entry.steps.length
      ? entry.steps.map((v) => record(v, "active step"))
      : [{ step: entry.step, pages: entry.pages }];
  return {
    title: metadataTitleParts(entry.title),
    lives: steps.map((value, i) => {
      const pages = value.pages ? record(value.pages, "pages") : null;
      return {
        name: liveName(canonicalStep(value.step)),
        pages:
          pages && Number(pages.required) > 0
            ? { done: Number(pages.accepted), total: Number(pages.required) }
            : null,
        since: i === 0 && !Number.isNaN(since) ? since : null,
      };
    }),
  };
}

/**
 * What a one-paper task is doing, in the words of its step (“正在校对 · 第
 * 5 / 18 页”), from its run; null before the first step and when the run
 * cannot be read: the caller then has the target's own stage.
 */
export async function readLiveStep(
  api: ApiClient,
  job: string,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const run = await archiveQuery(
      api,
      "task-run",
      { job_id: job, offset: 0, limit: 1 },
      signal,
    );
    const active = run ? record(run, "task run").active : null;
    const first = active ? rows(active)[0] : null;
    return (first && livePhrase(activeLive(first).lives, null)) || null;
  } catch {
    signal.throwIfAborted();
    // The stage alone then: the task's own page says what cannot be read.
    return null;
  }
}
