import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Button,
  Definition,
  Definitions,
  ErrorNotice,
  NumberField,
  Select,
} from "../../components/index.js";
import type { LiteratureChoice } from "../../data/library.js";
import { useApi } from "../../data/query.js";
import {
  discoveryConfirm,
  discoverySources,
  runDiscovery,
  topicRunName,
} from "./discovery-run.js";
import { errorMessage } from "../../strings.js";
import { useShell } from "../../shell/context.js";
import { addSeeds, Seeds } from "./Seeds.js";
import { SubmitNote } from "./SubmitNote.js";
import {
  readSourceDirectory,
  sourceDirectoryKey,
} from "../sources/SourceDirectory.js";

/**
 * “6 篇种子 · 1 层 · 不限条数”; a filled limit is written instead of
 * “不限条数”. The seed count leads when it is given.
 */
export function citationScope(
  depth: number,
  resultLimit: number,
  scanLimit: number,
  seeds?: number,
): string {
  const limits = [
    Number.isFinite(scanLimit)
      ? `每个来源最多 ${scanLimit.toLocaleString()} 条`
      : null,
    Number.isFinite(resultLimit)
      ? `结果最多 ${resultLimit.toLocaleString()} 条`
      : null,
  ].filter(Boolean);
  return [
    ...(seeds === undefined ? [] : [`${seeds.toLocaleString()} 篇种子`]),
    `${depth} 层`,
    ...(limits.length ? limits : ["不限条数"]),
  ].join(" · ");
}

/** Where a search's papers go; said by the button, not asked about. */
const DESTINATION = "结果存入文献池，不进文献库，不获取 PDF";

/**
 * The foot of both forms: what will be asked and where the papers go, then
 * the button, which confirms its scope and services first. The service
 * answers with a task at once; it is followed in “进行中”, and its batch
 * stands in “以前的查找”.
 */
function SearchFoot({
  mode,
  scope,
  missing,
  unseeded = false,
  start,
}: {
  mode: "topic" | "cite";
  scope: string;
  /** Why it cannot start yet, when something is to be written first. */
  missing?: string | undefined;
  unseeded?: boolean;
  start: () => { name: string; request: Record<string, unknown> };
}) {
  const api = useApi(),
    queries = useQueryClient();
  const directory = useQuery({
    queryKey: sourceDirectoryKey,
    queryFn: ({ signal }) => readSourceDirectory(api, signal),
    enabled: api.kind === "workspace",
    retry: false,
  });
  const sources = directory.data
    ? discoverySources(directory.data, mode)
    : null;
  // No seeds, or no source in use, no run (page specs “添加文献”).
  const sourceless = sources?.length === 0;
  const run = useMutation({
    mutationFn: () => {
      const { name, request } = start();
      return runDiscovery(api, queries, name, request);
    },
    onSuccess: () => queries.invalidateQueries({ queryKey: ["library"] }),
  });
  const note: ReactNode =
    unseeded || sourceless ? (
      <SubmitNote unseeded={unseeded} sourceless={sourceless} />
    ) : run.isSuccess && !run.isPending ? (
      "已开始查找，关闭本页不影响查找"
    ) : (
      <span title={sources?.join("、")}>
        {sources ? `检索 ${sources.length} 个来源 · ` : ""}
        {DESTINATION}
      </span>
    );
  return (
    <>
      {run.isError ? (
        <div className="intake-card-notice">
          <ErrorNotice
            message={errorMessage(run.error)}
            retained="表单内容已保留；本次查找的结果尚未确认，请重试并核对。"
          />
        </div>
      ) : null}
      <footer>
        <p className="intake-card-note" role="status">
          {note}
        </p>
        <Button
          variant="primary"
          isDisabled={run.isPending || unseeded || sourceless}
          disabledReason={missing}
          confirm={discoveryConfirm(mode, scope, sources)}
          onPress={() => run.mutate()}
        >
          {run.isPending
            ? "正在提交…"
            : mode === "cite"
              ? "开始扩展"
              : "开始查找"}
        </Button>
      </footer>
    </>
  );
}

/** What the topic form holds; the page keeps it while the other is shown. */
export interface TopicDraft {
  readonly query: string;
  readonly from: number;
  readonly to: number;
  readonly limit: number;
}
export const EMPTY_TOPIC: TopicDraft = {
  query: "",
  from: Number.NaN,
  to: Number.NaN,
  limit: 200,
};
const orNull = (value: number) => (Number.isFinite(value) ? value : null);

