import { createHash } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { LiteratureSearchItem } from "@sciretriever/contracts";
import type {
  Application,
  QueryApplication,
} from "../bootstrap/application.js";
import { createLogger } from "../logging/index.js";
import { plainText } from "../retrieval/readable-text.js";
import { catalogCorruption } from "../storage/sqlite/errors.js";
import { ReadProblem } from "./agent-arguments.js";
import type { HeldKey } from "./key-tier.js";
import type { AgentWriting } from "./manuscript/desk.js";
import type { SharedViewService } from "../workbench/shared-view.js";
import { named, NOTICE, quoted, said, type Answer } from "./read/voice.js";

/** What only some tools need of the server they are called on. */
export interface AgentHost {
  /** Whether anything may be written. */
  readonly maintenance?: boolean;
  /** The Application is that of the running service. */
  readonly sharedApplications?: boolean;
  readonly application: () => Promise<Application>;
  /** How long `add` stands and waits; tests give less. */
  readonly patience?: number;
  /** The key of this very call, which may be too little for what it leads to. */
  readonly key: HeldKey;
  /** The open Web pages; none over stdio. */
  readonly sharedView?: SharedViewService;
  /** The way to the person's manuscripts; none over stdio or in a single library. */
  readonly writing?: AgentWriting;
}
export type AgentWork = (
  q: QueryApplication,
  args: Record<string, unknown>,
  signal: AbortSignal,
  host: AgentHost,
) => Promise<CallToolResult>;

const logger = createLogger("mcp-agent-tool");
/** The answer in words, and in words as well when it could not be given. */
export async function inWords(
  q: QueryApplication,
  signal: AbortSignal,
  work: () => Promise<Answer>,
  failed = "服务器出错，没有查成。原样再试一次；还不行就告诉使用者。",
  notice = NOTICE,
): Promise<CallToolResult> {
  const say = (text: string, isError = false): CallToolResult => ({
    ...(isError ? { isError } : {}),
    content: [{ type: "text", text }],
  });
  try {
    if (q.readiness.status !== "ready" || !q.query)
      throw new ReadProblem(
        "文献库还没有建好或打不开，现在什么都查不了。请使用者在网页或服务器上检查。",
      );
    const { head, body, next } = await work();
    return say(
      [
        said(head),
        ...(body ? [said(notice), body] : []),
        ...(next ? [said(next)] : []),
      ].join("\n"),
    );
  } catch (error) {
    // The server reports a damaged catalog with its own maintenance advice.
    const cause = (error instanceof ReadProblem && error.cause) || error;
    if (catalogCorruption(cause)) throw cause;
    let text = failed,
      list = "";
    if (error instanceof ReadProblem) ({ message: text, list = "" } = error);
    else if (signal.aborted) text = "这次查找被取消了。";
    if (!(cause instanceof ReadProblem) && !signal.aborted)
      logger.warn("agent tool failed", {
        code: cause instanceof Error ? cause.message.slice(0, 120) : "unknown",
      });
    return say(
      [said(quoted(text)), ...(list ? [said(notice), list] : [])].join("\n"),
      true,
    );
  }
}
/** What there is to say, one line each. */
export const lines = (all: readonly (string | false | null | undefined)[]) =>
  all.filter(Boolean).join("\n");

/** Stands for just this and no more: what a person agreed to, or read half of. */
export const codeOf = (scope: readonly string[]) =>
  createHash("sha256").update(scope.join("\n")).digest("hex").slice(0, 8);

/** A stretch of `text` of at most `bytes`, cut between words, with `at` in it. */
export function clip(text: string, bytes: number, at = 0): string {
  if (Buffer.byteLength(text) <= bytes) return text;
  const gap = (from: number) => {
    const next = text.indexOf(" ", from);
    return next < 0 || next - from > 20 ? from : next + 1;
  };
  let from = at > 60 ? Math.min(at, gap(at - 60)) : 0;
  if (/[\uDC00-\uDFFF]/u.test(text.charAt(from))) from--;
  let end = from,
    size = 0;
  for (const c of text.slice(from)) {
    size += Buffer.byteLength(c);
    if (size > bytes) break;
    end += c.length;
  }
  const space = text.lastIndexOf(" ", end);
  if (end < text.length && space > at && end - space < 20) end = space;
  return `${from ? "…" : ""}${text.slice(from, end).trim()}${end < text.length ? "…" : ""}`;
}

/** A paper as it names itself: the title; up to three authors, journal, year. */
export function paperLines({
  literature: { metadata: m },
}: Pick<LiteratureSearchItem, "literature">): string {
  const names = m.authors.slice(0, 3).map((a) => a.display_name);
  return lines([
    clip(named(plainText(m.title ?? "").text) || "（没有标题）", 200),
    [
      clip(named(names.join(", ")), 90) + (m.authors.length > 3 ? " 等" : ""),
      clip(named(m.venue ?? ""), 60),
      m.publication_year,
    ]
      .filter(Boolean)
      .join(" · "),
  ]);
}
