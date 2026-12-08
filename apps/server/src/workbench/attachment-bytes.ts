import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AttachmentError,
  type AttachmentService,
} from "../literature/attachments.js";
import type { StoredAttachmentAsset } from "../storage/sqlite/attachments-engine.js";

export interface AttachmentBytesRequest {
  readonly attachment_id: string;
  readonly asset_sha256: string;
}

const INLINE_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
const HTML_SNAPSHOT_TYPES = new Set(["text/html", "application/xhtml+xml"]);

export function attachmentBytesPath(
  pathname: string,
): AttachmentBytesRequest | null {
  const match = /^\/api\/v1\/query\/attachment-bytes\/([^/]+)\/([^/]+)$/u.exec(
    pathname,
  );
  if (!match) return null;
  try {
    return {
      attachment_id: decodeURIComponent(match[1]!),
      asset_sha256: decodeURIComponent(match[2]!),
    };
  } catch {
    return null;
  }
}

/** Sanitize `label` for Content-Disposition: strip path separators, controls and quotes. */
export function sanitizeDownloadFilename(label: string): string {
  const cleaned = label
    .replace(/[/\\]+/gu, "_")
    .replace(/[\p{Cc}\p{Cf}"\r\n]/gu, "")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 200) : "attachment";
}

function contentDisposition(
  disposition: "inline" | "attachment",
  label: string,
): string {
  const safe = sanitizeDownloadFilename(label);
  const ascii =
    safe.replace(/[^\x20-\x7e]/gu, "_").replace(/["\\]/gu, "_") || "attachment";
  const encoded = encodeURIComponent(safe).replace(
    /[!'()*]/gu,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function attachmentIdentityHeaders(attachment: StoredAttachmentAsset) {
  return {
    "X-Sciretriever-Protocol-Version": "1",
    "X-Sciretriever-Attachment-Id": attachment.attachment_id,
    "X-Sciretriever-Asset-Sha256": attachment.sha256,
    "X-Sciretriever-Byte-Size": String(attachment.byte_size),
  };
}

export function attachmentResponseHeaders(
  attachment: StoredAttachmentAsset,
): Record<string, string> {
  const media = attachment.media_type.toLowerCase();
  const base = attachmentIdentityHeaders(attachment);
  if (media === "application/pdf") {
    return {
      "Content-Type": "application/pdf",
      "Content-Disposition": contentDisposition("inline", attachment.label),
      "X-Content-Type-Options": "nosniff",
      ...base,
    };
  }
  if (INLINE_IMAGE_TYPES.has(media)) {
    return {
      "Content-Type": media,
      "Content-Disposition": contentDisposition("inline", attachment.label),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
      ...base,
    };
  }
  if (HTML_SNAPSHOT_TYPES.has(media)) {
    return {
      "Content-Type":
        media === "text/html" ? "text/html; charset=utf-8" : media,
      "Content-Disposition": contentDisposition("inline", attachment.label),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:",
      ...base,
    };
  }
  return {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": contentDisposition("attachment", attachment.label),
    "X-Content-Type-Options": "nosniff",
    ...base,
  };
}

function matchesIfNoneMatch(value: string | undefined, etag: string): boolean {
  const header = value?.trim();
  if (!header) return false;
  if (header === "*") return true;
  const tags = /[ \t]*(?:(?:W\/)?"([!#-~\u0080-\u00ff]*)"[ \t]*)?(?:,|$)/gy;
  let matched = false;
  while (tags.lastIndex < header.length) {
    const item = tags.exec(header);
    if (!item) return false;
    if (item[1] !== undefined && `"${item[1]}"` === etag) matched = true;
  }
  return matched;
}

function byteRange(value: string | undefined, size: number) {
  const header = value?.trim();
  if (!header || !/^bytes=/iu.test(header) || header.includes(",")) return null;
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(header);
  if (!match || (!match[1] && !match[2])) return "unsatisfiable";
  if (!match[1]) {
    const length = Math.min(Number(match[2]), size);
    return length ? { start: size - length, end: size - 1 } : "unsatisfiable";
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : "unsatisfiable";
}

export async function sendAttachmentBytes(
  request: IncomingMessage,
  response: ServerResponse,
  attachments: Pick<AttachmentService, "withAttachmentFile">,
  selected: AttachmentBytesRequest,
  signal: AbortSignal,
) {
  const finish = await attachments.withAttachmentFile(
    selected.attachment_id,
    selected.asset_sha256,
    async (attachment, chunks) => {
      const size = attachment.byte_size;
      const etag = `"${attachment.sha256}"`;
      const isPdf = attachment.media_type.toLowerCase() === "application/pdf";
      const identityHeaders = {
        ...(isPdf ? { "Accept-Ranges": "bytes" } : {}),
        ...attachmentIdentityHeaders(attachment),
      };
      const cacheHeaders = {
        ETag: etag,
        "Cache-Control": "private, max-age=31536000, immutable",
        Vary: "Cookie, Authorization, Origin, Sec-Fetch-Site",
      };
      if (matchesIfNoneMatch(request.headers["if-none-match"], etag))
        return {
          status: 304,
          headers: { ...identityHeaders, ...cacheHeaders },
        };
      const ifRange = request.headers["if-range"];
      const range =
        isPdf && (ifRange === undefined || ifRange === etag)
          ? byteRange(request.headers.range, size)
          : null;
      if (range === "unsatisfiable")
        return {
          status: 416,
          headers: { ...identityHeaders, "Content-Range": `bytes */${size}` },
        };
      const start = range?.start ?? 0;
      const end = range?.end ?? size - 1;
      const length = end - start + 1;
      response.writeHead(range ? 206 : 200, {
        ...(isPdf ? { "Accept-Ranges": "bytes" } : {}),
        ...attachmentResponseHeaders(attachment),
        ...cacheHeaders,
        "Content-Length": length,
        ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
      });
      let read = 0;
      let last: Uint8Array | undefined;
      for await (const chunk of chunks(start, length)) {
        if (signal.aborted) throw new AttachmentError("operation-cancelled");
        read += chunk.length;
        if (read === length) last = chunk;
        else if (!response.write(chunk))
          await once(response, "drain", { signal });
      }
      if (!last || read !== length)
        throw new AttachmentError("attachment-unavailable");
      return last;
    },
    signal,
  );
  if (finish instanceof Uint8Array) response.end(finish);
  else {
    response.writeHead(finish.status, finish.headers);
    response.end();
  }
}
