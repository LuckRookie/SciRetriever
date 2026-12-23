import {
  parseModelReasoningLevels,
  type ModelReasoningLevel,
} from "@sciretriever/contracts";
import type { JsonRecord } from "../../data/wire.js";
import { field, text } from "./configuration.js";

/**
 * What the model page reads (page specs “设置 → 模型”; ADR 0082): each kind
 * of work and the model it uses now, the models one may choose from, and
 * the services one edits. The read gives the first two already resolved
 * (`assignments`, `available_models`); the page only words them.
 */
export type Work =
  | "default"
  | "analyze"
  | "proofread"
  | "tags"
  | "tag_consolidation"
  | "tag_backfill"
  | "browser";
export interface WorkSpec {
  work: Work;
  name: string;
  /** Where the choice is saved. */
  field: readonly [section: string, key: string];
  /** The work reads page images: a model without image input cannot do it. */
  image?: boolean;
  /** Only an administrator chooses it. */
  admin?: boolean;
}
export const WORKS: readonly WorkSpec[] = [
  { work: "default", name: "默认模型", field: ["defaults", "model"] },
  { work: "analyze", name: "摘要与分析", field: ["analyze", "model"] },
  {
    work: "proofread",
    name: "全文校订",
    field: ["proofread", "model"],
    image: true,
  },
  { work: "tags", name: "文献标注", field: ["tags", "model"] },
  {
    work: "tag_consolidation",
    name: "标签词表整理",
    field: ["tags", "consolidation_model"],
  },
  {
    work: "tag_backfill",
    name: "补标已有文献",
    field: ["tags", "backfill_model"],
  },
  {
    work: "browser",
    name: "浏览器获取 PDF",
    field: ["browser", "model"],
    image: true,
    admin: true,
  },
];

export type Via =
  | "own-work"
  | "own-default"
  | "admin-work"
  | "admin-default"
  | "none";
export interface Assignment {
  work: Work;
  /** The model the work uses now (“shared:p/m” for one the administrator provides). */
  model: string | null;
  via: Via;
  /** The saved choice could not be used, so the next step of the order was taken. */
  unavailable: boolean;
  /** The saved choice, even when it cannot be used now. */
  selected: string | null;
}
export interface ProbeRecord {
  outcome: string;
  tested_at: string;
}
export interface ModelEntry {
  reference: string;
  source: "shared" | "own";
  provider: string;
  model: string;
  image: boolean;
  stream: boolean;
  reasoning: string;
  /** The levels it declares; none means its protocol's defaults. */
  levels: readonly ModelReasoningLevel[] | undefined;
  /** Anthropic adaptive thinking. */
  adaptive: boolean;
  /** An administrator's model offered to members. */
  shared: boolean;
  lastTest: ProbeRecord | null;
  credential: boolean | null;
}
export interface ProviderEntry {
  name: string;
  api: string;
  url: string;
  models: ModelEntry[];
}
export interface ModelPage {
  member: boolean;
  assignments: ReadonlyMap<Work, Assignment>;
  /** Everything one may choose from. */
  choices: readonly ModelEntry[];
  /** The services one edits: the administrator's, or a member's own. */
  providers: readonly ProviderEntry[];
  /** A member's models from the administrator, read only. */
  offered: readonly ModelEntry[];
  /** The administrator's default, when it is offered to members. */
  adminDefault: string | null;
  /** The controlled browser is turned on, so it needs a model. */
  browserOn: boolean;
}

const object = (value: unknown): JsonRecord =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
const list = (value: unknown): JsonRecord[] =>
  Array.isArray(value) ? value.map(object) : [];
const probe = (value: unknown): ProbeRecord | null => {
  const item = object(value);
  return typeof item.outcome === "string" && typeof item.tested_at === "string"
    ? { outcome: item.outcome, tested_at: item.tested_at }
    : null;
};
const VIA: readonly Via[] = [
  "own-work",
  "own-default",
  "admin-work",
  "admin-default",
  "none",
];

