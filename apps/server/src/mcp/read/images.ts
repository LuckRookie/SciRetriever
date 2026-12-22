import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { PdfPages } from "../../proofread/contract.js";
import {
  MupdfTimeout,
  mupdfTurn,
  onDemandChildren,
} from "../../proofread/mupdf-turns.js";
import { PdfTextError } from "../../proofread/pdf-text.js";
import { catalogCorruption } from "../../storage/sqlite/errors.js";
import {
  formatMcpImageResult,
  type FormatMcpImageInput,
} from "../image-content.js";
import { ReadProblem } from "../agent-arguments.js";
import type { PageRange } from "./arguments.js";
import { pageName, type Source } from "./material.js";
import { said } from "./voice.js";

/** For one page, its wait among all MuPDF children included. */
const IMAGE_MS = 120_000;

/** One image as the client shows it; the tool's own words say what it is. */
export async function imageBlock(input: FormatMcpImageInput) {
  const { content } = await formatMcpImageResult(input);
  return (
    content.find((c) => c.type === "image") ?? {
      type: "text" as const,
      text: said("图像太大，发不出来。请使用者在网页上看。"),
    }
  );
}

/** PDF pages as images. A page that cannot be drawn does not cost the others. */
export async function pageImages(
  pages: PdfPages,
  { asset_id, sha256 }: Source,
  { from, to }: PageRange,
  signal: AbortSignal,
): Promise<CallToolResult["content"]> {
  const content: CallToolResult["content"] = [];
  for (let page = from; page <= to; page++) {
    // The renderer takes the common place itself.
    const image = await mupdfTurn(
      [onDemandChildren],
      (stop) => pages.image(asset_id, sha256, page - 1, null, stop),
      IMAGE_MS,
      signal,
    ).catch((error: unknown) => {
      if (signal.aborted || catalogCorruption(error)) throw error;
      if (error instanceof MupdfTimeout) throw new PdfTextError("timeout");
      return null;
    });
    content.push({
      type: "text",
      text: said(
        image
          ? `第 ${page} 页：`
          : `第 ${page} 页的图像画不出来，PDF 的这一页可能损坏；别的页照常看。`,
      ),
    });
    if (image)
      content.push(
        await imageBlock({
          bytes: image.data,
          mimeType: "image/png",
          width: image.width,
          height: image.height,
          page,
          source: {
            kind: "pdf-page",
            asset_id,
            asset_sha256: sha256,
            page,
            region: null,
          },
        }),
      );
  }
  if (content.length > to - from + 1) return content;
  throw new ReadProblem(
    `${pageName({ from, to })}的图像画不出来，PDF 可能损坏。换别的页试试；都不行就请使用者打开原文件看。`,
  );
}
