import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  canonicalJsonBytes,
  materialLevelMeets,
  type ProcessorObject,
} from "@sciretriever/contracts";
import { createProcessorRegistry } from "../../analysis/processor-registry.js";
import type { EstimateBasis } from "../../analysis/usage-estimate.js";
import type { UnfinishedWork } from "../../storage/sqlite/capture-queries.js";
import { blank, ReadProblem, takeArguments } from "../agent-arguments.js";
import {
  clip,
  inWords,
  lines,
  type AgentHost,
  type AgentWork,
} from "../agent-tool.js";
import { tierNote, type HeldKey } from "../key-tier.js";
import { idOf } from "../papers.js";
import { args, named, type Answer } from "../read/voice.js";
import {
  ADVISES,
  begin,
  begunWith,
  CONFIRM,
  costScope,
  FOLDER,
  PAPERS,
  STARTS_JOB,
  estimate,
  inWork,
  leftOut,
  modelProblems,
  modelsFor,
  papersOf,
  sameAs,
  unfinished,
  NOT_BEGUN,
  usage,
} from "./begin.js";

const OPERATORS = createProcessorRegistry();
const operatorOf = (id: string) =>
  OPERATORS.get(id, OPERATORS.list().find((p) => p.id === id)!.version);
export const PROCESS_TOOL: Tool = {
  name: "process",
  description:
    "Work through papers with an operator: summarize each, answer one question for each, extract records by fields you name, or synthesize several. Without operator lists them and their inputs. Papers need full text (get). Costs money: the first call only says how much and gives a code; ask the person, then repeat with it, never split calls to avoid that. For one or two papers just read them.",
  inputSchema: {
    type: "object",
    properties: {
      operator: { type: "string", enum: OPERATORS.list().map(({ id }) => id) },
      papers: PAPERS,
      folder: FOLDER,
      inputs: {
        type: "object",
        description: "As the list says for this operator.",
      },
      confirm: CONFIRM,
    },
    additionalProperties: false,
  },
  annotations: STARTS_JOB,
};

interface Input {
  readonly how: string;
  readonly optional?: boolean;
  /** Nothing when it is right; else what exactly is not. */
  readonly wrong: (value: unknown) => string | undefined | false;
}
/** Operators count bytes, a person counts characters. */
const tooLong = (value: string, most = 4096) =>
  Buffer.byteLength(value) > most &&
  `太长，最多 ${Math.floor(most / 3)} 个汉字，或 ${most} 个英文字母`;
const words = (how: string, optional = false): Input => ({
  how,
  optional,
  wrong: (value) =>
    typeof value !== "string" ? "要写成一段文字" : tooLong(value),
});
const oneOf = (choices: readonly string[], how: string, optional = false) => ({
  ...{ how, optional },
  wrong: (value: unknown) =>
    !choices.includes(value as string) && `只能是 ${choices.join("、")} 之一`,
});
function wrongFields(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length > 64)
    return "要写成一个列表，最多 64 个字段";
  const seen = new Set<unknown>();
  for (const [i, field] of (value as Record<string, unknown>[]).entries()) {
    const at = `第 ${i + 1} 个字段`;
    if (!field || typeof field !== "object") return `${at}要写成一个对象`;
    const { name, description, type, unit, ...rest } = field,
      [extra] = Object.keys(rest);
    if (extra) return `${at}里没有 ${named(extra)} 这一项`;
    if (typeof name !== "string" || !/^[A-Za-z]\w{0,63}$/u.test(name))
      return `${at}的 name 要用英文字母开头，只含字母、数字和下划线`;
    if (seen.has(name)) return `${at}的 name 和前面的重了`;
    seen.add(name);
    if (typeof description !== "string" || !description.trim())
      return `${at}缺 description，用一句话说明填什么`;
    if (type && !["string", "number", "boolean"].includes(type as string))
      return `${at}的 type 只能是 string、number、boolean 之一`;
    if (unit && typeof unit !== "string") return `${at}的 unit 要写成文字`;
    const long = tooLong(description, 2048) || tooLong(String(unit ?? ""), 128);
    if (long) return `${at}的 description 或 unit ${long}`;
  }
  return undefined;
}

/** The operators in a person's words; what an operator takes is its own. */
const GUIDE: Readonly<
  Record<
    string,
    {
      readonly name: string;
      readonly does: string;
      readonly inputs: Readonly<Record<string, Input>>;
      readonly example: ProcessorObject;
      /** What goes without saying, from what was said. */
      readonly complete?: (given: ProcessorObject) => ProcessorObject;
    }
  >
