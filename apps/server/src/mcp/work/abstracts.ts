import type { AbstractFillPlan, AbstractSource } from "@sciretriever/contracts";
import type {
  Application,
  QueryApplication,
} from "../../bootstrap/application.js";
import { ReadProblem } from "../agent-arguments.js";
import { lines, type AgentHost } from "../agent-tool.js";
import { idOf } from "../papers.js";
import { args, type Answer } from "../read/voice.js";
import { begin, papersOf, sameAs } from "./begin.js";

/** As the person knows them from the settings. */
export const SOURCE_NAMES: Readonly<Record<AbstractSource, string>> = {
  openalex: "OpenAlex",
  "semantic-scholar": "Semantic Scholar",
};
export const each = (n: number) => n.toLocaleString("en-US");

/** What it takes, from what was counted; how long, at the least. */
function takes({ requests }: AbstractFillPlan): string {
  const asked = Object.entries(requests) as [AbstractSource, number][],
    all = asked.reduce((sum, [, n]) => sum + n, 0),
    minutes = Math.ceil(all / 60);
  return `会联网，不用模型，不花钱。一次请求问很多篇：${asked
    .map(([source, n], at) =>
      at
        ? `没有的再问 ${SOURCE_NAMES[source]}，最多 ${each(n)} 次`
        : `先问 ${SOURCE_NAMES[source]}，约 ${each(n)} 次`,
    )
    .join(
      "；",
    )}。每个来源一秒最多问一次，至少要 ${minutes < 90 ? `${minutes} 分钟` : `${(minutes / 60).toFixed(1)} 小时`}。只补摘要，题目、作者等都不动。`;
}

/** `get` for abstracts: of named papers at once, of all candidates after asking. */
export async function getAbstracts(
  q: QueryApplication,
  given: {
    readonly papers?: readonly string[];
    readonly folder?: string;
    readonly candidates?: boolean;
    readonly limit?: number;
    readonly confirm?: string;
  },
  signal: AbortSignal,
  host: AgentHost,
  app: Application | null,
): Promise<Answer> {
  const { papers, folder, candidates, limit = null, confirm } = given;
  if (candidates && (papers || folder))
    throw new ReadProblem(
      "candidates 和 papers、folder 只能写一样，什么都没有做。",
    );
  if (limit && !candidates)
    throw new ReadProblem(
      "limit 只和 candidates: true 一起用，什么都没有做。去掉它。",
    );
  if (!app)
    throw new ReadProblem(
      "没有开始。这个 MCP 是以只读方式启动的。请使用者在启动命令里加上 --maintenance 再连接。",
    );
  const going = candidates && (await app.abstracts.going());
  if (going)
    return going.status === "failed"
      ? sameAs(going, host.key, "给全部候选补摘要已经有", {
          status: "没有做完就停了",
          next: `先看停下的原因，改好后接着做：再加 ${args({ do: "retry" })}。会联网，不花钱。`,
        })
      : sameAs(going, host.key, "给全部候选补摘要已经有");
  const named = candidates
      ? null
      : await papersOf(q, papers, folder, signal, "，或写 candidates: true"),
    literature_ids = named?.all.map(idOf) ?? [],
    scope = named
      ? ({ kind: "literatures", literature_ids } as const)
      : ({ kind: "candidates" } as const),
    { plan } = await app.abstracts
      .plan(scope, limit, signal)
      .catch((cause: unknown) => {
        if (
          (cause as { code?: string }).code !== "abstract-sources-unavailable"
        )
          throw cause;
        throw new ReadProblem(
          "没有开始。OpenAlex 和 Semantic Scholar 都没有启用。请使用者在网页“设置 → 文献来源与 PDF”里打开一个。",
        );
      }),
    { total, asked_before, without_identifier } = plan,
    left = literature_ids.length - total - asked_before - without_identifier,
    head = lines([
      `${named ? `${named.from}共 ${literature_ids.length} 篇` : limit ? `候选里只做前 ${each(limit)} 篇` : "全部候选里"}：${[
        `没有摘要、可以去问的 ${each(total)} 篇`,
        named && left > 0 && `已经有摘要的 ${left} 篇`,
        asked_before > 0 &&
          `以前问过、来源没有的 ${each(asked_before)} 篇，不再问`,
        without_identifier > 0 &&
          `没有 DOI 等标识、没法问的 ${each(without_identifier)} 篇`,
      ]
        .filter(Boolean)
        .join("，")}。`,
      total > 0 && takes(plan),
      total > 0 &&
        !named &&
        "OpenAlex 每天的免费额度约 10,000 次请求；没有在设置里填它的密钥时约 1,000 次，还和同一网络里的其他人共用。用完了任务会停下，写明什么时候可以接着做，要有人让它接着做。",
    ]);
  if (!total) return { head: lines(["没有开始，没有要补摘要的。", head]) };
  return begin(
    {
      // What was agreed to is so many papers; named ones are what they are.
      scope: named
        ? ["abstract", ...[...literature_ids].sort()]
        : ["abstract", scope.kind, String(limit), String(total)],
      operation: "abstract-fill",
      papers: literature_ids,
      what: `给 ${each(total)} 篇${named ? "" : "候选"}补摘要`,
      head,
      problems: [],
      unasked: !!named,
      submit: async (app, key) =>
        (await app.abstracts.submit({ scope, limit }, { key })).job_id!,
      after:
        "补上一批就能搜到一批，不用等全部做完。中途可以暂停，接着做时不会从头来。",
    },
    confirm,
    host,
    signal,
  );
}