/** The model page out of the saved configuration and the read beside it. */
export function modelPage(
  saved: JsonRecord,
  runtime: JsonRecord,
  member: boolean,
): ModelPage {
  const available = list(runtime.available_models).map(
    (item): ModelEntry => ({
      reference: text(item.reference),
      source: item.source === "shared" ? "shared" : "own",
      provider: text(item.provider),
      model: text(item.model),
      image: item.image === true,
      stream: item.stream === true,
      reasoning: text(item.reasoning) || "default",
      levels: undefined,
      adaptive: false,
      shared: item.shared === true,
      lastTest: probe(item.last_test),
      credential:
        typeof item.credential_present === "boolean"
          ? item.credential_present
          : null,
    }),
  );
  // The services one edits come from one's own configuration, so a model
  // saved a moment ago shows even before the read has it.
  const providers = Object.entries(object(saved.providers)).map(
    ([name, value]): ProviderEntry => {
      const provider = object(value);
      return {
        name,
        api: text(provider.api),
        url: text(provider.base_url),
        models: [],
      };
    },
  );
  for (const [reference, value] of Object.entries(object(saved.models))) {
    const slash = reference.indexOf("/"),
      provider = providers.find((p) => p.name === reference.slice(0, slash));
    if (slash <= 0 || !provider) continue;
    const config = object(value),
      read = available.find(
        (m) => m.source === "own" && m.reference === reference,
      );
    provider.models.push({
      reference,
      source: "own",
      provider: provider.name,
      model: reference.slice(slash + 1),
      image: config.image === true,
      stream: config.stream === true,
      reasoning: text(config.reasoning) || "default",
      levels: parseModelReasoningLevels(config.reasoning_levels) ?? undefined,
      adaptive: config.adaptive_thinking === true,
      shared: config.shared === true,
      lastTest: read?.lastTest ?? null,
      credential: read?.credential ?? null,
    });
  }
  const own = providers.flatMap((p) => p.models);
  const offered = member ? available.filter((m) => m.source === "shared") : [];
  const choices = [...offered, ...own];
  const assignments = new Map<Work, Assignment>();
  for (const item of list(runtime.assignments)) {
    const work = WORKS.find((w) => w.work === item.work)?.work;
    if (!work) continue;
    assignments.set(work, {
      work,
      model: typeof item.model === "string" ? item.model : null,
      via: VIA.find((v) => v === item.via) ?? "none",
      unavailable: item.problem === "selection-unavailable",
      selected: typeof item.selected === "string" ? item.selected : null,
    });
  }
  // A service that does not resolve the works itself (an older one): the
  // same order for the administrator's own configuration — the work's
  // choice, else the default, skipping a model that cannot do the work.
  if (!member && !Array.isArray(runtime.assignments)) {
    const usable = (reference: string | null, image = false) =>
      !!reference &&
      choices.some((m) => m.reference === reference && (!image || m.image));
    const chosenDefault = text(field(saved, "defaults", "model")) || null;
    const fallback =
      chosenDefault ?? (text(field(saved, "analyze", "model")) || null);
    for (const spec of WORKS) {
      if (spec.admin) continue;
      const chosen = text(field(saved, spec.field[0], spec.field[1])) || null;
      if (spec.work === "default") {
        assignments.set("default", {
          work: "default",
          model: usable(fallback) ? fallback : null,
          via: usable(fallback) ? "own-default" : "none",
          unavailable: false,
          selected: chosenDefault,
        });
        continue;
      }
      const own = usable(chosen, spec.image),
        inherit = usable(fallback, spec.image);
      assignments.set(spec.work, {
        work: spec.work,
        model: own ? chosen : inherit ? fallback : null,
        via: own ? "own-work" : inherit ? "own-default" : "none",
        unavailable: !!chosen && !own,
        selected: chosen,
      });
    }
  }
  // The browser's model is the administrator's alone and has no default.
  if (!member) {
    const chosen = text(field(saved, "browser", "model")) || null,
      usable = choices.find((m) => m.reference === chosen && m.image);
    assignments.set("browser", {
      work: "browser",
      model: usable ? chosen : null,
      via: usable ? "own-work" : "none",
      unavailable: !!chosen && !usable,
      selected: chosen,
    });
  }
  const adminDefault = text(object(runtime.admin_default).model) || null;
  return {
    member,
    assignments,
    choices,
    providers,
    offered,
    adminDefault,
    browserOn: field(saved, "browser", "enabled") === true,
  };
}

const REASONING: Readonly<Record<string, string>> = {
  none: "关闭",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "很高",
  max: "最高",
};
/** “推理强度 中”; nothing for a model left at its service's default. */
export const reasoningText = (value: string) =>
  REASONING[value] ? `推理强度 ${REASONING[value]}` : "";
/** A level in words: “中”; an unknown one as it is saved. */
export const reasoningLabel = (value: string) => REASONING[value] ?? value;
/**
 * The segments of 推理强度: the service's default, then the model's levels;
 * a saved value outside them stays as one more, to be chosen away from.
 */
export function reasoningChoices(
  current: string,
  levels: readonly ModelReasoningLevel[],
) {
  const items = [
    { id: "default", label: "默认" },
    ...levels.map((id) => ({ id, label: reasoningLabel(id) })),
  ];
  return items.some((item) => item.id === current)
    ? items
    : [...items, { id: current, label: reasoningLabel(current) }];
}

