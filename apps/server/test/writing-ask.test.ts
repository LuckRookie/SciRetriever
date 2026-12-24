import { describe, expect, it } from "vitest";
import {
  answerWritingAsk,
  askingWriting,
  IpcWriting,
} from "../src/cli/writing-ask-ipc.js";
import type { AgentRequest } from "../src/workbench/writing-forward.js";

const HERE: AgentRequest = {
  agent: "Claude",
  method: "GET",
  path: "agent/here",
};
const never = new AbortController().signal;

/** The library's side, with what it sent. */
function library(timeoutMs?: number) {
  const sent: Record<string, unknown>[] = [];
  const writing = new IpcWriting((event) => sent.push({ ...event }), timeoutMs);
  return { sent, writing };
}

describe("a library process asks the portal about manuscripts", () => {
  it("gets each answer where it was asked, in whatever order they come", async () => {
    const { sent, writing } = library();
    const one = writing.ask(HERE, never),
      two = writing.ask({ ...HERE, path: "agent/manuscripts" }, never);
    expect(sent).toMatchObject([
      { event: "writing-ask", ...HERE },
      { event: "writing-ask", path: "agent/manuscripts" },
    ]);
    const answer = (n: number, body: unknown) =>
      writing.handleCommand({
        command: "writing-answer",
        request_id: sent[n]!.request_id,
        status: 200,
        body,
      });
    expect(answer(1, "two")).toBe(true);
    expect(answer(0, "one")).toBe(true);
    expect([await one, await two]).toEqual([
      { status: 200, body: "one" },
      { status: 200, body: "two" },
    ]);
    // A late one, and one that was never asked for, are dropped; others are not taken.
    expect(answer(0, "again")).toBe(true);
    expect(writing.handleCommand({ command: "writing-answer" })).toBe(true);
    expect(writing.handleCommand({ command: "stop" })).toBe(false);
  });

  it("ends every wait: too long, called off, or closing", async () => {
    const { sent, writing } = library(20);
    await expect(writing.ask(HERE, never)).rejects.toMatchObject({
      reason: "timeout",
    });
    const patient = library();
    const stop = new AbortController();
    const waiting = patient.writing.ask(HERE, stop.signal),
      other = patient.writing.ask(HERE, never);
    stop.abort();
    await expect(waiting).rejects.toMatchObject({ reason: "cancelled" });
    patient.writing.close();
    await expect(other).rejects.toMatchObject({ reason: "closed" });
    for (const [signal, reason] of [
      [never, "closed"],
      [stop.signal, "closed"],
    ] as const)
      await expect(patient.writing.ask(HERE, signal)).rejects.toMatchObject({
        reason,
      });
    await expect(writing.ask(HERE, stop.signal)).rejects.toMatchObject({
      reason: "cancelled",
    });
    expect([sent.length, patient.sent.length]).toEqual([1, 2]);
  });
});

describe("the portal answers", () => {
  it("for the account whose process it is, whatever the message says", async () => {
    const accounts: string[] = [];
    const ask = askingWriting(
      { socket: () => Promise.resolve("/nowhere/w.sock") },
      {
        findAccountById: (id: string) => {
          accounts.push(id);
          return null;
        },
      },
    );
    const forged = {
      event: "writing-ask",
      request_id: "r",
      ...HERE,
      accountId: "victim",
      account_id: "victim",
      accounts: null,
      writing: null,
    };
    const answer = await answerWritingAsk(forged, (request) => {
      expect(Object.keys(request).sort()).toEqual([
        "agent",
        "body",
        "method",
        "path",
      ]);
      return ask("own", { ...request, ...{ accountId: "victim" } });
    });
    expect(accounts).toEqual(["own"]);
    expect(answer).toEqual({
      command: "writing-answer",
      request_id: "r",
      status: 403,
      body: { code: "writing-forbidden" },
    });
  });

  it("also when it cannot, so that nobody waits for nothing", async () => {
    const lost = () => Promise.reject(new Error("synthetic loss"));
    const message = { event: "writing-ask", request_id: "r", ...HERE };
    expect(await answerWritingAsk(message, lost)).toMatchObject({
      status: 503,
      body: { code: "writing-unavailable" },
    });
    for (const wrong of [{ agent: 1 }, { path: null }, { method: "PUT" }])
      expect(
        await answerWritingAsk({ ...message, ...wrong }, lost),
      ).toMatchObject({ status: 400 });
    expect(
      await answerWritingAsk({ ...message, request_id: undefined }, lost),
    ).toBeNull();
  });
});
