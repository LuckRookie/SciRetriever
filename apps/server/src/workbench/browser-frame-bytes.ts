import type { IncomingMessage, ServerResponse } from "node:http";
import {
  parseBrowserFrameRequest,
  type BrowserFrameRequest,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../bootstrap/application.js";
import { matchesIfNoneMatch } from "./conditional-bytes.js";

const PREFIX = "/api/v1/query/browser-frames/";

/** Every address below the prefix; one that names no frame is `null` inside. */
export function browserFrameAddress(
  pathname: string,
): { readonly request: BrowserFrameRequest | null } | null {
  if (!pathname.startsWith(PREFIX)) return null;
  const [session_id, frame, ...rest] = pathname.slice(PREFIX.length).split("/");
  try {
    return {
      request: rest.length
        ? null
        : parseBrowserFrameRequest({ session_id, frame }),
    };
  } catch {
    return { request: null };
  }
}

/**
 * The picture of one browser step. A malformed id, one of another library and
 * one that is over all get the same 404.
 */
export async function sendBrowserFrame(
  request: IncomingMessage,
  response: ServerResponse,
  read: QueryApplication["browserFrame"],
  selected: BrowserFrameRequest | null,
): Promise<void> {
  const bytes = selected && (await read?.(selected));
  if (!bytes) {
    const body = JSON.stringify({
      protocol_version: 1,
      code: "browser-frame-not-found",
    });
    response.writeHead(404, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
    });
    response.end(body);
    return;
  }
  const etag = `"${selected.frame}"`;
  const headers = {
    ETag: etag,
    // As long as the picture itself is kept.
    "Cache-Control": "private, max-age=604800, immutable",
    Vary: "Cookie, Authorization, Origin, Sec-Fetch-Site",
    "X-Content-Type-Options": "nosniff",
    "X-Sciretriever-Protocol-Version": "1",
  };
  if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
    response.writeHead(304, headers);
    response.end();
    return;
  }
  response.writeHead(200, {
    ...headers,
    "Content-Type": "image/jpeg",
    "Content-Length": bytes.byteLength,
  });
  response.end(bytes);
}
