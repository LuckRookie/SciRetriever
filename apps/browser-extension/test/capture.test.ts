import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  buildBrowserExtension,
  packageBrowserExtension,
} from "../../../scripts/build-browser-extension.mjs";
import {
  folderTree,
  followUpLine,
  KEY_REFUSED,
  LibraryClient,
  manualIdentifier,
  normalizeAddress,
  pdfName,
  withIdentifier,
  type CaptureResult,
  type FollowUp,
} from "../src/capture.js";
import type { WebPageData } from "../src/page.js";
import type {
  ExtensionConnectClaimRequest,
  ExtensionConnectClaimResult,
  ExtensionUpdateStatus,
  IntakeAccountResult,
  IntakePageFollowUp,
  IntakePageFollowUpResult,
} from "../../../packages/contracts/src/capture.js";
import {
  parseIntakeFileName,
  parseWebPageData,
  type WebPageData as LibraryWebPageData,
} from "../../../packages/contracts/src/intake-page.js";

/** A publisher's page as the extension hands it over: original tags only. */
const tag = (key: string, content: string) => ({
  attribute: "name" as const,
  key,
  content,
});
const page: WebPageData = {
  url: "https://journal.test/article/abc",
  title: "Argyrodite electrolyte one | Journal",
  meta: [
    tag("citation_title", "Argyrodite electrolyte one"),
    tag("citation_author", "Smith, Alice"),
    tag("citation_author", "Lee, Bo"),
    tag("citation_doi", "10.5555/extension.1"),
    tag("citation_publication_date", "2021/3/5"),
    tag("citation_journal_title", "Journal of Synthetic Results"),
    tag("citation_pdf_url", "https://journal.test/article/abc/pdf"),
  ],
  json_ld: [],
  is_pdf: false,
};
/** A page with a title and no identifier. */
const titled = (url: string, title: string): WebPageData => ({
  url,
  title,
  meta: [tag("citation_title", title), tag("citation_author", "Smith, Alice")],
  json_ld: [],
  is_pdf: false,
});

/** Both ways assignable: the same shape, `readonly` aside. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** The contract's shape without `readonly`, arrays included. */
type Writable<T> = T extends readonly (infer U)[]
  ? Writable<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: Writable<T[K]> }
    : T;
type Answer = Awaited<ReturnType<LibraryClient["account"]>>;
/**
 * The extension is built on its own and does not depend on the contracts
 * package, so it keeps the few shapes it reads; this fails to compile when
 * they part from the library's (technical 10 §9.6).
 */
const agree: [
  Same<Answer["update"], ExtensionUpdateStatus>,
  Same<Answer["account"], IntakeAccountResult["account"]>,
  Same<
    Awaited<ReturnType<LibraryClient["claim"]>>,
    ExtensionConnectClaimResult
  >,
  Same<
    Parameters<LibraryClient["claim"]>[0],
    ExtensionConnectClaimRequest["secret"]
  >,
  Same<WebPageData, Writable<LibraryWebPageData>>,
  Same<FollowUp, Writable<IntakePageFollowUp>>,
  Same<
    NonNullable<CaptureResult["follow_up"]>,
    Writable<IntakePageFollowUpResult>
  >,
] = [true, true, true, true, true, true, true];
it("keeps the shapes it reads in step with the library's contract", () => {
  expect(agree).toEqual([true, true, true, true, true, true, true]);
});

