import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkbenchView } from "@sciretriever/contracts";
import { ApiClient } from "../src/app/data/api.js";
import {
  invalidateMaterials,
  queryKeys,
  subscribeInvalidation,
} from "../src/app/data/query.js";
import { readNext } from "../src/app/data/search-evidence.js";

// How often changed materials have a search's evidence read again.
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const start = () => {
  const queries = new QueryClient();
  const times = () => queries.getQueryData(queryKeys.evidenceRevision) ?? 0;
  /** A read of some evidence that ends when it is told to. */
  const read = () => {
    let end = () => {};
    void queries.fetchQuery({
      queryKey: [...queryKeys.evidence, "read"],
      queryFn: () => new Promise<null>((done) => (end = () => done(null))),
    });
    return () => end();
  };
  return { change: () => invalidateMaterials(queries), times, read };
};
const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1000);

it("reads changes close to each other as one", async () => {
  const { change, times } = start();
  for (let n = 0; n < 4; n++) {
    change();
    await seconds(1);
  }
  expect(times()).toBe(0);
  await seconds(1);
  expect(times()).toBe(1);
  await seconds(60);
  expect(times()).toBe(1);
});

it("lets a read under way end first, then reads once more", async () => {
  const { change, times, read } = start();
  const end = read();
  change();
  await seconds(30);
  change();
  expect(times()).toBe(0);
  end();
  await seconds(1);
  expect(times()).toBe(1);
  await seconds(30);
  expect(times()).toBe(1);
});

it("waits no longer than a minute for a read that hangs", async () => {
  const { change, times, read } = start();
  read();
  change();
  await seconds(60);
  expect(times()).toBe(0);
  await seconds(6);
  expect(times()).toBe(1);
});

describe("what is read next", () => {
  const ids = Array.from({ length: 120 }, (_, i) => `paper ${i}`);
  const rows = new Map(ids.map((id) => [id, "words"]));
  const read = new Set<string>();
  const next = (from: number, to: number, underWay = 0) => {
    const group = readNext(
      rows,
      new Set(ids.slice(from, to)),
      (paper) => read.has(paper),
      underWay,
    );
    for (const paper of group) read.add(paper);
    return group.map((paper) => ids.indexOf(paper));
  };
  beforeEach(() => read.clear());

  it("is what is in sight, a few at a time, two reads at once", () => {
    expect(next(0, 12)).toEqual([0, 1, 2, 3, 4]);
    expect(next(0, 12, 1)).toEqual([5, 6, 7, 8, 9]);
    expect(next(0, 12, 2)).toEqual([]);
    expect(next(0, 12, 1)).toEqual([10, 11]);
    // The rest waits until all that is in sight is there.
    expect(next(0, 12, 1)).toEqual([]);
  });

  it("is then the rest of the fifty around, and what comes into sight before it", () => {
    for (let n = 0; n < 3; n++) next(0, 12);
    expect(next(0, 12)).toEqual(ids.slice(12, 27).map((_, i) => i + 12));
    expect(next(60, 63, 1)).toEqual([60, 61, 62]);
    while (next(0, 12).length);
    expect(read.size).toBe(53);
  });

  it("asks together only for papers found by the same words", () => {
    const mixed = new Map(
      ids.slice(0, 6).map((id, i) => [id, i < 2 ? "before" : "words"]),
    );
    const some = readNext(mixed, new Set(ids), () => false, 0);
    expect(some).toEqual(ids.slice(0, 2));
  });
});

it("takes the first Browser state it hears as what the page opened with, and refreshes for what changes after it or a lost connection", () => {
  const api = new ApiClient(),
    queries = new QueryClient();
  const refreshed = vi.spyOn(queries, "invalidateQueries");
  const dispose = subscribeInvalidation(api, queries);
  const hear = (receipt_id: string) => {
    api.view = {
      session_id: "session",
      candidates: [],
      session_outcome: { kind: "published", receipt_id },
    } as unknown as WorkbenchView;
    for (const listener of api.listeners) listener(api.view);
  };
  // An earlier session's result, there before the page was.
  hear("earlier");
  for (const listener of api.connectionListeners) listener(true);
  hear("earlier");
  expect(refreshed).not.toHaveBeenCalled();
  hear("new");
  const keys = () => refreshed.mock.calls.map(([filter]) => filter?.queryKey);
  expect(keys()).toContainEqual(queryKeys.library);
  expect(keys()).toContainEqual(queryKeys.tasks);
  refreshed.mockClear();
  hear("new");
  expect(refreshed).not.toHaveBeenCalled();
  for (const listener of api.connectionListeners) {
    listener(false);
    listener(true);
  }
  expect(keys()).toContainEqual(queryKeys.library);
  dispose();
});
