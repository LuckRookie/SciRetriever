import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Page } from "playwright";
import type { WebPageData } from "../src/page.js";
import { heldLine } from "../src/folder-picker.js";
import {
  extension,
  extensionOf,
  library,
  lookup,
  memory,
  metadata,
  ORIGIN,
  page,
  PDF,
  popup,
  refuse,
  chooseFolder,
} from "./extension-harness.js";

/**
 * The popup in Chromium over the built service worker, with a stand-in for
 * the extension API (`extension-harness.ts`). Collecting in the background
 * once the popup is closed is in `background.test.ts`.
 */
/** The version the build puts into every request: the manifest's. */
const VERSION = JSON.parse(
  await readFile(new URL("../src/manifest.json", import.meta.url), "utf8"),
).version as string;
/** What the extension did with tabs. */
const tabsOf = (tab: Page) => extensionOf(tab).tabs;
/** R for S, as the library computes it (technical 10 §9.6). */
const requestOf = (secret: string) =>
  createHash("sha256").update(secret).digest("base64url");
/** A connection asked for a minute ago, from tab 1. */
const asked = (at = Date.now() - 60_000) => {
  const secret = "c".repeat(43);
  return {
    address: ORIGIN,
    connecting: {
      secret,
      request: requestOf(secret),
      address: ORIGIN,
      opener: 1,
      at,
    },
  };
};
/** The library hands over the key against the secret, once. */
const claiming =
  (then: (path: string, body: unknown) => unknown) =>
  (path: string, body: unknown) =>
    path === "/api/v1/intake/connect/claim"
      ? { key: "sra_allowed", account: null }
      : then(path, body);

it("asks for the address alone when not connected, and needs the browser's permission for the address", async () => {
  const { tab, seen } = await popup({ stored: null, permission: false });
  try {
    await tab.getByRole("heading", { name: "连接文献库" }).waitFor();
    expect(await tab.locator("footer").textContent()).toBe("");
    expect(await tab.getByLabel("文献库地址").inputValue()).toBe(
      "http://localhost:4174",
    );
    // No key box (page specs “浏览器扩展弹窗 → 未连接”): one line under
    // “连接” says where it goes on.
    expect(await tab.locator("input").count()).toBe(1);
    expect(await tab.locator(".actions + p.note").textContent()).toBe(
      "按“连接”后会打开文献库的网页，在那里登录并允许。",
    );
    expect(await tab.locator("main").textContent()).not.toMatch(/密钥|钥匙/u);
    const output = process.env.SCIRETRIEVER_EXTENSION_SHOTS;
    if (output) {
      await mkdir(output, { recursive: true });
      await tab.setViewportSize({ width: 360, height: 240 });
      await tab.screenshot({ path: join(output, "popup-not-connected.png") });
    }
    // The browser asks for the library's address; refused, it cannot connect.
    await tab.getByRole("button", { name: "连接", exact: true }).click();
    await tab
      .getByText("未获得访问 http://localhost:4174 的权限，无法连接")
      .waitFor();
    expect(extensionOf(tab).asked).toEqual([["http://localhost:4174/*"]]);
    expect(seen).toEqual([]);
    expect(await memory(tab)).toEqual({});
    expect((await tabsOf(tab)).created).toEqual([]);
  } finally {
    await tab.context().close();
  }
}, 60000);

it("opens the library's allow page on “连接” with the request number of a secret it keeps, and the browser's name (technical 10 §9.6)", async () => {
  const { tab, seen } = await popup({ stored: null });
  try {
    await tab.getByLabel("文献库地址").fill(`${ORIGIN}/`);
    await tab.getByRole("button", { name: "连接", exact: true }).click();
    await expect.poll(async () => (await tabsOf(tab)).created).toHaveLength(1);
    const kept = (await memory(tab)) as {
      address: string;
      connecting: Record<string, unknown>;
    };
    const { secret, request } = kept.connecting as {
      secret: string;
      request: string;
    };
    // 32 random bytes in Base64url; R is the Base64url of its SHA-256.
    expect(Buffer.from(secret, "base64url")).toHaveLength(32);
    expect(request).toBe(requestOf(secret));
    expect(kept).toEqual({
      address: ORIGIN,
      connecting: {
        secret,
        request,
        address: ORIGIN,
        opener: 1,
        at: expect.any(Number),
      },
    });
    const [opened] = (await tabsOf(tab)).created;
    const url = new URL(opened!);
    expect(url.origin + url.pathname).toBe(`${ORIGIN}/connect/extension`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      request,
      browser: "Microsoft Edge",
    });
    // Nothing goes to the library from the popup: the page does the rest.
    expect(seen).toEqual([]);
  } finally {
    await tab.context().close();
  }
}, 60000);

it("takes the key in the service worker as soon as the allow page says allowed, closes it and goes back to the page it came from", async () => {
  const { tab, seen } = await popup({
    entry: "background",
    stored: asked(),
    library: claiming(() => ({})),
  });
  try {
    const request = asked().connecting.request;
    const fire = (url: string) => extensionOf(tab).fire("updated", 7, { url });
    // Not yet allowed, another request, another address: left alone.
    await fire(`${ORIGIN}/connect/extension?request=${request}&browser=Edge`);
    await fire(`${ORIGIN}/connect/extension?request=other&done=1`);
    await fire(
      `http://localhost:1/connect/extension?request=${request}&done=1`,
    );
    await fire(
      `${ORIGIN}/connect/extension?request=${request}&browser=Edge&done=1`,
    );
    await expect.poll(async () => (await tabsOf(tab)).removed).toEqual([7]);
    expect((await tabsOf(tab)).activated).toEqual([1]);
    expect(await memory(tab)).toEqual({ address: ORIGIN, key: "sra_allowed" });
    // Once, with the secret and no key; the version beside the protocol.
    expect(seen.map((r) => [r.path, r.body, r.authorization])).toEqual([
      [
        "/api/v1/intake/connect/claim",
        { protocol_version: 1, request: { secret: asked().connecting.secret } },
        null,
      ],
    ]);
    expect(seen[0]!.versions).toEqual([VERSION, "1"]);
  } finally {
    await tab.context().close();
  }
}, 60000);

it("takes the key on opening when it was allowed with no service worker there; not yet allowed, it stays unconnected and keeps the secret for ten minutes", async () => {
  const allowed = await popup({
    stored: asked(),
    library: claiming(library(lookup())),
  });
  try {
    await allowed.tab
      .getByRole("heading", { name: "Argyrodite electrolyte one" })
      .waitFor();
    expect(await memory(allowed.tab)).toEqual({
      address: ORIGIN,
      key: "sra_allowed",
    });
    expect(allowed.seen[0]!.path).toBe("/api/v1/intake/connect/claim");
    // Every request after it carries the key it took, and the version.
    for (const r of allowed.seen.slice(1)) {
      expect(r.authorization).toBe("Bearer sra_allowed");
      expect(r.versions).toEqual([VERSION, "1"]);
    }
  } finally {
    await allowed.tab.context().close();
  }
  for (const [at, kept] of [
    [Date.now() - 60_000, true],
    [Date.now() - 11 * 60_000, false],
  ] as const) {
    const waiting = await popup({
      stored: asked(at),
      library: () => refuse(404),
    });
    try {
      await waiting.tab.getByRole("heading", { name: "连接文献库" }).waitFor();
      expect(await waiting.tab.getByLabel("文献库地址").inputValue()).toBe(
        ORIGIN,
      );
      expect("connecting" in (await memory(waiting.tab))).toBe(kept);
    } finally {
      await waiting.tab.context().close();
    }
  }
}, 60000);

