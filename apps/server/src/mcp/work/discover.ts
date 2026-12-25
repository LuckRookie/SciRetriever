import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Application } from "../../bootstrap/application.js";
import { submitMetadataTask } from "../../entry/metadata-task.js";
import { LITERATURE_PROVIDERS } from "../../providers/registry.js";
import {
  listField,
  ReadProblem,
  takeArguments,
  textField as text,
} from "../agent-arguments.js";
import { inWords, lines, type AgentWork } from "../agent-tool.js";
import {
  citationDiscoveryInput,
  DEFAULT_CITATION_RESULT_LIMIT as USUAL,
  topicDiscoveryInput,
} from "../discovery-args.js";
import { YEARS, yearsOf } from "../find/arguments.js";
import { idOf } from "../papers.js";
import { args, named, type Answer } from "../read/voice.js";
import {
  begin,
  begunWith,
  CONFIRM,
  STARTS_JOB,
  leftOut,
  listPapers,
  MOST,
  papersOf,
  UNASKED,
  NOT_BEGUN,
} from "./begin.js";

/** A search that is over by then is answered with what it found. */
const WAIT_MS = 6_000;
export const DISCOVER_TOOL: Tool = {
  name: "discover",
  description: `Search sources outside, for papers on a topic, or citing or cited by known ones. Only after find has looked in the library and in the pool (which). Finds go into the pool, not the library; keep the good ones with organize. Uses the network, no model. Starts a job. Over limit ${USUAL} or ${UNASKED} from_papers the first call only gives a code: ask the person, then repeat with it.`,
  inputSchema: {
    type: "object",
    properties: {
      topic: text(
        500,
        "A few words, mostly English; or give from_papers instead.",
      ),
      years: {
        ...YEARS,
        description: "For topic: first and last; null: open.",
      },
      from_papers: listField(
        MOST,
        300,
        "Ids or DOIs of papers in the library or the pool.",
      ),
      direction: {
        type: "string",
        enum: ["cited_by", "references", "both"],
        default: "both",
        description: "cited_by: papers that cite them.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 2_000,
        default: USUAL,
        description: "For topic, from each source; else in all.",
      },
      confirm: CONFIRM,
    },
    additionalProperties: false,
  },
  annotations: STARTS_JOB,
};

const sourceName = (source: string) =>
  LITERATURE_PROVIDERS[source]?.displayName ?? named(source);
const WHY: Readonly<Record<string, string>> = {
  "not-configured": "没有配置",
  "credential-invalid": "密钥无效",
  "no-fulltext-permission": "没有权限",
};
const SETTINGS = "请使用者在网页“设置 → 文献来源与 PDF”的来源里";

