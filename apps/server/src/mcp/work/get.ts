import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  TRANSLATION_DEFAULT_LANGUAGE,
  TRANSLATION_LANGUAGES,
  type LiteratureId,
  type TaskTranslation,
  type TranslationLanguage,
} from "@sciretriever/contracts";
import type { EstimateBasis } from "../../analysis/usage-estimate.js";
import { processingJobId } from "../../application/jobs/processing.js";
import type {
  Application,
  QueryApplication,
} from "../../bootstrap/application.js";
import {
  ReadProblem,
  takeArguments,
  textField as text,
} from "../agent-arguments.js";
import {
  inWords,
  lines,
  type AgentHost,
  type AgentWork,
} from "../agent-tool.js";
import type { UnfinishedWork } from "../../storage/sqlite/capture-queries.js";
import { tierNote } from "../key-tier.js";
import { idOf, type NamedPaper } from "../papers.js";
import type { Answer } from "../read/voice.js";
import { getAbstracts } from "./abstracts.js";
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
  NOT_BEGUN,
  papersOf,
  UNASKED,
  unfinished,
  usage,
  type Average,
  type Estimate,
  type Plan,
} from "./begin.js";

export const GET_TOOL: Tool = {
  name: "get",
  description: `Get what papers lack: abstract, pdf; at a cost full_text (parsed and translated), proofread (checked page by page), translation (another language). Never redoes what is there. Costly work, over ${UNASKED} PDFs or the whole pool's abstracts begin on a second call; the first tells the cost and gives a code: ask the person, never split calls to avoid it. Starts a job; see jobs. To just read a PDF use read.`,
  inputSchema: {
    type: "object",
    properties: {
      what: {
        type: "string",
        enum: ["abstract", "pdf", "full_text", "proofread", "translation"],
      },
      papers: PAPERS,
      folder: FOLDER,
      pool: {
        type: "boolean",
        description:
          "For abstract: the whole pool (see find), instead of papers or folder.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        description: "With pool: only so many, to try it.",
      },
      language: text(
        40,
        `For translation: ${TRANSLATION_LANGUAGES.map(({ code }) => code).join(", ")}; the library's own if left out.`,
      ),
      confirm: CONFIRM,
    },
    required: ["what"],
    additionalProperties: false,
  },
  annotations: STARTS_JOB,
};

const spoken = new Intl.DisplayNames(["zh"], { type: "language" });
/** A language by its code, or by its name in Chinese, English or itself. */
function languageOf(value: string): TranslationLanguage {
  const plain = (name: string) =>
      name.toLowerCase().replace(/(?<=.)[语語文]$/u, ""),
    wanted = plain(value),
    found = /^(?:zh|zh-cn|chinese|中|汉)$/u.test(wanted)
      ? "zh-Hans"
      : TRANSLATION_LANGUAGES.find(({ code, label, name }) =>
          [code, label, name, spoken.of(code)!].some(
            (n) => plain(n) === wanted,
          ),
        )?.code;
  if (found) return found;
  throw new ReadProblem(
    `没有“${value}”这种译文语言，什么都没有做。language 可以写 ${TRANSLATION_LANGUAGES.map(({ code }) => `${code}（${spoken.of(code)}）`).join("、")}。`,
  );
}

/** The one way a job for these PDFs is made. */
export async function submitPdfs(
  { jobService }: Application,
  literature_ids: readonly LiteratureId[],
  idempotency_key: string,
  job_id?: string,
) {
  return jobService!.create({
    ...(job_id ? { job_id } : {}),
    target_kind: "selector",
    selector: { kind: "literatures", literature_ids },
    goal: "pdf",
    policy_version: "mcp-pdf-v2",
    policy: { max_retries: 0 },
    idempotency_key,
  });
}

/** Parse, and translate each paper as soon as it can be read (spec 9.11). */
const submitParsing = async (
  { jobService }: Application,
  literature_ids: readonly LiteratureId[],
  idempotency_key: string,
  translate: TaskTranslation | undefined,
) =>
  (
    await jobService!.create({
      job_id: await processingJobId(idempotency_key),
      target_kind: "selector",
      selector: { kind: "literatures", literature_ids },
      goal: "parser",
      parse_only: true,
      translate,
      policy_version: "mcp-parse-v1",
      policy: { max_retries: 0 },
      idempotency_key,
    })
  ).job_id;

/** The one way of the "proofread" of the Web page, or just the translation. */
async function submitArchives(
  app: Application,
  literature_ids: readonly LiteratureId[],
  idempotency_key: string,
  translate_only?: TranslationLanguage,
): Promise<string> {
  const operations: unknown[] = [];
  for (const literature_id of literature_ids) {
    const request = { schema_version: 2, literature_id, from_step: null };
    operations.push({
      operation: "build-archive",
      request: translate_only
        ? {
            ...{ ...request, translate_only },
            mode: (await app.archive.status(literature_id)).mode,
          }
        : { ...request, mode: "full" },
    });
  }
  const { job_id } = await app.processingTasks!.submit({
    ...{ schema_version: 1, idempotency_key, operations },
  });
  return job_id;
}