it("goes back to unconnected when the library takes the connection back, and keeps the address", async () => {
  const { tab } = await popup({ library: () => refuse(401) });
  try {
    await tab.getByRole("heading", { name: "连接文献库" }).waitFor();
    await tab.getByText("连接已被收回，请重新连接", { exact: true }).waitFor();
    expect(await tab.getByLabel("文献库地址").inputValue()).toBe(ORIGIN);
    expect(await memory(tab)).toEqual({ address: ORIGIN });
  } finally {
    await tab.context().close();
  }
}, 60000);

it("drops a device token kept by an earlier version and asks to connect", async () => {
  const { tab, seen } = await popup({
    stored: { address: ORIGIN, token: "srd1_old" },
  });
  try {
    await tab.getByRole("heading", { name: "连接文献库" }).waitFor();
    expect(await memory(tab)).toEqual({ address: ORIGIN });
    expect(seen).toEqual([]);
  } finally {
    await tab.context().close();
  }
}, 60000);

it("forgets the key on “断开连接” and keeps the address; on a service with accounts it says the key is still there to revoke (page specs “设置”)", async () => {
  for (const [account, said] of [
    [null, "已断开。"],
    [
      { display_name: "张三", username: "zhangsan" },
      "已断开。这把钥匙仍列在文献库“设置 → Agent 与扩展”里，可以在那里吊销。",
    ],
  ] as const) {
    const { tab } = await popup({
      library: (path) =>
        path === "/api/v1/intake/account"
          ? { account, extension: { current: VERSION, update: "none" } }
          : library(lookup())(path),
    });
    try {
      await tab.locator("footer span").getByText(`已连接 `).waitFor();
      await tab.waitForTimeout(200);
      await tab.getByRole("button", { name: "设置", exact: true }).click();
      await tab.getByRole("button", { name: "断开连接", exact: true }).click();
      await tab.getByText(said, { exact: true }).waitFor();
      expect(await memory(tab)).toEqual({ address: ORIGIN });
    } finally {
      await tab.context().close();
    }
  }
}, 60000);

it("connects again when the address changes in 设置: the old key forgotten, the new library's allow page opened", async () => {
  const { tab } = await popup({ library: library(lookup()) });
  try {
    await tab.getByRole("button", { name: "设置", exact: true }).click();
    await tab.getByLabel("文献库地址").fill("http://localhost:5174");
    await tab.getByRole("button", { name: "重新连接", exact: true }).click();
    await expect.poll(async () => (await tabsOf(tab)).created).toHaveLength(1);
    const [opened] = (await tabsOf(tab)).created;
    expect(new URL(opened!).origin).toBe("http://localhost:5174");
    const kept = await memory(tab);
    expect(kept.key).toBeUndefined();
    expect(kept.address).toBe("http://localhost:5174");
  } finally {
    await tab.context().close();
  }
}, 60000);

it("names the account it collects into on a service with accounts; a single library, or one that cannot say, shows the address only (Owner 2026-12-12)", async () => {
  const withAccount = (account: unknown) => (path: string) =>
    path === "/api/v1/intake/account" ? account : library(lookup())(path);
  const footerOf = async (answer: (path: string, body: unknown) => unknown) => {
    const { tab, seen } = await popup({ library: answer });
    try {
      await tab
        .getByRole("heading", { name: "Argyrodite electrolyte one" })
        .waitFor();
      const footer = tab.locator("footer span");
      // The account comes after the page; give it the time it needs.
      await tab.waitForTimeout(200);
      const asked = seen.find((r) => r.path === "/api/v1/intake/account");
      return {
        text: await footer.textContent(),
        asked: asked && [asked.body, asked.authorization],
      };
    } finally {
      await tab.context().close();
    }
  };
  const member = await footerOf(
    withAccount({ account: { display_name: "张三", username: "zhangsan" } }),
  );
  expect(member.text).toBe(`已连接 张三（zhangsan） · ${ORIGIN}`);
  expect(member.asked).toEqual([
    { protocol_version: 1, request: {} },
    "Bearer web-key-1",
  ]);
  // The same name twice is said once.
  expect(
    (
      await footerOf(
        withAccount({ account: { display_name: "admin", username: "admin" } }),
      )
    ).text,
  ).toBe(`已连接 admin · ${ORIGIN}`);
  expect((await footerOf(withAccount({ account: null }))).text).toBe(
    `已连接 ${ORIGIN}`,
  );
  // A library without the route: the page still works, the address alone.
  expect(
    (
      await footerOf(
        withAccount({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ protocol_version: 1, code: "not-found" }),
        }),
      )
    ).text,
  ).toBe(`已连接 ${ORIGIN}`);
}, 60000);

it("says a newer extension can be downloaded under “已连接” when the library suggests it, and nothing else when it requires it (technical 10 §9.6)", async () => {
  const answering = (update: string) => (path: string) =>
    path === "/api/v1/intake/account"
      ? {
          account: { display_name: "张三", username: "zhangsan" },
          extension: { current: "0.3.0", update },
        }
      : library(lookup())(path);
  const NEWER = "有新版扩展，可在文献库“设置 → Agent 与扩展”下载";
  const suggested = await popup({ library: answering("suggested") });
  try {
    const { tab } = suggested;
    await tab.locator("footer p").getByText(NEWER, { exact: true }).waitFor();
    expect(await tab.locator("footer span").textContent()).toBe(
      `已连接 张三（zhangsan） · ${ORIGIN}`,
    );
    await tab
      .getByRole("heading", { name: "Argyrodite electrolyte one" })
      .waitFor();
    const shots = process.env.SCIRETRIEVER_EXTENSION_SHOTS;
    if (shots) {
      await tab.setViewportSize({ width: 360, height: 400 });
      await tab.screenshot({ path: join(shots, "popup-connected.png") });
    }
  } finally {
    await suggested.tab.context().close();
  }
  const required = await popup({ library: answering("required") });
  try {
    const { tab } = required;
    await tab.locator("main").getByText(NEWER, { exact: true }).waitFor();
    // The page's answer may come later; it does not replace the sentence.
    await tab.waitForTimeout(300);
    expect(await tab.locator("main").textContent()).toBe(NEWER);
    expect(await tab.locator("footer").textContent()).toBe("");
  } finally {
    await required.tab.context().close();
  }
  // Nothing to update, or a word this version does not know: no line.
  for (const update of ["none", "someday"]) {
    const { tab } = await popup({ library: answering(update) });
    try {
      await tab.locator("footer span").getByText(/张三/u).waitFor();
      expect(await tab.locator("footer p").count()).toBe(0);
    } finally {
      await tab.context().close();
    }
  }
}, 60000);

