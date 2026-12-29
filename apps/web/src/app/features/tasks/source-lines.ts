import type {
  MetadataSourceSummary,
  PdfSourceSummary,
  SourceProblem,
} from "@sciretriever/contracts";
import { sourceName } from "../../data/acquisition-wording.js";
import { DISCOVERY_ENDS } from "../../data/process-text.js";
import type { TaskPageDetail } from "../../data/task-page.js";
import { stageHint, viaText } from "../../data/task-text.js";
import { problemText } from "../sources/problem.js";
import { namedProblems, percent } from "./source-ratio.js";

/**
 * “按来源” of a task (page specs “任务详情 · 按来源”): a line for each source,
 * from the same records as 来源统计. The numbers are the service's.
 */
interface SourceLine {
  readonly source: string;
  readonly name: string;
  /** The stage after the name, where the name does not say it. */
  readonly hint: string | null;
  /** What came from it: the bar, and the number after it; null: not kept. */
  readonly got: number | null;
  /** For how many it was asked; new among what it found, in a search. */
  readonly beside: number | null;
  readonly errors: number;
  /** Quiet, under the name. */
  readonly note: string;
  /** What a person can put right: in the colour of a failure. */
  readonly problem: string;
}
export interface SourceTable {
  /** The columns after the name: what came of it, and the number beside. */
  readonly columns: readonly [string, string];
  /** Of `got`. */
  readonly unit: string;
  /** What a full bar is. */
  readonly whole: number;
  readonly lines: readonly SourceLine[];
  /** Over the whole of the task. */
  readonly total: string;
}
const n = (value: number) => value.toLocaleString();
const joined = (parts: readonly string[]) => parts.filter(Boolean).join(" · ");
/** Only what a person can act on has a name; the rest is a count of errors. */
const named = (problems: readonly SourceProblem[]) =>
  joined(namedProblems(problems).map(({ display }) => problemText(display)));
const byGot = (a: SourceLine, b: SourceLine) =>
  (b.got ?? 0) - (a.got ?? 0) || (b.beside ?? 0) - (a.beside ?? 0);

function pdfTable(pdf: PdfSourceSummary): SourceTable {
  return {
    columns: ["获取", "尝试"],
    unit: "篇",
    whole: pdf.documents,
    lines: pdf.sources
      .filter(({ obtained, attempted }) => obtained > 0 || attempted > 0)
      .map(({ source, stage, obtained, attempted, errors, problems }) => ({
        source,
        name: viaText({ source, stage }),
        hint: stage === "browser" ? null : stageHint(source, stage),
        got: obtained,
        beside: attempted,
        errors,
        note: "",
        problem: named(problems),
      }))
      .sort(byGot),
    total: "",
  };
}

/** Where a search stopped short, and why where a person can do something. */
const REASONS: Readonly<Record<string, string>> = {
  "metadata-provider-authentication": "密钥被拒绝",
  "metadata-provider-credential-unavailable": "未配置密钥",
  "metadata-provider-not-configured": "未配置",
  "metadata-provider-rate-limited": "被限制访问频率",
};
/** A search or a citation expansion by what it found; a lookup by its hits. */
function metadataTable(
  metadata: MetadataSourceSummary | null,
  sources: TaskPageDetail["discovery_sources"],
): SourceTable {
  const counts = new Map(metadata?.sources.map((one) => [one.source, one]));
  const lookup =
    counts.size > 0 &&
    [...counts.values()].every(({ purpose }) => purpose === "lookup");
  const working = new Set(
    metadata?.records
      .filter(({ result }) => result === "running")
      .map(({ source }) => source),
  );
  const lines = sources.map(
    ({ source, found, new: fresh, incomplete }): SourceLine => {
      const one = counts.get(source),
        problem = named(one?.problems ?? []),
        failed = incomplete?.reason === "failed";
      const facts = lookup
        ? []
        : [
            one && one.returned !== found ? `返回 ${n(one.returned)} 条` : "",
            one && found > 0 ? `占全部结果的 ${percent(one.coverage)}` : "",
          ];
      return {
        source,
        name: sourceName(source),
        hint: null,
        // A task from before the records has no numbers, which is not none.
        got: lookup
          ? (one?.hit_units ?? 0)
          : metadata || found > 0
            ? found
            : null,
        beside: lookup
          ? (one?.attempted_units ?? 0)
          : metadata || found > 0
            ? fresh
            : null,
        errors: one?.errors ?? 0,
        note: joined([
          working.has(source) ? "进行中" : "",
          ...facts,
          incomplete && !failed ? DISCOVERY_ENDS[incomplete.reason] : "",
        ]),
        problem: failed
          ? joined([
              DISCOVERY_ENDS.failed,
              REASONS[incomplete.code ?? ""] ?? problem,
            ])
          : problem,
      };
    },
  );
  const most = lookup
    ? lines.map(({ beside }) => beside ?? 0)
    : lines.map(({ got }) => got ?? 0);
  return {
    columns: lookup ? ["查到", "尝试"] : ["找到", "其中新的"],
    unit: lookup ? "篇" : "条",
    whole: Math.max(1, ...most),
    lines: lines.sort(byGot),
    total:
      metadata && !lookup
        ? joined([
            `共返回 ${n(metadata.returned)} 条`,
            `新增 ${n(metadata.new_literatures)} 篇`,
            `合并到已有 ${n(metadata.matched_literatures)} 篇`,
            metadata.rejected ? `未采用 ${n(metadata.rejected)} 条` : "",
          ])
        : "",
  };
}

/** Null for a task that asked no source, or before the first one answered. */
export function sourceTable(
  task: Pick<TaskPageDetail, "source_results" | "discovery_sources">,
): SourceTable | null {
  const { source_results: results, discovery_sources: sources } = task;
  if (results?.pdf) return pdfTable(results.pdf);
  if (sources.length) return metadataTable(results?.metadata ?? null, sources);
  return null;
}
