import { expect, it } from "vitest";
import type { ApiClient } from "../src/app/data/api.js";
import { createProgressStore } from "../src/app/data/progress.js";
import { emptyQuery } from "../src/app/data/library.js";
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

const ID = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** A show as the server lists it (4.6 SharedShow). */
const show = (
  n: number,
  status: string,
  target: unknown,
  note = `第 ${n} 项`,
) => ({
  show_id: ID(n),
  target,
  note,
  status,
  created_at: "2026-12-05T06:30:00.000Z",
  created_by: "agent",
  resolved_at: status === "waiting" ? null : "2026-12-05T06:31:00.000Z",
  expires_at: "2026-12-06T06:30:00.000Z",
});
type Shows = Parameters<typeof syncSharedShows>[0];

it("sends the page's own address without connection parameters, and each page's part", () => {
  expect(
    sharedAddress(`${ORIGIN}/?view=disc&session=b1&client_id=c1&query=%7B%7D`),
  ).toBe("/?view=disc&session=b1&query=%7B%7D");
  expect(sharedAddress(`${ORIGIN}/`)).toBe("/");
  setSharedPart("settings", () => "agents");
  expect(collectSharedView(`${ORIGIN}/?view=set`)).toEqual({
    page: "set",
    address: "/?view=set",
    library: null,
    reading: null,
    settings: "agents",
  });
  setSharedPart("settings", null);
  // A paper open is the reader, whatever section is behind it.
  expect(
    collectSharedView(`${ORIGIN}/?view=lib&literature=${ID(1)}`).page,
  ).toBe("reader");
  // A part that fails to read is left out, not the whole view.
  setSharedPart("library", () => {
    throw new Error("gone");
  });
  expect(collectSharedView(`${ORIGIN}/`).library).toBeNull();
  setSharedPart("library", null);
});

it("reads the shows by the contract and leaves out one it cannot read", async () => {
  const api = {
    read: async () => ({
      shows: [
        show(1, "waiting", { kind: "address", address: "/?view=task" }),
        // Another host, or a scope naming nothing: left out.
        show(2, "waiting", {
          kind: "address",
          address: "https://example.org/?view=lib",
        }),
        show(3, "waiting", { kind: "scope" }),
        show(
          4,
          "opened",
          {
            kind: "literature",
            literature_id: ID(9),
            location: { mark_id: ID(10) },
          },
          "看这条划线",
        ),
      ],
    }),
  } as unknown as ApiClient;
  const shows = await readSharedShows(api);
  expect(shows.map((s) => s.show_id)).toEqual([ID(1), ID(4)]);
  expect(shows[1]!.target).toEqual({
    kind: "literature",
    literature_id: ID(9),
    location: { mark_id: ID(10) },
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
    folderName: (id: string) => (id === ID(20) ? "含能材料" : null),
    openPaper: () => undefined,
    changed: () => void changed.push("x"),
    store,
  };
  const shows = [
    show(1, "waiting", { kind: "scope", folder_id: ID(20) }),
    show(2, "waiting", { kind: "address", address: "/?view=task" }),
    show(3, "dismissed", { kind: "address", address: "/?view=set" }),
  ] as Shows;
  syncSharedShows(shows, ctx);
  const items = store.get().items;
  expect(items.map((i) => [i.title, i.stage, i.state, i.kind]).sort()).toEqual(
    [
      ["Agent 展示 · 含能材料", "第 1 项", "waiting", SHOW_KIND],
      ["Agent 展示 · 任务", "第 2 项", "waiting", SHOW_KIND],
    ].sort(),
  );
  const folder = items.find((i) => i.title.endsWith("含能材料"))!;
  expect(folder.waitingSince).toBe(Date.parse("2026-12-05T06:30:00.000Z"));
  expect(folder.actions.map((a) => a.label)).toEqual(["打开", "忽略"]);
  // Read again: not twice.
  syncSharedShows(shows, ctx);
  expect(store.get().items).toHaveLength(2);
  // 不用了: answered, gone here.
  await folder.actions[1]!.run();
  expect(resolved).toEqual([
    ["/api/shared-view/shows/resolve", { show_id: ID(1), action: "dismissed" }],
  ]);
  expect(changed).toHaveLength(1);
  expect(store.get().items.map((i) => i.title)).toEqual(["Agent 展示 · 任务"]);
  // Answered in another tab: no longer waiting, it folds here too.
  syncSharedShows([{ ...shows[1]!, status: "opened" }] as Shows, ctx);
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
  const query = (extra: object) => ({
    ...emptyQuery(),
    ...extra,
  });
  syncSharedShows(
    [
      show(31, "waiting", { kind: "scope", query: query({}) }),
      // The quick filter “有全文” is a material level (ADR 0086 §2).
      show(32, "waiting", {
        kind: "scope",
        query: query({
          min_material_level: "text",
          publication_year_from: 2020,
        }),
      }),
      // READY is organizing done, as the bar names it from an older address.
      show(33, "waiting", {
        kind: "scope",
        query: query({ statuses: ["READY"] }),
      }),
    ] as Shows,
    ctx,
  );
  expect(
    store
      .get()
      .items.map((i) => i.title)
      .sort(),
  ).toEqual(
    [
      "Agent 展示 · 文献库",
      "Agent 展示 · 文献库 · 有全文 · 起始年份：2020",
      "Agent 展示 · 文献库 · 整理完成",
    ].sort(),
  );
});