it("takes a paper already in the library, or one similar to it, for that paper: no choice to make, its folder and PDF on “收藏” (ADR 0079 §3)", async () => {
  const held = await popup({
    library: library(
      lookup({
        found: true,
        collected: true,
        matched_by: "identity",
        literature_id: "00000000-0000-4000-8000-0000000000a1",
        library_title: "Argyrodite electrolyte one (library)",
        has_pdf: true,
      }),
    ),
  });
  try {
    const tab = held.tab;
    await tab.getByText("已在库 · 已有 PDF").waitFor();
    await tab
      .getByRole("heading", { name: "Argyrodite electrolyte one (library)" })
      .waitFor();
    // Nothing to file and no PDF to add: “收藏” waits for a folder.
    const collect = tab.getByRole("button", { name: "收藏", exact: true });
    expect(await collect.isDisabled()).toBe(true);
    expect(await collect.getAttribute("title")).toBe(
      "已在库；选择文件夹后可将其放入",
    );
    expect(await tab.getByLabel("连同 PDF").count()).toBe(0);
    expect(
      await tab.getByText("按书目相似度匹配到文献库中的文献").count(),
    ).toBe(0);
    expect(await tab.getByText(/并入|作为新文献/u).count()).toBe(0);
    await chooseFolder(tab, "电解质");
    expect(await collect.isDisabled()).toBe(false);
    expect(await tab.locator("footer").textContent()).toContain(
      `已连接 ${ORIGIN}`,
    );
  } finally {
    await held.tab.context().close();
  }
  const similar = await popup({
    library: library(
      lookup({
        found: false,
        collected: false,
        matched_by: null,
        literature_id: null,
        library_title: null,
        possible_duplicates: [
          {
            literature_id: "00000000-0000-4000-8000-0000000000a1",
            title: "In library",
            first_author: "Alice Smith",
            publication_year: 2024,
            similarity: 0.96,
          },
        ],
      }),
      {
        disposition: "created",
        matched_by: null,
        library_title: null,
        possible_duplicates: [
          {
            literature_id: "00000000-0000-4000-8000-0000000000a1",
            title: "In library",
            first_author: "Alice Smith",
            publication_year: 2024,
            similarity: 0.96,
          },
        ],
      },
    ),
  });
  try {
    const tab = similar.tab;
    await tab
      .getByText(
        "与库里《In library》可能是同一篇的不同版本，收藏后将新建一篇。",
      )
      .waitFor();
    expect(await tab.getByText(/按(?:书目)?相似度匹配/u).count()).toBe(0);
    expect(await tab.getByLabel("连同 PDF").isChecked()).toBe(true);
    await chooseFolder(tab, "电解质");
    const shots = process.env.SCIRETRIEVER_WEB_0079_SHOTS;
    if (shots) {
      await tab.setViewportSize({ width: 360, height: 420 });
      await tab.screenshot({
        path: join(shots, "extension-in-library.png"),
      });
    }
    await tab.getByRole("button", { name: "收藏", exact: true }).click();
    await tab
      .getByText(
        "已新建；与库里《In library》可能是同一篇的不同版本，可在疑似重复中处理，并放入文件夹「电解质」。",
      )
      .waitFor();
    await tab.getByText("PDF 已上传。").waitFor();
    expect(await tab.getByText(/按(?:书目)?相似度匹配/u).count()).toBe(0);
    if (shots)
      await tab.screenshot({
        path: join(shots, "extension-in-library-done.png"),
      });
    const save = similar.seen.find(
      (r) => r.path === "/api/v1/intake/pages/save",
    )!;
    const request = (save.body as { request: Record<string, unknown> }).request;
    expect(request.folder_ids).toEqual([
      "00000000-0000-4000-8000-0000000000f1",
    ]);
    expect(request).not.toHaveProperty("duplicate_decision");
  } finally {
    await similar.tab.context().close();
  }
}, 60000);

it("says which folders a paper in the library is already in: under its badge, in the panel, and on “收藏” (Owner 2026-12-15)", async () => {
  const held = "00000000-0000-4000-8000-0000000000f2";
  const { tab } = await popup({
    library: library(
      lookup({
        found: true,
        collected: true,
        matched_by: "identity",
        literature_id: "00000000-0000-4000-8000-0000000000a1",
        library_title: "In library",
        folder_ids: [held],
      }),
      { disposition: "matched", library_title: "In library" },
    ),
  });
  const shots = process.env.SCIRETRIEVER_EXTENSION_SHOTS;
  try {
    await tab.getByText("已在：电解质 › 硫化物", { exact: true }).waitFor();
    await tab.getByLabel("文件夹", { exact: true }).click();
    const marked = tab.locator(".picker-row", {
      has: tab.locator(".picker-held"),
    });
    expect(await marked.locator(".picker-name").allTextContents()).toEqual([
      "硫化物",
    ]);
    expect(await marked.getAttribute("aria-description")).toBe("已在");
    if (shots) {
      await tab.setViewportSize({ width: 360, height: 420 });
      await tab.screenshot({ path: join(shots, "14-already-in-folder.png") });
    }
    await tab.keyboard.press("Escape");
    // Its folder with no PDF to add: nothing to do.
    await chooseFolder(tab, "硫化物");
    const collect = tab.getByRole("button", { name: "收藏", exact: true });
    await tab.getByLabel("连同 PDF").uncheck();
    expect(await collect.isDisabled()).toBe(true);
    expect(await collect.getAttribute("title")).toBe("已在这个文件夹");
    // With the PDF it lacks, it goes; the folder is said as it was.
    await tab.getByLabel("连同 PDF").check();
    expect(await collect.isDisabled()).toBe(false);
    await collect.click();
    await tab.getByText("《In library》已在文件夹「硫化物」中。").waitFor();
    await tab.getByText("PDF 已上传。").waitFor();
  } finally {
    await tab.context().close();
  }
}, 60000);

it("names at most two folders it is in, by their paths in tree order, and counts the rest", () => {
  const folders = [
    { folder_id: "a", parent_id: null, name: "合成路径" },
    { folder_id: "b", parent_id: "a", name: "new" },
    { folder_id: "c", parent_id: null, name: "综述" },
    { folder_id: "d", parent_id: "a", name: "旧" },
  ];
  expect(heldLine(folders, ["b"])).toBe("已在：合成路径 › new");
  expect(heldLine(folders, ["c", "b"])).toBe("已在：合成路径 › new、综述");
  expect(heldLine(folders, ["c", "d", "b"])).toBe(
    "已在：合成路径 › new、合成路径 › 旧 等 3 个",
  );
  // Not in the folder list (it could not be had): not named.
  expect(heldLine(folders, ["gone"])).toBeNull();
  expect(heldLine([], ["b"])).toBeNull();
});

