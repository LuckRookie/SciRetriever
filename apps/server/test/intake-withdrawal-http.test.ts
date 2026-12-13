import { expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMcpServer } from "../src/mcp/server.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { createTaskOperations } from "../src/entry/task-operations.js";
import { SdkTransportAdapter } from "../src/mcp/transport.js";
import { runCli } from "../src/cli/main.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";
import {
  withdrawalFixture,
  withdrawalRecord,
  catalogRows,
} from "./intake-withdrawal-fixture.js";

it("requires Web login, client, Origin and CSRF for all five HTTP routes; Bearer HTTP and CLI are refused while HTTP MCP exposes on-demand withdrawal tools", async () => {
  const f = await withdrawalFixture(),
    screen = new ProductionWorkbenchSession(null, undefined);
  const server = await startWorkbenchHttp({
    session: screen,
    tasks: createTaskOperations(f.app)!,
    access: workbenchTestAccess,
    assets: new Map([["/", { contentType: "text/html", body: "offline" }]]),
    machine: {
      routes: machineBusinessRoutes(f.app),
    },
  });
  const client = new Client({ name: "withdrawal-boundary", version: "1" });
  let transport: StreamableHTTPClientTransport | undefined;
  try {
    const b = await f.batch([
      withdrawalRecord("web-only"),
      withdrawalRecord("web-remainder"),
    ]);
    const paths = [
      `/batches/${b.id}/withdrawal/preview`,
      `/batches/${b.id}/withdraw`,
      `/batches/${b.id}/restore`,
      `/batches/${b.id}/withdrawal`,
      `/batches/${b.id}/restore/preview`,
    ];
    const body = JSON.stringify({ protocol_version: 1, request: {} });
    const post = (path: string, headers: Record<string, string>, suffix = "") =>
      fetch(server.origin + "/api/v1/intake" + path + suffix, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Sciretriever-Protocol-Version": "1",
          ...headers,
        },
        body,
      });
    for (const path of paths) {
      const response = await post(path, {
        Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        code: "bearer-not-allowed",
      });
    }
    transport = new StreamableHTTPClientTransport(
      new URL("/mcp", server.origin),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}` },
        },
        reconnectionOptions: {
          maxRetries: 0,
          initialReconnectionDelay: 1000,
          maxReconnectionDelay: 1000,
          reconnectionDelayGrowFactor: 1,
        },
      },
    );
    await client.connect(new SdkTransportAdapter(transport));
    const call = async (
      c: Client,
      name: string,
      args: Record<string, unknown>,
    ) =>
      (await c.callTool({ name, arguments: args })).structuredContent as {
        result: Record<string, unknown>;
      };
    const more = (
      (await call(client, "more_tools", { topic: "intake" })).result.tools as {
        name: string;
      }[]
    ).map((t) => t.name);
    expect(more).toEqual(
      expect.arrayContaining([
        "intake_batch_withdrawal_preview",
        "intake_batch_withdraw",
        "intake_batch_restore",
      ]),
    );
    const mcpPreview = (
      await call(client, "call_tool", {
        name: "intake_batch_withdrawal_preview",
        arguments: { batch_id: b.id },
      })
    ).result;
    expect(mcpPreview.preview_token).toMatch(/^[0-9a-f]{32}$/u);
    let output = "";
    expect(
      (
        await runCli(["intake", "withdraw", b.id], {
          home: f.home,
          stdout: (value) => {
            output += value;
          },
          stderr: (value) => {
            output += value;
          },
        })
      ).code,
    ).not.toBe(0);
    expect(JSON.parse(output)).toEqual({ code: "invalid-command-input" });
    for (const path of paths) {
      const response = await post(path, {});
      expect(response.status).toBe(401);
      await response.arrayBuffer();
    }
    const login = await workbenchLogin(server.origin),
      root = await fetch(server.origin, { headers: { Cookie: login } });
    const cookie =
      login +
      "; " +
      root.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");
    await root.arrayBuffer();
    const attached = await fetch(server.origin + "/api/clients", {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: server.origin,
        "Content-Type": "application/json",
        "X-Workbench-Init": "1",
      },
      body: "{}",
    });
    expect(attached.status).toBe(201);
    const grant = (await attached.json()) as {
      client_id: string;
      csrf: string;
    };
    const suffix = "?client_id=" + grant.client_id;
    for (const path of paths) {
      const response = await post(
        path,
        { Cookie: cookie, Origin: server.origin },
        suffix,
      );
      expect(response.status).toBe(403);
      await response.arrayBuffer();
      const wrongOrigin = await post(
        path,
        {
          Cookie: cookie,
          Origin: "https://other.invalid",
          "X-Workbench-Csrf": grant.csrf,
        },
        suffix,
      );
      expect(wrongOrigin.status).toBe(403);
      await wrongOrigin.arrayBuffer();
    }
    const headers = {
      Cookie: cookie,
      Origin: server.origin,
      "X-Workbench-Csrf": grant.csrf,
    };
    for (const path of paths) {
      const missingClient = await post(path, headers);
      expect(missingClient.status).toBe(401);
      expect(await missingClient.json()).toEqual({ code: "client-required" });
    }
    const initialRows = catalogRows(f.db);
    const empty = await post(paths[3]!, headers, suffix);
    expect(empty.status).toBe(200);
    expect((await empty.json()).result.withdrawal).toBeNull();
    expect(catalogRows(f.db)).toEqual(initialRows);
    const preview = await post(paths[0]!, headers, suffix);
    expect(preview.status).toBe(200);
    const webPreview = (await preview.json()).result;
    expect(webPreview).toMatchObject({
      batch: { batch_id: b.id },
      withdrawal: { remove: { literatures: 2 }, registered: true },
    });
    expect({
      batch: mcpPreview.batch,
      withdrawal: mcpPreview.withdrawal,
    }).toEqual(webPreview);
    const withdrawn = await post(paths[1]!, headers, suffix);
    expect(withdrawn.status).toBe(200);
    const withdrawnBody = await withdrawn.json();
    expect(withdrawnBody).toMatchObject({
      result: {
        batch: { state: "withdrawn" },
        withdrawal: {
          by: "web",
          at: expect.any(String),
          remove: { literatures: 2 },
        },
      },
    });
    const withdrawnRows = catalogRows(f.db);
    const saved = await post(paths[3]!, headers, suffix);
    expect(saved.status).toBe(200);
    expect((await saved.json()).result.withdrawal).toEqual(
      withdrawnBody.result.withdrawal,
    );
    const initialPreview = await post(paths[4]!, headers, suffix);
    expect(initialPreview.status).toBe(200);
    expect((await initialPreview.json()).result.restore).toEqual({
      restore: withdrawnBody.result.withdrawal.remove,
      already_restored: { literatures: 0 },
    });
    expect(catalogRows(f.db)).toEqual(withdrawnRows);
    await f.batch([withdrawalRecord("web-only")], b.library);
    const partiallyRestoredRows = catalogRows(f.db);
    const readAgain = await post(paths[3]!, headers, suffix);
    expect(readAgain.status).toBe(200);
    expect((await readAgain.json()).result.withdrawal).toEqual(
      withdrawnBody.result.withdrawal,
    );
    const remaining = await post(paths[4]!, headers, suffix);
    expect(remaining.status).toBe(200);
    const restorePreview = (await remaining.json()).result.restore;
    expect(restorePreview).toEqual({
      restore: {
        literatures: 1,
        file_relations: 0,
        folders: 0,
        folder_members: 0,
        marks: 0,
      },
      already_restored: { literatures: 1 },
    });
    expect(catalogRows(f.db)).toEqual(partiallyRestoredRows);
    const restored = await post(paths[2]!, headers, suffix);
    expect(restored.status).toBe(200);
    const restoredBody = await restored.json();
    expect(restoredBody).toMatchObject({
      result: {
        batch: { state: "finished" },
        restoration: { by: "web", restore: { literatures: 1 } },
      },
    });
    expect(restoredBody.result.restoration.restore).toEqual(
      restorePreview.restore,
    );
    const restoredRows = catalogRows(f.db);
    const noLongerWithdrawn = await post(paths[3]!, headers, suffix);
    expect(noLongerWithdrawn.status).toBe(200);
    expect((await noLongerWithdrawn.json()).result.withdrawal).toBeNull();
    expect(catalogRows(f.db)).toEqual(restoredRows);
  } finally {
    await client.close();
    await transport?.close();
    await server.close();
    await screen.close();
    await f.close();
  }
});

it("MCP withdrawal enforces preview_token, matches Web withdraw/restore, and blocks writes in read-only mode", async () => {
  const f = await withdrawalFixture();
  let clock = Date.parse("2026-12-13T12:00:00Z");
  const rwHost = createMcpServer({
    home: f.home,
    maintenance: true,
    sharedApplications: true,
    applicationFactory: async () => f.app,
    now: () => clock,
  });
  const roHost = createMcpServer({ home: f.home, maintenance: false });
  const rw = new Client({ name: "w-rw", version: "1" }),
    ro = new Client({ name: "w-ro", version: "1" });
  const [rwC, rwS] = InMemoryTransport.createLinkedPair(),
    [roC, roS] = InMemoryTransport.createLinkedPair();
  const run = async (
    c: Client,
    name: string,
    args: Record<string, unknown>,
  ) => {
    const r = await c.callTool({ name, arguments: args });
    return {
      err: r.isError === true,
      body: (r.structuredContent as { result: Record<string, unknown> }).result,
    };
  };
  const codeOf = (r: Awaited<ReturnType<typeof run>>) =>
    (r.body.failure as { code: string }).code;
  try {
    await Promise.all([
      rwHost.connect(rwS),
      rw.connect(rwC),
      roHost.connect(roS),
      ro.connect(roC),
    ]);
    const b = await f.batch([
      withdrawalRecord("mcp-one"),
      withdrawalRecord("mcp-two"),
    ]);
    const roNames = (await ro.listTools()).tools.map((t) => t.name);
    expect(roNames).toContain("intake_batch_withdrawal_preview");
    expect(roNames).not.toContain("intake_batch_withdraw");
    expect(roNames).not.toContain("intake_batch_restore");
    const rowsBefore = catalogRows(f.db);
    const roPreview = await run(ro, "intake_batch_withdrawal_preview", {
      batch_id: b.id,
    });
    expect(roPreview.err).toBe(false);
    expect(roPreview.body.withdrawal).toEqual(
      (await f.app.importSessions.withdrawalPreview(b.id)).withdrawal,
    );
    expect(catalogRows(f.db)).toEqual(rowsBefore);
    for (const [tool, args] of [
      ["intake_batch_withdraw", { batch_id: b.id, preview_token: "x" }],
      ["intake_batch_restore", { batch_id: b.id }],
    ] as const) {
      const denied = await run(ro, tool, args);
      expect(denied.err && codeOf(denied)).toBe("unknown-tool");
    }
    const p1 = (
      await run(rw, "intake_batch_withdrawal_preview", { batch_id: b.id })
    ).body;
    clock += 11 * 60 * 1000;
    for (const [args, expected] of [
      [{ batch_id: b.id }, "invalid-request"],
      [
        { batch_id: b.id, preview_token: "forged" },
        "intake-withdrawal-preview-required",
      ],
      [
        { batch_id: b.id, preview_token: p1.preview_token },
        "intake-withdrawal-preview-expired",
      ],
    ] as const)
      expect(codeOf(await run(rw, "intake_batch_withdraw", args))).toBe(
        expected,
      );
    const p2 = (
      await run(rw, "intake_batch_withdrawal_preview", { batch_id: b.id })
    ).body;
    await run(rw, "reading_open", {
      literature_id: b.report.items[0]!.literature_id!,
    });
    expect(
      codeOf(
        await run(rw, "intake_batch_withdraw", {
          batch_id: b.id,
          preview_token: p2.preview_token,
        }),
      ),
    ).toBe("intake-withdrawal-preview-stale");
    const p3 = (
      await run(rw, "intake_batch_withdrawal_preview", { batch_id: b.id })
    ).body;
    const w = (
      await run(rw, "intake_batch_withdraw", {
        batch_id: b.id,
        preview_token: p3.preview_token,
      })
    ).body;
    expect(w).toMatchObject({
      batch: { state: "withdrawn" },
      withdrawal: {
        by: "web",
        remove: { literatures: 1 },
        keep: { literatures: 1 },
      },
    });
    expect(w.withdrawal).toEqual(
      (await f.app.importSessions.withdrawal(b.id)).withdrawal,
    );
    const res = (await run(rw, "intake_batch_restore", { batch_id: b.id }))
      .body;
    expect(res).toMatchObject({
      batch: { state: "finished" },
      restoration: { by: "web", restore: { literatures: 1 } },
    });
    expect((await f.app.importSessions.withdrawal(b.id)).withdrawal).toBeNull();
    expect(
      codeOf(
        await run(rw, "intake_batch_withdraw", {
          batch_id: b.id,
          preview_token: p3.preview_token,
        }),
      ),
    ).toBe("intake-withdrawal-preview-required");
  } finally {
    await Promise.all([rw.close(), ro.close(), rwHost.close(), roHost.close()]);
    await f.close();
  }
});
