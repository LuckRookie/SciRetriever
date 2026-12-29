import type {
  SourceProblem,
  WorkbenchActionRecord,
  WorkbenchArticleSession,
} from "@sciretriever/contracts";
import { knownServiceMessage } from "../../strings.js";
import { problemText } from "../sources/problem.js";

/** Publisher titles may carry inline markup such as <sub>; show it as text. */
export const plain = (text: string) =>
  text.replace(/<\/?(?:sub|sup|i|b|em|strong|span)\b[^>]*>/giu, "");

/** A stop, a refusal or a failed file, by the code it was kept with. */
const REASONS: Readonly<Record<string, string>> = {
  user: "已由人工停止",
  cancelled: "已取消",
  "browser-flow-cancelled": "已取消",
  "access-unavailable": "页面要求登录或付费",
  "browser-agent-access-unavailable": "页面要求登录或付费",
  "no-viable-path": "网页上未找到可用的下载途径",
  "browser-agent-no-viable-path": "网页上未找到可用的下载途径",
  exhausted: "未获取 PDF",
  refused: "未获取 PDF",
  "browser-flow-stopped": "未获取 PDF",
  blocked: "网页阻止了访问",
  "browser-agent-stopped": "网页阻止了访问",
  "browser-rate-limited": "网站限制了访问频率",
  "browser-flow-budget-exhausted": "已达操作次数或时间上限",
  "browser-model-unavailable": "模型不可用",
  "browser-runtime-lost": "浏览器意外关闭",
  "browser-page-closed": "网页意外关闭",
  "browser-page-crashed": "网页意外关闭",
  "browser-candidate-timeout": "文件未及时下载完成",
  "browser-transfer-failed": "下载中断",
  "download-failed": "下载中断",
  "browser-candidate-rejected": "文件未采用",
  "browser-candidate-excluded": "文件不是本文献的 PDF",
  "candidate-misattributed": "文件不是本文献的 PDF",
  "browser-pdf-acceptance": "文件不是有效的 PDF",
  "non-pdf-file": "文件不是 PDF",
  "pdf-invalid": "文件不是有效的 PDF",
  "encrypted-pdf": "文件已加密",
  "network-failed": "网络连接失败",
};
/**
 * A code in words: only the problems a person can act on have a name of
 * their own, every other failure reads “错误”.
 */
function reasonText(code: string, problem?: SourceProblem): string {
  if (problem) return problemText(problem.display);
  return REASONS[code] ?? knownServiceMessage(code) ?? "错误";
}
export const stopProblem = (session: WorkbenchArticleSession) =>
  session.stop?.problem ?? session.outcome?.problem ?? null;

/** One line for what happened, and what more is known of it. */
interface ActionText {
  readonly text: string;
  readonly note?: string;
}
/** Titles of the pages that ask whether a person is there. */
const HUMAN_CHECK =
  /^(?:just a moment|attention required|verify (?:you are|that you)|are you a robot|security check|请稍候|人机验证)/iu;
const hostOf = (url: string | undefined) => {
  try {
    return url ? new URL(url).host.replace(/^www\./u, "") : null;
  } catch {
    return null;
  }
};
/** Written words of a person or the Agent, unlike a code. */
const isSentence = (text: string) =>
  /[\u3400-\u9fff]/u.test(text) || /\s/u.test(text);

function pageEntered(
  action: WorkbenchActionRecord,
  from: string | null,
): ActionText {
  const host = hostOf(action.url),
    title = plain(action.label ?? "").trim();
  const note = !title
    ? {}
    : HUMAN_CHECK.test(title)
      ? { note: "页面要求人机验证" }
      : { note: `页面显示“${title}”` };
  if (host && host !== from) return { text: `打开 ${host}`, ...note };
  return title
    ? { text: `进入“${title}”`, ...(note.note?.includes("验证") ? note : {}) }
    : { text: "进入新页面" };
}
function stopped(label: string, actor: WorkbenchActionRecord["actor"]) {
  if (label === "published") return { text: "PDF 已保存" };
  if (actor === "human") return { text: "已由人工停止" };
  return {
    text: "停止操作",
    ...(label ? { note: isSentence(label) ? label : reasonText(label) } : {}),
  };
}
const quoted = (label: string) => (label ? `“${label}”` : "");

/**
 * What an action did, never why: a click by what it was on, a page by its
 * site or its title. `from` is the site the page before it was on.
 */
export function actionWords(
  action: WorkbenchActionRecord,
  from: string | null = null,
): ActionText {
  const label = plain(action.label ?? "").trim();
  switch (action.kind) {
    case "click-element":
    case "click-point":
      return { text: `点击${quoted(label) || "页面"}` };
    case "scroll-surface":
      return { text: "滚动页面" };
    case "type-text":
      return { text: label ? `在${quoted(label)}中输入` : "输入文字" };
    case "press-key":
      return { text: `按 ${label || "键"}` };
    case "go-back":
      return { text: "返回上一页" };
    case "wait-for-change":
      return { text: "等待页面变化" };
    case "tab-switch":
      return { text: label ? `切换到${quoted(label)}` : "切换页签" };
    case "navigation":
      return pageEntered(action, from);
    case "navigation-failed":
      // The label repeats the platform code; the sentence is enough here.
      return { text: "网页未能打开", note: "Agent 重新查看页面" };
    case "download-started":
      return { text: "开始下载" };
    case "download-failed":
      return {
        text: "下载失败",
        ...(label ? { note: reasonText(label) } : {}),
      };
    case "validation-passed":
      return { text: "PDF 校验通过" };
    case "validation-failed":
      return {
        text: "PDF 校验未通过",
        ...(label ? { note: reasonText(label) } : {}),
      };
    case "flow-stopped":
      return stopped(label, action.actor);
    default:
      return { text: "其他操作" };
  }
}

export interface WordedAction<T> extends ActionText {
  readonly source: T;
  /** The page it happened on: named by the last page entered. */
  readonly address: string | null;
}
/** A run of actions in words, each on the page the one before it left. */
export function wordActions<T>(
  items: readonly T[],
  actionOf: (item: T) => WorkbenchActionRecord,
): WordedAction<T>[] {
  let address: string | null = null;
  return items.map((source) => {
    const action = actionOf(source);
    const words = actionWords(action, hostOf(address ?? undefined));
    address = action.url ?? address;
    return { source, ...words, address };
  });
}
/** “pubs.acs.org/doi/10.1021/ol801500x”, without what says nothing. */
export const shortAddress = (url: string): string => {
  try {
    const { host, pathname } = new URL(url);
    return `${host}${pathname === "/" ? "" : decodeURI(pathname)}`;
  } catch {
    return url;
  }
};