it("shows a paper not in the library: title, three authors and “等”, year, identifier, folders by level and “连同 PDF”", async () => {
  const { tab, seen } = await popup({ library: library(lookup()) });
  try {
    await tab
      .getByRole("heading", { name: "Argyrodite electrolyte one" })
      .waitFor();
    expect(await tab.locator(".byline").textContent()).toBe(
      "Smith, Lee, Wang 等 · 2021",
    );
    expect(await tab.locator(".identifiers").textContent()).toBe(
      "DOI 10.5555/abc",
    );
    // Not filed by default; one top-level folder opens by itself.
    const folder = tab.getByLabel("文件夹", { exact: true });
    expect(await folder.textContent()).toContain("不放入文件夹");
    await folder.click();
    expect(
      await tab.locator(".picker-row .picker-name").allTextContents(),
    ).toEqual(["不放入文件夹", "电解质", "硫化物"]);
    await tab.keyboard.press("Escape");
    expect(await tab.getByLabel("连同 PDF").isChecked()).toBe(true);
    await tab.getByRole("button", { name: "收藏", exact: true }).waitFor();
    // The page went to the library as it is, with the Web key only.
    const preview = seen.find(
      (r) => r.path === "/api/v1/intake/pages/preview",
    )!;
    expect(preview.body).toEqual({ protocol_version: 1, request: { page } });
    expect(preview.authorization).toBe("Bearer web-key-1");
    expect(seen.every((r) => r.cookie === null)).toBe(true);
    expect(seen.some((r) => r.path === "/api/v1/intake/pages/save")).toBe(
      false,
    );
  } finally {
    await tab.context().close();
  }
}, 60000);

it("collects the page with its PDF into the day's batch and uploads the PDF, the page's cookies kept from the library", async () => {
  let pdfCookie: string | null = null;
  const { tab, seen } = await popup({
    library: library(lookup()),
    pdf: async (route) => {
      pdfCookie = route.request().headers().cookie ?? null;
      await route.fulfill({
        status: 200,
        contentType: "application/pdf",
        body: Buffer.from("%PDF-1.7\nsynthetic\n"),
      });
    },
  });
  try {
    await chooseFolder(tab, "硫化物");
    await tab.getByRole("button", { name: "收藏", exact: true }).click();
    await tab
      .getByText("已收藏到当天的「网页收藏」，并放入文件夹「硫化物」。")
      .waitFor();
    await tab.getByText("PDF 已上传。").waitFor();
    await tab.getByText("已收藏", { exact: true }).waitFor();
    const save = seen.find((r) => r.path === "/api/v1/intake/pages/save")!;
    expect(save.body).toMatchObject({
      protocol_version: 1,
      request: {
        page,
        folder_ids: ["00000000-0000-4000-8000-0000000000f2"],
        file: {
          file_name: expect.any(String),
          size_bytes: 19,
          sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
          source_url: PDF,
        },
      },
    });
    expect(seen.map((r) => r.path).at(-1)).toBe(
      "/api/v1/intake/batches/00000000-0000-4000-8000-0000000000b1/files/00000000-0000-4000-8000-0000000000c1/bytes",
    );
    // The publisher's cookie went with the PDF and nowhere else.
    expect(pdfCookie).toBe("session=publisher");
    expect(seen.every((r) => r.cookie === null)).toBe(true);
  } finally {
    await tab.context().close();
  }
}, 60000);

it("keeps the bibliography when the PDF cannot be had, and says why", async () => {
  const { tab, seen } = await popup({
    library: library(lookup(), { file: null }),
    pdf: (route) => route.fulfill({ status: 403, body: "Forbidden" }),
  });
  try {
    await tab.getByRole("button", { name: "收藏", exact: true }).click();
    await tab.getByText("已收藏到当天的「网页收藏」。").waitFor();
    await tab.getByText("PDF 未收藏：网站返回 403。").waitFor();
    const save = seen.find((r) => r.path === "/api/v1/intake/pages/save")!;
    expect((save.body as { request: { file: unknown } }).request.file).toBe(
      null,
    );
    expect(seen.some((r) => r.path.endsWith("/bytes"))).toBe(false);
  } finally {
    await tab.context().close();
  }
  // A download that is not a PDF (a sign-in page) is not sent either.
  const html = await popup({
    library: library(lookup(), { file: null }),
    pdf: (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<html>Sign in</html>",
      }),
  });
  try {
    await html.tab.getByRole("button", { name: "收藏", exact: true }).click();
    await html.tab
      .getByText("PDF 未收藏：下载内容不是 PDF，可能需要登录，或无全文权限。")
      .waitFor();
  } finally {
    await html.tab.context().close();
  }
}, 60000);

it("has the page's item only: no Zotero import (ADR 0063 §6, 2026-12-04)", async () => {
  const { tab } = await popup({ library: library(lookup()) });
  try {
    await tab
      .getByRole("heading", { name: "Argyrodite electrolyte one" })
      .waitFor();
    const order = await tab.evaluate(() =>
      [...document.body.children].map((el) => el.id),
    );
    expect(order.slice(0, 2)).toEqual(["app", "footer"]);
    expect(await tab.getByText(/Zotero/u).count()).toBe(0);
  } finally {
    await tab.context().close();
  }
}, 60000);

it("shows a candidate as 在文献池 and collects it into the library without a folder or a PDF (ADR 0067 §3, E01)", async () => {
  const { tab, seen } = await popup({
    library: library(
      lookup({
        found: true,
        collected: false,
        matched_by: "identity",
        literature_id: "00000000-0000-4000-8000-0000000000a1",
        library_title: "Argyrodite electrolyte one (candidate)",
        has_pdf: true,
      }),
      {
        disposition: "matched",
        matched_by: "identity",
        library_title: "Argyrodite electrolyte one (candidate)",
        file: null,
      },
    ),
  });
  try {
    await tab.getByText("在文献池 · 已有 PDF", { exact: true }).waitFor();
    expect(await tab.getByText(/已在库/u).count()).toBe(0);
    // Nothing chosen, “收藏” still takes the candidate into the library.
    const collect = tab.getByRole("button", { name: "收藏", exact: true });
    expect(await collect.isDisabled()).toBe(false);
    expect(await tab.getByLabel("连同 PDF").count()).toBe(0);
    await collect.click();
    await tab.getByText("已收藏", { exact: true }).waitFor();
    await tab.getByText("已收藏到当天的「网页收藏」。").waitFor();
    await tab.getByText("仅收藏书目。").waitFor();
    const save = seen.find((r) => r.path === "/api/v1/intake/pages/save")!;
    expect(save.body).toMatchObject({
      request: { folder_ids: [], file: null },
    });
  } finally {
    await tab.context().close();
  }
}, 60000);

/** The page is the PDF itself: the browser's viewer, with its address. */
const pdfPage: WebPageData = {
  url: PDF,
  title: "abc.pdf",
  meta: [],
  json_ld: [],
  is_pdf: true,
};
const pdfLookup = (patch: Record<string, unknown> = {}) =>
  lookup({
    metadata: { ...metadata, title: "abc.pdf", identifiers: [] },
    ...patch,
  });
