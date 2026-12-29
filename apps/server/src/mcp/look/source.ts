import type { QueryApplication } from "../../bootstrap/application.js";
import { PdfTextError } from "../../proofread/pdf-text.js";
import { Materials, type Source } from "../read/material.js";
import {
  joinUnits,
  pdfPageText,
  type TextUnit,
} from "../../proofread/pdf-page-text.js";

/** What a place counts in, a full text or a PDF page, divided as by `read`. */
export async function textBehind(
  q: QueryApplication,
  source: Source,
  page: number | null,
  signal: AbortSignal,
): Promise<{
  readonly version?: string;
  readonly bytes: Uint8Array;
  readonly units: readonly TextUnit[];
} | null> {
  const materials = new Materials(q, signal);
  if (page === null) {
    const text = await materials.parsed(source);
    return text && { ...text, units: joinUnits(text.bytes, text.segments) };
  }
  try {
    const { pages } = await materials.pdf(source, { from: page, to: page });
    if (!pages[0]) return null;
    const { source: bytes, units } = pdfPageText(pages[0]);
    return { bytes, units: joinUnits(bytes, units) };
  } catch (error) {
    // It cannot be read now, so nothing is known of a place in it.
    if (error instanceof PdfTextError) return null;
    throw error;
  }
}
