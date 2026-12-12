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
  KEY_REFUSED,
  LibraryClient,
  manualIdentifier,
  normalizeAddress,
  pdfName,
  withIdentifier,
} from "../src/capture.js";
import type { WebPageData } from "../src/page.js";
import {
  parseIntakeFileName,
  parseWebPageData,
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
      message: "密钥已失效，请重新填写",
    });
    await wrong.folders().catch(() => undefined);
    await expect(wrong.lookup(page)).rejects.toMatchObject({
      code: "login-rate-limited",
      message: "尝试次数过多，请 1 分钟后重试",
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

it("builds a popup-only package: no background, no permission beyond the active tab, scripting and storage", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-extension-"));
  try {
    const built = await buildBrowserExtension(join(home, "extension"));
    expect((await readdir(built)).sort()).toEqual([
      "manifest.json",
      "popup.css",
      "popup.html",
      "popup.js",
    ]);
    const manifest = JSON.parse(
      await readFile(join(built, "manifest.json"), "utf8"),
    );
    expect(manifest).toMatchObject({
      manifest_version: 3,
      permissions: ["activeTab", "scripting", "storage"],
    });
    expect(manifest.background).toBeUndefined();
    const zipped = await packageBrowserExtension(
      built,
      join(home, "browser-extension.zip"),
    );
    expect((await readFile(zipped)).subarray(0, 2).toString()).toBe("PK");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 60000);

// The library's own intake routes with the Web key are tested with the
// server; against them, end to end, once they accept the key (ADR 0075).
it.todo(
  "previews, saves with the PDF through its batch and is found with its PDF afterwards, against the real library with the Web key",
);