> = {
  summary: {
    name: "全文总结",
    does: "给每篇写一份总结，每句话带出处",
    inputs: {
      purpose: oneOf(
        ["overview", "detailed", "question"],
        "overview（概要，不写时就是它）、detailed（详细）或 question（只围绕一个问题）",
        true,
      ),
      question: words("围绕的问题；写了就按问题总结，purpose 不起作用", true),
    },
    example: { purpose: "detailed" },
    complete: ({ question, purpose }) =>
      question
        ? { question, purpose: "question" }
        : { purpose: purpose ?? "overview" },
  },
  labels: {
    name: "问答标注",
    does: "对每篇回答同一个问题，得到可以筛选的答案",
    inputs: {
      question: words("要问每一篇的问题"),
      answer_type: oneOf(
        ["boolean", "string", "enum"],
        "boolean（是或否）、string（一句话）或 enum（从 choices 里选）",
      ),
      choices: {
        how: "answer_type 是 enum 时的选项，一个文字列表",
        optional: true,
        wrong: (value) =>
          (!Array.isArray(value) ||
            value.length > 64 ||
            value.some((v) => typeof v !== "string" || !v.trim()) ||
            new Set(value).size < value.length ||
            value.some((v) => tooLong(v as string, 256))) &&
          "要写成一个文字列表，最多 64 个，不能重复，每个最多 85 个汉字",
      },
    },
    example: { question: "是否做了 DFT 计算？", answer_type: "boolean" },
  },
  records: {
    name: "记录提取",
    does: "按列出的字段从每篇里整理数据，一篇可以有几条，像一张表，每格带出处",
    inputs: {
      record_meaning: words("一条记录代表什么"),
      fields: {
        how: "字段的列表，每个写 name（英文字母开头）、description，可以加 type（string、number、boolean）和 unit",
        wrong: wrongFields,
      },
      inclusion: words("哪些该收、哪些不收", true),
    },
    example: {
      record_meaning: "一次合成实验",
      fields: [
        {
          ...{ name: "temperature", description: "反应温度" },
          ...{ type: "number", unit: "K" },
        },
      ],
    },
  },
  "knowledge-synthesis": {
    name: "多篇综合",
    does: "几篇一起用：先各自总结，再综合回答一个问题，只出一份结果",
    inputs: {
      question: words("要综合回答的问题"),
      policy: oneOf(
        ["require-all", "allow-partial"],
        "allow-partial（个别文献没做成也照写，不写时就是它）或 require-all",
        true,
      ),
    },
    example: { question: "这些方法各适合什么情况？" },
    complete: ({ policy, ...given }) => ({
      ...given,
      policy: policy ?? "allow-partial",
    }),
  },
};
const inputLines = (id: string) =>
  Object.entries(GUIDE[id]!.inputs).map(
    ([name, { how, optional }]) =>
      `  ${name}${optional ? "（可以不写）" : ""}：${how}`,
  );
const LACKS = {
  text: '还没有全文，先用 get 的 what: "full_text"',
  proofread: '还没有校对过的全文，先用 get 的 what: "proofread"',
} as const;
const LEVELS = { text: "有全文就行", proofread: "要校对过的全文" } as const;

function listed(key: HeldKey): Answer {
  const next =
    '写上 operator、papers（或 folder）和 inputs 再调用，先得到估算，不会马上开始。没有全文的先用 get 的 what: "full_text"，要校对过的用 what: "proofread"。';
  return {
    head: lines([
      "现有的算子，都用模型、要花钱：",
      ...OPERATORS.list().flatMap(({ id, min_material_level: level }) => [
        `${id}（${GUIDE[id]!.name}）：${GUIDE[id]!.does}。${LEVELS[level]}。inputs：`,
        ...inputLines(id),
        `  例如 ${JSON.stringify(GUIDE[id]!.example)}`,
      ]),
    ]),
    next: lines([next, tierNote(key, true)]),
  };
}

/** An input without what was left empty in it. */
const written = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(written)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([, v]) => !blank(v))
            .map(([name, v]) => [name, written(v)]),
        )
      : value;
