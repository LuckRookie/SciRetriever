import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkbenchView } from "@sciretriever/contracts";
import { ApiClient } from "../src/app/data/api.js";
import {
  invalidateMaterials,
  queryKeys,
  subscribeInvalidation,
} from "../src/app/data/query.js";
import { readWith } from "../src/app/data/search-evidence.js";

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

it("looks at the other rows only for one that is still to be read", () => {
  const ids = Array.from({ length: 1000 }, (_, i) => `paper ${i}`),
    rows = new Map(ids.map((id) => [id, "words"]));
  const read = new Set<string>();
  let looks = 0,
    reports = 0,
    reads = 0;
  // 25 rows on screen each time, scrolled through to the end.
  for (let top = 0; top < 1000; top += 25)
    // Every read makes the rows on screen say it again.
    for (let again = true; again; ) {
      again = false;
      for (const id of ids.slice(top, top + 25)) {
        reports++;
        const group = readWith(id, rows, (paper) => {
          looks++;
          return read.has(paper);
        });
        for (const paper of group) read.add(paper);
        if (group.length) {
          reads++;
          again = true;
        }
      }
    }
  expect(read.size).toBe(1000);
  expect(reads).toBe(20);
  // One look for each report, and one at every row for each read.
  expect(looks).toBe(reports + reads * 1000);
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
