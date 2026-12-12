import { describe, expect, it } from "vitest";
import {
  parseLiteratureSearchItem,
  type LiteratureSearchItem,
} from "@sciretriever/contracts";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";
import {
  loadTabs,
  saveTabs,
  tabsOwner,
  type PaperTab,
} from "../src/app/shell/paper-tabs.js";
import {
  openQuotaWarnings,
  quotaWarningKey,
  type AccountUsage,
} from "../src/app/data/accounts.js";
import {
  previewSubject,
  searchSections,
} from "../src/app/features/library/shown.js";
import { retrievalRequest } from "../src/app/features/retrieval/request.js";

/**
 * State kept per account and actions bound to what is shown (review
 * 2026-12-12, F01 F07 F08 F12 F16).
 */
function memoryStorage() {
  const store = new Map<string, string>();
  const storage = {
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
  } as Storage;
  return { store, storage };
}
const tab = (id: string, title: string): PaperTab => ({
  id,
  title,
  mode: undefined,
  source: {},
});

describe("paper tabs per account (F01)", () => {
  const alice = (session: string) => `account:alice-id/web-session:${session}`;
  it("names the account, not the session; the one library; nobody when unknown", () => {
    expect(tabsOwner(alice("s1"), true)).toBe("account:alice-id");
    expect(tabsOwner(alice("s2"), true)).toBe(tabsOwner(alice("s1"), true));
    expect(tabsOwner("web-session:2026-12-12T00:00:00Z:x", false)).toBe(
      "library",
    );
    expect(tabsOwner("", true)).toBeNull();
    expect(tabsOwner("", false)).toBeNull();
    // Behind the portal, an actor that names no account is nobody's.
    expect(tabsOwner("web-session:x", true)).toBeNull();
  });
  it("shows another account signing in here none of the tabs and keeps none of them", () => {
    const { store, storage } = memoryStorage();
    const a = tabsOwner(alice("s1"), true);
    saveTabs([tab("A1", "Only Alice reads this")], a, storage);
    const b = tabsOwner("account:bob-id/web-session:s9", true);
    expect(loadTabs(b, storage)).toEqual([]);
    expect(JSON.stringify([...store])).not.toContain("Only Alice");
  });
  it("brings the same person's tabs back after signing in again", () => {
    const { storage } = memoryStorage();
    saveTabs([tab("A1", "Alice")], tabsOwner(alice("s1"), true), storage);
    expect(loadTabs(tabsOwner(alice("s2"), true), storage)).toEqual([
      tab("A1", "Alice"),
    ]);
  });
  it("drops tabs kept before they were per account, and keeps nothing for nobody", () => {
    const { store, storage } = memoryStorage();
    store.set(
      "sciretriever:reader:tabs:v1",
      JSON.stringify([tab("old", "Old")]),
    );
    expect(loadTabs("library", storage)).toEqual([]);
    expect(store.has("sciretriever:reader:tabs:v1")).toBe(false);
    saveTabs([tab("x", "X")], "library", storage);
    expect(loadTabs(null, storage)).toEqual([]);
    saveTabs([tab("y", "Y")], null, storage);
    expect(loadTabs("library", storage)).toEqual([tab("x", "X")]);
  });
});

describe("closed 用量提醒 (F12)", () => {
  const usage = (exhausted: boolean): AccountUsage => ({
    month: "2026-12",
    categories: [
      {
        category: "agents",
        used: exhausted ? 180 : 150,
        limit: 180,
        warning: true,
        exhausted,
        limitSource: "default",
      },
    ],
    own: { agents: false, parsing: false },
  });
  it("is closed for the account that closed it only", () => {
    const closed = new Set([
      quotaWarningKey("alice", "2026-12", usage(false).categories[0]!),
    ]);
    const has = (key: string) => closed.has(key);
    expect(openQuotaWarnings(usage(false), "alice", has)).toEqual([]);
    expect(openQuotaWarnings(usage(false), "bob", has)).toHaveLength(1);
  });
  it("shows 已用完 after 已用 80% was closed, and closes it apart", () => {
    const closed = new Set([
      quotaWarningKey("alice", "2026-12", usage(false).categories[0]!),
    ]);
    const has = (key: string) => closed.has(key);
    expect(openQuotaWarnings(usage(true), "alice", has)).toHaveLength(1);
    closed.add(quotaWarningKey("alice", "2026-12", usage(true).categories[0]!));
    expect(openQuotaWarnings(usage(true), "alice", has)).toEqual([]);
    // Next month both lines may show again.
    expect(
      openQuotaWarnings({ ...usage(true), month: "2027-01" }, "alice", has),
    ).toHaveLength(1);
  });
});

