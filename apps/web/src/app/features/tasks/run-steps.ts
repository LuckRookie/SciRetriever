import { rows } from "../../data/archive.js";
import { metadataTitleParts } from "../../data/library.js";
import { record, type JsonRecord } from "../../data/wire.js";
import { archiveStrings, processorName } from "../../strings.js";
import type { TitlePart } from "../../../reading/title.js";
import { failureReason } from "./failure-words.js";
import { duration } from "./TaskSummary.js";

const count = new Intl.NumberFormat("zh-CN");

/** The archive's steps in the order they run; the last three only when this task ran them. */
const STEP_ORDER = [
  "parse",
  "arrange",
  "proofread",
  "render",
  "metadata",
  "references",
  "tags",
  "layers",
  "translate",
  "align",
];
const ON_REQUEST = new Set(["layers", "translate", "align"]);
/** Steps that call a model; the rest are named without a time (page specs). */
const MODEL_STEPS = new Set([
  "arrange",
  "proofread",
  "metadata",
  "tags",
  "layers",
  "translate",
  "align",
]);
/** `translate-ja` is a translation like any other. */
const canonical = (step: unknown) =>
  String(step).replace(/^(translate|align)-.+$/u, "$1");
const SEVERITY = ["failed", "running", "pending", "unavailable", "done"];
/** A step as “正在 …” says it, where its own name is a noun (“译文对应”). */
const LIVE_NAMES: Readonly<Record<string, string>> = {
  render: "发布全文",
  metadata: "补全书目",
  references: "关联引用",
  tags: "标注标签",
  align: "对应译文",
};
/** Where the step running now is (page specs “进行中”). */
interface LiveStep {
  /** The step's own name, “校订”, without its page count. */
  readonly name: string;
  /** Pages accepted and pages to do, for a step that goes page by page. */
  readonly pages: { readonly done: number; readonly total: number } | null;
  /** When this try of the step began: its row is written once as it starts. */
  readonly since: number | null;
}
interface StepView {
  readonly step: string;
  readonly name: string;
  readonly text: string;
  readonly status: string;
  readonly failed: boolean;
  /** Set on the one step that is running; null on the others. */
  readonly live: LiveStep | null;
}
/**
 * Each material's steps for this task: what ran here (task steps, with the
 * time this task spent), else whether an earlier result was reused, and
 * why a step stopped. No call counts or tokens (design core rule 8).
 */
export function stepLines(
  item: JsonRecord,
  ended: boolean,
): { asset: string; steps: StepView[] }[] {
  const ran = rows(item, "steps"),
    current =
      item.archive && item.status !== "skipped"
        ? rows(record(item.archive, "archive steps"), "steps")
        : [];
  const assets = [
    ...new Set([...ran, ...current].map((s) => String(s.asset_id))),
  ];
  return assets.map((asset) => {
    const mine = ran.filter((s) => String(s.asset_id) === asset),
      saved = current.filter((s) => String(s.asset_id) === asset);
    const order = item.archive
      ? STEP_ORDER
      : [...new Set(mine.map((s) => canonical(s.step)))];
    const steps: StepView[] = [];
    for (const step of order) {
      const runs = mine.filter((s) => canonical(s.step) === step),
        last = saved.find((s) => canonical(s.step) === step);
      if (ON_REQUEST.has(step) && !runs.length) continue;
      const status =
        SEVERITY.find((value) => runs.some((s) => s.status === value)) ?? null;
      const elapsed = runs.reduce(
        (sum, s) => sum + (Number(s.elapsed_ms) || 0),
        0,
      );
      const pages = last?.pages ? record(last.pages, "pages") : null;
      const stop = last?.stop ? record(last.stop, "stop") : null;
      const plain: string =
        archiveStrings.steps[step as keyof typeof archiveStrings.steps] ??
        "处理";
      let name = plain;
      if (step === "proofread" && pages && Number(pages.required) > 0)
        name = `校订（${count.format(Number(pages.required))} 页）`;
      let text = "",
        failed = false;
      if (status === "failed") {
        failed = true;
        const reason = runs.find((s) => s.reason)?.reason ?? last?.reason;
        text = stop
          ? `已停止：${failureReason(String(stop.code))}${typeof stop.page_index === "number" ? `（第 ${stop.page_index + 1} 页）` : ""}`
          : failureReason(reason ? String(reason) : null);
      } else if (status === "unavailable")
        text = last?.reason ? failureReason(String(last.reason)) : "暂不可用";
      else if (status === "running")
        text =
          pages && Number(pages.required) > 0
            ? `进行中 ${Number(pages.accepted)} / ${Number(pages.required)} 页`
            : "进行中";
      else if (status === "pending") text = ended ? "未运行" : "等待";
      else if (status === "done")
        text =
          elapsed <= 0
            ? "复用"
            : MODEL_STEPS.has(step)
              ? duration(elapsed)
              : "";
      // Not run by this task: an earlier result is reused, or it never ran.
      else if (
        last?.status === "done" ||
        (step === "parse" && (saved.length > 0 || mine.length > 0))
      )
        text = "复用";
      else text = ended ? "未运行" : "等待";
      if (
        step === "proofread" &&
        pages &&
        Number(pages.unreviewed) > 0 &&
        !failed
      ) {
        name = "校订";
        text = `长文档，未逐页校对（${count.format(Number(pages.unreviewed))} 页）`;
      }
      steps.push({
        step,
        name,
        text,
        status: status ?? (text === "复用" ? "done" : "pending"),
        failed,
        live:
          status === "running" && !ended
            ? {
                name: LIVE_NAMES[step] ?? plain,
                pages:
                  pages && Number(pages.required) > 0
                    ? {
                        done: Number(pages.accepted),
                        total: Number(pages.required),
                      }
                    : null,
                since: started(runs),
              }
            : null,
      });
    }
    return { asset, steps };
  });
}