type Groups = Record<"todo" | "have" | "busy", NamedPaper[]> & {
  /** Those it cannot be done for, by the reason. */
  readonly cannot: Record<string, NamedPaper[]>;
};
/** What differs between the three once the papers are sorted. */
type Rest = Omit<Plan, "scope" | "papers" | "head" | "body" | "what"> & {
  readonly note: string;
  /** What else is agreed to than the papers: all that their cost rests on. */
  readonly cost?: readonly string[];
};

class Getter {
  constructor(
    private readonly q: QueryApplication,
    private readonly signal: AbortSignal,
    private readonly host: AgentHost,
    private readonly app: Application | null,
  ) {}

  async work(
    given: Given & { readonly what: Exclude<Given["what"], "abstract"> },
  ): Promise<Answer> {
    const { what, papers, folder, confirm } = given,
      begun = await begunWith(confirm, this.host);
    if (begun) return begun;
    const { all, from } = await papersOf(this.q, papers, folder, this.signal),
      language =
        what === "translation"
          ? given.language
            ? languageOf(given.language)
            : (this.app?.configuration.translation.target_language ??
              TRANSLATION_DEFAULT_LANGUAGE)
          : null,
      name = {
        pdf: "取 PDF",
        full_text: "解析并翻译",
        proofread: "校对全文",
        translation: `翻译成${spoken.of(language ?? "en")}`,
      }[what],
      groups: Groups = { todo: [], have: [], busy: [], cannot: {} },
      rest = language
        ? await this.translation(all, groups, language)
        : what === "pdf"
          ? await this.pdf(all, groups)
          : what === "full_text"
            ? await this.fullText(all, groups)
            : await this.proofread(all, groups),
      { todo, have, busy, cannot } = groups,
      head = lines([
        `${from}共 ${all.length} 篇：${[
          `要做的 ${todo.length} 篇`,
          have.length && `已经有了、不用做的 ${have.length} 篇`,
          busy.length && `已经在做、不重复开的 ${busy.length} 篇`,
          ...Object.entries(cannot).map(
            ([why, papers]) => `做不了的 ${papers.length} 篇（${why}）`,
          ),
        ]
          .filter(Boolean)
          .join("，")}。`,
        todo.length > 0 && rest.note,
      ]),
      left = leftOut([
        ...inWork(busy, this.works),
        ...Object.entries(cannot).map(
          ([why, papers]) => [`做不了（${why}）`, papers] as const,
        ),
      ]);
    if (!todo.length)
      return {
        head: lines([`没有要${name}的，什么都没有开始。`, head]),
        body: left,
        next: tierNote(this.host.key, ADVISES.test(left)) || "",
      };
    return begin(
      {
        ...rest,
        scope: [
          ...[what, language ?? ""],
          ...todo.map(idOf).sort(),
          ...(rest.cost ?? []),
        ],
        papers: todo.map(idOf),
        what: `给 ${todo.length} 篇${name}`,
        head,
        body: lines([left, leftOut([["要做的", todo]])]),
      },
      confirm,
      this.host,
      this.signal,
    );
  }

  private async pdf(all: readonly NamedPaper[], groups: Groups): Promise<Rest> {
    await this.findWork(["acquire-pdf"]);
    for (const paper of all)
      if (paper.material_level !== "none") groups.have.push(paper);
      else if (paper.software)
        (groups.cannot["是软件，没有 PDF"] ??= []).push(paper);
      else groups[this.works.has(idOf(paper)) ? "busy" : "todo"].push(paper);
    const { todo } = groups,
      tried = todo.filter((paper) => paper.needs_manual_pdf).length;
    return {
      operation: "acquire-pdf",
      problems: [],
      unasked: todo.length <= UNASKED,
      note: `会联网，不用模型。${tried ? `其中 ${tried} 篇以前自动取过，没有取到，这次再试。` : ""}`,
      submit: async (app, key) =>
        (await submitPdfs(app, todo.map(idOf), key, await processingJobId(key)))
          .job_id,
      after:
        "要登录或过验证码时，使用者可以在网页的“任务”里点这个任务旁的“观看 Agent”接手；没有人接手也不会停下来等，记为没取到，他可以自己下载，再在那一篇上点“上传 PDF”。请告诉他，不要替他绕过去。取到以后用 read 就能读。",
    };
  }

