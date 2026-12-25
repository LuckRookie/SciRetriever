import { describe, expect, it } from "vitest";
import {
  activeLive,
  liveShort,
  livePhrase,
} from "../src/app/data/live-steps.js";
import {
  liveSteps,
  paperElapsed,
  stepLines,
} from "../src/app/features/tasks/run-steps.js";

const T0 = Date.parse("2026-12-15T08:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
/**
 * A step row as task-run reads it: its time summed over its tries, and each
 * try's working interval in seconds from T0 (`null` end: still at work).
 */
const step = (
  name: string,
  status: "running" | "done",
  spent: number,
  intervals: [number, number | null][],
) => ({
  asset_id: "asset-1",
  step: name,
  status,
  reason: null,
  elapsed_ms: spent * 1000,
  updated_at: at(intervals.at(-1)?.[1] ?? intervals.at(-1)?.[0] ?? 0),
  intervals: intervals.map(([from, to]) => ({
    started_at: at(from),
    ended_at: to === null ? null : at(to),
  })),
});
const paper = (steps: ReturnType<typeof step>[]) => ({
  status: "analysis",
  steps,
  archive: { schema_version: 2, steps: [] },
});

/**
 * Batch review 2026-12-15 M09 and its second reading: a paper's time is the
 * union of its steps' real working intervals, so steps run together count
 * once, a pause counts nothing and a reused step adds nothing.
 */
describe("a paper's time in its task", () => {
  it("counts a translation 0–20 s and its alignment 10–30 s as 30 s, moving evenly", () => {
    const both = paper([
      step("translate", "running", 0, [[0, null]]),
      step("align", "running", 0, [[10, null]]),
    ]);
    expect(paperElapsed(both, T0 + 18_000, true)).toBe(18_000);
    const ended = paper([
      step("translate", "done", 20, [[0, 20]]),
      step("align", "done", 20, [[10, 30]]),
    ]);
    expect(paperElapsed(ended, T0 + 99_000, false)).toBe(30_000);
  });
  it("reads 40, 40, then 50 s across a pause that reuses two finished steps (report-2 data)", () => {
    // Layers 0–10, translation 10–30, alignment 20–40; paused until 100 s.
    const paused = paper([
      step("layers", "done", 10, [[0, 10]]),
      step("translate", "done", 20, [[10, 30]]),
      step("align", "done", 20, [[20, 40]]),
    ]);
    expect(paperElapsed(paused, T0 + 40_000, false)).toBe(40_000);
    // Resumed at 100 s: the first two reused (no new interval), the
    // alignment at work again.
    const resumed = paper([
      step("layers", "done", 10, [[0, 10]]),
      step("translate", "done", 20, [[10, 30]]),
      step("align", "running", 20, [
        [20, 40],
        [100, null],
      ]),
    ]);
    expect(paperElapsed(resumed, T0 + 100_000, true)).toBe(40_000);
    const done = paper([
      step("layers", "done", 10, [[0, 10]]),
      step("translate", "done", 20, [[10, 30]]),
      step("align", "done", 30, [
        [20, 40],
        [100, 110],
      ]),
    ]);
    expect(paperElapsed(done, T0 + 200_000, false)).toBe(50_000);
  });
  it("adds the summed time of a step recorded without intervals, as it is", () => {
    const old = paper([
      { ...step("parse", "done", 29, []), updated_at: at(29) },
      step("arrange", "done", 10, [[29, 39]]),
    ]);
    expect(paperElapsed(old, T0, false)).toBe(39_000);
  });
  it("names both steps at work, on the paper's row and in the task's line", () => {
    const both = paper([
      step("translate", "running", 0, [[0, null]]),
      step("align", "running", 0, [[10, null]]),
    ]);
    const lives = liveSteps(stepLines(both, false));
    expect(livePhrase(lives, T0 + 18_000)).toBe("正在翻译 · 正在对应译文");
    expect(liveSteps(stepLines(both, true))).toEqual([]);
    const active = activeLive({
      title: "并行的文献",
      step: "translate",
      started_at: at(0),
      pages: null,
      steps: [
        { step: "translate", pages: null },
        { step: "align", pages: null },
      ],
    });
    expect(active.lives.map(liveShort)).toEqual(["翻译", "对应译文"]);
    // A server from before `steps` names one.
    expect(
      activeLive({ title: "旧", step: "arrange", started_at: at(0) }).lives.map(
        liveShort,
      ),
    ).toEqual(["整理"]);
  });
});
