import type { FullTextPage } from "@sciretriever/contracts";
import { expect, it, vi } from "vitest";
import type { TranslatedPages } from "../src/app/features/reader/translation/translated-pages.js";
import { createPageGrowth } from "../src/app/features/reader/translation/use-page-growth.js";

/** Pages read from a translation that is `at` far, each reply held until let go. */
function fixture() {
  let pages: ReadonlyMap<number, FullTextPage> = new Map();
  const held: (() => void)[] = [],
    renewed: number[][] = [],
    state = { at: "a", hold: false, open: true, selected: Promise.resolve() };
  const layouts = {
    known: () => true,
    renew: (list: readonly number[]) => {
      renewed.push([...list]);
      return Promise.resolve(() => undefined);
    },
  } as unknown as TranslatedPages;
  const growth = createPageGrowth({
    layouts: () => (state.open ? layouts : null),
    signal: () => new AbortController().signal,
    readPage: async (index) => {
      const at = state.at;
      if (state.hold) await new Promise<void>((go) => held.push(go));
      return { page_index: index, at } as unknown as FullTextPage;
    },
    setPages: (change) => (pages = change(pages)),
    free: () => state.selected,
  });
  return {
    growth,
    state,
    renewed,
    letGo: () => held.splice(0).forEach((go) => go()),
    at: (n: number) => (pages.get(n) as { at?: string } | undefined)?.at,
  };
}

it("reads the pages in view again as the translation grows, the others when they show, and none twice (ADR 0089)", async () => {
  const f = fixture();
  f.growth.refresh([1], "a");
  f.growth.begin([0, 1, 2]);
  for (const n of [0, 1, 2]) f.growth.read(n, "a");
  f.growth.refresh([1, 2], "a");
  expect(f.renewed).toEqual([]);
  // Page 4 has no text to translate; it is never asked for.
  f.state.at = "b";
  f.growth.refresh([1, 4], "b");
  await vi.waitFor(() => expect(f.at(0)).toBe("b"));
  expect(f.renewed).toEqual([[1]]);
  f.growth.refresh([3], "b");
  await vi.waitFor(() => expect(f.at(2)).toBe("b"));
  expect(f.renewed).toEqual([[1], [3]]);
});

it("ends on the last growth, though it came while the page was being read", async () => {
  const f = fixture();
  f.growth.refresh([1], "a");
  f.growth.begin([0]);
  // The first read was asked for before the translation was finished.
  f.state.at = "b";
  f.growth.refresh([1], "b");
  expect(f.renewed).toEqual([]);
  f.growth.read(0, "a");
  await vi.waitFor(() => expect(f.at(0)).toBe("b"));
  // And so does a renewal.
  f.state.hold = true;
  f.state.at = "c";
  f.growth.refresh([1], "c");
  await vi.waitFor(() => expect(f.renewed).toHaveLength(2));
  f.state.at = "d";
  f.growth.refresh([1], "d");
  f.state.hold = false;
  await new Promise((go) => setTimeout(go));
  f.letGo();
  await vi.waitFor(() => expect(f.at(0)).toBe("d"));
  expect(f.renewed).toHaveLength(3);
});

it("says the layouts kept are old when it grew while the pages were closed", () => {
  const f = fixture();
  f.growth.refresh([1], "a");
  expect(f.growth.opening()).toBe(false);
  f.state.open = false;
  f.growth.refresh([1], "a");
  expect(f.growth.opening()).toBe(false);
  f.growth.refresh([1], "b");
  expect(f.growth.opening()).toBe(true);
  expect(f.growth.opening()).toBe(false);
});

it("leaves a page as it is while text is selected on it, then puts on what came", async () => {
  const f = fixture();
  f.growth.refresh([1], "a");
  f.growth.begin([0]);
  f.growth.read(0, "a");
  let letGo!: () => void;
  f.state.selected = new Promise<void>((done) => (letGo = done));
  f.state.at = "b";
  f.growth.refresh([1], "b");
  await vi.waitFor(() => expect(f.renewed).toEqual([[1]]));
  // It grows again meanwhile.
  f.growth.refresh([1], "c");
  await new Promise((done) => setTimeout(done, 20));
  expect(f.at(0)).toBeUndefined();
  f.state.at = "c";
  letGo();
  await vi.waitFor(() => expect(f.at(0)).toBe("c"));
  expect(f.renewed).toEqual([[1], [1]]);
});