const id = (value: number) =>
  `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
function paper(value: number, collected?: boolean): LiteratureSearchItem {
  return parseLiteratureSearchItem({
    literature: {
      ...FIXTURE_LITERATURE,
      literature_id: id(value),
      meta_literature_id: id(100 + value),
      metadata: { ...FIXTURE_LITERATURE.metadata, title: `Paper ${value}` },
    },
    metadata_revision: 1,
    metadata_sha256: "a".repeat(64),
    missing_step: "primary-pdf",
    needs_manual_pdf: false,
    ...(collected === undefined ? {} : { collected }),
  });
}

describe("the preview acts on what it shows (F07)", () => {
  it("binds the id to the record shown and waits while another is read", () => {
    const a = paper(1);
    expect(previewSubject(a, id(1))).toEqual({
      item: a,
      id: id(1),
      current: true,
    });
    // B asked, A still in view: everything is A's, and nothing acts.
    const waiting = previewSubject(a, id(2))!;
    expect(waiting.id).toBe(id(1));
    expect(waiting.item.literature.literature_id).toBe(id(1));
    expect(waiting.current).toBe(false);
    expect(previewSubject(undefined, id(2))).toBeNull();
  });
});

describe("a whole-library search in two sections (F08)", () => {
  const mixed = [paper(1, true), paper(2, false), paper(3, true)];
  it("lists the library's own hits, then the candidates", () => {
    const sections = searchSections(
      mixed,
      [paper(1), paper(3)],
      false,
      new Set(),
    );
    expect(sections.items.map((item) => item.literature.literature_id)).toEqual(
      [id(1), id(3), id(2)],
    );
    expect(sections.candidatesFrom).toBe(2);
  });
  it("keeps the mixed hits' collected rows when the library's hits fail", () => {
    const sections = searchSections(mixed, undefined, true, new Set());
    expect(sections.items.map((item) => item.literature.literature_id)).toEqual(
      [id(1), id(3), id(2)],
    );
    expect(sections.candidatesFrom).toBe(2);
    // While still being read, nothing stands in for them.
    expect(searchSections(mixed, undefined, false, new Set()).items).toEqual([
      paper(2, false),
    ]);
  });
});

describe("继续查找 and its 重试 (F16)", () => {
  const draft = {
    query: "typed, not searched",
    scope: "query",
    kinds: "all",
    count: "10",
    bytes: "32768",
  };
  it("asks the committed search for its next page without reading the form's scope", async () => {
    const committed = await retrievalRequest(
      false,
      { current: null, next: null },
      { ...draft, query: "searched", scope: "library" },
      async () => {
        throw new Error("a library search reads no papers");
      },
    );
    let read = 0;
    const next = await retrievalRequest(
      true,
      { current: committed, next: "page-2" },
      draft,
      async () => {
        read++;
        return [id(1)];
      },
    );
    expect(read).toBe(0);
    expect(next).toEqual({ ...committed, continuation: "page-2" });
    // Asked again after a failure, it is the same page.
    expect(
      await retrievalRequest(
        true,
        { current: committed, next: "page-2" },
        draft,
        async () => [],
      ),
    ).toEqual(next);
  });
  it("reads the form, and its papers, for a new search", async () => {
    const request = await retrievalRequest(
      false,
      { current: null, next: "page-2" },
      draft,
      async () => [id(1)],
    );
    expect(request.query).toBe("typed, not searched");
    expect(request.scope).toEqual({
      kind: "literatures",
      literature_ids: [id(1)],
    });
    expect(request.continuation).toBeNull();
  });
});