const refusal = (status: number, code: string) => ({
  status,
  contentType: "application/json",
  body: JSON.stringify({ protocol_version: 1, code, message: "refused" }),
});
/**
 * The library for a PDF page: the first receipt is pending, the upload
 * answers through `upload`, and the same request again gives `final`.
 */
const pdfLibrary =
  (
    preview: unknown,
    upload: () => unknown,
    final: Record<string, unknown> = {},
  ) =>
  (path: string) => {
    if (path === "/api/v1/intake/pages/save") {
      const first = pdfSaves++ === 0;
      return {
        item_id: "item-1",
        batch_id: "00000000-0000-4000-8000-0000000000b1",
        literature_id: first ? null : "00000000-0000-4000-8000-0000000000a9",
        disposition: first ? null : "created",
        matched_by: null,
        library_title: null,
        metadata: first
          ? { status: "pending", job_id: null, code: null }
          : { status: "completed", job_id: null, code: null },
        missing_folder_ids: [],
        file: {
          file_id: "00000000-0000-4000-8000-0000000000c1",
          action: "upload",
          status: "pending",
          reason: null,
        },
        ...(first ? {} : final),
      };
    }
    if (path.endsWith("/bytes")) return upload();
    return library(preview)(path);
  };
let pdfSaves = 0;

it("saves a PDF page only with its PDF: no “连同 PDF”, and a failed download is not sent but said, with 重试 (E04)", async () => {
  pdfSaves = 0;
  let fail = true;
  const { tab, seen } = await popup({
    current: pdfPage,
    library: pdfLibrary(pdfLookup(), () => ({
      file: {
        file_id: "00000000-0000-4000-8000-0000000000c1",
        action: "upload",
        status: "uploaded",
        reason: null,
      },
    })),
    pdf: (route) =>
      fail
        ? route.fulfill({ status: 403, body: "Forbidden" })
        : route.fulfill({
            status: 200,
            contentType: "application/pdf",
            body: Buffer.from("%PDF-1.7\nsynthetic\n"),
          }),
  });
  try {
    const collect = tab.getByRole("button", {
      name: "收藏此 PDF",
      exact: true,
    });
    await collect.waitFor();
    expect(await tab.getByLabel("连同 PDF").count()).toBe(0);
    expect(await tab.getByText("页面上未找到 PDF，仅收藏书目。").count()).toBe(
      0,
    );
    await collect.click();
    await tab.getByText("未收藏", { exact: true }).waitFor();
    await tab.getByText("PDF 未能下载：网站返回 403。").waitFor();
    expect(await tab.getByText(/已收藏/u).count()).toBe(0);
    expect(seen.some((r) => r.path === "/api/v1/intake/pages/save")).toBe(
      false,
    );
    // 重试 downloads again; this time the PDF is saved.
    fail = false;
    await tab.getByRole("button", { name: "重试", exact: true }).click();
    await tab.getByText("已收藏", { exact: true }).waitFor();
    await tab.getByText("PDF 已上传。").waitFor();
    const saves = seen.filter((r) => r.path === "/api/v1/intake/pages/save");
    // The receipt is asked again with the very same request once uploaded.
    expect(saves).toHaveLength(2);
    expect(saves[1]!.body).toEqual(saves[0]!.body);
    expect(
      (saves[0]!.body as { request: { file: unknown } }).request.file,
    ).toMatchObject({ source_url: PDF });
  } finally {
    await tab.context().close();
  }
}, 60000);

it("files a PDF page's paper already in the library only with the PDF, and waits for a folder when there is nothing else to add (E04)", async () => {
  pdfSaves = 0;
  const { tab, seen } = await popup({
    current: pdfPage,
    library: pdfLibrary(
      pdfLookup({
        found: true,
        collected: true,
        matched_by: "identity",
        literature_id: "00000000-0000-4000-8000-0000000000a1",
        library_title: "In library",
        has_pdf: true,
      }),
      () => ({
        file: {
          file_id: "00000000-0000-4000-8000-0000000000c1",
          action: "upload",
          status: "existing",
          reason: null,
        },
      }),
      {
        literature_id: "00000000-0000-4000-8000-0000000000a1",
        disposition: "matched",
        matched_by: "identity",
        library_title: "In library",
      },
    ),
  });
  try {
    await tab.getByText("已在库 · 已有 PDF").waitFor();
    const collect = tab.getByRole("button", {
      name: "收藏此 PDF",
      exact: true,
    });
    expect(await collect.isDisabled()).toBe(true);
    await chooseFolder(tab, "电解质");
    await collect.click();
    await tab.getByText("已将《In library》放入文件夹「电解质」。").waitFor();
    await tab.getByText("文献库已有相同的 PDF。").waitFor();
    await tab.getByText("已在库", { exact: true }).waitFor();
    const save = seen.find((r) => r.path === "/api/v1/intake/pages/save")!;
    expect(
      (save.body as { request: { file: unknown } }).request.file,
    ).not.toBeNull();
  } finally {
    await tab.context().close();
  }
}, 60000);

it("says 未收藏 when the library refuses a PDF page's upload, and the attachment when it keeps another PDF (E05)", async () => {
  pdfSaves = 0;
  const refused = await popup({
    current: pdfPage,
    library: pdfLibrary(pdfLookup(), () => refusal(422, "intake-pdf-invalid")),
  });
  try {
    const tab = refused.tab;
    await tab.getByRole("button", { name: "收藏此 PDF", exact: true }).click();
    await tab.getByText("未收藏", { exact: true }).waitFor();
    await tab.getByText("PDF 未收藏：下载到的文件不是可读的 PDF。").waitFor();
    expect(await tab.getByText(/已收藏/u).count()).toBe(0);
    await tab.getByRole("button", { name: "重试", exact: true }).waitFor();
  } finally {
    await refused.tab.context().close();
  }
  pdfSaves = 0;
  const attached = await popup({
    current: pdfPage,
    library: pdfLibrary(
      pdfLookup(),
      () => ({
        file: {
          file_id: "00000000-0000-4000-8000-0000000000c1",
          action: "upload",
          status: "attached",
          reason: null,
        },
      }),
      {
        literature_id: "00000000-0000-4000-8000-0000000000a1",
        disposition: "matched",
        matched_by: "identity",
        library_title: "Preprint in library",
      },
    ),
  });
  try {
    const tab = attached.tab;
    await tab.getByRole("button", { name: "收藏此 PDF", exact: true }).click();
    await tab
      .getByText("文献库已有另一份 PDF，这份已存为附件。", { exact: true })
      .waitFor();
    await tab.getByRole("heading", { name: "Preprint in library" }).waitFor();
    expect(await tab.locator("main").textContent()).not.toContain("undefined");
  } finally {
    await attached.tab.context().close();
  }
}, 60000);

