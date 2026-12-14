import type { LibrarySort } from "@sciretriever/contracts";
import type { emptyQuery } from "../../data/library.js";

/**
 * Parsing into an unproofread full text only: the parsing service reads the
 * PDF, no model is called (page specs “批次页” 6). The batch page and the
 * library's “解析全文” submit it alike and say its cost in these words.
 */
export const PARSE_DRAFT_NOTE =
  "将调用 MinerU 解析 PDF，可能产生费用；解析完成后自动形成未校对的全文，不调用模型。";

/** The `parse-documents` task for a scope the server selects from. */
export const parseDraftTask = (
  idempotencyKey: string,
  selector:
    | { kind: "literatures"; literature_ids: readonly string[] }
    | {
        kind: "query";
        query: ReturnType<typeof emptyQuery>;
        sort: LibrarySort;
        limit: null;
      },
) => ({
  kind: "parse-documents",
  idempotency_key: idempotencyKey,
  selector,
});
