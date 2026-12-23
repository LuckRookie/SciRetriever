import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  parseLibrarySearchRequest,
  type IntakeLookupSummary,
} from "@sciretriever/contracts";
import {
  Button,
  Definition,
  Definitions,
  RichTitle,
} from "../../components/index.js";
import {
  candidateText,
  type BatchItemResult,
  type BatchSummary,
} from "../../data/imports.js";
import {
  LOOKUP_LINE_LIMIT,
  type LookupItem,
  type LookupParts,
} from "../../data/intake-lookup.js";
import {
  literatureChoice,
  paperTitle,
  searchLibrary,
  type LiteratureChoice,
} from "../../data/library.js";
import { useApi } from "../../data/query.js";
import { useShell } from "../../shell/context.js";
import { lookupReason } from "../../strings.js";
import { folderTrail } from "../library/FolderChoice.js";
import { openFolder, useFolders } from "../library/Folders.js";
import { Counts, MergedLine } from "./batch-parts.js";
import { batchKey } from "./batch-reads.js";

/**
 * “放进文件夹「合成路径 › new」” under a lookup batch's title (page specs
 * “添加文献 · 指定文献”), each name opening its folder. When the service found
 * the folder gone as it took the papers in, “文件夹已删除，没有放入”: its
 * name went with it, and the tree read here may not know it yet. Nothing
 * for a batch without folders.
 */
export function LookupFolders({
  ids,
  summary,
}: {
  ids: readonly string[];
  summary: BatchSummary | undefined;
}) {
  const items = useFolders().data?.items;
  const gone = summary?.excluded.some(
    (item) => item.kind === "intake-folder-target-missing",
  );
  // The web sends one folder; an Agent may send several, and then which
  // one went is not told.
  if (gone && ids.length === 1)
    return <p className="ui-description">文件夹已删除，没有放入</p>;
  const here = ids.flatMap((id) => {
    const trail = items ? folderTrail(items, id) : null;
    return trail ? [{ id, trail }] : [];
  });
  if (!here.length) return null;
  return (
    <p className="ui-description intake-batch-folders">
      放进文件夹
      {here.map(({ id, trail }, index) => (
        <span key={id}>
          {index ? "、" : ""}「
          <Button variant="text" onPress={() => openFolder(id)}>
            {trail}
          </Button>
          」
        </span>
      ))}
    </p>
  );
}

/** A `lookup` batch's line counts (literature materials 6.4.10), zeros left out. */
const lineItems = (l: IntakeLookupSummary) =>
  [
    ["行数", l.lines],
    ["已识别", l.recognized],
    ["已在库", l.existing],
    ["可能匹配", l.candidates],
    ["未识别", l.unrecognized],
    ["无法处理", l.rejected],
    ["重复的行", l.duplicates],
    ["待识别", l.pending],
  ] as const;

/** Counts of a `lookup` batch: its lines, and once taken in what went in. */
export function LookupCounts({
  summary,
  records,
  merged = 0,
}: {
  summary: BatchSummary;
  records: readonly (readonly [string, number])[] | null;
  /** Records merged into another's paper (page specs “批次页” 2). */
  merged?: number;
}) {
  return (
    <Definitions>
      <Definition term="各行">
        {summary.lookup ? (
          <Counts items={lineItems(summary.lookup)} label="各行计数" />
        ) : (
          <span className="ui-description">无行数据。</span>
        )}
      </Definition>
      {records ? (
        <Definition term="书目">
          <Counts items={records} keepZero label="书目计数" />
          <MergedLine count={merged} />
        </Definition>
      ) : null}
    </Definitions>
  );
}

/** “标题 · 第一作者 · 年份” of what a line was recognized as. */
function foundText(item: LookupItem) {
  const found = item.lookup.found;
  return found ? candidateText(found) : (item.title ?? "");
}
function LineText({ item }: { item: LookupItem }) {
  return (
    <span className="intake-lookup-text">
      <span
        className="intake-lookup-no"
        aria-label={`第 ${item.lookup.line} 行`}
      >
        {item.lookup.line}
      </span>
      <span className="intake-lookup-given">{item.lookup.text}</span>
    </span>
  );
}

