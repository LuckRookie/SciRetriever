import { expect, it, vi } from "vitest";
import type { McpHttpOptions } from "../src/mcp/http.js";
import { mcpHttpFixture } from "./mcp-http-fixture.js";
import { WORKBENCH_TEST_PASSWORD } from "./workbench-auth-fixture.js";

type Fixture = Awaited<ReturnType<typeof mcpHttpFixture>>;
const NO_FOLDERS = { items: [] } as never;
const headers = (session?: string, actor?: string) => ({
  Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  ...(session ? { "Mcp-Session-Id": session } : {}),
  ...(actor ? { "X-Actor": actor } : {}),
});
/** Opens a session with the key of `actor`; the id, or the refusal. */
async function opened(f: Fixture, actor?: string) {
  const response = await fetch(f.http.origin + "/mcp", {
    method: "POST",
    headers: headers(undefined, actor),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      },
    }),
  });
  const id = response.headers.get("mcp-session-id");
  return { response, id: id! };
}
async function session(f: Fixture, actor?: string) {
  const { response, id } = await opened(f, actor);
  expect(response.status).toBe(200);
  return id;
}
/** Uses each session once; which of them are still there. */
const alive = async (f: Fixture, ids: readonly string[]) => {
  const there: boolean[] = [];
  for (const id of ids) {
    const body = { jsonrpc: "2.0", id: 2, method: "ping" };
    const { status } = await f.rpc(WORKBENCH_TEST_PASSWORD, body, id);
    expect([200, 404]).toContain(status);
    there.push(status === 200);
  }
  return there;
};
/** The stream many clients keep open and never close. */
async function stream(f: Fixture, id: string) {
  const response = await fetch(f.http.origin + "/mcp", {
    headers: headers(id),
  });
  expect(response.status).toBe(200);
  return response.body!.getReader();
}

it("opens a session when full by closing the one unused longest", async () => {
  let now = Date.now();
  const f = await mcpHttpFixture({
    now: () => (now += 10),
    limits: { sessions: 3 },
  });
  try {
    const first = await session(f),
      second = await session(f),
      third = await session(f);
    // Used again, the first is no longer the one unused longest.
    expect(await alive(f, [first])).toEqual([true]);
    const fourth = await session(f);
    expect(await alive(f, [first, second, third, fourth])).toEqual([
      true,
      false,
      true,
      true,
    ]);
  } finally {
    await f.close();
  }
}, 30000);

it("does not keep a session for its open stream, but closes those without one first", async () => {
  let now = Date.now();
  const f = await mcpHttpFixture({
    now: () => (now += 10),
    limits: { sessions: 2 },
  });
  try {
    const streaming = await session(f),
      reader = await stream(f, streaming),
      plain = await session(f);
    const third = await session(f);
    expect(await alive(f, [streaming, plain])).toEqual([true, false]);
    const thirdReader = await stream(f, third);
    const fourth = await session(f);
    expect(await alive(f, [third, fourth])).toEqual([false, true]);
    // Its client hears at once that the stream is over.
    await expect(thirdReader.read()).rejects.toThrow();
    await reader.cancel();
  } finally {
    await f.close();
  }
}, 30000);

it("takes the place of the key that holds the most sessions", async () => {
  let now = Date.now();
  const f = await mcpHttpFixture({
    now: () => (now += 10),
    limits: { sessions: 4 },
  });
  const quiet = "account:a/agent:quiet",
    busy = "account:a/agent:busy";
  try {
    const kept = await session(f, quiet);
    const many = [];
    for (let i = 0; i < 6; i++) many.push(await session(f, busy));
    // However many the busy one opens, the quiet one stays, though unused longest.
    expect(await alive(f, [kept, ...many])).toEqual([
      true,
      ...[false, false, false],
      ...[true, true, true],
    ]);
    // With as many as each other, whoever asks for one more gives one up.
    const another = await session(f, quiet);
    const third = await session(f, quiet);
    expect(await alive(f, [another, third])).toEqual([true, true]);
    expect(await alive(f, [kept])).toEqual([false]);
  } finally {
    await f.close();
  }
}, 30000);

/** A server whose folders are not read until they are told to be. */
async function busyFixture(options?: McpHttpOptions) {
  const f = await mcpHttpFixture(options);
  const calls: { signal: AbortSignal; finish: (value: never) => void }[] = [];
  vi.spyOn(f.query.folders!, "query").mockImplementation(
    (_request, signal) =>
      new Promise<never>((resolve, reject) => {
        calls.push({ signal: signal!, finish: resolve });
        signal!.addEventListener("abort", () => reject(signal!.reason));
      }),
  );
  const own = await session(f);
  const start = async (
    kind: "read" | "write",
    id: string = kind,
    within = own,
  ) => {
    const controller = new AbortController();
    const before = calls.length;
    const answer = fetch(f.http.origin + "/mcp", {
      method: "POST",
      signal: controller.signal,
      headers: headers(within),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name: "folders",
          arguments:
            kind === "read" ? {} : { do: "create", name: `Folder ${id}` },
        },
      }),
    }).then(
      (response) => response.text(),
      () => null,
    );
    await vi.waitFor(() => expect(calls.length).toBe(before + 1));
    return { ...calls[before]!, answer, leave: () => controller.abort() };
  };
  return { ...f, session: own, start };
}

