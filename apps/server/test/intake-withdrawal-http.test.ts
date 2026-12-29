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
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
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

it("requires Web login, client, Origin and CSRF for all five HTTP routes; Bearer HTTP and CLI are refused while an Agent asks through jobs", async () => {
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
    const beforeAsking = catalogRows(f.db);
    const asked = await client.callTool({
      name: "jobs",
      arguments: { job: b.id, do: "withdraw" },
    });
    expect((asked.content as { text: string }[])[0]!.text).toMatch(
      /^▌还没有撤回。会拿掉这次加进来的 2 篇文献，以后可以整个恢复。\n[^]*confirm: "[\da-f]{8}"$/u,
    );
    expect(catalogRows(f.db)).toEqual(beforeAsking);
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

it("lets an Agent take an import back and put it back, once the person agreed to just that", async () => {
  const f = await withdrawalFixture();
  const connect = async (maintenance: boolean) => {
    const host = createMcpServer({
        home: f.home,
        maintenance,
        sharedApplications: true,
        applicationFactory: async () => f.app,
      }),
      client = new Client({ name: "withdrawal", version: "1" }),
      [one, other] = InMemoryTransport.createLinkedPair();
    await Promise.all([host.connect(other), client.connect(one)]);
    return {
      jobs: async (args: Record<string, unknown>) => {
        const reply = await client.callTool({ name: "jobs", arguments: args });
        return {
          error: reply.isError === true,
          text: (reply.content as { text: string }[])[0]!.text,
        };
      },
      close: async () => {
        await client.close();
        await host.close();
      },
    };
  };
  const agent = await connect(true),
    reader = await connect(false);
  try {
    const b = await f.batch([
        withdrawalRecord("mcp-one"),
        withdrawalRecord("mcp-two"),
      ]),
      job = b.id,
      codeIn = (text: string) => /confirm: "([\da-f]{8})"/u.exec(text)![1]!,
      withdraw = (confirm?: string) =>
        agent.jobs({ job, do: "withdraw", ...(confirm ? { confirm } : {}) });
    const before = catalogRows(f.db);
    expect(await reader.jobs({ job, do: "withdraw" })).toMatchObject({
      error: true,
      text: expect.stringContaining("只读方式"),
    });
    const early = await withdraw();
    expect(early.text).toContain("会拿掉这次加进来的 2 篇文献");
    expect((await withdraw("0badc0de")).text).toContain("确认码对不上");
    expect((await agent.jobs({ job, do: "restore" })).text).toContain(
      "它没有被撤回",
    );
    expect(catalogRows(f.db)).toEqual(before);

    // The person opened one of them since: what was agreed to is no more.
    await executeMaintenance(f.app, "reading-open", {
      literature_id: b.report.items[0]!.literature_id!,
    });
    const now = await withdraw(codeIn(early.text));
    expect(now.text).toMatch(
      /^▌还没有撤回。确认码对不上[^]*会拿掉这次加进来的 1 篇文献[^]*▌留下 1 篇[^]*▌- 1 篇：已经打开读过。/u,
    );
    expect(now.text).toContain(`▌留下：id ${b.report.items[0]!.literature_id}`);
    const done = await withdraw(codeIn(now.text));
    expect(done).toMatchObject({
      error: false,
      text: expect.stringContaining("▌撤回了：1 篇文献；留下 1 篇。"),
    });
    expect(
      (await f.app.importSessions.withdrawal(job)).withdrawal,
    ).toMatchObject({ remove: { literatures: 1 }, keep: { literatures: 1 } });
    expect((await withdraw()).text).toContain("它已经撤回了");
    expect((await agent.jobs({ job })).text).toContain("已撤回");
    expect((await agent.jobs({ job, do: "restore" })).text).toBe(
      "▌恢复了：1 篇文献。",
    );
    expect((await f.app.importSessions.withdrawal(job)).withdrawal).toBeNull();
    expect(
      f.db
        .prepare(
          "SELECT operation FROM operation_records WHERE operation LIKE 'intake-batch-%' ORDER BY rowid",
        )
        .all()
        .map((row) => (row as { operation: string }).operation),
    ).toEqual(["intake-batch-withdraw", "intake-batch-restore"]);
  } finally {
    await agent.close();
    await reader.close();
    await f.close();
  }
});
