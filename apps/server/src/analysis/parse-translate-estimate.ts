import {
  parseAcquirePdfSelector,
  parseTaskTranslationRequest,
} from "@sciretriever/contracts";
import { operationRecord } from "../entry/query-operations.js";
import type { LiteratureQueryService } from "../literature/query.js";
import { totals, translationEstimate } from "./usage-range.js";

/** Pages of a paper while the library has parsed none. */
const DEFAULT_PAGES = 12;
/** Few papers are looked at one by one; many are counted at the library's usual length. */
const LOOKED_AT = 50;

/** What parsing a scope and translating it asks of the model (spec 9.11); parsing itself asks nothing. */
export async function estimateParseTranslate(
  sources: {
    readonly library: Pick<LiteratureQueryService, "parseSelection">;
    /** Pages of the latest parses, in any order. */
    readonly parsedPages: () => Promise<readonly number[]>;
    /** Pages of one paper's PDF, once it was parsed. */
    readonly pagesOf: (literature_id: string) => Promise<number | null>;
    readonly history: () => Promise<Parameters<typeof translationEstimate>[1]>;
  },
  value: unknown,
  signal: AbortSignal,
) {
  const request = operationRecord(value, ["selector"], ["translate"]),
    translate =
      request.translate === undefined
        ? null
        : parseTaskTranslationRequest(request.translate),
    { counts, items } = await sources.library.parseSelection(
      parseAcquirePdfSelector(request.selector),
      signal,
      {
        pageSize: LOOKED_AT + 1,
        ...(translate ? { translate: translate.target_language } : {}),
      },
    ),
    parsed = [...(await sources.parsedPages())].sort((a, b) => a - b),
    typical = parsed[Math.floor(parsed.length / 2)] ?? DEFAULT_PAGES;
  let pages = typical * counts.process;
  if (counts.process <= LOOKED_AT) {
    pages = 0;
    for (const { literature_id } of items) {
      signal.throwIfAborted();
      pages += (await sources.pagesOf(literature_id)) ?? typical;
    }
  }
  const component = translationEstimate(
    translate ? pages : 0,
    await sources.history(),
  );
  return {
    schema_version: 1,
    kind: "parse-documents",
    target_language: translate?.target_language ?? null,
    count: counts.process,
    reused_count: counts.skipped_parsed,
    total_pdf_pages: pages,
    components: [component],
    total: totals([component]),
    available: true,
    no_hard_limit: true,
  };
}