/** What a job that is over by now has found, and which sources failed. */
async function outcome(
  app: Application,
  job: string,
  signal: AbortSignal,
): Promise<string | null> {
  for (const end = Date.now() + WAIT_MS; Date.now() < end; ) {
    if (signal.aborted) return null;
    const found = await app.jobs!.getJob(job);
    if (found?.status === "completed" || found?.status === "failed") {
      const { metadata } = (await app.processingTasks!.read(job))
        .source_results;
      if (!metadata) return "已经做完了，没有留下来源的记录。";
      const { new_literatures, matched_literatures, sources } = metadata,
        bad = sources.filter((s) => s.errors || s.problems.length);
      return lines([
        bad.length === sources.length &&
        !new_literatures &&
        !matched_literatures
          ? "没有查成：来源都没有给出结果，不等于外面没有这样的文献。"
          : `已经找完：新进文献池 ${new_literatures} 篇，文献库和文献池里本来就有 ${matched_literatures} 篇。`,
        `各来源给出：${sources.map((s) => `${sourceName(s.source)} ${s.returned} 条`).join("，") || "没有"}。`,
        bad.length > 0 &&
          `没有查成或没有查全的来源：${bad.map((s) => `${sourceName(s.source)}（${WHY[s.problems[0]?.display ?? ""] ?? "对方出错或连不上"}）`).join("、")}。`,
      ]);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}

/** The `discover` tool: papers from outside, into the pool. */
export const discoverPapers: AgentWork = (q, input, signal, host) =>
  inWords(
    q,
    signal,
    async (): Promise<Answer> => {
      const {
        topic,
        years,
        from_papers,
        direction = "both",
        limit = USUAL,
        confirm,
      } = takeArguments(DISCOVER_TOOL, input) as {
        readonly topic?: string;
        readonly years?: readonly string[];
        readonly from_papers?: readonly string[];
        readonly direction?: "cited_by" | "references" | "both";
        readonly limit?: number;
        readonly confirm?: string;
      };
      if (!topic === !from_papers)
        throw new ReadProblem(
          `topic（按主题）和 from_papers（按引用关系）写一个，${topic ? "不能都写" : "现在都没有写"}。什么都没有做。`,
        );
      if (topic ? direction !== "both" : years)
        throw new ReadProblem(
          `${topic ? "direction 只和 from_papers 一起用，按主题找没有方向" : "years 只和 topic 一起用，按引用关系找不能限年份"}。什么都没有做，去掉它再写。`,
        );
      const begun = await begunWith(confirm, host);
      if (begun) return begun;
      const app = host.maintenance ? await host.application() : null,
        seeds = topic
          ? []
          : (await papersOf(q, from_papers, undefined, signal)).all,
        unnamed = seeds.filter(
          (p) => !p.literature.metadata.identifiers.length,
        ),
        [year_from, year_to] = years ? yearsOf(years) : [null, null],
        sources = app
          ? app.metadata[topic ? "topic_selection" : "reference_selection"]
          : [],
        idle = sources.filter(
          (source) =>
            app!.metadata.statuses.find((s) => s.provider_name === source)
              ?.ready === false,
        ),
        way = {
          cited_by: "引用了它们的",
          references: "它们引用的",
          both: "引用了它们的和它们引用的",
        }[direction],
        ids = seeds.map(idOf);
      let job = "";
      const answer = await begin(
        {
          operation: "discover",
          scope: [
            ...(topic
              ? [topic, String(year_from), String(year_to)]
              : [direction, ...[...ids].sort()]),
            String(limit),
          ],
          papers: ids,
          what: topic
            ? `到外面找“${named(topic)}”的文献${years ? `，${year_from ?? "不限"}–${year_to ?? "不限"} 年` : ""}`
            : `从 ${ids.length} 篇出发，找${way}文献`,
          head: lines([
            `会联网，不用模型。最多${topic ? `从每个来源取 ${limit} 条，去重以后会少一些` : `共取 ${limit} 篇`}。`,
            sources.length > 0 &&
              `用的来源：${sources.map(sourceName).join("、")}。`,
            idle.length > 0 &&
              `其中 ${idle.map(sourceName).join("、")}现在用不了，多半是缺密钥；要用，${SETTINGS}补上。`,
            unnamed.length > 0 &&
              `有 ${unnamed.length} 篇没有 DOI 之类的编号，来源多半查不到它们。`,
          ]),
          body: lines([
            leftOut([["没有编号", unnamed]]),
            ids.length > UNASKED && listPapers(seeds),
          ]),
          problems:
            app && sources.length === idle.length
              ? [
                  `能${topic ? "按主题查" : "查引用关系"}的来源一个都用不了。${SETTINGS}打开或补上密钥。`,
                ]
              : [],
          unasked: limit <= USUAL && ids.length <= UNASKED,
          submit: async (app, idempotencyKey) =>
            (job = (
              await submitMetadataTask(
                app,
                topic
                  ? topicDiscoveryInput({
                      ...{ query: topic, year_from, year_to },
                      scan_limit: limit,
                    })
                  : citationDiscoveryInput({
                      ...{ seed_literature_ids: ids, max_depth: 1 },
                      direction: direction.replace("_", "-"),
                      result_limit: limit,
                    }),
                { idempotencyKey },
              )
            ).job_id),
          after: `新找到的在文献池里，不在文献库里。看有哪些：find 的 ${args({ which: "pool", sort: "added" })}；要加入文献库：organize 的 papers 写 id，${args({ status: "keep" })}，加哪些先问使用者。`,
        },
        confirm,
        host,
        signal,
      );
      const found = job && app ? await outcome(app, job, signal) : null;
      return found ? { ...answer, head: lines([answer.head, found]) } : answer;
    },
    NOT_BEGUN,
  );