it("says the steps after a capture as the library decided them: started as begun, pending as handed over, skipped not at all; nothing from a library too old to (page specs “收藏之后”)", () => {
  const both = { acquire_pdf: true, archive: true };
  const tasks = "进度见文献库的“任务”。";
  type State = "pending" | "started" | "skipped" | null;
  const line = (acquire_pdf: State, archive: State, asked = both) =>
    followUpLine(asked, { acquire_pdf, archive });
  // Started: begun.
  expect(line("started", "started")).toBe(
    `已开始获取 PDF，之后解析全文，${tasks}`,
  );
  expect(line("started", "skipped")).toBe(`已开始获取 PDF，${tasks}`);
  expect(line("skipped", "started")).toBe(`已开始解析全文，${tasks}`);
  // Pending: handed over, only the steps asked.
  expect(line("pending", "pending")).toBe(
    `已交给文献库：需要时获取 PDF、解析全文，${tasks}`,
  );
  expect(line(null, "pending", { acquire_pdf: false, archive: true })).toBe(
    `已交给文献库：需要时解析全文，${tasks}`,
  );
  expect(line("pending", "skipped")).toBe(
    `已交给文献库：需要时获取 PDF，${tasks}`,
  );
  // One started, the other pending: one sentence.
  expect(line("started", "pending")).toBe(
    `已开始获取 PDF，之后需要时解析全文，${tasks}`,
  );
  expect(line("pending", "started")).toBe(
    `已开始解析全文，需要时获取 PDF 也已交给文献库，${tasks}`,
  );
  // Skipped, or a step not asked: not said.
  expect(line("skipped", "skipped")).toBe("");
  expect(
    line("skipped", "started", { acquire_pdf: true, archive: false }),
  ).toBe("");
  // Asked, and the answer has none: a library before it.
  expect(followUpLine(both, null)).toBe("文献库版本较旧，没有接着获取与解析");
  expect(followUpLine(both, undefined)).toBe(
    "文献库版本较旧，没有接着获取与解析",
  );
  expect(followUpLine(null, undefined)).toBe("");
});

it("reads addresses, typed identifiers and page fields", () => {
  expect(normalizeAddress(" http://localhost:4174/ ")).toBe(
    "http://localhost:4174",
  );
  expect(() => normalizeAddress("localhost:4174")).toThrow("地址");
  expect(manualIdentifier("https://doi.org/10.5555/ABC")).toEqual({
    namespace: "doi",
    value: "10.5555/abc",
  });
  expect(manualIdentifier("arXiv:2401.01234")).toEqual({
    namespace: "arxiv",
    value: "2401.01234",
  });
  expect(manualIdentifier("not an id")).toBeNull();
  // A typed identifier goes in as the tag a publisher would have set.
  expect(
    withIdentifier(titled("https://blog.test/a", "A"), {
      namespace: "arxiv",
      value: "2401.01234",
    }).meta[0],
  ).toEqual(tag("citation_arxiv_id", "2401.01234"));
  expect(pdfName("https://journal.test/article/abc/pdf", [])).toBe("pdf.pdf");
  expect(
    folderTree([
      { folder_id: "b", parent_id: "a", name: "Child" },
      { folder_id: "a", parent_id: null, name: "Root" },
    ]).map(({ folder, depth }) => [folder.name, depth]),
  ).toEqual([
    ["Root", 0],
    ["Child", 1],
  ]);
});

it("names the PDF within the library's file-name rules, cut at whole characters (E02)", () => {
  const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
  // 85 three-byte characters were 259 bytes and the whole save was refused.
  const long = pdfName(`https://journal.test/${"文".repeat(85)}.pdf`, []);
  expect(bytes(long)).toBeLessThanOrEqual(255);
  expect(long).toBe(`${"文".repeat(83)}.pdf`);
  expect(parseIntakeFileName(long)).toBe(long);
  // Percent-encoded, with a four-byte character at the cut: never split.
  const emoji = pdfName(
    `https://journal.test/${encodeURIComponent("😀".repeat(70))}`,
    [],
  );
  expect(emoji).toBe(`${"😀".repeat(62)}.pdf`);
  expect(parseIntakeFileName(emoji)).toBe(emoji);
  // Format and control characters are dropped; nothing left, the identifier.
  const hidden = pdfName(`https://journal.test/a%E2%80%8Bb%C2%ADc%07.pdf`, []);
  expect(hidden).toBe("abc.pdf");
  expect(parseIntakeFileName(hidden)).toBe(hidden);
  expect(
    pdfName("https://journal.test/%E2%80%8B", [
      { namespace: "doi", value: "10.5555/abc" },
    ]),
  ).toBe("10.5555_abc.pdf");
  expect(pdfName("https://journal.test/%E0%A4%A", [])).toBe("paper.pdf");
  expect(pdfName("https://journal.test/paper.PDF", [])).toBe("paper.pdf");
});

