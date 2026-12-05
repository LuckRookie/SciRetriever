import { expect, it } from "vitest";
import type { ApiClient } from "../src/app/data/api.js";
import { createProgressStore } from "../src/app/data/progress.js";
import {
  collectSharedView,
  readSharedShows,
  setSharedPart,
  sharedAddress,
} from "../src/app/data/shared-view.js";
import {
  SHOW_KIND,
  syncSharedShows,
} from "../src/app/data/shared-show-progress.js";

/**
 * 共同视野 (product interface 4.6): the view as sent, the shows as read,
 * and the shows as items in “进行中”.
 */
const ORIGIN = "http://127.0.0.1:4174";

it("sends the page's own address without connection parameters, and each page's part", () => {
  expect(
    sharedAddress(`${ORIGIN}/?view=disc&session=b1&client_id=c1&query=%7B%7D`),
  ).toBe("/?view=disc&session=b1&query=%7B%7D");
  expect(sharedAddress(`${ORIGIN}/`)).toBe("/");
  setSharedPart("settings", () => "Agent 与扩展");
  expect(collectSharedView(`${ORIGIN}/?view=set`)).toEqual({
    page: "set",
    address: "/?view=set",
    library: null,
    reading: null,
    settings: "Agent 与扩展",
  });
  setSharedPart("settings", null);
  // A part that fails to read is left out, not the whole view.
  setSharedPart("library", () => {
    throw new Error("gone");
  });
  expect(collectSharedView(`${ORIGIN}/`).library).toBeNull();
  setSharedPart("library", null);
});

it("reads only shows it can open: this workbench's addresses, known targets, a note of one line", async () => {
  const api = {
    read: async () => ({
      shows: [
        {
          show_id: "a",
          target: { kind: "address", address: "/?view=task" },
          note: "x".repeat(300),
          state: "waiting",
          created_at: "2026-12-05T06:00:00.000Z",
        },
        // Another host, or no target the page knows: left out.
        {
          show_id: "b",
          target: { kind: "address", address: "https://example.org/?view=lib" },
          note: "",
          state: "waiting",
          created_at: "2026-12-05T06:00:00.000Z",
        },
        { show_id: "c", target: { kind: "scope" }, note: "", state: "waiting" },
        {
          show_id: "d",
          target: {
            kind: "literature",
            literature_id: "00000000-0000-4000-8000-000000000001",
            location: { mark_id: "m1" },
          },
          note: "看这条划线",
          state: "opened",
          created_at: "2026-12-05T06:00:00.000Z",
        },
      ],
    }),
  } as unknown as ApiClient;
  const shows = await readSharedShows(api);
  expect(shows.map((s) => s.show_id)).toEqual(["a", "d"]);
  expect(shows[0]!.note).toHaveLength(200);
  expect(shows[1]!.target).toEqual({
    kind: "literature",
    literature_id: "00000000-0000-4000-8000-000000000001",
    location: { mark_id: "m1" },
  });
});

it("makes a waiting show an item that waits for you, answers it, and folds it once answered anywhere", async () => {
  const resolved: unknown[] = [];
  const api = {
    request: async (path: string, body: unknown) => {
      resolved.push([path, body]);
      return {};
    },
  } as unknown as ApiClient;
  const store = createProgressStore();
  const changed: string[] = [];
  const ctx = {
    api,
    folderName: (id: string) => (id === "f1" ? "含能材料" : null),
    openPaper: () => undefined,
    changed: () => void changed.push("x"),
    store,
  };
  const show = (show_id: string, state: string, target: unknown) => ({
    show_id,
    state,
    target,
    note: `第 ${show_id} 项`,
    created_at: "2026-12-05T06:30:00.000Z",
  });
  const shows = [
    show("s1", "waiting", {
      kind: "scope",
      folder_id: "f1",
      batch_id: null,
      filter_id: null,
      query: null,
    }),
    show("s2", "waiting", {
      kind: "address",
      address: "/?view=task",
    }),
    show("s3", "dismissed", { kind: "address", address: "/?view=set" }),
  ] as Parameters<typeof syncSharedShows>[0];
  syncSharedShows(shows, ctx);
  const items = store.get().items;
  expect(items.map((i) => [i.title, i.stage, i.state, i.kind]).sort()).toEqual(
    [
      ["Agent 给你看 · 含能材料", "第 s1 项", "waiting", SHOW_KIND],
      ["Agent 给你看 · 任务", "第 s2 项", "waiting", SHOW_KIND],
    ].sort(),
  );
  const folder = items.find((i) => i.title.endsWith("含能材料"))!;
  expect(folder.waitingSince).toBe(Date.parse("2026-12-05T06:30:00.000Z"));
  expect(folder.actions.map((a) => a.label)).toEqual(["打开", "不用了"]);
  // Read again: not twice.
  syncSharedShows(shows, ctx);
  expect(store.get().items).toHaveLength(2);
  // 不用了: answered, gone here.
  await folder.actions[1]!.run();
  expect(resolved).toEqual([
    ["/api/shared-view/shows/resolve", { show_id: "s1", action: "dismissed" }],
  ]);
  expect(changed).toHaveLength(1);
  expect(store.get().items.map((i) => i.title)).toEqual([
    "Agent 给你看 · 任务",
  ]);
  // Answered in another tab: no longer waiting, it folds here too.
  syncSharedShows(
    [{ ...shows[1]!, state: "opened" }] as Parameters<
      typeof syncSharedShows
    >[0],
    ctx,
  );
  expect(store.get().items).toHaveLength(0);
});

it("names a set of conditions as the library's condition bar does, and an empty one “文献库”", () => {
  const store = createProgressStore();
  const ctx = {
    api: {} as ApiClient,
    folderName: () => null,
    openPaper: () => undefined,
    changed: () => undefined,
    store,
  };
  const scope = (show_id: string, query: unknown) => ({
    show_id,
    state: "waiting" as const,
    note: "",
    created_at: "2026-12-05T06:30:00.000Z",
    target: {
      kind: "scope" as const,
      folder_id: null,
      batch_id: null,
      filter_id: null,
      query,
    },
  });
  syncSharedShows(
    [
      scope("q1", {}),
      scope("q2", { statuses: ["READY"], publication_year_from: 2020 }),
    ],
    ctx,
  );
  expect(
    store
      .get()
      .items.map((i) => i.title)
      .sort(),
  ).toEqual(
    [
      "Agent 给你看 · 文献库",
      "Agent 给你看 · 文献库 · 有全文 · 起始年份：2020",
    ].sort(),
  );
});
