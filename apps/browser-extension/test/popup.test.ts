import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, type Browser, type Page, type Route } from "playwright";
import { buildBrowserExtension } from "../../../scripts/build-browser-extension.mjs";
import type { WebPageData } from "../src/page.js";

/**
 * The popup in Chromium with a stand-in for the extension API. The popup,
 * the library it talks to and the publisher's PDF share one test origin, so
 * the browser's own rules (cookies, credentials) still apply to each request.
 */
// Localhost counts as a secure context, as an extension page does: the
// popup hashes the PDF and makes request IDs with Web Crypto.
const ORIGIN = "http://localhost:4199";
const PDF = `${ORIGIN}/article/abc/pdf`;
let browser: Browser, directory: string;
beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
  directory = await buildBrowserExtension(
    await mkdtemp(join(tmpdir(), "sciretriever-popup-")),
  );
});
afterAll(async () => {
  await browser?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const page: WebPageData = {
  url: "https://journal.test/article/abc",
  title: "Argyrodite electrolyte one | Journal",
  meta: [{ attribute: "name", key: "citation_doi", content: "10.5555/abc" }],
  json_ld: [],
  is_pdf: false,
};
const metadata = {
  title: "Argyrodite electrolyte one",
  authors: ["Smith", "Lee", "Wang", "Zhao"].map((display_name) => ({
    display_name,
  })),
  publication_year: 2021,
  identifiers: [{ namespace: "doi", value: "10.5555/abc" }],
};
const lookup = (patch: Record<string, unknown> = {}) => ({
  found: false,
  literature_id: null,
  library_title: null,
  metadata,
  has_pdf: false,
  pdf_url: PDF,
  matched_by: null,
  ...patch,
});
const folders = [
  {
    folder_id: "00000000-0000-4000-8000-0000000000f1",
    parent_id: null,
    name: "电解质",
  },
  {
    folder_id: "00000000-0000-4000-8000-0000000000f2",
    parent_id: "00000000-0000-4000-8000-0000000000f1",
    name: "硫化物",
  },
];
const ok = (result: unknown) => ({
  status: 200,
  contentType: "application/json",
  body: JSON.stringify({ protocol_version: 1, result }),
});

interface Seen {
  path: string;
  body: unknown;
  cookie: string | null;
  authorization: string | null;
}
/**
 * Opens the popup with `stored` as the extension's saved connection; the
 * library answers through `library`, the PDF through `pdf`.
 */
async function popup(options: {
  stored?: Record<string, string> | null;
  permission?: boolean;
  library?: (path: string, body: unknown) => unknown;
  pdf?: (route: Route) => Promise<void>;
  /** The page the popup reads; the publisher's article page by default. */
  current?: WebPageData;
}): Promise<{ tab: Page; seen: Seen[] }> {
  const context = await browser.newContext();
  // A publisher's sign-in cookie: it goes with the PDF, never to the library.
  await context.addCookies([
    { name: "session", value: "publisher", url: ORIGIN },
  ]);
  const tab = await context.newPage();
  const seen: Seen[] = [];
  await tab.addInitScript(
    ({ stored, permission, current }) => {
      const memory: Record<string, unknown> = { ...(stored ?? {}) };
      const asked: string[][] = [];
      Object.assign(window, {
        __memory: memory,
        __asked: asked,
        chrome: {
          storage: {
            local: {
              get: async (keys: string[]) =>
                Object.fromEntries(
                  keys.filter((k) => k in memory).map((k) => [k, memory[k]]),
                ),
              set: async (items: Record<string, unknown>) => {
                Object.assign(memory, items);
              },
              remove: async (keys: string[]) => {
                for (const key of keys) delete memory[key];
              },
            },
          },
          permissions: {
            request: async ({ origins }: { origins: string[] }) => {
              asked.push(origins);
              return permission;
            },
            contains: async () => permission,
          },
          tabs: { query: async () => [{ id: 1, url: current.url }] },
          scripting: {
            executeScript: async () => [{ result: current }],
          },
        },
      });
    },
    {
      stored:
        options.stored === undefined
          ? { address: ORIGIN, key: "web-key-1" }
          : options.stored,
      permission: options.permission ?? true,
      current: options.current ?? page,
    },
  );
  await tab.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/article/abc/pdf")
      return (
        options.pdf?.(route) ??
        route.fulfill({
          status: 200,
          contentType: "application/pdf",
          body: Buffer.from("%PDF-1.7\nsynthetic\n"),
        })
      );
    if (url.pathname.startsWith("/api/")) {
      const headers = route.request().headers();
      const type = headers["content-type"] ?? "";
      const body = type.includes("json")
        ? route.request().postDataJSON()
        : null;
      seen.push({
        path: url.pathname,
        body,
        cookie: headers.cookie ?? null,
        authorization: headers.authorization ?? null,
      });
      const reply = options.library?.(url.pathname, body);
      return route.fulfill(
        reply && typeof reply === "object" && "status" in reply
          ? (reply as Parameters<Route["fulfill"]>[0])
          : ok(reply ?? {}),
      );
    }
    const name = url.pathname.slice(1) || "popup.html";
    return route.fulfill({
      status: 200,
      contentType: name.endsWith(".js")
        ? "text/javascript"
        : name.endsWith(".css")
          ? "text/css"
          : "text/html",
      body: await readFile(join(directory, name)),
    });
  });
  await tab.goto(`${ORIGIN}/popup.html`);
  return { tab, seen };
}
/** The library of these tests: the preview given, folders, saving. */
const library =
  (preview: unknown, save: Record<string, unknown> = {}) =>
  (path: string) => {
    if (path === "/api/v1/intake/pages/preview") return preview;
    if (path === "/api/v1/intake/folders") return { items: folders };
    if (path === "/api/v1/intake/pages/save")
      return {
        item_id: "item-1",
        batch_id: "00000000-0000-4000-8000-0000000000b1",
        literature_id: "00000000-0000-4000-8000-0000000000a1",
        disposition: "created",
        metadata: { status: "completed", job_id: null, code: null },
        missing_folder_ids: [],
        file: {
          file_id: "00000000-0000-4000-8000-0000000000c1",
          action: "upload",
          status: "pending",
          reason: null,
        },
        ...save,
      };
    if (path.endsWith("/bytes"))
      return {
        file: {
          file_id: "00000000-0000-4000-8000-0000000000c1",
          action: "upload",
          status: "uploaded",
          reason: null,
        },
      };
    return {};
  };

