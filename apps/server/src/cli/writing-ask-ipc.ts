import { randomUUID } from "node:crypto";
import type { AgentWriting } from "../mcp/manuscript/desk.js";
import { WritingAskError } from "../mcp/manuscript/desk.js";
import {
  askWritingForAgent,
  type AgentAnswer,
  type AgentRequest,
  type PortalWriting,
} from "../workbench/writing-forward.js";

/**
 * A library process has its Agents' questions about manuscripts asked by the
 * portal (technical 11 §3.6). The message says no account: the portal knows
 * whose process it came from.
 */
type WritingAskEvent = AgentRequest & {
  readonly event: "writing-ask";
  readonly request_id: string;
};
interface WritingAnswerCommand extends AgentAnswer {
  readonly command: "writing-answer";
  readonly request_id: string;
}

/** A little longer than the portal waits for the writing process. */
const TIMEOUT_MS = 70_000;

/** The library process's side. */
export class IpcWriting implements AgentWriting {
  private readonly waiting = new Map<
    string,
    (outcome: AgentAnswer | WritingAskError) => void
  >();
  private closed = false;

  constructor(
    private readonly send: (event: WritingAskEvent) => void,
    private readonly timeoutMs = TIMEOUT_MS,
  ) {}

  ask(request: AgentRequest, signal: AbortSignal): Promise<AgentAnswer> {
    if (this.closed) return Promise.reject(new WritingAskError("closed"));
    if (signal.aborted) return Promise.reject(new WritingAskError("cancelled"));
    const request_id = randomUUID();
    return new Promise((done, fail) => {
      const end = (outcome: AgentAnswer | WritingAskError) => {
        this.waiting.delete(request_id);
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        if (outcome instanceof WritingAskError) fail(outcome);
        else done(outcome);
      };
      const cancel = () => end(new WritingAskError("cancelled"));
      const timer = setTimeout(
        () => end(new WritingAskError("timeout")),
        this.timeoutMs,
      );
      signal.addEventListener("abort", cancel, { once: true });
      this.waiting.set(request_id, end);
      this.send({ event: "writing-ask", request_id, ...request });
    });
  }

  /** True when the message was an answer; one that nobody waits for any more is dropped. */
  handleCommand(message: Record<string, unknown>): boolean {
    if (message.command !== "writing-answer") return false;
    this.waiting.get(String(message.request_id))?.({
      status: Number(message.status),
      body: message.body,
    });
    return true;
  }

  close(): void {
    this.closed = true;
    for (const end of [...this.waiting.values()])
      end(new WritingAskError("closed"));
  }
}

export type AskWriting = (
  accountId: string,
  request: AgentRequest,
) => Promise<AgentAnswer>;
export const askingWriting =
  (
    writing: PortalWriting,
    accounts: Parameters<typeof askWritingForAgent>[0]["accounts"],
  ): AskWriting =>
  (accountId, request) =>
    // The account last: whatever a message says of it does not count.
    askWritingForAgent({ ...request, writing, accounts, accountId });

/** The portal's side: `ask` asks for the account whose process sent the message. */
export async function answerWritingAsk(
  message: Record<string, unknown>,
  ask: (request: AgentRequest) => Promise<AgentAnswer>,
): Promise<WritingAnswerCommand | null> {
  const { request_id, agent, method, path, body } = message;
  if (typeof request_id !== "string" || !request_id) return null;
  const answer = (outcome: AgentAnswer): WritingAnswerCommand => ({
    command: "writing-answer",
    request_id,
    ...outcome,
  });
  if (
    typeof agent !== "string" ||
    typeof path !== "string" ||
    (method !== "GET" && method !== "POST" && method !== "DELETE")
  )
    return answer({ status: 400, body: { code: "writing-input-invalid" } });
  return answer(
    await ask({ agent, method, path, body }).catch(() => ({
      status: 503,
      body: { code: "writing-unavailable" },
    })),
  );
}
