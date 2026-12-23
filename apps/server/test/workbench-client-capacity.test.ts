import { expect, it } from "vitest";
import { WorkbenchSession } from "../src/workbench/session.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import {
  workbenchLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

function syntheticSession() {
  return new WorkbenchSession(
    "capacity-fixture",
    {
      id: "fixture-page",
      title: async () => "Fixture",
      url: () => "http://127.0.0.1/fixture",
      navigate: async () => undefined,
      close: async () => undefined,
      apply: async () => undefined,
      snapshot: async () => ({
        url: "http://127.0.0.1/fixture",
        title: "Fixture",
        document_generation: 1,
        viewport: { width: 800, height: 600, device_scale_factor: 1 },
        screenshot: null,
      }),
    },
    {
      max_actions: 1,
      max_model_calls: 1,
      max_retries: 1,
      max_bytes: 1024,
      deadline_ms: 60000,
    },
  );
}

/** A signed-in browser's calls to one server. */
async function browser(origin: string) {
  const auth = await workbenchLogin(origin);
  const index = await fetch(origin, { headers: { Cookie: auth } });
  const headers = {
    Cookie: [
      auth,
      ...index.headers.getSetCookie().map((v) => v.split(";")[0]),
    ].join("; "),
    Origin: origin,
    "Content-Type": "application/json",
    "X-Workbench-Init": "1",
  };
  return {
    headers,
    attach: () =>
      fetch(origin + "/api/clients", { method: "POST", headers, body: "{}" }),
  };
}

it.each(["synthetic", "production"] as const)(
  "reports %s client capacity without closing the workspace, and admits clients after an authenticated detach",
  async (kind) => {
    const session =
      kind === "synthetic"
        ? syntheticSession()
        : new ProductionWorkbenchSession(null, async () => {
            throw new Error("Acquisition must remain offline");
          });
    const server = await startWorkbenchHttp({
      session,
      access: workbenchTestAccess,
      assets: new Map([["/", { contentType: "text/html", body: "Synthetic" }]]),
    });
    try {
      const { headers, attach } = await browser(server.origin);
      const grants: { client_id: string; csrf: string }[] = [];
      for (let n = 0; n < 16; n++) {
        const response = await attach();
        expect(response.status).toBe(201);
        grants.push(
          (await response.json()) as { client_id: string; csrf: string },
        );
      }
      expect(session.view().control.viewers).toBe(16);
      const rejected = await attach();
      expect(rejected.status).toBe(429);
      expect(await rejected.json()).toEqual({ code: "viewer-limit" });
      const first = grants[0]!;
      const view = await fetch(
        `${server.origin}/api/view?client_id=${first.client_id}`,
        { headers },
      );
      expect(view.status).toBe(200);
      const disconnect = (csrf: string) =>
        fetch(
          `${server.origin}/api/clients/disconnect?client_id=${first.client_id}`,
          {
            method: "POST",
            headers: { ...headers, "X-Workbench-Csrf": csrf },
            body: "{}",
          },
        );
      expect((await disconnect("invalid")).status).toBe(403);
      expect(session.view().control.viewers).toBe(16);
      expect((await disconnect(first.csrf)).status).toBe(200);
      expect(session.view().control.viewers).toBe(15);
      expect((await attach()).status).toBe(201);
      expect(session.view().control.viewers).toBe(16);
      await session.close();
      const closed = await attach();
      expect(closed.status).toBe(409);
      expect(await closed.json()).toEqual({ code: "session-closed" });
    } finally {
      await server.close();
      await session.close();
    }
  },
);

it("gives the place of a page that is gone to a new one, and never one in use", async () => {
  const session = new ProductionWorkbenchSession(null, async () => {
    throw new Error("Acquisition must remain offline");
  });
  const server = await startWorkbenchHttp({
    session,
    access: workbenchTestAccess,
    assets: new Map([["/", { contentType: "text/html", body: "Synthetic" }]]),
  });
  try {
    const { headers, attach } = await browser(server.origin);
    const register = async () => {
      const response = await attach();
      expect(response.status).toBe(201);
      return ((await response.json()) as { client_id: string }).client_id;
    };
    /** A page: registered, with its event stream open until it leaves. */
    const page = async () => {
      const id = await register(),
        gone = new AbortController();
      const stream = await fetch(
        `${server.origin}/api/events?client_id=${id}`,
        { headers, signal: gone.signal },
      );
      expect(stream.status).toBe(200);
      return { id, leave: () => gone.abort() };
    };
    const view = async (id: string) =>
      (await fetch(`${server.origin}/api/view?client_id=${id}`, { headers }))
        .status;
    // The CLI and MCP open no event stream; theirs is the oldest request.
    const machine = await register();
    const pages = [];
    for (let n = 0; n < 15; n++) pages.push(await page());
    expect((await attach()).status).toBe(429);

    // Two leave without a word; the one heard from last keeps its place.
    pages[3]!.leave();
    pages[7]!.leave();
    await expect.poll(() => server.transportBusy?.().sseStreams).toBe(13);
    expect(await view(pages[3]!.id)).toBe(200);
    const next = await page();
    expect(await view(pages[7]!.id)).toBe(401);
    expect(await view(pages[3]!.id)).toBe(200);
    await page();
    expect(await view(pages[3]!.id)).toBe(401);

    const refused = await attach();
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ code: "viewer-limit" });
    for (const id of [machine, next.id, pages[0]!.id])
      expect(await view(id)).toBe(200);
    expect(session.view().control.viewers).toBe(16);
  } finally {
    await server.close();
    await session.close();
  }
});