it("keeps a page with a typed identifier within the library's page limit, the identifier kept (E03)", () => {
  const near: WebPageData = {
    url: "https://journal.test/p",
    title: null,
    meta: [tag("example", ""), tag("other", "kept")],
    json_ld: ['{"@type":"WebPage"}'],
    is_pdf: false,
  };
  near.meta[0] = tag(
    "example",
    "x".repeat(512 * 1024 - JSON.stringify(near).length - 2),
  );
  expect(() => parseWebPageData(near)).not.toThrow();
  const typed = withIdentifier(near, {
    namespace: "doi",
    value: "10.5555/one",
  });
  expect(() => parseWebPageData(typed)).not.toThrow();
  expect(typed.meta[0]).toEqual(tag("citation_doi", "10.5555/one"));
  // JSON-LD goes first, then the page's own tags from the end.
  expect(typed.json_ld).toEqual([]);
  expect(typed.meta.map((m) => m.key)).toEqual(["citation_doi", "example"]);
  // A page with room keeps everything.
  const small = withIdentifier(titled("https://blog.test/a", "A"), {
    namespace: "doi",
    value: "10.5555/two",
  });
  expect(small.meta).toHaveLength(3);
});

it("gives up a page's links before its JSON-LD to make room for a typed identifier, as `readPage` trims", () => {
  const link = (n: number) => ({
    kind: "a" as const,
    url: `https://journal.test/files/${n}.pdf`,
    type: null,
    text: `PDF ${n}`,
  });
  const near: WebPageData = {
    url: "https://journal.test/p",
    title: null,
    meta: [tag("example", "")],
    json_ld: ['{"@type":"WebPage"}'],
    is_pdf: false,
    links: [link(1), link(2), link(3)],
  };
  near.meta[0] = tag(
    "example",
    "x".repeat(512 * 1024 - JSON.stringify(near).length - 2),
  );
  const typed = withIdentifier(near, {
    namespace: "doi",
    value: "10.5555/one",
  });
  // From the end, only as many as the typed tag needs.
  expect(typed.links).toEqual([link(1), link(2)]);
  expect(typed.json_ld).toEqual(near.json_ld);
  expect(typed.meta.map((m) => m.key)).toEqual(["citation_doi", "example"]);
  expect(near.links).toHaveLength(3);
  // The last link given up: no `links` left at all.
  const one: WebPageData = { ...near, links: [link(1)] };
  one.meta = [
    tag(
      "example",
      "x".repeat(
        512 * 1024 -
          JSON.stringify({ ...one, meta: [tag("example", "")] }).length -
          2,
      ),
    ),
  ];
  expect(
    "links" in withIdentifier(one, { namespace: "doi", value: "10.5555/one" }),
  ).toBe(false);
});

/**
 * A stand-in for the library's intake routes: it answers like the library
 * does with the Web key (product interface 2.4.1) and records what came.
 */