/** What the popup keeps in the extension's local storage. */
const memory = (tab: Page) =>
  tab.evaluate(
    () => (window as unknown as { __memory: Record<string, unknown> }).__memory,
  );
const refuse = (status: 401 | 429) => ({
  status,
  contentType: "application/json",
  body: JSON.stringify({
    protocol_version: 1,
    code: status === 401 ? "login-failed" : "login-rate-limited",
    message: "refused",
  }),
});
/** Fills in the address and the Web key, and presses “连接”. */
async function fillIn(tab: Page, address: string, key: string) {
  await tab.getByLabel("文献库地址").fill(address);
  await tab.getByLabel("密钥", { exact: true }).fill(key);
  await tab.getByRole("button", { name: "连接", exact: true }).click();
}

it("asks for the address and the Web key when not connected, and needs the browser's permission for the address", async () => {
  const { tab, seen } = await popup({ stored: null, permission: false });
  try {
    await tab.getByRole("heading", { name: "连接文献库" }).waitFor();
    expect(await tab.locator("footer").textContent()).toBe("");
    expect(await tab.getByLabel("文献库地址").inputValue()).toBe(
      "http://localhost:4174",
    );
    expect(
      await tab.getByLabel("密钥", { exact: true }).getAttribute("type"),
    ).toBe("password");
    // One secondary line under the key: where it comes from. On a service
    // with accounts each person makes their own (technical 10 §9.4); only a
    // single library points at the key file (ADR 0077).
    const where = tab.locator("#key + p.note");
    expect(await where.textContent()).toBe(
      "用账号登录文献库的，在网页“设置 → Agent 接入”中新建钥匙；只用密码登录的，密钥保存在运行文献库的计算机上的 ~/.sciretriever/web-key，也可向 Agent 询问。",
    );
    expect(await tab.locator("main").textContent()).not.toContain("api_key");
    const output = process.env.SCIRETRIEVER_EXTENSION_SHOTS;
    if (output) {
      await mkdir(output, { recursive: true });
      await tab.setViewportSize({ width: 360, height: 320 });
      await tab.screenshot({ path: join(output, "popup-not-connected.png") });
    }
    // The browser asks for the library's address; refused, it cannot connect.
    await fillIn(tab, "http://localhost:4174", "secret");
    await tab
      .getByText("未获得访问 http://localhost:4174 的权限，无法连接")
      .waitFor();
    expect(
      await tab.evaluate(
        () => (window as unknown as { __asked: string[][] }).__asked,
      ),
    ).toEqual([["http://localhost:4174/*"]]);
    expect(seen).toEqual([]);
    expect(await memory(tab)).toEqual({});
  } finally {
    await tab.context().close();
  }
}, 60000);

