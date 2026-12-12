import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { sha256, type Sha256 } from "@sciretriever/contracts";
import { expect } from "vitest";

interface ConditionalBytesTarget {
  /** Full URL for a ranged/conditional PDF representation. */
  readonly url: string;
  /** Exact raw bytes of the PDF representation. */
  readonly bytes: Uint8Array;
  /** Hex SHA-256 of the PDF representation (unquoted). */
  readonly sha256: string;
  /** Optional auth/client headers required by the route. */
  readonly headers?: Record<string, string>;
  /** Handler wired to a `byte_size: 0` file to pin empty-file Range/ETag behavior. */
  readonly serveEmpty: (
    request: IncomingMessage,
    response: ServerResponse,
    sha256: Sha256,
  ) => Promise<void>;
  /** Optional non-PDF download target (attachment route ignores Range on non-PDF). */
  readonly nonPdf?: {
    readonly url: string;
    readonly bytes: Uint8Array;
    readonly sha256: string;
    readonly contentType: string;
    readonly contentDispositionPattern: RegExp;
  };
}

const readBytes = async (res: Response) => Buffer.from(await res.arrayBuffer());

async function verifyEmptyFileConditionalBytes(
  serveEmpty: ConditionalBytesTarget["serveEmpty"],
) {
  const emptySha = await sha256(new Uint8Array(0));
  const server = createServer((req, res) => {
    void serveEmpty(req, res, emptySha).catch((error) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const emptyUrl = `http://127.0.0.1:${port}/empty`;
    const empty304 = await fetch(emptyUrl, {
      headers: { "If-None-Match": `W/"${emptySha}"`, Range: "bytes=0-0" },
    });
    expect(empty304.status).toBe(304);
    expect(empty304.headers.get("etag")).toBe(`"${emptySha}"`);
    for (const range of ["bytes=0-0", "bytes=-1", "bytes=0-"]) {
      const empty416 = await fetch(emptyUrl, { headers: { Range: range } });
      expect(empty416.status, `empty Range=${range}`).toBe(416);
      expect(empty416.headers.get("content-range")).toBe("bytes */0");
      expect((await readBytes(empty416)).byteLength).toBe(0);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function verifyNonPdfDownload(
  nonPdf: NonNullable<ConditionalBytesTarget["nonPdf"]>,
  baseHeaders: Record<string, string>,
) {
  const nonPdfEtag = `"${nonPdf.sha256}"`;
  for (const range of ["bytes=0-3", "bytes=99999-"]) {
    const res = await fetch(nonPdf.url, {
      headers: { ...baseHeaders, Range: range },
    });
    expect(res.status, `non-PDF Range=${range}`).toBe(200);
    expect(res.headers.get("content-type")).toBe(nonPdf.contentType);
    expect(res.headers.get("content-disposition")).toMatch(
      nonPdf.contentDispositionPattern,
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.has("accept-ranges")).toBe(false);
    expect(res.headers.has("content-range")).toBe(false);
    expect(await readBytes(res)).toEqual(Buffer.from(nonPdf.bytes));
  }
  const nonPdf304 = await fetch(nonPdf.url, {
    headers: { ...baseHeaders, "If-None-Match": `W/${nonPdfEtag}` },
  });
  expect(nonPdf304.status).toBe(304);
  expect(nonPdf304.headers.get("etag")).toBe(nonPdfEtag);
  expect((await readBytes(nonPdf304)).byteLength).toBe(0);
}

/**
 * Shared conditional-GET & Range characterization table executed identically
 * against both `/api/v1/query/material-bytes` and `/api/v1/query/attachment-bytes`.
 */
export async function runConditionalBytesMatrix(
  target: ConditionalBytesTarget,
) {
  const baseHeaders = target.headers ?? {};
  const expected = Buffer.from(target.bytes);
  const size = expected.byteLength;
  const etag = `"${target.sha256}"`;

  // 1. 304 on strong ETag, weak ETag, weak ETag inside comma-separated list, and "*".
  // If-None-Match takes precedence even over an unsatisfiable Range.
  for (const ifNoneMatch of [
    etag,
    `W/${etag}`,
    `"unrelated,tag", W/${etag}`,
    "*",
  ]) {
    const res = await fetch(target.url, {
      headers: {
        ...baseHeaders,
        "If-None-Match": ifNoneMatch,
        Range: `bytes=${size + 50}-`,
      },
    });
    expect(res.status, `If-None-Match=${ifNoneMatch}`).toBe(304);
    expect(res.headers.get("etag")).toBe(etag);
    expect(res.headers.has("content-range")).toBe(false);
    expect((await readBytes(res)).byteLength).toBe(0);
  }

  // 2. Suffix ranges, open-ended range, clamped range, and non-matching If-None-Match -> 206.
  const validRanges: readonly [
    string,
    number,
    number,
    Record<string, string>?,
  ][] = [
    ["bytes=0-3", 0, 3, { "If-None-Match": '"different"' }],
    ["bytes=-11", size - 11, size - 1],
    ["bytes=-999999999999", 0, size - 1],
    ["bytes=5-", 5, size - 1],
    ["bytes=8-999999999999", 8, size - 1],
    ["bytes=0-3", 0, 3, { "If-Range": etag }],
  ];
  for (const [range, start, end, extra] of validRanges) {
    const res = await fetch(target.url, {
      headers: { ...baseHeaders, ...extra, Range: range },
    });
    expect(res.status, `Range=${range}`).toBe(206);
    expect(res.headers.get("content-range")).toBe(
      `bytes ${start}-${end}/${size}`,
    );
    expect(res.headers.get("content-length")).toBe(String(end - start + 1));
    expect(await readBytes(res)).toEqual(expected.subarray(start, end + 1));
  }

  // 3. Multi-range, non-bytes unit, and non-matching / weak If-Range -> 200 full body.
  const fullFallbackCases: readonly Record<string, string>[] = [
    { Range: "bytes=0-1,8-9" },
    { Range: "pages=0-1" },
    { "If-Range": `W/${etag}`, Range: "bytes=0-3" },
    { "If-Range": '"different"', Range: "bytes=0-3" },
  ];
  for (const extra of fullFallbackCases) {
    const res = await fetch(target.url, {
      headers: { ...baseHeaders, ...extra },
    });
    expect(res.status, JSON.stringify(extra)).toBe(200);
    expect(res.headers.has("content-range")).toBe(false);
    expect(await readBytes(res)).toEqual(expected);
  }

  // 4. Out-of-bounds and malformed single ranges -> 416 with bytes */size.
  for (const range of [
    `bytes=${size}-`,
    `bytes=${size + 10}-${size + 20}`,
    "bytes=10-5",
    "bytes=-0",
    "bytes=-",
    "bytes=bogus",
  ]) {
    const res = await fetch(target.url, {
      headers: { ...baseHeaders, Range: range },
    });
    expect(res.status, `416 Range=${range}`).toBe(416);
    expect(res.headers.get("content-range")).toBe(`bytes */${size}`);
    expect((await readBytes(res)).byteLength).toBe(0);
  }

  // 5. HEAD request returns 405 without returning a body on both routes.
  const head = await fetch(target.url, {
    method: "HEAD",
    headers: baseHeaders,
  });
  expect(head.status).toBe(405);
  expect((await readBytes(head)).byteLength).toBe(0);

  // 6. Empty file (byte_size === 0): weak ETag -> 304, any single Range -> 416 bytes */0.
  await verifyEmptyFileConditionalBytes(target.serveEmpty);

  // 7. Non-PDF download (attachments): ignores Range (including out-of-bounds), honors weak ETag 304.
  if (target.nonPdf) await verifyNonPdfDownload(target.nonPdf, baseHeaders);
}