/** “按主题查找” (page specs “添加文献”): a topic or a query, its years, its size. */
export function TopicSearch({
  draft,
  onDraft,
}: {
  draft: TopicDraft;
  onDraft: (draft: TopicDraft) => void;
}) {
  const { query, from, to, limit } = draft;
  const year = {
    minValue: 1,
    maxValue: 9999,
    placeholder: "不限",
    formatOptions: { useGrouping: false },
    stepper: false,
  };
  return (
    <div className="intake-card">
      <input
        className="intake-topic"
        aria-label="主题或检索式"
        placeholder="主题或检索式"
        maxLength={8192}
        value={query}
        onChange={(event) => onDraft({ ...draft, query: event.target.value })}
      />
      <Definitions>
        <Definition term="出版年份">
          <div className="intake-range">
            <NumberField
              label="年份起"
              value={from}
              onChange={(value) => onDraft({ ...draft, from: value })}
              {...year}
            />
            <span aria-hidden="true">–</span>
            <NumberField
              label="年份止"
              value={to}
              onChange={(value) => onDraft({ ...draft, to: value })}
              {...year}
            />
          </div>
        </Definition>
        <Definition term="每个来源最多">
          <NumberField
            label="每个来源最多"
            value={limit}
            onChange={(value) =>
              onDraft({ ...draft, limit: orNull(value) ?? EMPTY_TOPIC.limit })
            }
            minValue={1}
            stepper={false}
            suffix="条"
          />
        </Definition>
      </Definitions>
      <SearchFoot
        mode="topic"
        scope={`每个来源最多 ${limit} 条`}
        missing={query.trim() ? undefined : "请填写主题或检索式"}
        start={() => ({
          name: topicRunName(query),
          request: {
            query: query.trim(),
            scan_limit: limit,
            year_from: orNull(from),
            year_to: orNull(to),
          },
        })}
      />
    </div>
  );
}

/**
 * “从引用关系扩展” (page specs “添加文献”; ADR 0064): bounded by depth; its
 * count limits are optional and left out of the request when empty, meaning
 * no limit. Seeds handed from the library's “扩展引用…” are in it already.
 */
export function CitationExpansion() {
  const shell = useShell();
  const handed = shell.citationSeeds;
  const [seeds, setSeeds] = useState<LiteratureChoice[]>(() =>
      addSeeds([], handed ?? []),
    ),
    [direction, setDirection] = useState("references"),
    [depth, setDepth] = useState(1),
    [resultLimit, setResultLimit] = useState(Number.NaN),
    [scan, setScan] = useState(Number.NaN);
  useEffect(() => {
    if (!handed) return;
    // Taken once: coming back to this page later starts empty again.
    shell.takeCitationSeeds();
    setSeeds(addSeeds([], handed));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handed]);
  return (
    <div className="intake-card">
      <Definitions>
        <Definition
          term="种子文献"
          description="从文献库中选择，以所选文献为起点扩展。"
        >
          <Seeds seeds={seeds} onChange={setSeeds} />
        </Definition>
        <Definition term="方向">
          <Select
            label="方向"
            value={direction}
            onChange={setDirection}
            options={[
              { value: "references", label: "参考文献" },
              { value: "cited-by", label: "被引文献" },
              { value: "both", label: "参考文献与被引文献" },
            ]}
          />
        </Definition>
        <Definition term="层数" description="自种子向外扩展的引用层数。">
          <NumberField
            label="层数"
            value={depth}
            onChange={(value) => setDepth(orNull(value) ?? 1)}
            minValue={0}
            maxValue={32}
          />
        </Definition>
        <Definition term="结果上限" description="选填，留空则不限。">
          <NumberField
            label="结果上限"
            value={resultLimit}
            onChange={setResultLimit}
            minValue={1}
            stepper={false}
          />
        </Definition>
        <Definition
          term="扫描上限"
          description="每个来源最多扫描的原始条数。选填，留空则不限。"
        >
          <NumberField
            label="扫描上限"
            value={scan}
            onChange={setScan}
            minValue={1}
            stepper={false}
          />
        </Definition>
      </Definitions>
      <SearchFoot
        mode="cite"
        scope={citationScope(depth, resultLimit, scan, seeds.length)}
        unseeded={!seeds.length}
        start={() => ({
          name: `引用扩展 · ${seeds.length.toLocaleString()} 篇`,
          request: {
            kind: "citation",
            seed_literature_ids: seeds.map((seed) => seed.id),
            direction,
            max_depth: depth,
            ...(Number.isFinite(resultLimit)
              ? { result_limit: resultLimit }
              : {}),
            ...(Number.isFinite(scan) ? { scan_limit: scan } : {}),
          },
        })}
      />
    </div>
  );
}