/** The inputs as the operator takes them, or which of them is wrong and how. */
function specOf(id: string, given: unknown): ProcessorObject {
  const { inputs, example, complete } = GUIDE[id]!,
    refuse = (why: string) =>
      new ReadProblem(
        lines([
          `inputs ${why}，什么都没有做。${id} 的 inputs：`,
          ...inputLines(id),
          `  例如 ${JSON.stringify(example)}`,
        ]),
      );
  let value = given;
  if (typeof given === "string" && given.trim())
    try {
      value = JSON.parse(given);
    } catch {
      throw refuse("要写成一个对象");
    }
  if (blank(value)) value = {};
  if (typeof value !== "object" || Array.isArray(value))
    throw refuse("要写成一个对象");
  const spec = written(value) as ProcessorObject;
  for (const [name, one] of Object.entries(spec)) {
    if (!Object.hasOwn(inputs, name))
      throw refuse(`里没有 ${named(name)} 这一项`);
    const wrong = inputs[name]!.wrong(one);
    if (wrong) throw refuse(`的 ${name} 写得不对：${wrong}`);
  }
  const missing = Object.keys(inputs).find(
    (name) => !inputs[name]!.optional && !Object.hasOwn(spec, name),
  );
  if (missing) throw refuse(`里缺 ${missing}`);
  if (spec.purpose === "question" && !spec.question)
    throw refuse("里缺 question：purpose 是 question 时要写");
  if (id === "labels" && (spec.answer_type === "enum") !== !!spec.choices)
    throw refuse(
      spec.choices
        ? "的 choices 只有 answer_type 是 enum 时用得上"
        : "里缺 choices：answer_type 是 enum 时要列出选项",
    );
  try {
    // As it is kept, so that one and the same is always written the same.
    return operatorOf(id).normalizeSpec(complete?.(spec) ?? spec);
  } catch {
    throw refuse("合起来不对");
  }
}

const sameSpec = (id: string, { reads, ...rest }: ProcessorObject) => {
  const processor = operatorOf(id);
  return canonicalJsonBytes({
    ...processor.normalizeSpec(rest),
    reads: reads ?? processor.reads ?? { parts: "main", roles: "all" },
  }).toString();
};
/** Papers this is being done for already, in jobs of their own or first for a synthesis. */
async function beingDone(
  host: AgentHost,
  id: string,
  spec: ProcessorObject,
  synthesis?: { readonly spec: ProcessorObject; readonly ids: string[] },
) {
  const papers = new Map<string, UnfinishedWork>(),
    wanted = sameSpec(id, spec);
  let twin: UnfinishedWork | undefined;
  for (const work of await unfinished(host, "run-processor")) {
    const its = JSON.parse(work.spec_json!) as ProcessorObject;
    if (work.processor === id && work.literature_id) {
      if (sameSpec(id, its) === wanted) papers.set(work.literature_id, work);
      continue;
    }
    const map = work.snapshot_id && operatorOf(work.processor!).map;
    if (!map || map.processor.id !== id || sameSpec(id, map.spec) !== wanted)
      continue;
    const { members } = await (
      await host.application()
    ).snapshots.all(work.snapshot_id!);
    for (const { literature_id } of members)
      if (!papers.has(literature_id)) papers.set(literature_id, work);
    if (
      synthesis &&
      sameSpec(work.processor!, its) ===
        sameSpec(work.processor!, synthesis.spec) &&
      members.length === synthesis.ids.length &&
      members.every((m) => synthesis.ids.includes(m.literature_id))
    )
      twin = work;
  }
  return { papers, twin };
}

