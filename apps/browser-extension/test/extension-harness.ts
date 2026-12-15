import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll } from "vitest";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
  type Route,
} from "playwright";
import { buildBrowserExtension } from "../../../scripts/build-browser-extension.mjs";
import type { WebPageData } from "../src/page.js";

/**
 * The built popup and service worker in Chromium, each in its own page, with
 * a stand-in for the extension API kept here in Node: storage, permissions,
 * tabs, badges and the messages between the two pages. Closing the popup's
 * page is closing the popup. The popup, the worker, the library and the
 * publisher's PDF share one test origin, so the browser's own rules
 * (cookies, credentials) still apply to each request.
 */
// Localhost counts as a secure context, as an extension page does: the
// extension hashes the PDF and makes request IDs with Web Crypto.
export const ORIGIN = "http://localhost:4199";
export const PDF = `${ORIGIN}/article/abc/pdf`;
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

export const page: WebPageData = {
  url: "https://journal.test/article/abc",
  title: "Argyrodite electrolyte one | Journal",
  meta: [{ attribute: "name", key: "citation_doi", content: "10.5555/abc" }],
  json_ld: [],
  is_pdf: false,
};
export const metadata = {
  title: "Argyrodite electrolyte one",
  authors: ["Smith", "Lee", "Wang", "Zhao"].map((display_name) => ({
    display_name,
  })),
  publication_year: 2021,
  identifiers: [{ namespace: "doi", value: "10.5555/abc" }],
};
export const lookup = (patch: Record<string, unknown> = {}) => ({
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
export const refuse = (status: 401 | 404 | 429) => ({
  status,
  contentType: "application/json",
  body: JSON.stringify({
    protocol_version: 1,
    code:
      status === 401
        ? "login-failed"
        : status === 404
          ? "extension-request-unknown"
          : "login-rate-limited",
    message: "refused",
  }),
});

interface Seen {
  path: string;
  body: unknown;
  cookie: string | null;
  authorization: string | null;
  /** `X-Sciretriever-Extension-Version`, and the protocol version beside it. */
  versions: [string | null, string | null];
}

/** The extension's state as the stand-in API keeps it. */
interface Extension {
  local: Record<string, unknown>;
  session: Record<string, unknown>;
  /** Origins the browser was asked for. */
  asked: string[][];
  tabs: { created: string[]; removed: number[]; activated: number[] };
  /** The badge on each tab: text and colour. */
  badges: Record<number, { text?: string; color?: string }>;
  /** Tabs the browser no longer has: badges for them are refused. */
  closed: Set<number>;
  /** The worker's page, once open. */
  worker: Page | null;
  /** The active tab (1 by default) and its page, as the popup reads it. */
  tabId: number;
  current: WebPageData;
  /** Tells the worker's listeners that a tab changed or closed. */
  fire(event: "updated" | "removed", ...args: unknown[]): Promise<void>;
}
const extensions = new WeakMap<BrowserContext, Extension>();
export const extensionOf = (tab: Page) => extensions.get(tab.context())!;

/** Runs in each page: the extension API, every call answered by Node. */
function fakeChrome() {
  type Listener = (...args: unknown[]) => unknown;
  const send = (...args: unknown[]) =>
    (window as unknown as { __chrome: Listener }).__chrome(...args);
  const call =
    (op: string) =>
    (...args: unknown[]) =>
      send(op, args);
  const listeners: Record<string, Listener[]> = {};
  const on = (kind: string) => ({
    addListener: (listener: Listener) => {
      (listeners[kind] ??= []).push(listener);
      void send("listen", [kind]);
    },
  });
  const area = (name: string) => ({
    get: call(`${name}.get`),
    set: call(`${name}.set`),
    remove: call(`${name}.remove`),
    onChanged: on(`${name}.changed`),
  });
  Object.assign(window, {
    __fire: (kind: string, args: unknown[]) => {
      for (const listener of listeners[kind] ?? []) listener(...args);
    },
    // A message is answered by the listener that keeps the channel open.
    __deliver: (message: unknown) =>
      new Promise((respond) => {
        for (const listener of listeners.message ?? [])
          if (listener(message, {}, respond) === true) return;
        respond(undefined);
      }),
    chrome: {
      storage: { local: area("local"), session: area("session") },
      permissions: {
        request: call("permissions.request"),
        contains: call("permissions.contains"),
      },
      tabs: {
        query: call("tabs.query"),
        create: call("tabs.create"),
        remove: call("tabs.remove"),
        update: call("tabs.update"),
        onUpdated: on("updated"),
        onRemoved: on("removed"),
      },
      scripting: {
        executeScript: async () => [{ result: await send("current", []) }],
      },
      runtime: {
        sendMessage: call("runtime.sendMessage"),
        onMessage: on("message"),
        getPlatformInfo: call("runtime.getPlatformInfo"),
      },
      action: {
        setBadgeText: call("action.setBadgeText"),
        setBadgeBackgroundColor: call("action.setBadgeBackgroundColor"),
      },
    },
  });
  // The brand list Edge gives, with the noise brands around it.
  Object.defineProperty(Navigator.prototype, "userAgentData", {
    get: () => ({
      brands: [
        { brand: "Not)A;Brand", version: "8" },
        { brand: "Chromium", version: "138" },
        { brand: "Microsoft Edge", version: "138" },
      ],
    }),
  });
}

/** Where each page listens, and the calls it makes, answered here. */
function answer(extension: Extension, options: { permission: boolean }) {
  const listening = new Map<string, Set<Page>>();
  const tell = (kind: string, ...args: unknown[]) => {
    for (const page of listening.get(kind) ?? [])
      if (!page.isClosed())
        void page
          .evaluate(
            ([kind, args]) => {
              (
                window as unknown as {
                  __fire: (kind: string, args: unknown[]) => void;
                }
              ).__fire(kind as string, args as unknown[]);
            },
            [kind, args] as const,
          )
          .catch(() => undefined);
  };
  extension.fire = async (event, ...args) => tell(event, ...args);
  const store = (name: "local" | "session") => {
    const memory = extension[name];
    return {
      get: (keys: string[] | null) =>
        Object.fromEntries(
          (keys ?? Object.keys(memory))
            .filter((k) => k in memory)
            .map((k) => [k, memory[k]]),
        ),
      set: (items: Record<string, unknown>) => {
        const changes = Object.fromEntries(
          Object.entries(items).map(([k, v]) => [
            k,
            { oldValue: memory[k], newValue: v },
          ]),
        );
        Object.assign(memory, structuredClone(items));
        tell(`${name}.changed`, changes);
      },
      remove: (keys: string[]) => {
        const changes = Object.fromEntries(
          keys
            .filter((k) => k in memory)
            .map((k) => [k, { oldValue: memory[k] }]),
        );
        for (const key of keys) delete memory[key];
        tell(`${name}.changed`, changes);
      },
    };
  };
  const areas = { local: store("local"), session: store("session") };
  const badge = (details: { tabId: number; text?: string; color?: string }) => {
    if (extension.closed.has(details.tabId))
      throw new Error(`No tab with id: ${details.tabId}.`);
    const { tabId, ...rest } = details;
    extension.badges[tabId] = { ...extension.badges[tabId], ...rest };
  };
  return async (page: Page, op: string, args: unknown[]): Promise<unknown> => {
    const [first] = args as [never];
    const [area, method] = op.split(".") as [string, string];
    if (area === "local" || area === "session")
      return (areas[area] as Record<string, (arg: unknown) => unknown>)[
        method
      ]!(first);
    switch (op) {
      case "listen":
        if (!listening.has(first)) listening.set(first, new Set());
        listening.get(first)!.add(page);
        if (first === "message") extension.worker = page;
        return undefined;
      case "permissions.request":
        extension.asked.push((first as { origins: string[] }).origins);
        return options.permission;
      case "permissions.contains":
        return options.permission;
      case "tabs.query":
        return [{ id: extension.tabId, url: extension.current.url }];
      case "tabs.create":
        extension.tabs.created.push((first as { url: string }).url);
        return { id: 7, url: (first as { url: string }).url };
      case "tabs.remove":
        extension.tabs.removed.push(first);
        return undefined;
      case "tabs.update":
        extension.tabs.activated.push(first);
        return { id: first };
      case "current":
        return extension.current;
      case "runtime.sendMessage": {
        const worker = extension.worker;
        if (!worker || worker.isClosed())
          throw new Error("Receiving end does not exist.");
        return worker.evaluate(
          (message) =>
            (
              window as unknown as {
                __deliver: (message: unknown) => Promise<unknown>;
              }
            ).__deliver(message),
          first as unknown,
        );
      }
      case "runtime.getPlatformInfo":
        return { os: "linux" };
      case "action.setBadgeText":
      case "action.setBadgeBackgroundColor":
        return badge(first);
      default:
        throw new Error(`not in the stand-in: ${op}`);
    }
  };
}

/**
 * A browser profile with the extension in it: `stored` as its saved
 * connection (and `session` as the worker's session storage); the library
 * answers through `library`, the PDF through `pdf`.
 */
export async function extension(options: {
  stored?: Record<string, unknown> | null;
  session?: Record<string, unknown>;
  permission?: boolean;
  library?: (path: string, body: unknown) => unknown;
  pdf?: (route: Route) => Promise<void>;
  /** The page the popup reads; the publisher's article page by default. */
  current?: WebPageData;
}): Promise<{
  context: BrowserContext;
  state: Extension;
  seen: Seen[];
  open(entry: "popup" | "background"): Promise<Page>;
}> {
  const context = await browser.newContext();
  // A publisher's sign-in cookie: it goes with the PDF, never to the library.
  await context.addCookies([
    { name: "session", value: "publisher", url: ORIGIN },
  ]);
  const state: Extension = {
    local: {
      ...(options.stored === undefined
        ? { address: ORIGIN, key: "web-key-1" }
        : options.stored),
    },
    session: { ...options.session },
    asked: [],
    tabs: { created: [], removed: [], activated: [] },
    badges: {},
    closed: new Set(),
    worker: null,
    tabId: 1,
    current: options.current ?? page,
    fire: async () => undefined,
  };
  extensions.set(context, state);
  const handle = answer(state, {
    permission: options.permission ?? true,
  });
  await context.exposeBinding("__chrome", ({ page }, op: string, args) =>
    handle(page, op, args as unknown[]),
  );
  await context.addInitScript(fakeChrome);
  const seen: Seen[] = [];
  await context.route(`${ORIGIN}/**`, async (route) => {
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
        versions: [
          headers["x-sciretriever-extension-version"] ?? null,
          headers["x-sciretriever-protocol-version"] ?? null,
        ],
      });
      const reply = options.library?.(url.pathname, body);
      return route.fulfill(
        reply && typeof reply === "object" && "status" in reply
          ? (reply as Parameters<Route["fulfill"]>[0])
          : ok(reply ?? {}),
      );
    }
    if (url.pathname === "/background.html")
      return route.fulfill({
        status: 200,
        contentType: "text/html",
        body: '<script type="module" src="background.js"></script>',
      });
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
  return {
    context,
    state,
    seen,
    async open(entry) {
      const tab = await context.newPage();
      await tab.goto(`${ORIGIN}/${entry}.html`);
      // The worker listens before the popup asks it anything.
      for (let at = Date.now(); entry === "background" && !state.worker; ) {
        if (Date.now() - at > 10_000) throw new Error("no service worker");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return tab;
    },
  };
}

/**
 * Opens the popup over a running service worker (`entry` "background":
 * the worker alone) and returns the page opened last.
 */
export async function popup(
  options: Parameters<typeof extension>[0] & {
    entry?: "popup" | "background";
  },
): Promise<{ tab: Page; seen: Seen[] }> {
  const profile = await extension(options);
  const worker = await profile.open("background");
  if (options.entry === "background")
    return { tab: worker, seen: profile.seen };
  return { tab: await profile.open("popup"), seen: profile.seen };
}

/** The library of these tests: the preview given, folders, saving. */
export const library =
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
        metadata: { status: "pending", job_id: null, code: null },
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

/** What the extension keeps in its local storage. */
export const memory = (tab: Page) => extensionOf(tab).local;

/** Chooses a folder in the popup's “文件夹” panel, by its name in the tree. */
export async function chooseFolder(tab: Page, name: string) {
  await tab.getByLabel("文件夹", { exact: true }).click();
  await tab
    .getByRole("treeitem", { name, exact: true })
    .and(tab.locator("[aria-level]:not([aria-label])"))
    .click();
}
