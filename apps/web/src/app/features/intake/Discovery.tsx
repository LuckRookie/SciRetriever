import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SourceDirectory } from "@sciretriever/contracts";
import {
  Button,
  Definition,
  Definitions,
  ErrorNotice,
  NumberField,
  SegmentedControl,
  Select,
  TextField,
} from "../../components/index.js";
import type { LiteratureChoice } from "../../data/library.js";
import { useApi } from "../../data/query.js";
import { isEnded, progress, useProgress } from "../../data/progress.js";
import { trackTask } from "../../data/progress-tasks.js";
import { navigate } from "../../data/url.js";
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

/**
 * The sources a discovery run will ask, by name (page specs “入库”): those in
 * use for topic search, or for citations. Without a bound runtime the saved,
 * ready selection is the best answer, as in the source directory.
 */
export function discoverySources(
  directory: SourceDirectory,
  mode: "topic" | "cite",
): string[] {
  const bound = directory.runtime !== null;
  return directory.rows
    .filter((row) => {
      const cell =
        mode === "cite" ? row.uses.reference_query : row.uses.topic_search;
      return (
        cell.state === "active" ||
        (!bound &&
          cell.state === "available" &&
          cell.pending_selected &&
          cell.ready)
      );
    })
    .map((row) => row.name);
}

/**
 * “检索” (page specs “入库”): topic discovery and citation expansion, the
 * same two forms as before. A run confirms its scope and services first;
 * the service answers with its task at once (`POST /api/discovery` →
 * `{job_id}`), followed in “进行中”, and its batch shows in the records below.
 */
