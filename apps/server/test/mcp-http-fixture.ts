import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  createApplication,
  createQueryApplication,
  type ApplicationOptions,
} from "../src/bootstrap/application.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { withActivity } from "../src/logging/activity.js";
import { McpHttpService, type McpHttpOptions } from "../src/mcp/http.js";
import { SdkTransportAdapter } from "../src/mcp/transport.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { MachineRouteRegistry } from "../src/workbench/machine-http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

/** A library behind `/mcp`, and clients of it over real HTTP. */
export async function mcpHttpFixture(
  options?: McpHttpOptions,
  metadata?: ApplicationOptions["metadata"],
  access: import("../src/workbench/access.js").WorkbenchAccessOptions = workbenchTestAccess,
) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-mcp-http-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false },
    ...(metadata ? { metadata } : {}),
  });
  const query = await createQueryApplication(home);
  const screen = new ProductionWorkbenchSession(null, undefined);
  const endpoint = options ? new McpHttpService(app, query, options) : null;
  const routes = endpoint
    ? new MachineRouteRegistry(
        endpoint.routes().map((route) => ({
          ...route,
          // Which of an account's keys it is, as the portal would say.
          handleKey: (req, ...rest) =>
            withActivity(
              typeof req.headers["x-actor"] === "string"
                ? { actor: req.headers["x-actor"] }
                : {},
              () => route.handleKey!(req, ...rest),
            ),
        })),
        () => endpoint.close(),
      )
    : machineBusinessRoutes(app, query);
  const http = await startWorkbenchHttp({
    session: screen,
    access,
    assets: new Map([["/", { contentType: "text/html", body: "test" }]]),
    machine: { routes },
  });
  const clients: {
    client: Client;
    transport: StreamableHTTPClientTransport;
  }[] = [];
  const connect = async (
    secret = WORKBENCH_TEST_PASSWORD,
    name = "synthetic-http-client",
  ) => {
    const transport = new StreamableHTTPClientTransport(
      new URL("/mcp", http.origin),
      {
        requestInit: {
          headers: {
            Authorization: `Bearer ${secret}`,
            Cookie: `synthetic_cookie=${secret}`,
            Origin: "chrome-extension://synthetic",
          },
        },
        reconnectionOptions: {
          maxRetries: 0,
          initialReconnectionDelay: 1000,
          maxReconnectionDelay: 1000,
          reconnectionDelayGrowFactor: 1,
        },
      },
    );
    const client = new Client({ name, version: "1" });
    client.onerror = () => {};
    clients.push({ client, transport });
    await client.connect(new SdkTransportAdapter(transport));
    return { client, transport };
  };
  const rpc = (secret: string | null, body: unknown, sessionId?: string) =>
    fetch(http.origin + "/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
      },
      body: JSON.stringify(body),
    });
  return {
    home,
    app,
    query,
    http,
    connect,
    rpc,
    async close() {
      await Promise.allSettled(clients.map((c) => c.client.close()));
      await http.close();
      await screen.close();
      await query.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}
