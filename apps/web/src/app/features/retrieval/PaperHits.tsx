import type { SearchExcerpt } from "@sciretriever/contracts";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Button } from "../../components/index.js";
import { queryKeys, useApi } from "../../data/query.js";
import {
  readPassages,
  type PaperEvidence,
} from "../../data/search-evidence.js";
import { processorName } from "../../strings.js";
import {
  AddressLink,
  bodyCount,
  EvidenceLink,
  passagePlace,
  PDF_OWN_TEXT,
  type EvidencePaper,
  type OpenPaper,
} from "./EvidenceLine.js";
import { excerptPieces } from "./excerpt-pieces.js";
import { Excerpt } from "./Excerpt.js";

/** Passages shown at first in the paper's text, and with each press after. */
const FIRST = 3,
  MORE = 10;
/** One paper's passages that match, in its text or its reference list. */
function usePassages(
  words: string,
  id: string,
  group: "body" | "references",
  enabled: boolean,
) {
  const api = useApi();
  return useInfiniteQuery({
    queryKey: [...queryKeys.evidence, "passages", words, id, group],
    queryFn: ({ pageParam, signal }) =>
      readPassages(
        api,
        {
          query: words,
          literature_id: id,
          group,
          limit: group === "body" && pageParam === null ? FIRST : MORE,
          cursor: pageParam,
        },
        signal,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    staleTime: Infinity,
    enabled,
  });
}

/**
 * The current paper's whole abstract as the service marks it: from the same
 * read as its passages, which is made for the abstract alone only when that
 * has the words and the text has none. Null until it is read, or cannot be.
 */
export function useMarkedAbstract(
  evidence: PaperEvidence | undefined,
  id: string,
): SearchExcerpt | null {
  const { words = "", passages, abstract } = evidence ?? {};
  const inBody = passages ? bodyCount(passages) : 0;
  const { data } = usePassages(words, id, "body", inBody > 0 || !!abstract);
  return data?.pages[0]?.abstract ?? null;
}

/**
 * Every match in the current paper (page specs “右栏”), between what can be
 * done with it and its abstract. Nothing until it is read, and nothing when
 * it cannot be: the bibliography above never waits for it.
 */
export function PaperHits({
  evidence,
  paper,
  onOpen,
}: {
  evidence: PaperEvidence;
  paper: EvidencePaper;
  onOpen: OpenPaper;
}) {
  const [listed, setListed] = useState(false);
  const { words } = evidence;
  const counts = evidence.passages,
    inBody = counts ? bodyCount(counts) : 0,
    inReferences = counts?.references ?? 0;
  const body = usePassages(words, paper.id, "body", inBody > 0),
    references = usePassages(
      words,
      paper.id,
      "references",
      listed && inReferences > 0,
    );
  const result = evidence.results?.best,
    others = (evidence.results?.total ?? 0) - 1;
  const atLeast = counts?.truncated ? "至少 " : "";
  const passages = (list: typeof body, total: number): ReactNode => {
    const shown = list.data?.pages.flatMap((page) => page.items) ?? [];
    return (
      <>
        {shown.map((passage) => {
          const { section, page } = passagePlace(passage, paper.title);
          return (
            <EvidenceLink
              key={`${passage.document_version_id ?? passage.asset_id}:${passage.page}:${passage.unit_start_utf8}`}
              className="paper-hit"
              {...{ paper, passage, onOpen }}
            >
              <small>
                {[
                  ...[section, page, passage.matched ? "译文" : null],
                  passage.document_version_id === null ? PDF_OWN_TEXT : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </small>
              <span
                className="paper-hit-text"
                data-origin={passage.matched ? "machine" : "author"}
                {...(passage.language ? { lang: passage.language } : {})}
              >
                <Excerpt pieces={excerptPieces(passage)} />
              </span>
            </EvidenceLink>
          );
        })}
        {list.hasNextPage ? (
          <Button
            variant="text"
            size="compact"
            isPending={list.isFetchingNextPage}
            onPress={() => void list.fetchNextPage()}
          >
            再看 {Math.min(MORE, Math.max(1, total - shown.length))} 处
          </Button>
        ) : null}
      </>
    );
  };
  return (
    <>
      {(inBody > 0 ? body.data : inReferences > 0) ? (
        <section className="bibliography-part paper-hits">
          {inBody > 0 ? (
            <>
              <h3>
                正文里{" "}
                <span>
                  {atLeast}
                  {inBody.toLocaleString()} 处
                </span>
              </h3>
              {passages(body, inBody)}
            </>
          ) : null}
          {inReferences > 0 ? (
            <p className="paper-hits-references">
              {inBody > 0 ? "另有" : "有"} {atLeast}
              {inReferences.toLocaleString()} 处在参考文献里
              <Button
                variant="text"
                size="inline"
                aria-expanded={listed}
                isPending={listed && references.isPending}
                onPress={() => setListed(!listed)}
              >
                {listed ? "收起" : "列出"}
              </Button>
            </p>
          ) : null}
          {listed ? passages(references, inReferences) : null}
        </section>
      ) : null}
      {result && evidence.results ? (
        <section className="bibliography-part paper-hits">
          <h3>
            加工结果{" "}
            <span>
              {evidence.results.truncated ? "至少 " : ""}
              {evidence.results.total.toLocaleString()} 条
            </span>
          </h3>
          <EvidenceLink className="paper-hit" {...{ paper, result, onOpen }}>
            <small>
              {processorName(result.processor_id)}
              {result.freshness === "stale" ? " · 已过时" : ""}
            </small>
            <span className="paper-hit-text" data-origin="machine">
              <Excerpt pieces={excerptPieces(result)} />
            </span>
          </EvidenceLink>
          {others > 0 ? (
            <AddressLink
              className="paper-hits-others"
              parameters={{
                view: "ext",
                literature: null,
                results: null,
                tab: "results",
                words,
              }}
            >
              其余{evidence.results.truncated ? "至少 " : " "}
              {others.toLocaleString()} 条在加工的算子结果里
            </AddressLink>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
