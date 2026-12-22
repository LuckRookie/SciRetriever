import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { VerifiedDocumentStructure } from "../document/read.js";
import { checkIndexing } from "./model.js";

const decoder = new TextDecoder("utf-8", { fatal: true });

interface Unit {
  readonly start: number;
  readonly end: number;
  readonly section_id: string | null;
  readonly ordinal: number;
}
/** Blank-line blocks preserve complete paragraphs and whole Markdown tables. */
export async function* contextUnits(
  markdown: Uint8Array,
  structure: VerifiedDocumentStructure,
  signal?: AbortSignal,
): AsyncGenerator<Unit> {
  if (structure.schema_version === 2) {
    for (const [ordinal, segment] of structure.segments.entries()) {
      checkIndexing(signal);
      if (ordinal % 256 === 0) await yieldToEventLoop();
      yield {
        start: segment.start_utf8,
        end: segment.end_utf8,
        section_id: segment.section_id,
        ordinal,
      };
    }
    return;
  }
  let start: number | null = null;
  let end = 0;
  let section: string | null = null;
  let ordinal = 0;
  const flush = (): Unit | null => {
    if (start !== null) {
      const unit = { start, end, section_id: section, ordinal: ordinal++ };
      start = null;
      return unit;
    }
    return null;
  };
  let examined = 0;
  for (const segment of structure.segments) {
    if (++examined % 256 === 0) {
      checkIndexing(signal);
      await yieldToEventLoop();
    }
    const line = decoder.decode(
      markdown.subarray(segment.start_utf8, segment.end_utf8),
    );
    if (!line.trim() || segment.kind === "heading") {
      const unit = flush();
      if (unit) yield unit;
    }
    if (!line.trim()) continue;
    if (start === null) {
      start = segment.start_utf8;
      section = segment.section_id;
    }
    end = segment.end_utf8;
    if (segment.kind === "heading") {
      const unit = flush();
      if (unit) yield unit;
    }
  }
  const last = flush();
  if (last) yield last;
}