/** The running row's last write is its start (a running step is saved once, as it begins). */
function started(runs: readonly JsonRecord[]): number | null {
  const at = Date.parse(
    String(runs.find((s) => s.status === "running")?.updated_at),
  );
  return Number.isNaN(at) ? null : at;
}

/**
 * The steps one paper is on now, in whichever of its materials: usually one,
 * two when its second lane runs a translation and its alignment together.
 */
export function liveSteps(parts: ReturnType<typeof stepLines>): LiveStep[] {
  return parts.flatMap((part) =>
    part.steps.flatMap((s) => (s.live ? [s.live] : [])),
  );
}

/** Page n of the step: the accepted pages and one, never past the last. */
const page = (pages: NonNullable<LiveStep["pages"]>) =>
  Math.min(pages.done + 1, pages.total);

/**
 * “正在校订 · 第 5 / 18 页”, “正在整理 · 已 38 秒” (page specs “进行中”);
 * steps running together each said, without seconds: “正在翻译 · 正在对应译文”.
 */
export function livePhrase(lives: readonly LiveStep[], now: number): string {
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
  const spent = live.since === null ? 0 : now - live.since;
  return spent >= 1000
    ? `正在${live.name} · 已 ${duration(spent)}`
    : `正在${live.name}`;
}

/** “校订 5 / 18 页” or “整理”: a paper's step in the line of papers in progress. */
export function liveShort(live: LiveStep): string {
  return live.pages
    ? `${live.name} ${count.format(page(live.pages))} / ${count.format(live.pages.total)} 页`
    : live.name;
}

/**
 * One paper's time in this task (batch review 2026-12-15 M09): the union of
 * the real working intervals of its steps (task-run `intervals`, one per try,
 * none for a reused step), so steps that ran together count once and a pause
 * counts nothing; the open interval of a step at work (`running`) runs to
 * `now`. A step without intervals (recorded before them) adds its summed time,
 * and, at work, the time since it began.
 */
export function paperElapsed(
  item: JsonRecord,
  now: number,
  running: boolean,
): number {
  const spans: [number, number][] = [];
  let unplaced = 0;
  for (const s of rows(item, "steps")) {
    const intervals = Array.isArray(s.intervals)
      ? s.intervals.map((i) => record(i, "step interval"))
      : [];
    if (!intervals.length) {
      const since = Date.parse(String(s.updated_at));
      unplaced += Math.max(0, Number(s.elapsed_ms) || 0);
      if (running && s.status === "running" && !Number.isNaN(since))
        unplaced += Math.max(0, now - since);
      continue;
    }
    for (const i of intervals) {
      const from = Date.parse(String(i.started_at)),
        to =
          i.ended_at === null
            ? running && s.status === "running"
              ? now
              : NaN
            : Date.parse(String(i.ended_at));
      if (!Number.isNaN(from) && !Number.isNaN(to) && to > from)
        spans.push([from, to]);
    }
  }
  spans.sort((x, y) => x[0] - y[0]);
  let total = unplaced,
    end = -Infinity;
  for (const [from, to] of spans) {
    if (to <= end) continue;
    total += to - Math.max(from, end);
    end = to;
  }
  return total;
}

/**
 * A paper's title in the run, its sub- and superscripts read as the library
 * reads them (2-B7), or the processor's name for a run over many.
 */
export function runTitle(item: JsonRecord): TitlePart[] {
  const first = rows(item, "literatures")[0];
  return first?.title
    ? metadataTitleParts(first.title)
    : [item.processor ? processorName(String(item.processor)) : "文献处理"];
}

/** Every step of every material took an earlier result. */
export function allReused(parts: ReturnType<typeof stepLines>): boolean {
  return (
    parts.length > 0 &&
    parts.every((p) => p.steps.every((s) => s.text === "复用"))
  );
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
      const step = canonical(value.step),
        pages = value.pages ? record(value.pages, "pages") : null;
      return {
        name:
          LIVE_NAMES[step] ??
          archiveStrings.steps[step as keyof typeof archiveStrings.steps] ??
          "处理",
        pages:
          pages && Number(pages.required) > 0
            ? { done: Number(pages.accepted), total: Number(pages.required) }
            : null,
        since: i === 0 && !Number.isNaN(since) ? since : null,
      };
    }),
  };
}