  private async fullText(
    all: readonly NamedPaper[],
    groups: Groups,
  ): Promise<Rest> {
    const { app, q, signal } = this,
      own =
        app?.configuration.translation.target_language ??
        TRANSLATION_DEFAULT_LANGUAGE,
      translate =
        app && !app.translation.catalog().default_model
          ? undefined
          : { target_language: own },
      rest: NamedPaper[] = [];
    // Proofreading a paper parses and translates it too.
    await this.findWork(["parse-documents", "build-archive"]);
    for (const paper of all)
      if (paper.material_level === "none")
        (groups.cannot[NO_PDF] ??= []).push(paper);
      else if (this.works.has(idOf(paper))) groups.busy.push(paper);
      else rest.push(paper);
    const literatures = (papers: readonly NamedPaper[]) => ({
        kind: "literatures" as const,
        literature_ids: papers.map(idOf),
      }),
      wanted = new Set<string>(
        rest.length
          ? (
              await q.query!.parseSelection(literatures(rest), signal, {
                ...(translate ? { translate: own } : {}),
              })
            ).items.map((item) => item.literature_id)
          : [],
      );
    for (const paper of rest)
      groups[wanted.has(idOf(paper)) ? "todo" : "have"].push(paper);
    const { todo } = groups,
      ids = todo.map(idOf),
      basis: EstimateBasis = { facts: [] },
      request = {
        selector: literatures(todo),
        ...(translate ? { translate } : {}),
      },
      cost = ids.length
        ? [await estimate(q, "parse-documents", request, signal, basis)]
        : [],
      parsing = todo.some((paper) => paper.material_level === "original"),
      into = spoken.of(own)!;
    const costs = translate
      ? await this.costs(groups, "translation", parsing, basis, cost)
      : {
          note: "",
          problems: await modelProblems(
            app,
            { configured: true, missing: [] },
            undefined,
            signal,
            parsing,
          ),
        };
    return {
      ...costs,
      note: lines([
        translate
          ? `每篇解析完就能读，随后译成${into}。不校对；要逐页校对、整理书目和引用，另外用 what: "proofread"。`
          : "只解析，不翻译：还没有配置翻译用的模型。",
        costs.note,
      ]),
      operation: "parse-documents",
      submit: (app, key) => submitParsing(app, ids, key, translate),
      after: `不用等全部做完：解析完的篇目用 read 就能读${translate ? '，译文陆续出来，用 as: "translation" 读' : ""}。读到的是没有校对过的初稿，引用前核对 PDF。`,
    };
  }

  private async proofread(
    all: readonly NamedPaper[],
    groups: Groups,
  ): Promise<Rest> {
    let parsing = false;
    await this.findWork(["build-archive"]);
    for (const paper of all) {
      const level = paper.material_level;
      if (level === "none") (groups.cannot[NO_PDF] ??= []).push(paper);
      else if (level === "proofread") groups.have.push(paper);
      else {
        const { running, lane2_running, parts } = await this.q.archive!.status(
          idOf(paper),
          this.signal,
        );
        if (running || lane2_running || this.works.has(idOf(paper))) {
          groups.busy.push(paper);
          continue;
        }
        const main = parts.find(({ part }) => part === "main");
        parsing ||= !main?.raw_profiles.includes(this.q.archiveProfile!);
        groups.todo.push(paper);
      }
    }
    const literature_ids = groups.todo.map(idOf),
      request = { selector: { kind: "literatures", literature_ids } },
      basis: EstimateBasis = { facts: [] },
      cost = literature_ids.length
        ? [await estimate(this.q, "archive", request, this.signal, basis)]
        : [];
    return {
      ...(await this.costs(groups, "proofreading", parsing, basis, cost)),
      operation: "archive",
      submit: (app, key) => submitArchives(app, literature_ids, key),
      after: "做完以后用 read 读到的就是校对过的全文。",
    };
  }

  private async translation(
    all: readonly NamedPaper[],
    groups: Groups,
    target_language: TranslationLanguage,
  ): Promise<Rest> {
    const own = this.app?.configuration.translation.target_language,
      estimates: Estimate[] = [],
      basis: EstimateBasis = { facts: [] };
    // Making the full text and proofreading it also translate into the library's own language.
    await this.findWork(
      ["build-archive", "parse-documents"],
      ({ language }) => (language ?? own) === target_language,
    );
    for (const paper of all) {
      const literature_id = idOf(paper),
        working = this.works.has(literature_id),
        one =
          !working &&
          paper.material_level !== "none" &&
          (await estimate(
            this.q,
            "document-translate",
            { literature_id, target_language },
            this.signal,
            basis,
          ));
      if (working || (one && one.refusal === "archive-busy"))
        groups.busy.push(paper);
      else if (!one || one.refusal)
        (groups.cannot[
          paper.material_level === "none"
            ? NO_PDF
            : '还没有全文，先 what: "full_text"'
        ] ??= []).push(paper);
      else if (one.reused_count) groups.have.push(paper);
      else {
        groups.todo.push(paper);
        estimates.push(one);
      }
    }
    return {
      ...(await this.costs(groups, "translation", false, basis, estimates)),
      operation: "document-translate",
      submit: (app, key) =>
        submitArchives(app, groups.todo.map(idOf), key, target_language),
      after:
        '做完以后用 read 的 as: "translation" 读；那是机器译文，引用要用原文。',
    };
  }