it("sends the DOI typed for a PDF page with its save (E06)", async () => {
  pdfSaves = 0;
  const bare: WebPageData = { ...pdfPage, title: null };
  const { tab, seen } = await popup({
    current: bare,
    library: (path, body) => {
      if (path === "/api/v1/intake/pages/preview") {
        const typed = (
          body as { request: { page: WebPageData } }
        ).request.page.meta.find((m) => m.key === "citation_doi");
        return pdfLookup({
          metadata: {
            ...metadata,
            title: null,
            authors: [],
            publication_year: null,
            identifiers: typed
              ? [{ namespace: "doi", value: typed.content }]
              : [],
          },
        });
      }
      return pdfLibrary(pdfLookup(), () => ({
        file: {
          file_id: "00000000-0000-4000-8000-0000000000c1",
          action: "upload",
          status: "uploaded",
          reason: null,
        },
      }))(path);
    },
  });
  try {
    await tab.getByLabel("DOI 或 arXiv 号").fill("10.5555/Typed");
    await tab.getByRole("button", { name: "继续", exact: true }).click();
    await tab.getByText("DOI 10.5555/typed").waitFor();
    await tab.getByRole("button", { name: "收藏此 PDF", exact: true }).click();
    await tab.getByText("PDF 已上传。").waitFor();
    const save = seen.find((r) => r.path === "/api/v1/intake/pages/save")!;
    expect(
      (save.body as { request: { page: WebPageData } }).request.page.meta,
    ).toEqual([
      { attribute: "name", key: "citation_doi", content: "10.5555/typed" },
    ]);
  } finally {
    await tab.context().close();
  }
}, 60000);

/**
 * A library like the Owner's: one top-level folder and about forty below
 * it, three and four levels deep (page specs “选文件夹”).
 */
const tree: [string, string[]][] = [
  [
    "我的文库",
    [
      "合成路径",
      "含能材料",
      "表征方法",
      "计算化学",
      "综述",
      "待读",
      "写作素材",
    ],
  ],
  ["合成路径", ["逆合成规划", "产率预测", "反应条件", "催化剂"]],
  ["反应条件", ["溶剂筛选", "温度优化", "压力"]],
  ["含能材料", ["四唑类", "呋咱类", "硝胺类", "叠氮类", "三唑类"]],
  ["四唑类", ["合成", "表征", "安全性"]],
  ["呋咱类", ["呋咱合成", "爆轰性能"]],
  ["表征方法", ["晶体结构", "热分析", "光谱", "质谱"]],
  ["热分析", ["DSC", "TGA"]],
  ["计算化学", ["DFT", "分子动力学", "机器学习"]],
  ["机器学习", ["产率预测模型", "性质预测", "数据集"]],
  ["写作素材", ["引言", "方法", "讨论"]],
];
const ownerFolders = (() => {
  const ids = new Map<string, string>();
  const id = (name: string) => {
    if (!ids.has(name))
      ids.set(
        name,
        `00000000-0000-4000-8000-${String(ids.size + 1).padStart(12, "0")}`,
      );
    return ids.get(name)!;
  };
  const out: { folder_id: string; parent_id: string | null; name: string }[] = [
    { folder_id: id("我的文库"), parent_id: null, name: "我的文库" },
  ];
  for (const [parent, children] of tree)
    for (const name of children)
      out.push({ folder_id: id(name), parent_id: id(parent), name });
  return { folders: out, id };
})();
const ownerLibrary = (path: string) =>
  path === "/api/v1/intake/folders"
    ? { items: ownerFolders.folders }
    : library(lookup())(path);
const rowNames = (tab: Page) =>
  tab.locator(".picker-row .picker-name").allTextContents();

it("chooses a folder among forty from a panel: search with paths, recent ones still there, the tree folded but the only top folder (page specs “选文件夹”)", async () => {
  const { id } = ownerFolders;
  expect(ownerFolders.folders.length).toBeGreaterThanOrEqual(40);
  const { tab, seen } = await popup({
    stored: {
      address: ORIGIN,
      key: "web-key-1",
      // The second was deleted in the library since: not listed.
      "recent-folders": [
        id("产率预测"),
        "00000000-0000-4000-8000-00000000dead",
        id("DSC"),
      ],
    },
    library: ownerLibrary,
  });
  const shots = process.env.SCIRETRIEVER_EXTENSION_SHOTS;
  try {
    const folder = tab.getByLabel("文件夹", { exact: true });
    await folder.click();
    expect(await folder.getAttribute("aria-expanded")).toBe("true");
    // The search box has the focus; the recent folders by their paths.
    expect(
      await tab.evaluate(() => document.activeElement?.getAttribute("role")),
    ).toBe("combobox");
    expect(await tab.locator(".picker-heading").textContent()).toBe("最近用过");
    expect((await rowNames(tab)).slice(0, 4)).toEqual([
      "我的文库 › 合成路径 › 产率预测",
      "我的文库 › 表征方法 › 热分析 › DSC",
      "不放入文件夹",
      "我的文库",
    ]);
    // The only top folder is open, the rest folded.
    expect((await rowNames(tab)).slice(4)).toEqual(tree[0]![1]);
    if (shots) {
      await tab.setViewportSize({ width: 360, height: 600 });
      await tab.screenshot({ path: join(shots, "11-folder-panel-recent.png") });
    }
    // Search: by name, any case, each with its path.
    await tab.keyboard.type("产率");
    expect(await rowNames(tab)).toEqual([
      "产率预测 · 我的文库 › 合成路径",
      "产率预测模型 · 我的文库 › 计算化学 › 机器学习",
    ]);
    if (shots)
      await tab.screenshot({ path: join(shots, "12-folder-search.png") });
    await tab.keyboard.press("ArrowDown");
    await tab.keyboard.press("Enter");
    expect(await folder.textContent()).toContain("产率预测模型");
    expect(await folder.getAttribute("aria-expanded")).toBe("false");
    await folder.click();
    await tab.keyboard.type("dsc");
    expect(await rowNames(tab)).toEqual(["DSC · 我的文库 › 表征方法 › 热分析"]);
    await tab.keyboard.press("Backspace");
    await tab.keyboard.press("Backspace");
    await tab.keyboard.press("Backspace");
    await tab.keyboard.type("不存在");
    await tab.getByText("没有名为“不存在”的文件夹").waitFor();
    // Esc folds it and keeps the choice.
    await tab.keyboard.press("Escape");
    expect(await folder.textContent()).toContain("产率预测模型");
    // Opened again: the chosen folder's branch is open and it is in view.
    await folder.click();
    const names = await rowNames(tab);
    expect(names).toContain("机器学习");
    expect(names).toContain("产率预测模型");
    const selected = tab.locator(
      '.picker-row[aria-selected="true"]:not([aria-label])',
    );
    expect(await selected.textContent()).toContain("产率预测模型");
    expect(await selected.isVisible()).toBe(true);
    // Collected into it, it is the most recent folder.
    await tab.keyboard.press("Escape");
    await tab.getByRole("button", { name: "收藏", exact: true }).click();
    await tab.getByText(/并放入文件夹「产率预测模型」/u).waitFor();
    const save = seen.find((r) => r.path === "/api/v1/intake/pages/save")!;
    expect(
      (save.body as { request: { folder_ids: string[] } }).request.folder_ids,
    ).toEqual([id("产率预测模型")]);
    expect(extensionOf(tab).local["recent-folders"]).toEqual([
      id("产率预测模型"),
      id("产率预测"),
      "00000000-0000-4000-8000-00000000dead",
    ]);
  } finally {
    await tab.context().close();
  }
}, 60000);