async function fakeLibrary(key: string) {
  const seen: {
    path: string;
    authorization: string | null;
    protocol: string | null;
    cookie: string | null;
    body: unknown;
  }[] = [];
  let tries = 0;
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("latin1");
    request.on("data", (chunk: string) => (raw += chunk));
    request.on("end", () => {
      const path = new URL(request.url ?? "/", "http://x").pathname;
      const type = request.headers["content-type"] ?? "";
      seen.push({
        path,
        authorization: request.headers.authorization ?? null,
        protocol:
          (request.headers["x-sciretriever-protocol-version"] as string) ??
          null,
        cookie: request.headers.cookie ?? null,
        body: type.includes("json") ? JSON.parse(raw) : raw.length,
      });
      const reply = (status: number, body: unknown) => {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (request.headers.authorization !== `Bearer ${key}`)
        return ++tries > 2
          ? reply(429, { protocol_version: 1, code: "login-rate-limited" })
          : reply(401, { protocol_version: 1, code: "login-failed" });
      const file = {
        file_id: "00000000-0000-4000-8000-0000000000c1",
        action: "upload",
        status: "uploaded",
        reason: null,
      };
      const result: Record<string, unknown> =
        path === "/api/v1/intake/folders"
          ? { items: [{ folder_id: "f1", parent_id: null, name: "Root" }] }
          : path === "/api/v1/intake/pages/save"
            ? {
                item_id: "item-1",
                batch_id: "00000000-0000-4000-8000-0000000000b1",
                literature_id: "00000000-0000-4000-8000-0000000000a1",
                disposition: "created",
                metadata: { status: "completed", job_id: null, code: null },
                missing_folder_ids: [],
                file: { ...file, status: "pending" },
              }
            : path.endsWith("/bytes")
              ? { file }
              : { found: false };
      reply(200, { protocol_version: 1, result });
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  return {
    address: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

it("sends the Web key as Bearer on every request, never a cookie, and says what a refused key means", async () => {
  const library = await fakeLibrary("synthetic-web-key");
  try {
    const sent: RequestInit[] = [];
    const fetcher: typeof fetch = (input, init) => {
      sent.push(init ?? {});
      return fetch(input, init);
    };
    const client = new LibraryClient(
      library.address,
      "synthetic-web-key",
      fetcher,
    );
    expect((await client.folders()).map((f) => f.name)).toEqual(["Root"]);
    expect(await client.lookup(page)).toEqual({ found: false });
    const saved = await client.save({
      request_id: "r1",
      page,
      folder_ids: [],
      file: {
        file_name: "abc.pdf",
        size_bytes: 3,
        sha256: "0".repeat(64),
        source_url: "https://cdn.journal.test/abc.pdf",
      },
    });
    expect(
      (
        await client.bytes(
          saved,
          new Blob(["pdf"], { type: "application/pdf" }),
        )
      ).status,
    ).toBe("uploaded");
    expect(library.seen.map((r) => r.path)).toEqual([
      "/api/v1/intake/folders",
      "/api/v1/intake/pages/preview",
      "/api/v1/intake/pages/save",
      "/api/v1/intake/batches/00000000-0000-4000-8000-0000000000b1/files/00000000-0000-4000-8000-0000000000c1/bytes",
    ]);
    expect(
      library.seen.every(
        (r) =>
          r.authorization === "Bearer synthetic-web-key" &&
          r.protocol === "1" &&
          r.cookie === null,
      ),
    ).toBe(true);
    expect(library.seen[1]!.body).toEqual({
      protocol_version: 1,
      request: { page },
    });
    expect(sent.every((init) => init.credentials === "omit")).toBe(true);

    // A wrong key, then too many tries: the library's codes, in plain words.
    const wrong = new LibraryClient(library.address, "wrong");
    await expect(wrong.folders()).rejects.toMatchObject({
      code: KEY_REFUSED,
      message: "连接已被收回，请重新连接",
    });
    await wrong.folders().catch(() => undefined);
    await expect(wrong.lookup(page)).rejects.toMatchObject({
      code: "login-rate-limited",
      message: "尝试次数过多，请 1 分钟后重试",
    });
    // A key of too low a tier: what to leave out, or where to change it.
    await expect(
      new LibraryClient(library.address, "low", async () =>
        Response.json(
          { protocol_version: 1, code: "agent-key-tier" },
          { status: 403 },
        ),
      ).lookup(page),
    ).rejects.toMatchObject({
      code: "agent-key-tier",
      message:
        "这把钥匙的档位不够：请取消“获取 PDF”与“解析全文”，或在“设置 → Agent 与扩展”里改档。",
    });
    // An address nobody listens on reads as unreachable, naming the address.
    await expect(
      new LibraryClient("http://127.0.0.1:9", "synthetic-web-key").lookup(page),
    ).rejects.toMatchObject({
      code: "unreachable",
      message: "无法连接 http://127.0.0.1:9",
    });
  } finally {
    await library.close();
  }
}, 60000);

it("builds the popup and the service worker that takes the key once allowed, with no permission beyond the active tab, scripting and storage (technical 10 §9.6)", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-extension-"));
  try {
    const built = await buildBrowserExtension(join(home, "extension"));
    expect((await readdir(built)).sort()).toEqual([
      "background.js",
      "manifest.json",
      "popup.css",
      "popup.html",
      "popup.js",
    ]);
    const manifest = JSON.parse(
      await readFile(join(built, "manifest.json"), "utf8"),
    );
    // The library's address is the only host, asked for when connecting:
    // it is also what lets the worker see the allow page's address.
    expect(manifest).toMatchObject({
      manifest_version: 3,
      version: "0.3.2",
      permissions: ["activeTab", "scripting", "storage"],
      optional_host_permissions: ["http://*/*", "https://*/*"],
      background: { service_worker: "background.js", type: "module" },
    });
    expect(manifest.host_permissions).toBeUndefined();
    const zipped = await packageBrowserExtension(
      built,
      join(home, "browser-extension.zip"),
    );
    expect((await readFile(zipped)).subarray(0, 2).toString()).toBe("PK");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 60000);

// The library side of the same flow with the Web key (save with the PDF
// through its batch, found with its PDF afterwards) is tested end to end in
// apps/server/test/capture-backend.test.ts (ADR 0075).