/** Why an unrecognized line was not recognized, in the reader's words. */
const unrecognizedWhy = (item: LookupItem) =>
  item.recognition?.state === "cancelled"
    ? "识别停止时尚未查询该行"
    : "文献来源中未找到该文献";

function LinePart({
  id,
  title,
  items,
  side,
  literature = false,
}: {
  id: string;
  title: string;
  items: readonly LookupItem[];
  side?: (item: LookupItem) => string;
  /** The side names a work, set as literature; otherwise it is a note. */
  literature?: boolean;
}) {
  if (!items.length) return null;
  return (
    <section className="intake-batch-part" aria-labelledby={id}>
      <h3 id={id}>
        {title}（{items.length}）
      </h3>
      <ul className="intake-lookup-list">
        {items.map((item) => (
          <li key={item.item_id} className="intake-lookup-item">
            <LineText item={item} />
            {side ? (
              <span
                className="intake-lookup-side"
                data-literature={literature || undefined}
              >
                {side(item)}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The possible works of a line, “标题 · 第一作者 · 年份”, at most three. */
const candidatesText = (
  candidates: readonly Parameters<typeof candidateText>[0][],
) => `候选：${candidates.slice(0, 3).map(candidateText).join("；")}`;

/**
 * The lines while they are recognized (ADR 0079: nothing to decide):
 * recognized, already in the library, not looked up yet, possible works and
 * not recognized (both stay out of the library), and what is not imported.
 */
export function LookupLines({ parts }: { parts: LookupParts }) {
  return (
    <>
      <LinePart
        id="lookup-recognized"
        title="已识别的"
        items={parts.recognized}
        side={foundText}
        literature
      />
      <LinePart
        id="lookup-existing"
        title="已在库的"
        items={parts.existing}
        side={foundText}
        literature
      />
      <LinePart id="lookup-pending" title="等待识别" items={parts.pending} />
      <LinePart
        id="lookup-candidates"
        title="可能匹配 · 未入库，补充 DOI 后可重新加入"
        items={parts.candidates}
        side={(item) => candidatesText(item.recognition?.candidates ?? [])}
      />
      <LinePart
        id="lookup-unrecognized"
        title="未识别 · 未入库"
        items={parts.unrecognized}
        side={unrecognizedWhy}
      />
      <LinePart
        id="lookup-refused"
        title="未导入的内容"
        items={parts.refused}
        side={(item) =>
          lookupReason(
            item.lookup.outcome === "duplicate"
              ? "duplicate-line"
              : (item.lookup.reason ?? ""),
          )
        }
      />
    </>
  );
}

/** A report line as the parts above show it. */
function ReportPart({
  id,
  title,
  items,
  side,
  literature = false,
}: {
  id: string;
  title: string;
  items: readonly BatchItemResult[];
  side?: (item: BatchItemResult) => ReactNode;
  /** The side names the paper taken in, set as literature. */
  literature?: boolean;
}) {
  if (!items.length) return null;
  return (
    <section className="intake-batch-part" aria-labelledby={id}>
      <h3 id={id}>
        {title}（{items.length}）
      </h3>
      <ul className="intake-lookup-list">
        {items.map((item) => (
          <li
            key={`${item.sequence}:${item.record_index}`}
            className="intake-lookup-item"
          >
            <span className="intake-lookup-text">
              <span
                className="intake-lookup-no"
                aria-label={`第 ${item.line?.number ?? item.record_index + 1} 行`}
              >
                {item.line?.number ?? item.record_index + 1}
              </span>
              <span className="intake-lookup-given">
                {item.line?.text || item.external_id || "—"}
              </span>
            </span>
            {side ? (
              <span
                className="intake-lookup-side"
                data-literature={literature || undefined}
              >
                {side(item)}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

interface TakenIn {
  readonly choice: LiteratureChoice;
  readonly name: string;
  /** The first author, “等” after when there are more; "" when none is known. */
  readonly author: string;
}
/**
 * The papers a lookup batch took in, by their ids: one read of the batch's
 * papers (technical 06 `intake_batch_ids`, those already in the library
 * included), so a reload or a batch ended before this page opened names
 * them as well as one watched to its end.
 */
function useTakenIn(
  batch: string,
  state: string,
  items: readonly BatchItemResult[],
) {
  const api = useApi();
  return useQuery({
    queryKey: [...batchKey(batch), "papers", state],
    queryFn: async ({ signal }) => {
      const { query } = parseLibrarySearchRequest({
        query: { intake_batch_ids: [batch] },
      });
      const page = await searchLibrary(
        api,
        query,
        "intake-desc",
        null,
        signal,
        LOOKUP_LINE_LIMIT,
      );
      return new Map<string, TakenIn>(
        page.items.map((item) => {
          const choice = literatureChoice(item);
          return [
            item.literature.literature_id,
            {
              choice,
              name: paperTitle(item),
              author: item.literature.metadata.authors.length
                ? choice.author
                : "",
            },
          ];
        }),
      );
    },
    enabled: items.some((item) => item.literature_id),
  }).data;
}

/**
 * “标题 · 第一作者 等 · 年份” of the paper a line was taken in as, the title
 * opening it; nothing while it is read or when it is no longer in the list.
 */
function TakenInLine({ paper }: { paper: TakenIn | undefined }) {
  const shell = useShell();
  if (!paper) return null;
  const { choice } = paper;
  return (
    <>
      <Button
        variant="text"
        className="intake-lookup-title"
        onPress={() =>
          shell.openPaper(choice.id, undefined, undefined, paper.name)
        }
      >
        <RichTitle parts={choice.title} />
      </Button>
      {[paper.author, choice.year ? String(choice.year) : ""]
        .filter(Boolean)
        .map((part) => ` · ${part}`)
        .join("")}
    </>
  );
}

const byLine = (a: BatchItemResult, b: BatchItemResult) =>
  (a.line?.number ?? a.record_index) - (b.line?.number ?? b.record_index);
/**
 * A `lookup` batch's report (page specs “添加文献 · 指定文献”): recognized and
 * already in the library each in a part; the lines not taken in line by
 * line with no buttons — possible works with their candidates (a DOI is
 * asked for), lines not recognized with why, and what could not be handled.
 */
export function LookupReport({
  items,
  batch,
  state,
}: {
  items: readonly BatchItemResult[];
  batch: string;
  /** The batch's state: its papers are read again when it changes. */
  state: string;
}) {
  const papers = useTakenIn(batch, state, items);
  const sorted = [...items].sort(byLine);
  const of = (test: (item: BatchItemResult) => boolean) => sorted.filter(test);
  const paper = (item: BatchItemResult) => (
    <TakenInLine
      paper={item.literature_id ? papers?.get(item.literature_id) : undefined}
    />
  );
  return (
    <>
      <ReportPart
        id="lookup-report-created"
        title="已识别的"
        items={of(
          (i) => i.disposition === "created" || i.disposition === "restored",
        )}
        side={paper}
        literature
      />
      <ReportPart
        id="lookup-report-existing"
        title="已在库的"
        items={of(
          (i) => i.disposition === "matched" || i.disposition === "enriched",
        )}
        side={paper}
        literature
      />
      <ReportPart
        id="lookup-report-candidates"
        title="可能匹配 · 未入库，补充 DOI 后可重新加入"
        items={of((i) => i.reason === "lookup-candidates")}
        side={(item) =>
          item.candidates.length ? candidatesText(item.candidates) : ""
        }
      />
      <ReportPart
        id="lookup-report-unrecognized"
        title="未识别 · 未入库"
        items={of((i) => i.reason === "lookup-unrecognized")}
        side={() => lookupReason("lookup-unrecognized")}
      />
      <ReportPart
        id="lookup-report-refused"
        title="未导入的内容"
        items={of(
          (i) =>
            i.disposition === "rejected" ||
            i.disposition === "conflict" ||
            i.reason === "duplicate-line",
        )}
        side={(item) => (item.reason ? lookupReason(item.reason) : "")}
      />
    </>
  );
}