it("moves through the folder tree with the keys: down and up, right opens, left folds or goes up, Enter chooses; a click outside keeps the choice", async () => {
  const { tab } = await popup({ library: ownerLibrary });
  const shots = process.env.SCIRETRIEVER_EXTENSION_SHOTS;
  try {
    const folder = tab.getByLabel("文件夹", { exact: true });
    await folder.click();
    const active = () =>
      tab.locator(".picker-row[data-active] .picker-name").textContent();
    // 不放入文件夹, 我的文库, 合成路径.
    await tab.keyboard.press("ArrowDown");
    await tab.keyboard.press("ArrowDown");
    expect(await active()).toBe("合成路径");
    await tab.keyboard.press("ArrowRight");
    expect(await rowNames(tab)).toContain("反应条件");
    await tab.keyboard.press("ArrowDown");
    await tab.keyboard.press("ArrowDown");
    await tab.keyboard.press("ArrowDown");
    expect(await active()).toBe("反应条件");
    await tab.keyboard.press("ArrowRight");
    expect(await rowNames(tab)).toContain("温度优化");
    if (shots) {
      await tab.setViewportSize({ width: 360, height: 600 });
      await tab.screenshot({ path: join(shots, "13-folder-third-level.png") });
    }
    await tab.keyboard.press("ArrowLeft");
    expect(await rowNames(tab)).not.toContain("温度优化");
    // Folded already: left goes up to the parent.
    await tab.keyboard.press("ArrowLeft");
    expect(await active()).toBe("合成路径");
    await tab.keyboard.press("ArrowUp");
    expect(await active()).toBe("我的文库");
    await tab.keyboard.press("Enter");
    expect(await folder.textContent()).toContain("我的文库");
    // A click on a ▸ opens without choosing; a click outside folds the panel.
    await folder.click();
    await tab
      .locator(".picker-row", { hasText: "含能材料" })
      .locator(".picker-twisty")
      .click();
    expect(await rowNames(tab)).toContain("四唑类");
    await tab.locator("h1").click();
    expect(await folder.getAttribute("aria-expanded")).toBe("false");
    expect(await folder.textContent()).toContain("我的文库");
  } finally {
    await tab.context().close();
  }
}, 60000);

it("leaves the keys to an input method while it composes: Enter takes the candidate, not a folder (R04)", async () => {
  const { tab } = await popup({ library: library(lookup()) });
  try {
    const folder = tab.getByLabel("文件夹", { exact: true });
    await folder.click();
    const search = tab.getByRole("combobox", { name: "搜索文件夹" });
    await search.fill("电");
    for (const init of [
      { key: "Enter", isComposing: true },
      { key: "ArrowDown", isComposing: true },
      { key: "Escape", isComposing: true },
      { key: "Enter", keyCode: 229 },
    ])
      await search.dispatchEvent("keydown", { bubbles: true, ...init });
    expect(await folder.getAttribute("aria-expanded")).toBe("true");
    expect(await folder.textContent()).toContain("不放入文件夹");
    // Composed: a plain Enter chooses.
    await search.press("Enter");
    expect(await folder.getAttribute("aria-expanded")).toBe("false");
    expect(await folder.textContent()).toContain("电解质");
  } finally {
    await tab.context().close();
  }
}, 60000);

const F1 = "00000000-0000-4000-8000-0000000000f1",
  F2 = "00000000-0000-4000-8000-0000000000f2";
/** The requests of each `/pages/save`, in order. */
const saves = (seen: { path: string; body: unknown }[]) =>
  seen
    .filter((r) => r.path === "/api/v1/intake/pages/save")
    .map((r) => (r.body as { request: Record<string, unknown> }).request);

it("starts from the choice “收藏” was last pressed with: its folder or none, and the “收藏之后” boxes as last set, each library address apart; a folder deleted since is none (Owner 2026-12-16)", async () => {
  const other = "http://localhost:4100";
  const profile = await extension({
    stored: {
      address: ORIGIN,
      key: "web-key-1",
      [`last-folder:${ORIGIN}`]: "00000000-0000-4000-8000-00000000dead",
      [`last-folder:${other}`]: F2,
      [`follow-up:${other}`]: { acquire_pdf: true, archive: true },
    },
    library: library(lookup(), {
      follow_up: { acquire_pdf: "pending", archive: null },
    }),
  });
  const local = profile.state.local;
  const shots = process.env.SCIRETRIEVER_EXTENSION_SHOTS;
  try {
    await profile.open("background");
    const first = await profile.open("popup");
    const folder = first.getByLabel("文件夹", { exact: true });
    await first.getByText("收藏之后", { exact: true }).waitFor();
    // Another address's choice is not this library's; the deleted folder is none.
    expect(await folder.textContent()).toContain("不放入文件夹");
    expect(await first.getByLabel("获取 PDF").isChecked()).toBe(false);
    expect(await first.getByLabel("解析全文").isChecked()).toBe(false);
    await first.getByText("调用模型，产生费用", { exact: true }).waitFor();
    await first.getByLabel("获取 PDF").check();
    await expect
      .poll(() => local[`follow-up:${ORIGIN}`])
      .toEqual({ acquire_pdf: true, archive: false });
    await chooseFolder(first, "电解质");
    await first.getByRole("button", { name: "收藏", exact: true }).click();
    // Still undecided after the PDF went in: handed over.
    await first
      .getByText("已交给文献库：需要时获取 PDF，进度见文献库的“任务”。")
      .waitFor();
    expect(local[`last-folder:${ORIGIN}`]).toBe(F1);
    expect(saves(profile.seen)[0]).toMatchObject({
      folder_ids: [F1],
      follow_up: { acquire_pdf: true, archive: false },
    });
    expect(local[`last-folder:${other}`]).toBe(F2);
    expect(local[`follow-up:${other}`]).toEqual({
      acquire_pdf: true,
      archive: true,
    });
    await expect.poll(() => profile.state.session).toEqual({});
    await first.close();

    const second = await profile.open("popup");
    const again = second.getByLabel("文件夹", { exact: true });
    await second.getByText("收藏之后", { exact: true }).waitFor();
    expect(await again.textContent()).toContain("电解质");
    expect(await second.getByLabel("获取 PDF").isChecked()).toBe(true);
    expect(await second.getByLabel("解析全文").isChecked()).toBe(false);
    if (shots) {
      await second.setViewportSize({ width: 360, height: 460 });
      await second.screenshot({
        path: join(shots, "15-default-folder-follow-up.png"),
      });
    }
    // “不放入文件夹” is remembered too; nothing asked sends no follow_up.
    await chooseFolder(second, "不放入文件夹");
    await second.getByLabel("获取 PDF").uncheck();
    await second.getByRole("button", { name: "收藏", exact: true }).click();
    await second.getByText("已收藏到当天的「网页收藏」。").waitFor();
    await second.getByText("PDF 已上传。").waitFor();
    expect(local[`last-folder:${ORIGIN}`]).toBe("");
    expect(saves(profile.seen).at(-1)).not.toHaveProperty("follow_up");
    expect(await second.getByText(/进度见|版本较旧/u).count()).toBe(0);
    await expect.poll(() => profile.state.session).toEqual({});
    await second.close();

    const third = await profile.open("popup");
    await third.getByText("收藏之后", { exact: true }).waitFor();
    expect(
      await third.getByLabel("文件夹", { exact: true }).textContent(),
    ).toContain("不放入文件夹");
    expect(await third.getByLabel("获取 PDF").isChecked()).toBe(false);
  } finally {
    await profile.context.close();
  }
}, 60000);

