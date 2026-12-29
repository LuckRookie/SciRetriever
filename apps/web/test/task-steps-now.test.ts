import { expect, it } from "vitest";
import {
  activeLive,
  livePhrase,
  liveShort,
} from "../src/app/data/live-steps.js";
import { stepsNow } from "../src/app/features/tasks/run-steps.js";

const T0 = Date.parse("2026-12-15T08:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
/** A step row as `task-run` reads it, begun `since` seconds after T0. */
const step = (name: string, status: "running" | "done", since = 0) => ({
  asset_id: "asset-1",
  step: name,
  status,
  updated_at: at(since),
});

it("names both steps at work, with the pages the proofreading has done", () => {
  const { live } = stepsNow({
    steps: [step("translate", "running"), step("align", "running", 10)],
    archive: { steps: [] },
  });
  expect(livePhrase([...live.values()], T0 + 18_000)).toBe(
    "正在翻译 · 正在对应译文",
  );
  const pages = stepsNow({
    steps: [step("parse", "done"), step("proofread", "running")],
    archive: {
      steps: [
        {
          ...step("proofread", "running"),
          pages: { accepted: 4, required: 18 },
        },
      ],
    },
  });
  expect(livePhrase([...pages.live.values()], null)).toBe(
    "正在校对 · 第 5 / 18 页",
  );
});

it("lists the steps still to come once, without those an earlier run had done", () => {
  const { coming } = stepsNow({
    steps: [
      step("parse", "done"),
      step("arrange", "running"),
      { ...step("layers", "done"), status: "pending" },
    ],
    archive: { steps: [step("metadata", "done")] },
  });
  expect(coming).toEqual([
    "proofread",
    "render",
    "references",
    "tags",
    "layers",
  ]);
});

it("reads the steps at work of an active paper, one from a server that names one", () => {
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
  expect(
    activeLive({ title: "旧", step: "arrange", started_at: at(0) }).lives.map(
      liveShort,
    ),
  ).toEqual(["整理"]);
});
