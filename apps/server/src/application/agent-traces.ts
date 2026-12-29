import { CONVERSATION_EVENTS } from "@sciretriever/contracts";
import { conversationRecord } from "./conversation-record.js";
import { createLogger } from "../logging/index.js";
import type {
  AgentTraceInfo,
  AgentTraceRecorder,
  AgentTraceSink,
} from "../agents/trace.js";
import type { BrowserStepStore } from "./browser-steps.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";

/** Bounded diagnostics: exclude images, credentials, headers and hidden reasoning. */
export function traceSummary(value: unknown) {
  let nodes = 0,
    truncated = false;
  const redact = (text: string) =>
    text
      .replace(
        /(?:srd1_|srp1_)[A-Za-z0-9_-]{43}|sr-connect1:[^\s"<>]+/gu,
        "[redacted]",
      )
      .replace(
        /(?:Bearer\s+\S+|(?:password|secret|api[_-]?key|(?:access[_-]?)?token|cookie|authorization)["']?\s*[:=]\s*[^\s,;}]+)/giu,
        "[redacted]",
      )
      .replace(/https?:\/\/[^\s"<>]+/gu, (raw) => {
        try {
          const url = new URL(raw);
          return `${url.origin}${url.pathname}`;
        } catch {
          return "[url]";
        }
      });
  const visit = (value: unknown, depth: number): unknown => {
    if (++nodes > 800 || depth > 8) {
      truncated = true;
      return "[truncated]";
    }
    if (value instanceof Uint8Array || value instanceof ArrayBuffer)
      return "[image omitted]";
    if (typeof value === "string") {
      if (/^data:.*;base64,/iu.test(value)) return "[image omitted]";
      if (value.length > 4000) truncated = true;
      return redact(value.slice(0, 4000));
    }
    if (
      value === null ||
      typeof value === "number" ||
      typeof value === "boolean"
    )
      return value;
    if (Array.isArray(value)) {
      if (value.length > 64) truncated = true;
      return value.slice(0, 64).map((item) => visit(item, depth + 1));
    }
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        if (
          /(?:password|secret|credential|cookie|authorization|api[_-]?key|token|^auth$|headers|data|image_bytes|reasoning_content|chain_of_thought)/iu.test(
            key,
          ) &&
          ![
            "metadata",
            "input_tokens",
            "output_tokens",
            "cached_input_tokens",
            "cache_write_tokens",
          ].includes(key)
        ) {
          out[key] = "[omitted]";
          continue;
        }
        if (
          key === "text" &&
          typeof item === "string" &&
          /^[{[]/u.test(item.trim())
        ) {
          try {
            out[key] = visit(JSON.parse(item), depth + 1);
            continue;
          } catch {
            /* Plain text remains bounded below. */
          }
        }
        out[key] = visit(item, depth + 1);
        if (nodes > 800) break;
      }
      return out;
    }
    return null;
  };
  let summary = visit(value, 0);
  if (Buffer.byteLength(JSON.stringify(summary)) > 16384) {
    truncated = true;
    summary = { preview: JSON.stringify(summary).slice(0, 3000) };
  }
  return { summary, truncated };
}
export interface AgentTraceFinishedUsage {
  readonly role: string;
  readonly provider: string;
  readonly model: string;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly job_id: string | null;
  readonly literature_id: string | null;
  readonly step: string | null;
}

export class AgentTraceService implements AgentTraceRecorder {
  private timer: ReturnType<typeof setInterval> | undefined;
  private closing = false;
  private cleaning: Promise<unknown> | undefined;
  constructor(
    private readonly database: SqliteWorker,
    private readonly onSessionFinished?: (
      usage: AgentTraceFinishedUsage,
    ) => void,
    /** Goes with the sessions: cleaned after them, settled before the end. */
    private readonly browserSteps?: BrowserStepStore,
  ) {}
  async initialize() {
    await this.cleanup();
    this.timer = setInterval(
      () => {
        if (!this.cleaning)
          this.cleaning = this.cleanup().finally(() => {
            this.cleaning = undefined;
          });
        void this.cleaning?.catch(() => {
          createLogger("agent-traces").warn("trace_cleanup_failed", {
            code: "trace-cleanup-failed",
          });
        });
      },
      60 * 60 * 1000,
    );
    this.timer.unref();
  }
  async cleanup(now = new Date()) {
    const before = new Date(
      now.getTime() - 7 * 24 * 60 * 60 * 1000,
    ).toISOString();
    await this.database.review("session-cleanup", { before });
    await this.browserSteps?.clean(before);
  }
  async close() {
    this.closing = true;
    if (this.timer) clearInterval(this.timer);
    await this.cleaning;
    await this.browserSteps?.close();
  }
  async start(info: AgentTraceInfo): Promise<AgentTraceSink> {
    if (this.closing) throw new Error("agent-trace-closed");
    await this.database.review("session-start", {
      ...info,
      started_at: new Date().toISOString(),
    });
    let pending = Promise.resolve(),
      ended = false,
      calls = 0,
      input = 0,
      output = 0,
      cachedInput = 0,
      cacheWrite = 0,
      hasCachedInput = false,
      hasCacheWrite = false;
    const cacheFields = () => ({
      ...(hasCachedInput ? { cached_input_tokens: cachedInput } : {}),
      ...(hasCacheWrite ? { cache_write_tokens: cacheWrite } : {}),
    });
    const write = (
      action: "session-event" | "session-finish",
      value: unknown,
    ) => {
      pending = pending.then(async () => {
        await this.database.review(action, value);
      });
      // Observe early rejection; flush/finish still propagates the original failure.
      void pending.catch(() => undefined);
    };
    return {
      event: (kind, value) => {
        if (!ended)
          write("session-event", {
            session_id: info.session_id,
            kind,
            ...(CONVERSATION_EVENTS.includes(
              kind as (typeof CONVERSATION_EVENTS)[number],
            )
              ? conversationRecord(value)
              : traceSummary(value)),
            created_at: new Date().toISOString(),
          });
      },
      usage: (c, i, o, details) => {
        calls += c;
        input += i;
        output += o;
        if (details?.cached_input_tokens !== undefined) {
          cachedInput += details.cached_input_tokens;
          hasCachedInput = true;
        }
        if (details?.cache_write_tokens !== undefined) {
          cacheWrite += details.cache_write_tokens;
          hasCacheWrite = true;
        }
        if (!ended)
          write("session-event", {
            session_id: info.session_id,
            kind: "usage",
            summary: {
              calls,
              input_tokens: input,
              output_tokens: output,
              ...cacheFields(),
            },
            truncated: false,
            created_at: new Date().toISOString(),
          });
      },
      flush: () => pending,
      finish: async (status) => {
        let shouldReport = false;
        if (!ended) {
          ended = true;
          shouldReport = true;
          write("session-finish", {
            session_id: info.session_id,
            status,
            calls,
            input_tokens: input,
            output_tokens: output,
            ...cacheFields(),
            finished_at: new Date().toISOString(),
          });
        }
        await pending;
        if (shouldReport && (input > 0 || output > 0)) {
          this.onSessionFinished?.({
            role: info.role,
            provider: info.provider,
            model: info.model,
            input_tokens: input,
            output_tokens: output,
            job_id: info.context.job_id ?? null,
            literature_id: info.context.literature_id ?? null,
            step: info.context.operation ?? info.role,
          });
        }
      },
    };
  }
}
