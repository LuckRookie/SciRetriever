import { useState } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { LiteratureDetail } from "@sciretriever/contracts";
import {
  Button,
  Dialog,
  ErrorNotice,
  LocalTime,
  SegmentedControl,
  Skeleton,
  useToast,
} from "../../components/index.js";
import { archiveWrite } from "../../data/archive.js";
import { useApi, invalidateMaterials } from "../../data/query.js";
import { pacedInterval } from "../../data/polling.js";
import { readLiterature } from "../../data/library.js";
import {
  attachmentCountText,
  attachmentCounts,
  useAttachments,
} from "../../data/attachments.js";
import { navigate } from "../../data/url.js";
import { trackTask } from "../../data/progress-tasks.js";
import { record, type JsonRecord } from "../../data/wire.js";
import { errorMessage, sectionLabels } from "../../strings.js";
import { MaterialLevelBadge } from "../bibliography/material-level.js";
import { SubPage } from "./SubPage.js";
import "./duplicates.css";

/** One side of a pair (product interface “疑似重复：扫库” `DuplicateSide`). */
interface Side {
  readonly literature_id: string;
  readonly title: string;
  readonly authors: readonly string[];
  readonly publication_year: number | null;
  readonly container_title: string | null;
  readonly doi: string | null;
  readonly has_pdf: boolean;
}
interface Pair {
  readonly pair_id: string;
  readonly literatures: readonly [Side, Side];
  readonly similarity: number;
  readonly reasons: readonly string[];
}
interface Listing {
  readonly scan: {
    job_id: string;
    state: string;
    finished_at: string | null;
  } | null;
  readonly items: readonly Pair[];
  readonly next_cursor: string | null;
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
const nullable = (value: unknown) =>
  typeof value === "string" && value ? value : null;
function readSide(value: unknown): Side {
  const side = record(value, "duplicate side");
  return {
    literature_id: text(side.literature_id),
    title: text(side.title),
    authors: Array.isArray(side.authors) ? side.authors.map(String) : [],
    publication_year:
      typeof side.publication_year === "number" ? side.publication_year : null,
    container_title: nullable(side.container_title),
    doi: nullable(side.doi),
    has_pdf: side.has_pdf === true,
  };
}
function readListing(value: JsonRecord): Listing {
  const result = record(value.result, "duplicates");
  const scan =
    result.scan && typeof result.scan === "object"
      ? (result.scan as JsonRecord)
      : null;
  return {
    scan: scan
      ? {
          job_id: text(scan.job_id),
          state: text(scan.state),
          finished_at: nullable(scan.finished_at),
        }
      : null,
    items: (Array.isArray(result.items) ? result.items : []).map((entry) => {
      const pair = record(entry, "duplicate pair");
      const sides = Array.isArray(pair.literatures) ? pair.literatures : [];
      return {
        pair_id: text(pair.pair_id),
        literatures: [readSide(sides[0]), readSide(sides[1])] as const,
        similarity: typeof pair.similarity === "number" ? pair.similarity : 0,
        reasons: Array.isArray(pair.reasons) ? pair.reasons.map(String) : [],
      };
    }),
    next_cursor: nullable(result.next_cursor),
  };
}

/** Whether a task from the active list is a scan (operation `duplicate-scan`). */
function isScan(job: unknown): boolean {
  if (!job || typeof job !== "object") return false;
  const selector = (job as JsonRecord).selector;
  const request =
    selector && typeof selector === "object"
      ? (selector as JsonRecord).request
      : null;
  const operations =
    request && typeof request === "object"
      ? (request as JsonRecord).operations
      : null;
  return (
    Array.isArray(operations) &&
    operations.some(
      (op) =>
        !!op &&
        typeof op === "object" &&
        (op as JsonRecord).operation === "duplicate-scan",
    )
  );
}

/** “标题相似 96% · 第一作者同姓 · 年份相差 1”: the rules the pair met. */
function reasonsText(pair: Pair): string {
  const [a, b] = pair.literatures;
  return pair.reasons
    .map((reason) =>
      reason === "title-similarity"
        ? `标题相似 ${Math.floor(pair.similarity * 100)}%`
        : reason === "first-author"
          ? "第一作者同姓"
          : reason === "year"
            ? a.publication_year !== null && b.publication_year !== null
              ? a.publication_year === b.publication_year
                ? "年份相同"
                : `年份相差 ${Math.abs(a.publication_year - b.publication_year)}`
              : "年份相近"
            : reason,
    )
    .join(" · ");
}
/** “作者 · 期刊 · 年份” (design core rule 6), the journal in italics. */
function Byline({ side }: { side: Side }) {
  const authors =
    side.authors.length > 2
      ? `${side.authors.slice(0, 2).join(", ")} 等`
      : side.authors.join(", ");
  const parts = [
    authors ? <span key="a">{authors}</span> : null,
    side.container_title ? <i key="c">{side.container_title}</i> : null,
    side.publication_year ? <span key="y">{side.publication_year}</span> : null,
  ].filter(Boolean);
  return (
    <p className="dup-byline">
      {parts.length
        ? parts.flatMap((part, index) =>
            index ? [<span key={`s${index}`}> · </span>, part] : [part],
          )
        : "无作者与出处"}
    </p>
  );
}

/** The paper's detail, shared with every other place that reads it. */
function usePaper(id: string) {
  const api = useApi();
  return useQuery({
    queryKey: ["literature", id],
    queryFn: ({ signal }) => readLiterature(api, id, signal),
    staleTime: 60_000,
  });
}
const manualTags = (detail: LiteratureDetail | undefined) =>
  (detail?.tags ?? []).filter((tag) => tag.origin === "manual").length;

/** One paper of the pair, its items at the same heights as the other's. */
function SideCard({
  side,
  onKeep,
  pending,
}: {
  side: Side;
  onKeep: () => void;
  pending: boolean;
}) {
  const paper = usePaper(side.literature_id);
  const folders = paper.data?.folder_ids?.length ?? 0;
  return (
    <div className="dup-side">
      <button
        type="button"
        className="dup-title"
        onClick={() =>
          navigate(
            { literature: side.literature_id, reader: null, layer: null },
            { clearSource: true },
          )
        }
      >
        {side.title || "无标题"}
      </button>
      <Byline side={side} />
      <p className="dup-ids">{side.doi ? `DOI ${side.doi}` : "无标识"}</p>
      <p className="dup-material">
        {side.has_pdf && paper.data ? (
          <MaterialLevelBadge item={paper.data} />
        ) : side.has_pdf ? (
          "有 PDF"
        ) : (
          "尚无 PDF"
        )}
        {folders ? (
          <span className="dup-count">文件夹 {folders.toLocaleString()}</span>
        ) : null}
      </p>
      <div className="dup-keep">
        <Button size="compact" isDisabled={pending} onPress={onKeep}>
          保留此文献
        </Button>
      </div>
    </div>
  );
}

/**
 * “保留这一篇” asks first (page specs “疑似重复”): what the kept paper takes
 * over from the other, and that the other can be restored for 30 days.
 */
function MergeDialog({
  keep,
  other,
  pending,
  error,
  onClose,
  onMerge,
}: {
  keep: Side;
  other: Side;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onMerge: () => void;
}) {
  const read = usePaper(other.literature_id);
  const removed = read.data;
  // What the other paper holds besides its primary PDF (ADR 0080): it
  // comes over too, said as “附件 n（笔记 a · 文件 b · 链接 c）”.
  const held = useAttachments(other.literature_id);
  const attached = held.data
    ? attachmentCountText(attachmentCounts(held.data))
    : null;
  const pdf = !keep.has_pdf && other.has_pdf;
  const a = `《${keep.title || "无标题"}》`,
    b = `《${other.title || "无标题"}》`;
  const lines = removed
    ? [
        ["书目来源", removed.metadata_observations.length],
        ["文件夹", removed.folder_ids?.length ?? 0],
        ["手动标签", manualTags(removed)],
      ].filter(([, n]) => Number(n) > 0)
    : [];
  return (
    <Dialog
      title="合并疑似重复"
      isOpen
      isDismissable={!pending}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      footer={
        <>
          <Button isDisabled={pending} onPress={onClose}>
            取消
          </Button>
          <Button variant="primary" isPending={pending} onPress={onMerge}>
            合并
          </Button>
        </>
      }
    >
      <div className="dup-merge">
        <p>
          保留{a}，并入{b}；{b}移至“最近删除”。
        </p>
        {removed || read.isError ? (
          // Without the other paper's detail, what is known from the pair.
          lines.length || attached || pdf ? (
            <ul>
              {lines.map(([name, n]) => (
                <li key={String(name)}>
                  {name} {Number(n).toLocaleString()} 个并入{a}
                </li>
              ))}
              {attached ? (
                <li>
                  {attached}并入{a}
                </li>
              ) : null}
              {pdf ? <li>以{b}的 PDF 作为主 PDF</li> : null}
            </ul>
          ) : removed ? (
            <p>{b}无可并入的书目来源、文件夹、标签或附件。</p>
          ) : null
        ) : (
          <p className="ui-description" role="status">
            正在读取待并入的内容…
          </p>
        )}
        <p className="ui-description">
          30 天内可在“最近删除”中恢复{b}，恢复后为独立文献。
        </p>
        {error ? (
          <p className="ui-error-text" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

/**
 * The toolbar's words: when the last scan finished and how many pairs it
 * left (once all are read). Before any scan of the whole library, pairs
 * found at intake are listed all the same, under “尚未扫描全库”.
 */
function ScanSummary({
  listing,
  pairs,
}: {
  listing: Listing | undefined;
  /** Pairs listed, or null while more are still to read. */
  pairs: number | null;
}) {
  if (listing?.scan?.finished_at)
    return (
      <span className="dups-summary" role="status">
        最近一次扫描 <LocalTime value={listing.scan.finished_at} />
        {pairs ? ` · 共 ${pairs.toLocaleString()} 对` : ""}
      </span>
    );
  return listing && !listing.scan && listing.items.length ? (
    <span className="dups-summary">尚未扫描全库</span>
  ) : null;
}

const readPage = (
  api: ReturnType<typeof useApi>,
  scope: Scope,
  cursor: string | null,
  signal: AbortSignal,
) =>
  api.query(
    "duplicates",
    { cursor, limit: 50, in_library: scope === "library" },
    signal,
  );
/** Of papers in 文献库 only, or of those in 文献池 too. */
type Scope = "library" | "all";
const NONE: Readonly<Record<Scope, string>> = {
  library: "文献库中未发现疑似重复。",
  all: "最近一次扫描未发现疑似重复。",
};
function Toolbar({
  scanning,
  pending,
  onScan,
  scope,
  onScope,
  listing,
  pairs,
}: {
  scanning: boolean;
  pending: boolean;
  onScan: () => void;
  scope: Scope;
  onScope: (scope: Scope) => void;
  listing: Listing | undefined;
  pairs: number | null;
}) {
  return (
    <div className="dups-toolbar">
      <div className="dups-tools">
        <Button isDisabled={scanning || pending} onPress={onScan}>
          {scanning ? "正在扫描" : "开始扫描"}
        </Button>
        <SegmentedControl
          label="列出的范围"
          value={scope}
          onChange={(next) => onScope(next === "all" ? "all" : "library")}
          items={[
            { id: "library", label: "文献库" },
            { id: "all", label: "含文献池" },
          ]}
        />
      </div>
      <ScanSummary listing={listing} pairs={pairs} />
    </div>
  );
}

/**
 * 疑似重复, a page of its own from “⋯” of 任务 (page specs “疑似重复”; ADR 0079 §2):
 * a scan of the whole library, on request, lists pairs that may be one
 * paper; each pair side by side, and “保留这一篇” merges the other into it.
 * A pair that is not one paper needs nothing: there is no “不是重复”.
 */
export default function Duplicates() {
  const api = useApi(),
    queries = useQueryClient(),
    toast = useToast();
  const key = ["duplicates"] as const;
  // A scan already running, from here or an Agent: the shell's active list.
  const active = useQuery({
    queryKey: ["tasks", "activity"],
    queryFn: ({ signal }) =>
      api.read("/api/tasks?limit=100&status_group=active", signal),
    enabled: api.kind === "workspace",
    refetchInterval: (query) => pacedInterval(query, 5000),
  });
  const [started, setStarted] = useState(false);
  const scanning =
    started ||
    (Array.isArray((active.data as JsonRecord | undefined)?.tasks) &&
      ((active.data as JsonRecord).tasks as unknown[]).some(isScan));
  // Papers of the pool are not to be tidied up unless a person wants to.
  const [scope, setScope] = useState<Scope>("library");
  const listing = useInfiniteQuery({
    queryKey: [...key, "list", scope],
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam, signal }) =>
      readListing(await readPage(api, scope, pageParam, signal)),
    getNextPageParam: (page) => page.next_cursor,
    // While a scan runs, the list is read again to take the new one.
    refetchInterval: (query) => pacedInterval(query, scanning ? 5000 : false),
  });
  const scan = useMutation({
    mutationFn: async () => {
      setStarted(true);
      await trackTask(
        { title: "扫描疑似重复", stage: "排队中", kind: "duplicate-scan" },
        async () =>
          text(
            record(await archiveWrite(api, "duplicates-scan", {}), "scan")
              .job_id,
          ) || null,
        {
          ending: () => {
            setStarted(false);
            void queries.invalidateQueries({ queryKey: [...key] });
            return {
              result: "已扫描疑似重复",
              actions: [
                {
                  label: "查看",
                  run: () => navigate({ view: "dups" }, { clearSource: true }),
                },
              ],
            };
          },
        },
      );
    },
    onError: () => setStarted(false),
  });
  const [merging, setMerging] = useState<{
    pair: Pair;
    keep: Side;
    other: Side;
  } | null>(null);
  const merge = useMutation({
    mutationFn: (value: { pair: Pair; keep: Side }) =>
      archiveWrite(api, "duplicates-merge", {
        pair_id: value.pair.pair_id,
        keep: value.keep.literature_id,
      }),
    onSuccess: (_, value) => {
      setMerging(null);
      toast(`已合并到《${value.keep.title || "无标题"}》`);
      invalidateMaterials(queries);
      void queries.invalidateQueries({ queryKey: [...key] });
    },
  });
  const pages = listing.data?.pages ?? [];
  const first = pages[0];
  const pairs = pages.flatMap((page) => page.items);
  const more = !!pages.at(-1)?.next_cursor;
  return (
    <SubPage
      title={sectionLabels.dups}
      back={{
        label: "任务",
        go: () => navigate({ view: "task" }, { clearSource: true }),
      }}
      className="dups-page"
    >
      <Toolbar
        scanning={scanning}
        pending={scan.isPending}
        onScan={() => scan.mutate()}
        scope={scope}
        onScope={setScope}
        listing={first}
        pairs={more ? null : pairs.length}
      />
      {listing.error || scan.error ? (
        <ErrorNotice
          message={errorMessage(listing.error ?? scan.error)}
          onRetry={() => void listing.refetch()}
        />
      ) : null}
      {listing.isPending ? (
        <Skeleton label="正在读取疑似重复" />
      ) : !pairs.length ? (
        <p className="dups-empty">{first?.scan ? NONE[scope] : "尚未扫描。"}</p>
      ) : (
        <ol className="dups-list" aria-label="疑似重复的文献">
          {pairs.map((pair) => (
            <li key={pair.pair_id} className="dup-pair">
              <div className="dup-sides">
                {pair.literatures.map((side, index) => (
                  <SideCard
                    key={side.literature_id || index}
                    side={side}
                    pending={merge.isPending}
                    onKeep={() => {
                      merge.reset();
                      setMerging({
                        pair,
                        keep: side,
                        other: pair.literatures[index ? 0 : 1],
                      });
                    }}
                  />
                ))}
              </div>
              <p className="dup-reasons">{reasonsText(pair)}</p>
            </li>
          ))}
        </ol>
      )}
      {more ? (
        <div className="dups-more">
          <Button
            variant="text"
            isPending={listing.isFetchingNextPage}
            onPress={() => void listing.fetchNextPage()}
          >
            加载更多
          </Button>
          <span className="ui-description">
            已显示 {pairs.length.toLocaleString()} 对
          </span>
        </div>
      ) : null}
      {merging ? (
        <MergeDialog
          keep={merging.keep}
          other={merging.other}
          pending={merge.isPending}
          error={merge.error ? errorMessage(merge.error) : null}
          onClose={() => setMerging(null)}
          onMerge={() =>
            merge.mutate({ pair: merging.pair, keep: merging.keep })
          }
        />
      ) : null}
    </SubPage>
  );
}
