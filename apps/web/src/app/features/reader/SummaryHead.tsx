import type { LiteratureSearchItem } from "@sciretriever/contracts";
import type { WebProcessorResult } from "../../data/processor-results.js";
import { shortTime } from "../../strings.js";
import { levelWords, paperSource, runningJournal } from "./ReaderPageHeader.js";
import { summaryAngle } from "./result-rows.js";

/**
 * What the summary's running head says it is (reading-experience 1.2):
 * “机器总结 · 概览 · 依据已校对的全文 · 12月10日”. The level is the paper's
 * text while the summary is current; a stale one rests on an earlier text,
 * whose level is not stored, so only “全文” is written. The time is when the
 * summary was written, the text it read being the one of that moment.
 */
function summaryHeadText(
  saved: WebProcessorResult | null | undefined,
  paper: LiteratureSearchItem,
  now: Date = new Date(),
): string {
  if (!saved) return "机器总结";
  const angle = summaryAngle(saved.result.invocation.spec),
    level =
      saved.freshness.state === "stale" || !paper.text_level
        ? null
        : paper.text_level === "draft"
          ? "draft"
          : paper.long_document
            ? "long"
            : "proofread";
  const basis = level ? `依据${levelWords[level]}的全文` : "依据全文";
  return ["机器总结", angle, basis, shortTime(saved.result.created_at, now)]
    .filter(Boolean)
    .join(" · ");
}

/**
 * The summary sheet's running head, written as the full text's: the paper's
 * source at the left, what this sheet is at the right, and after it the one
 * action, generating, as a text button. A paper in 最近删除 (page specs
 * “删除的文献”) is not generated: the button is left out.
 */
export function SummaryHead({
  paper,
  saved,
  busy,
  run,
}: {
  paper: LiteratureSearchItem;
  /** The saved summary; null when there is none yet. */
  saved: WebProcessorResult | null | undefined;
  busy: boolean;
  run: () => Promise<void>;
}) {
  const journal = runningJournal(paper),
    left = journal ?? paperSource(paper);
  return (
    <header className="reader-page-header reader-summary-head">
      <span
        className="reader-page-header-source"
        title={left}
        data-journal={journal ? true : undefined}
      >
        {left}
      </span>
      <span className="reader-page-header-view">
        <span>{summaryHeadText(saved, paper)}</span>
        {paper.deleted_at ? null : (
          <button
            type="button"
            className="reader-page-header-action"
            disabled={busy}
            onClick={() => void run()}
          >
            {busy ? "正在提交…" : saved ? "重新生成" : "生成总结"}
          </button>
        )}
      </span>
    </header>
  );
}
