import { useQuery } from "@tanstack/react-query";
import type {
  AcquirePdfSelector,
  LibraryQuery,
  LibrarySort,
} from "@sciretriever/contracts";

import { previewAcquisition } from "../../data/intake-batches.js";
import { useApi } from "../../data/query.js";
import { previewBounded, type AcquireScope } from "./AcquireDialog.js";

/**
 * The selection bar's 获取 PDF: what it submits and how many papers that is
 * (page specs “连续选择与选择栏”). The whole filter taken unchanged goes as the
 * filter, so its number is the service's preview, which leaves out papers
 * already tried without a PDF found; named papers are all fetched.
 */
export function useSelectionAcquire({
  whole,
  noPdf,
  withoutPdf,
  size,
  query,
  sort,
  label,
}: {
  /** The selection is still exactly “选择全部 N 篇” of this filter. */
  whole: boolean;
  /** The selected papers without a PDF to fetch: software items left out. */
  noPdf: readonly string[];
  /** How many selected papers have no PDF, software items included. */
  withoutPdf: number;
  size: number;
  query: LibraryQuery;
  sort: LibrarySort;
  /** What the filter means to a person, for the dialog. */
  label: string;
}): {
  scope: AcquireScope;
  /**
   * Papers that would be fetched, as the button writes it; null while the
   * preview is read. A preview that read only the front of a large scope
   * gives a lower bound (“n+”), and none there leaves the number out.
   */
  count: string | null;
  reason: string | undefined;
} {
  const api = useApi();
  // The dialog asks with the same selector, so it opens on this answer.
  const selector: AcquirePdfSelector = {
    kind: "query",
    query,
    sort,
    limit: null,
  };
  const preview = useQuery({
    queryKey: ["library", "acquire-preview", selector],
    queryFn: ({ signal }) => previewAcquisition(api, selector, signal),
    enabled: whole,
  });
  if (!whole)
    return {
      scope: {
        kind: "literatures",
        ids: noPdf,
        label:
          noPdf.length === size
            ? `已选的 ${size.toLocaleString()} 篇`
            : `已选的 ${size.toLocaleString()} 篇中尚无 PDF 的 ${noPdf.length.toLocaleString()} 篇`,
      },
      count: noPdf.length.toLocaleString(),
      reason:
        noPdf.length === 0
          ? withoutPdf
            ? "所选尚无 PDF 的文献都是代码，不找 PDF"
            : "所选文献都已有 PDF"
          : noPdf.length > 1000
            ? "一次最多处理 1,000 篇，请减少选择。"
            : undefined,
    };
  const counts = preview.data,
    bounded = !!counts && previewBounded(counts);
  return {
    scope: { kind: "query", query, sort, label },
    count: !counts
      ? null
      : bounded
        ? counts.process
          ? `${counts.process.toLocaleString()}+`
          : ""
        : counts.process.toLocaleString(),
    reason:
      // None in the front of a large scope proves nothing about the rest.
      counts?.process !== 0 || bounded
        ? undefined
        : counts.skipped_unavailable
          ? "所选尚无 PDF 的文献均已试过自动途径，没找到 PDF"
          : "所选文献都已有 PDF",
  };
}
