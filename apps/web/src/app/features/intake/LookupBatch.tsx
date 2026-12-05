import type { IntakeLookupSummary } from "@sciretriever/contracts";
import { Definition, Definitions } from "../../components/index.js";
import {
  candidateText,
  type BatchItemResult,
  type BatchSummary,
} from "../../data/imports.js";
import type { LookupItem, LookupParts } from "../../data/intake-lookup.js";
import { lookupReason } from "../../strings.js";
import { Counts } from "./batch-parts.js";

/** A `lookup` batch's line counts (literature materials 6.4.10), zeros left out. */
const lineItems = (l: IntakeLookupSummary) =>
  [
    ["行数", l.lines],
    ["认出", l.recognized],
    ["已在库", l.existing],
    ["可能是这一篇", l.candidates],
    ["没认出", l.unrecognized],
    ["无法处理", l.rejected],
    ["重复的行", l.duplicates],
    ["待识别", l.pending],
  ] as const;

/** Counts of a `lookup` batch: its lines, and once taken in what went in. */
export function LookupCounts({
  summary,
  records,
}: {
  summary: BatchSummary;
  records: readonly (readonly [string, number])[] | null;
}) {
  return (
    <Definitions>
      <Definition term="各行">
        {summary.lookup ? (
          <Counts items={lineItems(summary.lookup)} label="各行计数" />
        ) : (
          <span className="ui-description">没有行数。</span>
        )}
      </Definition>
      {records ? (
        <Definition term="书目">
          <Counts items={records} keepZero label="书目计数" />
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
    ? "识别停止时还没有查这一行"
    : "文献来源里没有找到这一篇";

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
        title="认出的"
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
        title="可能是这一篇 · 不入库，请给 DOI 再加"
        items={parts.candidates}
        side={(item) => candidatesText(item.recognition?.candidates ?? [])}
      />
      <LinePart
        id="lookup-unrecognized"
        title="没认出 · 不入库"
        items={parts.unrecognized}
        side={unrecognizedWhy}
      />
      <LinePart
        id="lookup-refused"
        title="没有导入的内容"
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
}: {
  id: string;
  title: string;
  items: readonly BatchItemResult[];
  side?: (item: BatchItemResult) => string;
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
              <span className="intake-lookup-side">{side(item)}</span>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

const byLine = (a: BatchItemResult, b: BatchItemResult) =>
  (a.line?.number ?? a.record_index) - (b.line?.number ?? b.record_index);
/**
 * A `lookup` batch's report (page specs “找文献 · 指定文献”): recognized and
 * already in the library each in a part; the lines not taken in line by
 * line with no buttons — possible works with their candidates (a DOI is
 * asked for), lines not recognized with why, and what could not be handled.
 */
export function LookupReport({ items }: { items: readonly BatchItemResult[] }) {
  const sorted = [...items].sort(byLine);
  const of = (test: (item: BatchItemResult) => boolean) => sorted.filter(test);
  return (
    <>
      <ReportPart
        id="lookup-report-created"
        title="认出的"
        items={of(
          (i) => i.disposition === "created" || i.disposition === "restored",
        )}
      />
      <ReportPart
        id="lookup-report-existing"
        title="已在库的"
        items={of(
          (i) => i.disposition === "matched" || i.disposition === "enriched",
        )}
      />
      <ReportPart
        id="lookup-report-candidates"
        title="可能是这一篇 · 没有入库，请给 DOI 再加"
        items={of((i) => i.reason === "lookup-candidates")}
        side={(item) =>
          item.candidates.length ? candidatesText(item.candidates) : ""
        }
      />
      <ReportPart
        id="lookup-report-unrecognized"
        title="没认出 · 没有入库"
        items={of((i) => i.reason === "lookup-unrecognized")}
        side={() => lookupReason("lookup-unrecognized")}
      />
      <ReportPart
        id="lookup-report-refused"
        title="没有导入的内容"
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
