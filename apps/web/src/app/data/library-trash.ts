import { parseLibraryTrashCount } from "@sciretriever/contracts";
import { useQuery } from "@tanstack/react-query";
import { archiveQuery, archiveWrite } from "./archive.js";
import type { ApiClient } from "./api.js";
import { useApi } from "./query.js";
import { record } from "./wire.js";

/** The service takes at most this many papers in one request. */
const REQUEST_LIMIT = 1000;

/**
 * Moves papers to 最近删除, or brings them back. Nothing is erased: the
 * bibliography, files, full text and marks stay, hidden from every read.
 * Returns how many papers changed state.
 */
export async function trashLiteratures(
  api: ApiClient,
  operation: "delete" | "restore",
  ids: readonly string[],
): Promise<number> {
  let changed = 0;
  for (let start = 0; start < ids.length; start += REQUEST_LIMIT) {
    const result = record(
      await archiveWrite(api, "library-trash", {
        operation,
        selector: {
          kind: "literatures",
          literature_ids: ids.slice(start, start + REQUEST_LIMIT),
        },
      }),
      "library trash result",
    );
    if (!Number.isSafeInteger(result.changed))
      throw new Error(
        operation === "delete"
          ? "删除操作返回的数据无效，请刷新后重试"
          : "恢复操作返回的数据无效，请刷新后重试",
      );
    changed += Number(result.changed);
  }
  return changed;
}
/**
 * What waits in 最近删除: the deleted papers, and the files, links and
 * notes removed from papers (ADR 0080). The sidebar shows its entry only
 * when there is either. Under the library query prefix, so a deletion or a
 * restoration refreshes it with the lists.
 */
export function useTrashCount() {
  const api = useApi();
  return useQuery({
    queryKey: ["library", "trash", "count"],
    queryFn: async ({ signal }) => {
      const value = parseLibraryTrashCount(
        await archiveQuery(
          api,
          "library-trash",
          { operation: "count", request: {} },
          signal,
        ),
      );
      return {
        papers: value.total_count,
        attachments: value.attachments_total,
      };
    },
    enabled: api.kind === "workspace" && api.workspace.readiness === "ready",
    staleTime: 30000,
  });
}
