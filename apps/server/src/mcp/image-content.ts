import { createRequire } from "node:module";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { PageRegion } from "@sciretriever/contracts";

export const MCP_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const MCP_IMAGE_MAX_EDGE = 2000;
export const MCP_IMAGE_JPEG_QUALITY = 85;
export const MCP_IMAGE_SUPPORTED_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] as const;

export type McpImageMimeType = (typeof MCP_IMAGE_SUPPORTED_MIME_TYPES)[number];

export function isMcpImageMimeType(value: string): value is McpImageMimeType {
  return (MCP_IMAGE_SUPPORTED_MIME_TYPES as readonly string[]).includes(value);
}

export type McpImageSource =
  | {
      readonly kind: "pdf-page";
      readonly asset_id: string;
      readonly asset_sha256: string;
      readonly page: number;
      readonly region: PageRegion | null;
    }
  | {
      readonly kind: "document-resource";
      readonly document_version_id: string;
      readonly resource_id: string;
      readonly resource_sha256: string;
    };

export interface McpImageDescription {
  readonly mime_type: McpImageMimeType;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly page: number | null;
  readonly source: McpImageSource;
  readonly resized: {
    readonly width: number;
    readonly height: number;
    readonly bytes: number;
  } | null;
}

let canvasModule: typeof import("@napi-rs/canvas") | undefined;
const nativeCanvas = () =>
  (canvasModule ??= createRequire(import.meta.url)(
    "@napi-rs/canvas",
  ) as typeof import("@napi-rs/canvas"));

function hasTransparentPixel(rgba: Uint8ClampedArray): boolean {
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i]! < 255) return true;
  }
  return false;
}

export interface FormatMcpImageInput {
  readonly bytes: Uint8Array;
  readonly mimeType: McpImageMimeType;
  readonly page: number | null;
  readonly source: McpImageSource;
  readonly width?: number;
  readonly height?: number;
  /** Test seam overrides; defaults to spec 2 MiB / 2000 px. */
  readonly maxBytes?: number;
  readonly maxEdge?: number;
}

/**
 * Format an image as MCP image content + ImageDescription per 01 ("图片内容").
 * Images over 2 MiB are resized to max 2,000 px on the long edge (PNG when any
 * pixel is transparent, else JPEG quality 85). If still > 2 MiB, returns
 * isError=true with failure.code="image-too-large" and omits the image block.
 */
export async function formatMcpImageResult(
  input: FormatMcpImageInput,
): Promise<CallToolResult> {
  const maxBytes = input.maxBytes ?? MCP_IMAGE_MAX_BYTES;
  const maxEdge = input.maxEdge ?? MCP_IMAGE_MAX_EDGE;
  const originalBytes = input.bytes.byteLength;

  if (
    originalBytes <= maxBytes &&
    input.width !== undefined &&
    input.height !== undefined
  ) {
    const description: McpImageDescription = {
      mime_type: input.mimeType,
      width: input.width,
      height: input.height,
      bytes: originalBytes,
      page: input.page,
      source: input.source,
      resized: null,
    };
    const structuredContent = {
      protocol_version: 1,
      result: { image: description },
    };
    return {
      content: [
        { type: "text", text: JSON.stringify(structuredContent) },
        {
          type: "image",
          mimeType: input.mimeType,
          data: Buffer.from(input.bytes).toString("base64"),
        },
      ],
      structuredContent,
    };
  }

  const { createCanvas, loadImage } = nativeCanvas();
  const decoded = await loadImage(Buffer.from(input.bytes));
  const origWidth = decoded.width;
  const origHeight = decoded.height;

  if (originalBytes <= maxBytes) {
    const description: McpImageDescription = {
      mime_type: input.mimeType,
      width: origWidth,
      height: origHeight,
      bytes: originalBytes,
      page: input.page,
      source: input.source,
      resized: null,
    };
    const structuredContent = {
      protocol_version: 1,
      result: { image: description },
    };
    return {
      content: [
        { type: "text", text: JSON.stringify(structuredContent) },
        {
          type: "image",
          mimeType: input.mimeType,
          data: Buffer.from(input.bytes).toString("base64"),
        },
      ],
      structuredContent,
    };
  }

  const longEdge = Math.max(origWidth, origHeight);
  const scale = longEdge > maxEdge ? maxEdge / longEdge : 1;
  const targetWidth = Math.min(
    maxEdge,
    Math.max(1, Math.round(origWidth * scale)),
  );
  const targetHeight = Math.min(
    maxEdge,
    Math.max(1, Math.round(origHeight * scale)),
  );

  const canvas = createCanvas(targetWidth, targetHeight);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(decoded, 0, 0, targetWidth, targetHeight);

  const transparent =
    input.mimeType !== "image/jpeg" &&
    hasTransparentPixel(ctx.getImageData(0, 0, targetWidth, targetHeight).data);

  const outMime: McpImageMimeType = transparent ? "image/png" : "image/jpeg";
  const outBytes = transparent
    ? await canvas.encode("png")
    : await canvas.encode("jpeg", MCP_IMAGE_JPEG_QUALITY);

  const description: McpImageDescription = {
    mime_type: outMime,
    width: targetWidth,
    height: targetHeight,
    bytes: outBytes.byteLength,
    page: input.page,
    source: input.source,
    resized: {
      width: origWidth,
      height: origHeight,
      bytes: originalBytes,
    },
  };

  if (outBytes.byteLength > maxBytes) {
    const structuredContent = {
      protocol_version: 1,
      result: {
        image: description,
        failure: {
          code: "image-too-large",
          message: `Image exceeds ${maxBytes} bytes (${outBytes.byteLength} bytes) even after resizing to ${targetWidth}x${targetHeight}.`,
        },
      },
    };
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
    };
  }

  const structuredContent = {
    protocol_version: 1,
    result: { image: description },
  };
  return {
    content: [
      { type: "text", text: JSON.stringify(structuredContent) },
      {
        type: "image",
        mimeType: outMime,
        data: Buffer.from(outBytes).toString("base64"),
      },
    ],
    structuredContent,
  };
}