it("lets “收藏” ask the library to fetch the PDF a paper in the library lacks; with a PDF there, “获取 PDF” adds nothing to do (Owner 2026-12-16)", async () => {
  const inLibrary = (has_pdf: boolean) =>
    lookup({
      found: true,
      collected: true,
      matched_by: "identity",
      literature_id: "00000000-0000-4000-8000-0000000000a1",
      library_title: "In library",
      has_pdf,
      pdf_url: null,
      folder_ids: [F2],
    });
  const shots = process.env.SCIRETRIEVER_EXTENSION_SHOTS;
  const has = await popup({
    stored: {
      address: ORIGIN,
      key: "web-key-1",
      [`last-folder:${ORIGIN}`]: F2,
    },
    library: library(inLibrary(true)),
  });
  try {
    const tab = has.tab;
    await tab.getByText("已在库 · 已有 PDF").waitFor();
    // The folder last chosen is one it is in: named, and nothing to do.
    expect(
      await tab.getByLabel("文件夹", { exact: true }).textContent(),
    ).toContain("硫化物");
    const collect = tab.getByRole("button", { name: "收藏", exact: true });
    expect(await collect.isDisabled()).toBe(true);
    expect(await collect.getAttribute("title")).toBe("已在这个文件夹");
    await tab.getByLabel("获取 PDF").check();
    await tab.getByLabel("解析全文").check();
    expect(await collect.isDisabled()).toBe(true);
  } finally {
    await has.tab.context().close();
  }
  const lacks = await popup({
    library: library(inLibrary(false), {
      disposition: "matched",
      matched_by: "identity",
      library_title: "In library",
      file: null,
      follow_up: { acquire_pdf: "started", archive: "pending" },
    }),
  });
  try {
    const tab = lacks.tab;
    await tab.getByText("已在库 · 尚无 PDF").waitFor();
    const collect = tab.getByRole("button", { name: "收藏", exact: true });
    expect(await collect.isDisabled()).toBe(true);
    expect(await tab.getByLabel("连同 PDF").count()).toBe(0);
    await tab.getByLabel("获取 PDF").check();
    expect(await collect.isDisabled()).toBe(false);
    expect(await collect.getAttribute("title")).toBeNull();
    await tab.getByLabel("解析全文").check();
    if (shots) {
      await tab.setViewportSize({ width: 360, height: 420 });
      await tab.screenshot({
        path: join(shots, "16-in-library-fetch-pdf.png"),
      });
    }
    await collect.click();
    await tab.getByText("文献库已有《In library》。").waitFor();
    await tab
      .getByText("已开始获取 PDF，之后需要时解析全文，进度见文献库的“任务”。")
      .waitFor();
    if (shots)
      await tab.screenshot({ path: join(shots, "17-follow-up-result.png") });
    // No PDF was handed over: the first answer is the one said.
    expect(saves(lacks.seen)).toHaveLength(1);
    expect(saves(lacks.seen)[0]).toMatchObject({
      folder_ids: [],
      file: null,
      follow_up: { acquire_pdf: true, archive: true },
    });
  } finally {
    await lacks.tab.context().close();
  }
}, 60000);

it("saves again without “收藏之后”, under the same request, when an older library refuses the field, and says it did not go on (Owner 2026-12-16)", async () => {
  const { tab, seen } = await popup({
    stored: {
      address: ORIGIN,
      key: "web-key-1",
      [`follow-up:${ORIGIN}`]: { acquire_pdf: false, archive: true },
    },
    library: (path, body) =>
      path === "/api/v1/intake/pages/save" &&
      "follow_up" in (body as { request: object }).request
        ? refusal(400, "intake-input-invalid")
        : library(lookup())(path),
  });
  try {
    expect(await tab.getByLabel("解析全文").isChecked()).toBe(true);
    await tab.getByRole("button", { name: "收藏", exact: true }).click();
    await tab.getByText("文献库版本较旧，没有接着获取与解析").waitFor();
    await tab.getByText("PDF 已上传。").waitFor();
    await tab.getByText("已收藏", { exact: true }).waitFor();
    const [asked, again] = saves(seen);
    expect(asked!.follow_up).toEqual({ acquire_pdf: false, archive: true });
    // The same request, request_id included, only without the field.
    expect(again).not.toHaveProperty("follow_up");
    expect(again).toEqual({ ...asked, follow_up: undefined });
    expect(saves(seen)).toHaveLength(2);
  } finally {
    await tab.context().close();
  }
}, 60000);

it("reads the receipt once more with the same request after the PDF went in, and says the steps as the library then decided them (page specs “收藏之后”)", async () => {
  for (const reread of ["answered", "failed"] as const) {
    let saved = 0;
    const { tab, seen } = await popup({
      stored: {
        address: ORIGIN,
        key: "web-key-1",
        [`follow-up:${ORIGIN}`]: { acquire_pdf: true, archive: true },
      },
      library: (path) => {
        if (path !== "/api/v1/intake/pages/save")
          return library(lookup())(path);
        if (saved++ === 0)
          return library(lookup(), {
            follow_up: { acquire_pdf: "pending", archive: "pending" },
          })(path);
        return reread === "failed"
          ? refusal(503, "intake-unavailable")
          : library(lookup(), {
              file: {
                file_id: "00000000-0000-4000-8000-0000000000c1",
                action: "upload",
                status: "uploaded",
                reason: null,
              },
              follow_up: { acquire_pdf: "skipped", archive: "started" },
            })(path);
      },
    });
    try {
      await tab.getByRole("button", { name: "收藏", exact: true }).click();
      await tab.getByText("PDF 已上传。").waitFor();
      await tab
        .getByText(
          reread === "answered"
            ? "已开始解析全文，进度见文献库的“任务”。"
            : "已交给文献库：需要时获取 PDF、解析全文，进度见文献库的“任务”。",
        )
        .waitFor();
      // Read once, not polled: the same request after the bytes.
      const paths = seen.map((r) => r.path);
      expect(paths.filter((p) => p.endsWith("/pages/save"))).toHaveLength(2);
      expect(paths.at(-1)).toBe("/api/v1/intake/pages/save");
      expect(paths.at(-2)).toMatch(/\/bytes$/u);
      const [first, again] = saves(seen);
      expect(again).toEqual(first);
    } finally {
      await tab.context().close();
    }
  }
}, 60000);