/** The `process` tool: the operators, and running one over papers. */
export const processPapers: AgentWork = (q, input, signal, host) =>
  inWords(
    q,
    signal,
    async () => {
      const { inputs, ...rest } = input,
        { operator, papers, folder, confirm } = takeArguments(
          PROCESS_TOOL,
          rest,
        ) as {
          readonly operator?: string;
          readonly papers?: readonly string[];
          readonly folder?: string;
          readonly confirm?: string;
        };
      if (!operator) {
        if (papers || folder || confirm)
          throw new ReadProblem(
            `缺少 operator：写 ${Object.keys(GUIDE).join("、")} 之一，什么都没有做。都不写就列出它们和要写的 inputs。`,
          );
        return listed(host.key);
      }
      const begun = await begunWith(confirm, host);
      if (begun) return begun;
      const spec = specOf(operator, inputs),
        {
          id,
          version,
          scope,
          min_material_level: level,
          map,
        } = operatorOf(operator),
        { all, from } = await papersOf(q, papers, folder, signal),
        able = all.filter((p) => materialLevelMeets(p.material_level, level)),
        bare = all.filter((p) => p.material_level === "none"),
        raw = all.filter((p) => !able.includes(p) && !bare.includes(p)),
        together = scope === "collection",
        { papers: works, twin } = await beingDone(
          host,
          map?.processor.id ?? id,
          (map?.spec as ProcessorObject | undefined) ?? spec,
          together ? { spec, ids: able.map(idOf) } : undefined,
        ),
        busy = together ? [] : able.filter((p) => works.has(idOf(p))),
        doing = able.filter((p) => !busy.includes(p)),
        ids = doing.map(idOf),
        { name } = GUIDE[id]!,
        what = `用“${name}”处理 ${ids.length} 篇${together ? "，合成一份结果" : ""}`,
        selector = { kind: "literatures" as const, literature_ids: ids },
        left = leftOut([
          ...inWork(busy, works),
          ['做不了（没有 PDF，先用 get 的 what: "pdf"）', bare],
          [`做不了（${LACKS[level]}）`, raw],
        ]),
        batch = (idempotency_key: string, snapshot_id?: string) => ({
          ...{ schema_version: 1, idempotency_key, spec },
          name: clip(
            named(
              `${name}：${String(spec.question ?? spec.record_meaning ?? `${ids.length} 篇`)}`,
            ),
            200,
          ),
          processor: { id, version },
          inputs: snapshot_id
            ? [{ kind: "snapshot", snapshot_id }]
            : ids.map((literature_id) => ({
                kind: "literature",
                literature_id,
              })),
        }),
        found = `结果：一篇一篇看用 read 的 ${args({ part: "results" })}，在结果里找用 find 的 ${args({ look_in: "results" })}。`,
        counts = `${from}共 ${all.length} 篇：能做的 ${ids.length} 篇${busy.length ? `，已经在做、不重复开的 ${busy.length} 篇` : ""}${all.length > able.length ? `，做不了的 ${all.length - able.length} 篇` : ""}。`;
      if (twin) return sameAs(twin, host.key);
      const beyond = tierNote(host.key, ADVISES.test(left));
      if (!ids.length)
        return {
          head: `${counts}什么都没有开始。`,
          body: left,
          next: beyond || "",
        };
      const basis: EstimateBasis = { facts: [] },
        cost = together
          ? await estimate(q, "synthesis", { selector, spec }, signal, basis)
          : await estimate(q, "processor", batch("estimate"), signal, basis),
        reused = cost.reused_count ?? 0;
      if (!together && reused === ids.length)
        return {
          head: `${counts}这 ${reused} 篇都已经有同样的结果了，什么都没有开始，不用再花钱。`,
          body: left,
          next: lines([beyond, found]),
        };
      const app = host.maintenance ? await host.application() : null,
        models = modelsFor(app, { analysis: "加工" }),
        have = basis.facts as [literature_id: string, unknown, boolean][],
        soon = doing.filter(
          (p) =>
            works.has(idOf(p)) &&
            !have.some(([paper, , done]) => done && paper === idOf(p)),
        );
      return begin(
        {
          operation: "processor-submit",
          scope: [
            ...[id, JSON.stringify(spec), ...[...ids].sort()],
            ...costScope(basis, models.basis),
          ],
          papers: ids,
          what,
          head: lines([
            counts,
            reused > 0 &&
              `其中 ${reused} 篇已经有同样的${together ? "总结" : "结果"}，直接用，不再花钱。`,
            models.told,
            usage([cost]),
          ]),
          body: lines([
            left,
            leftOut([...inWork(soon, works), ["能做的", doing]]),
          ]),
          problems: soon.length
            ? [
                `有 ${soon.length} 篇的总结正在别的任务里做，等它做完再来，就直接用，不用再付一次。`,
              ]
            : app
              ? await modelProblems(
                  app,
                  app.agents.readiness("analysis"),
                  "analyze",
                  signal,
                )
              : [],
          submit: async (app, key) => {
            const { snapshot_id } = together
              ? await app.snapshots.create({
                  ...{ ...selector, name: null },
                  min_material_level: level,
                })
              : { snapshot_id: undefined };
            return (await app.processors!.submit(batch(key, snapshot_id)))
              .job_id;
          },
          after: found,
        },
        confirm,
        host,
        signal,
      );
    },
    NOT_BEGUN,
  );