export function Discovery({
  onRun,
}: {
  /** While a run is open, and the batch it made once it returns. */
  onRun: (running: boolean, batch: string | null) => void;
}) {
  const api = useApi(),
    queries = useQueryClient(),
    shell = useShell();
  // Seeds handed from the library open this form on 引用扩展 with them.
  const handed = shell.citationSeeds;
  const [mode, setMode] = useState(() => (handed ? "cite" : "topic")),
    [query, setQuery] = useState(""),
    [limit, setLimit] = useState(200),
    [from, setFrom] = useState(""),
    [to, setTo] = useState(""),
    [seeds, setSeeds] = useState<LiteratureChoice[]>(() =>
      addSeeds([], handed ?? []),
    ),
    [direction, setDirection] = useState("references"),
    // Citation expansion is bounded by depth; its count limits are optional
    // and left out of the request when empty, meaning no limit (ADR 0064).
    [depth, setDepth] = useState(1),
    [resultLimit, setResultLimit] = useState(Number.NaN),
    [citeScan, setCiteScan] = useState(Number.NaN),
    [task, setTask] = useState<string | null>(null);
  // The run's task in “进行中”: the button stays “正在发现…” until it ends.
  const { items } = useProgress();
  const followed = task
    ? items.find((item) => item.taskId === task)
    : undefined;
  const running = !!followed && !isEnded(followed);
  const directory = useQuery({
    queryKey: sourceDirectoryKey,
    queryFn: ({ signal }) => readSourceDirectory(api, signal),
    enabled: api.kind === "workspace",
    retry: false,
  });
  const sources = directory.data
    ? discoverySources(directory.data, mode === "cite" ? "cite" : "topic")
    : null;
  // Page specs “入库 · 检索”: no seeds, or no source in use, no run.
  const unseeded = mode === "cite" && !seeds.length;
  const sourceless = sources?.length === 0;
  const mutation = useMutation({
    mutationFn: async () => {
      if (mode === "topic" && !query.trim())
        throw new Error("请填写研究主题或检索式。");
      if (mode === "cite" && !seeds.length) throw new Error("请选择种子文献");
      onRun(true, null);
      const name =
        mode === "cite"
          ? `引用扩展 · ${seeds.length.toLocaleString()} 篇`
          : `主题发现 · “${query.trim()}”`;
      const request =
        mode === "cite"
          ? {
              kind: "citation",
              seed_literature_ids: seeds.map((seed) => seed.id),
              direction,
              max_depth: depth,
              ...(Number.isFinite(resultLimit)
                ? { result_limit: resultLimit }
                : {}),
              ...(Number.isFinite(citeScan) ? { scan_limit: citeScan } : {}),
            }
          : {
              query: query.trim(),
              scan_limit: limit,
              year_from: from ? Number(from) : null,
              year_to: to ? Number(to) : null,
            };
      return trackTask(
        { title: name, stage: "排队中", kind: "discovery" },
        async () => {
          const response = await api.request("/api/discovery", request);
          return typeof response.job_id === "string" ? response.job_id : null;
        },
        {
          ending: () => {
            void queries.invalidateQueries({ queryKey: ["library"] });
            return {
              result: "已完成，结果见批次记录",
              actions: [
                {
                  label: "查看",
                  run: () =>
                    navigate({ view: "disc", session: null, literature: null }),
                },
              ],
            };
          },
          store: progress,
        },
      );
    },
    onSuccess: (id) => {
      setTask(id);
      onRun(false, null);
      void queries.invalidateQueries({ queryKey: ["library"] });
    },
    onError: () => onRun(false, null),
  });
  const busy = mutation.isPending || running;
  useEffect(() => {
    if (!handed) return;
    // Taken once: coming back to this page later starts empty again.
    shell.takeCitationSeeds();
    if (busy) return;
    setMode("cite");
    setSeeds(addSeeds([], handed));
    mutation.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handed]);
  return (
    <div className="intake-discovery">
      <SegmentedControl
        label="检索方式"
        value={mode}
        onChange={(value) => {
          if (!busy) {
            setMode(value);
            mutation.reset();
          }
        }}
        items={[
          { id: "topic", label: "主题发现" },
          { id: "cite", label: "引用扩展" },
        ]}
      />
      <div className="intake-form">
        <Definitions>
          {mode === "topic" ? (
            <>
              <Definition
                term="主题或检索式"
                description="按已配置的文献来源查找，新找到的列为候选。"
              >
                <TextField
                  label="主题或检索式"
                  width="long"
                  value={query}
                  onChange={setQuery}
                  isRequired
                  maxLength={8192}
                />
              </Definition>
              <Definition
                term="逐来源扫描上限"
                description="每个来源最多扫描的原始条数，不少于 1。"
              >
                <NumberField
                  label="逐来源扫描上限"
                  value={limit}
                  onChange={setLimit}
                  minValue={1}
                  stepper={false}
                />
              </Definition>
              <Definition term="出版年份" description="可只填一端。">
                <div className="intake-range">
                  <NumberField
                    label="年份起"
                    value={from ? Number(from) : Number.NaN}
                    onChange={(value) =>
                      setFrom(Number.isFinite(value) ? String(value) : "")
                    }
                    minValue={1}
                    maxValue={9999}
                    placeholder="例如 2020"
                    formatOptions={{ useGrouping: false }}
                    stepper={false}
                  />
                  <span aria-hidden="true">–</span>
                  <NumberField
                    label="年份止"
                    value={to ? Number(to) : Number.NaN}
                    onChange={(value) =>
                      setTo(Number.isFinite(value) ? String(value) : "")
                    }
                    minValue={1}
                    maxValue={9999}
                    placeholder="例如 2026"
                    formatOptions={{ useGrouping: false }}
                    stepper={false}
                  />
                </div>
              </Definition>
            </>
          ) : (
            <>
              <Definition
                term="种子文献"
                description="从文献库中选择，以所选文献为起点扩展。"
              >
                <Seeds seeds={seeds} onChange={setSeeds} isDisabled={busy} />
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
                  onChange={(value) =>
                    setDepth(Number.isFinite(value) ? value : 1)
                  }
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
                  value={citeScan}
                  onChange={setCiteScan}
                  minValue={1}
                  stepper={false}
                />
              </Definition>
            </>
          )}
        </Definitions>
        <div className="intake-submit">
          <Button
            variant="primary"
            isDisabled={busy || unseeded || sourceless}
            confirm={{
              title: "确认发现文献",
              description: "新找到的文献先列为候选，不自动下载 PDF。",
              scope:
                mode === "cite"
                  ? citationScope(depth, resultLimit, citeScan, seeds.length)
                  : `每个来源最多 ${limit} 条`,
              // Page specs “入库”: the sources this run will ask, by name.
              service: sources?.length
                ? sources.join("、")
                : "已配置的文献来源",
              confirmLabel: mode === "cite" ? "开始扩展" : "开始发现",
            }}
            // Discovery can take minutes; the dialog closes at once, the
            // service answers with its task, followed in “进行中”.
            onPress={() => {
              mutation.mutate();
            }}
          >
            {busy ? "正在发现…" : mode === "cite" ? "开始扩展" : "开始发现"}
          </Button>
          {busy ? null : (
            <SubmitNote unseeded={unseeded} sourceless={sourceless} />
          )}
        </div>
        {busy ? (
          <p role="status">
            正在查找，进度见右下角“进行中”与下方批次记录；关闭本页不影响查找。
          </p>
        ) : null}
        {mutation.isError ? (
          <ErrorNotice
            message={errorMessage(mutation.error)}
            retained="表单内容已保留；本次发现的结果尚未确认，请重试并核对。"
          />
        ) : null}
        {mutation.isSuccess && !running ? (
          <p role="status">
            操作已结束，结果见下方批次记录；未自动启动 PDF 获取。
          </p>
        ) : null}
      </div>
    </div>
  );
}