/** A model's last connection test in words, for its dot and its editor. */
export function testState(m: ModelEntry) {
  if (!m.lastTest) return { state: "untested", text: "未测试" } as const;
  return m.lastTest.outcome === "passed"
    ? ({ state: "passed", text: "测试通过" } as const)
    : ({ state: "failed", text: "测试未通过" } as const);
}

/** A model's name for people: “gpt-6-luna”, never its reference. */
export function modelName(page: ModelPage, reference: string | null) {
  if (!reference) return "";
  const known = page.choices.find((m) => m.reference === reference);
  if (known) return known.model;
  const bare = reference.replace(/^shared:/u, "");
  return bare.slice(bare.indexOf("/") + 1);
}
/** Where a chosen model comes from: a member's two sources, an administrator's service. */
export function originOf(page: ModelPage, reference: string | null) {
  if (!reference) return "";
  if (page.member)
    return reference.startsWith("shared:") ? "管理员提供" : "我的服务";
  return reference.slice(0, reference.indexOf("/"));
}

/** How a value on the right of a work's row reads. */
export type AssignmentValue =
  | { kind: "chosen"; model: string; origin: string }
  | { kind: "inherited" | "unset" | "fallback"; text: string };

/** What the work falls back to, in words: “默认（m）”, “管理员设定（m）”. */
function inherited(page: ModelPage, a: Assignment): string {
  const name = modelName(page, a.model);
  switch (a.via) {
    case "admin-work":
      return `管理员设定（${name}）`;
    case "admin-default":
      return a.work === "default" ? `管理员默认（${name}）` : `默认（${name}）`;
    default:
      return `默认（${name}）`;
  }
}
/** Why a saved choice is not used. */
function whyUnavailable(page: ModelPage, a: Assignment, spec: WorkSpec) {
  const chosen = page.choices.find((m) => m.reference === a.selected);
  if (!chosen)
    return page.member && a.selected?.startsWith("shared:")
      ? "管理员已停止提供"
      : "所选模型已删除";
  if (spec.image && !chosen.image) return "所选模型不支持图像输入";
  return "所选模型暂不可用";
}
export function assignmentValue(
  page: ModelPage,
  spec: WorkSpec,
): AssignmentValue {
  const a = page.assignments.get(spec.work);
  if (!a) return { kind: "unset", text: "未设置" };
  if (a.unavailable && a.selected)
    return {
      kind: "fallback",
      text: `${whyUnavailable(page, a, spec)}，${a.model ? `已改用${inherited(page, a)}` : "目前未设置"}`,
    };
  if (!a.model || a.via === "none") return { kind: "unset", text: "未设置" };
  if (a.via === "own-work" || (a.work === "default" && a.via === "own-default"))
    return {
      kind: "chosen",
      model: modelName(page, a.model),
      origin: originOf(page, a.model),
    };
  return { kind: "inherited", text: inherited(page, a) };
}

/**
 * Why a work needs no line of its own: it uses the default model, or it is
 * the browser's and the browser is off. Null for one that has a model of its
 * own, or whose model someone should look at.
 */
export function ordinary(
  page: ModelPage,
  spec: WorkSpec,
): "default" | "off" | null {
  const a = page.assignments.get(spec.work);
  if (a?.selected || a?.via === "own-work" || a?.via === "admin-work")
    return null;
  if (spec.work === "browser") return page.browserOn ? null : "off";
  // The default may be one this work cannot use; it then has another or none.
  const fallback = page.assignments.get("default")?.model ?? null;
  return (a?.model ?? null) === fallback ? "default" : null;
}

/** The works a model does now: “默认模型、摘要与分析”. */
export function usesOf(page: ModelPage, reference: string): string[] {
  return WORKS.filter(
    (spec) =>
      (!spec.admin || !page.member) &&
      page.assignments.get(spec.work)?.model === reference,
  ).map((spec) => spec.name);
}
/** The saved choices that name this model; it cannot go while they do. */
export function namedBy(saved: JsonRecord, reference: string): WorkSpec[] {
  return WORKS.filter(
    (spec) => field(saved, spec.field[0], spec.field[1]) === reference,
  );
}

/** “qiuzk.example/v1”: a service's address without its scheme. */
export function address(url: string) {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname.replace(/\/$/u, "")}`;
  } catch {
    return url;
  }
}
/** A member's own service is remote only (page specs “设置 → 模型”). */
export const REMOTE_ONLY = "只能使用 https 的远程服务";
export const remoteOnly = (url: string) =>
  url.trim() && !/^https:\/\//iu.test(url.trim()) ? REMOTE_ONLY : undefined;
