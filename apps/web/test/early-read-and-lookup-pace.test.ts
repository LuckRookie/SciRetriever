import { describe, expect, it } from "vitest";
import type { IntakeBatch } from "@sciretriever/contracts";
import { batchReadMs } from "../src/app/features/intake/batch-reads.js";
import {
  betterLevel,
  readablePhrase,
} from "../src/app/features/tasks/RunReadable.js";

/** Page specs “进行中”: what a running parse says can be read already. */
describe("a paper readable before its run ends", () => {
  it("says a draft, then a proofread text, and never goes back to a draft", () => {
    expect(betterLevel(null, null)).toBe(null);
    expect(betterLevel(null, "draft")).toBe("draft");
    expect(betterLevel("draft", "proofread")).toBe("proofread");
    // A newer draft made the default while the paper is parsed again.
    expect(betterLevel("proofread", "draft")).toBe("proofread");
    // A read that failed or found no text keeps what was seen.
    expect(betterLevel("draft", null)).toBe("draft");
    expect(readablePhrase("draft")).toBe("可以先读：未校对的全文");
    expect(readablePhrase("proofread")).toBe("可以先读：已校对的全文");
  });
});

/** Page specs “添加文献 · 指定文献”: the first seconds read every half second. */
describe("a batch page's reads", () => {
  const batch = (
    state: IntakeBatch["state"],
    format: string,
    kind: IntakeBatch["kind"] = "import",
  ) => ({ state, kind, request: { format } }) as unknown as IntakeBatch;
  const since = 1_000_000;
  it("reads a named-lines batch at work every 500 ms for 10 seconds, then every 3 seconds", () => {
    for (const state of [
      "collecting",
      "awaiting-confirmation",
      "running",
    ] as const) {
      expect(batchReadMs(batch(state, "lookup"), since, since)).toBe(500);
      expect(batchReadMs(batch(state, "lookup"), since, since + 9_999)).toBe(
        500,
      );
      expect(batchReadMs(batch(state, "lookup"), since, since + 10_000)).toBe(
        3000,
      );
    }
  });
  it("keeps other batches at the usual pace and stops every batch once it ended", () => {
    expect(batchReadMs(batch("collecting", "bibtex"), since, since)).toBe(3000);
    expect(batchReadMs(batch("running", "lookup", "topic"), since, since)).toBe(
      3000,
    );
    for (const state of ["finished", "cancelled", "withdrawn"] as const)
      expect(batchReadMs(batch(state, "lookup"), since, since)).toBe(false);
    // Not read yet: the usual pace until the batch says what it is.
    expect(batchReadMs(undefined, since, since)).toBe(3000);
  });
});