  private works: ReadonlyMap<string, UnfinishedWork> = new Map();
  private async findWork(
    operations: readonly Parameters<typeof unfinished>[1][],
    same: (work: UnfinishedWork) => boolean = () => true,
  ) {
    this.works = new Map(
      (
        await Promise.all(
          operations.map((operation) => unfinished(this.host, operation)),
        )
      )
        .flat()
        .filter(same)
        .map((work) => [work.literature_id!, work]),
    );
  }

  /** What the models will use and take, and whether they can be used at all. */
  private async costs(
    { todo }: Groups,
    work: "proofreading" | "translation",
    parsing: boolean,
    basis: EstimateBasis,
    estimates: readonly Estimate[],
  ): Promise<Pick<Rest, "note" | "problems" | "cost">> {
    if (!todo.length) return { note: "", problems: [] };
    const { app, signal } = this,
      translating = work === "translation",
      ready = !app
        ? null
        : translating
          ? {
              configured: !!app.translation.catalog().default_model,
              missing: [],
            }
          : app.agents.readiness(work),
      models = modelsFor(app, translating ? {} : MAKING, true);
    return {
      note: lines([
        !translating &&
          "会逐页解析、校对，再整理书目、引用和标签，写导读并译成库里设的语言。",
        models.told,
        usage(estimates, await this.average(translating)),
      ]),
      cost: costScope(basis, models.basis),
      problems: ready
        ? await modelProblems(
            app,
            ready,
            translating ? undefined : "proofread",
            signal,
            parsing,
          )
        : [],
    };
  }
  /** What a paper took before, long or short, all its steps together. */
  private async average(translating: boolean): Promise<Average | undefined> {
    const { steps, parsing } = (await this.q.archive!.query(
        { operation: "stats", request: {} },
        this.signal,
      )) as Record<
        "steps" | "parsing",
        readonly (Partial<Average> & {
          readonly step?: string;
          readonly executions: number;
        })[]
      >,
      counted = translating
        ? steps.filter(({ step }) => /^(?:translate|align)/u.test(step!))
        : steps.some(({ step }) => step === "proofread")
          ? [...steps, ...parsing]
          : [],
      each = (key: keyof Average) =>
        Math.round(
          counted.reduce((n, s) => n + (s[key] ?? 0) / s.executions, 0),
        );
    return counted.length
      ? {
          elapsed_ms: each("elapsed_ms"),
          input_tokens: each("input_tokens"),
          output_tokens: each("output_tokens"),
        }
      : undefined;
  }
}
/** What the models of a full text do, translating it aside. */
const MAKING = {
  proofreading: "校对",
  analysis: "整理",
  tagging: "标签",
  "tag-consolidation": "整理标签",
};
const NO_PDF = '没有 PDF，先 what: "pdf"';

interface Given {
  readonly what: "abstract" | "pdf" | "full_text" | "proofread" | "translation";
  readonly papers?: readonly string[];
  readonly folder?: string;
  readonly pool?: boolean;
  readonly limit?: number;
  readonly language?: string;
  readonly confirm?: string;
}
/** The `get` tool: PDFs, full texts and translations papers lack. */
export const getMaterial: AgentWork = (q, input, signal, host) =>
  inWords(
    q,
    signal,
    async () => {
      const given = takeArguments(GET_TOOL, input) as unknown as Given;
      if (!given.what)
        throw new ReadProblem(
          "缺少 what：写 abstract、pdf、full_text、proofread 或 translation。什么都没有做。",
        );
      if (given.language && given.what !== "translation")
        throw new ReadProblem(
          `language 只有 what: "translation" 用得上，什么都没有做。去掉它，或改 what。`,
        );
      const app = host.maintenance ? await host.application() : null;
      if (given.what === "abstract")
        return (
          (await begunWith(given.confirm, host)) ??
          getAbstracts(q, given, signal, host, app)
        );
      if (given.pool || given.limit)
        throw new ReadProblem(
          'pool 和 limit 只有 what: "abstract" 用得上，什么都没有做。写 papers 或 folder。',
        );
      return new Getter(q, signal, host, app).work({
        ...given,
        what: given.what,
      });
    },
    NOT_BEGUN,
  );
