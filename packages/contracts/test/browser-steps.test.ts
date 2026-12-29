import { expect, it } from "vitest";
import {
  browserFramePath,
  parseBrowserFrameRequest,
  parseBrowserSteps,
} from "../src/index.js";

const frame = "a".repeat(64);
const click = {
  seq: 2,
  at: "2026-12-29T00:00:00.000Z",
  actor: "agent",
  kind: "click-element",
  label: "View PDF",
  point: { x: 10, y: 20 },
  viewport: { width: 800, height: 600 },
  page_id: "p",
  document_generation: 1,
  observation_revision: 1,
  frame_seq: 1,
  session_id: "browser-1",
  frame,
};
const steps = {
  job_id: "job-1",
  literature_id: "lit-1",
  steps: [click],
  truncated: false,
};

it("reads the steps of one paper, each an activity record with its picture", () => {
  expect(parseBrowserSteps(steps)).toEqual(steps);
  expect(parseBrowserSteps(null)).toBeNull();
  for (const wrong of [
    { ...click, frame: "../../catalog" },
    { ...click, session_id: ".." },
    { ...click, typed: "private" },
    { ...click, viewport: undefined, point: { x: 1, y: 1 } },
  ])
    expect(() => parseBrowserSteps({ ...steps, steps: [wrong] })).toThrow();
});

it("names a picture only by ids that stay inside its directory", () => {
  expect(browserFramePath({ session_id: "browser-1", frame })).toBe(
    `/api/v1/query/browser-frames/browser-1/${frame}`,
  );
  for (const [session_id, name] of [
    ["..", frame],
    ["a/b", frame],
    ["a%2Fb", frame],
    ["", frame],
    ["browser-1", "..".padEnd(64, "a")],
    ["browser-1", `${frame}.jpg`],
    ["browser-1", frame.toUpperCase()],
  ])
    expect(() =>
      parseBrowserFrameRequest({ session_id, frame: name }),
    ).toThrow();
});
