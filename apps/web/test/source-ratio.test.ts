import { expect, it } from "vitest";
import { percent } from "../src/app/features/tasks/source-ratio.js";

it("reads a zero denominator as no sample, never as 0%", () => {
  expect(percent({ numerator: 0, denominator: 0, ratio: null })).toBe("无样本");
  expect(percent({ numerator: 1, denominator: 400, ratio: 0.0025 })).toBe(
    "<1%",
  );
  expect(percent(null)).toBe("—");
});