it("tries the Web key once and keeps it only when the library accepts it; a wrong key and too many tries say so", async () => {
  let answer: 200 | 401 | 429 = 401;
  const { tab, seen } = await popup({
    stored: null,
    library: (path) =>
      answer === 200 ? library(lookup())(path) : refuse(answer),
  });
  try {
    await fillIn(tab, ORIGIN, "wrong");
    await tab.getByText("密钥无效，请重新填写", { exact: true }).waitFor();
    expect(await memory(tab)).toEqual({});
    answer = 429;
    await fillIn(tab, ORIGIN, "wrong");
    await tab
      .getByText("尝试次数过多，请 1 分钟后重试", { exact: true })
      .waitFor();
    expect(await memory(tab)).toEqual({});
    answer = 200;
    await fillIn(tab, ORIGIN, "web-key-2");
    await tab
      .getByRole("heading", { name: "Argyrodite electrolyte one" })
      .waitFor();
    expect(await memory(tab)).toEqual({ address: ORIGIN, key: "web-key-2" });
    // Each try carried the key it was given, and nothing else did.
    expect(seen.slice(0, 3).map((r) => [r.path, r.authorization])).toEqual([
      ["/api/v1/intake/folders", "Bearer wrong"],
      ["/api/v1/intake/folders", "Bearer wrong"],
      ["/api/v1/intake/folders", "Bearer web-key-2"],
    ]);
    expect(seen.every((r) => r.cookie === null)).toBe(true);
    expect(seen.some((r) => r.path.includes("device-connections"))).toBe(false);
  } finally {
    await tab.context().close();
  }
}, 60000);

it("goes back to asking for the key when the library no longer accepts it, and keeps the address", async () => {
  const { tab } = await popup({ library: () => refuse(401) });
  try {
    await tab.getByRole("heading", { name: "连接文献库" }).waitFor();
    await tab.getByText("密钥已失效，请重新填写", { exact: true }).waitFor();
    expect(await tab.getByLabel("文献库地址").inputValue()).toBe(ORIGIN);
    expect(await memory(tab)).toEqual({ address: ORIGIN });
  } finally {
    await tab.context().close();
  }
}, 60000);

it("drops a device token kept by an earlier version and asks for the Web key", async () => {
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

it("forgets the key on “断开连接” and keeps the address", async () => {
  const { tab } = await popup({ library: library(lookup()) });
  try {
    await tab.getByRole("button", { name: "设置", exact: true }).click();
    await tab.getByRole("button", { name: "断开连接", exact: true }).click();
    await tab.getByText("已删除本机保存的密钥。", { exact: true }).waitFor();
    expect(await memory(tab)).toEqual({ address: ORIGIN });
  } finally {
    await tab.context().close();
  }
}, 60000);

it("names the account it collects into on a service with accounts; a single library, or one that cannot say, shows the address only (Owner 2026-12-12)", async () => {
  const withAccount = (account: unknown) => (path: string, body: unknown) =>
    path === "/api/v1/intake/account" ? account : library(lookup())(path, body);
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
    await tab.getByLabel("文件夹").selectOption({ label: "电解质" });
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
        found: true,
        collected: true,
        matched_by: "similarity",
        literature_id: "00000000-0000-4000-8000-0000000000a1",
        library_title: "In library",
      }),
      {
        disposition: "enriched",
        matched_by: "similarity",
        library_title: "In library",
      },
    ),
  });
  try {
    const tab = similar.tab;
    await tab.getByText("已在库 · 尚无 PDF").waitFor();
    await tab.getByText("按书目相似度匹配到文献库中的文献").waitFor();
    expect(await tab.getByLabel("连同 PDF").isChecked()).toBe(true);
    await tab.getByLabel("文件夹").selectOption({ label: "电解质" });
    const shots = process.env.SCIRETRIEVER_WEB_0079_SHOTS;
    if (shots) {
      await tab.setViewportSize({ width: 360, height: 420 });
      await tab.screenshot({ path: join(shots, "extension-in-library.png") });
    }
    await tab.getByRole("button", { name: "收藏", exact: true }).click();
    await tab.getByText("已将《In library》放入文件夹「电解质」。").waitFor();
    await tab.getByText("PDF 已上传。").waitFor();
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
    expect(
      await tab.getByLabel("文件夹").locator("option").allTextContents(),
    ).toEqual(["不放入文件夹", "电解质", "　硫化物"]);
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
    await tab.getByLabel("文件夹").selectOption({ label: "　硫化物" });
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

it("shows a candidate as 候选 and collects it into the library without a folder or a PDF (ADR 0067 §3, E01)", async () => {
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
    await tab.getByText("候选 · 已有 PDF", { exact: true }).waitFor();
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
        matched_by: "similarity",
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
        matched_by: "similarity",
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
    await tab.getByLabel("文件夹").selectOption({ label: "电解质" });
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