it("never closes a session at work, not even when the client of its write has gone, and refuses when all are", async () => {
  const f = await busyFixture({ limits: { sessions: 2 } });
  try {
    const write = await f.start("write");
    write.leave();
    await write.answer;
    const other = await session(f);
    const search = await f.start("read", "read", other);
    const { response } = await opened(f);
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    const refusal = (await response.json()) as {
      error: { message: string; data: Record<string, unknown> };
    };
    expect(refusal.error.data).toMatchObject({
      code: "mcp-session-limit",
      open_sessions: 2,
      limit: 2,
      scope: "library",
    });
    expect(write.signal.aborted).toBe(false);
    expect(search.signal.aborted).toBe(false);
    write.finish(NO_FOLDERS);
    // Its work done, the one without a client makes room.
    const third = await vi.waitFor(() => session(f));
    expect(await alive(f, [f.session, third])).toEqual([false, true]);
    search.finish(NO_FOLDERS);
    expect(await search.answer).toContain("文件夹");
    expect(await alive(f, [other])).toEqual([true]);
  } finally {
    await f.close();
  }
}, 30000);

it("bounds request bytes, expires idle sessions, and closes active SSE when the service stops", async () => {
  let now = Date.now();
  const f = await mcpHttpFixture({
    now: () => now,
    limits: { sessions: 1, idle_ms: 1000 },
  });
  try {
    const remote = await session(f);
    now += 2000;
    expect(await alive(f, [remote])).toEqual([false]);
    const replacement = await f.connect();
    const huge = await fetch(f.http.origin + "/mcp", {
      method: "POST",
      headers: headers(),
      body: " ".repeat(10 * 1024 * 1024 + 1),
    });
    expect(huge.status).toBe(413);
    await f.http.close();
    await expect(replacement.client.listTools()).rejects.toThrow();
    expect(
      (
        await f.query.query!.search({
          query: {},
          limit: 1,
          cursor: null,
          sort: "intake-desc",
        })
      ).items,
    ).toEqual([]);
  } finally {
    await f.close();
  }
}, 30000);

it("stops a search whose client is gone, and lets a write go on", async () => {
  const f = await busyFixture();
  try {
    const write = await f.start("write");
    write.leave();
    await write.answer;
    const search = await f.start("read");
    search.leave();
    await vi.waitFor(() => expect(search.signal.aborted).toBe(true));
    expect(write.signal.aborted).toBe(false);
    // The server is not free to restart before the write has ended.
    await vi.waitFor(() =>
      expect(f.http.transportBusy!().activeWrites).toBe(1),
    );
    write.finish(NO_FOLDERS);
    await vi.waitFor(() =>
      expect(f.http.transportBusy!().activeWrites).toBe(0),
    );
  } finally {
    await f.close();
  }
}, 30000);

it("refuses an id that is still in use, and never runs that call", async () => {
  const f = await busyFixture();
  try {
    const again = (id: string) =>
      f.rpc(
        WORKBENCH_TEST_PASSWORD,
        {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: "folders",
            arguments: { do: "create", name: "Again" },
          },
        },
        f.session,
      );
    const refused = async (id: string) => {
      const answer = await again(id);
      expect(answer.status).toBe(409);
      expect(await answer.json()).toMatchObject({
        error: { code: -32600, data: { code: "mcp-request-id-in-use" } },
      });
    };
    const search = await f.start("read", "same");
    await refused("same");
    search.finish(NO_FOLDERS);
    expect(await search.answer).toContain("same");
    // Answered, the id is free; a write without its client still holds it.
    const write = await f.start("write", "same");
    write.leave();
    await write.answer;
    await refused("same");
    write.finish(NO_FOLDERS);
    await vi.waitFor(() =>
      expect(f.http.transportBusy!().activeWrites).toBe(0),
    );
    // Only the calls that were let in have run, the write to its end.
    const third = await f.start("write", "same");
    third.finish(NO_FOLDERS);
    expect(await third.answer).toContain("已经有同名的文件夹");
  } finally {
    await f.close();
  }
}, 30000);

it.each([
  ["a read is cancelled", "read", "cancel"],
  ["a write is cancelled", "write", "cancel"],
  ["the session is deleted during a read", "read", "delete"],
  ["the client of a read is gone", "read", "leave"],
] as const)(
  "stops in time after %s",
  async (_name, kind, how) => {
    const f = await busyFixture();
    const call = await f.start(kind);
    if (how === "cancel")
      await f.rpc(
        WORKBENCH_TEST_PASSWORD,
        {
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: kind },
        },
        f.session,
      );
    else if (how === "delete")
      await fetch(f.http.origin + "/mcp", {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
          "Mcp-Session-Id": f.session,
        },
      });
    else call.leave();
    await vi.waitFor(() => expect(call.signal.aborted).toBe(true));
    const stopped = f.http.close().then(() => "stopped");
    expect(
      await Promise.race([
        stopped,
        new Promise((resolve) => setTimeout(resolve, 5000, "still waiting")),
      ]),
    ).toBe("stopped");
    await f.close();
  },
  30000,
);
