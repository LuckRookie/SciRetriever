import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { agentKeyTierCovers } from "@sciretriever/contracts";
import { withoutRestartAdmission } from "../application/restart-admission.js";
import {
  createApplication,
  createQueryApplication,
  type Application,
  type QueryApplication,
} from "../bootstrap/application.js";
import { createLibraryConfigurationOwner } from "../configuration/account-library.js";
import { fixedConfigurationHome } from "../configuration/owner.js";
import { machineActor, withActivity } from "../logging/activity.js";
import { createLogger } from "../logging/index.js";
import { NetworkBudgetCoordinator } from "../network/budget.js";
import {
  assertMcpAccessTableComplete,
  classifyMcpToolCall,
} from "./access-classification.js";
import type { AgentHost } from "./agent-tool.js";
import { AGENT_TOOL_NAMES, agentToolNamed, agentTools } from "./agent-tools.js";
import { extractionTools } from "./extraction/call.js";
import { damagedCatalog } from "./extraction/failure.js";
import { noSuchTool } from "./gone.js";
import { beyondKeyTier, LOCAL_KEY, type keyOfRequest } from "./key-tier.js";
import { said } from "./read/voice.js";
import { serverInfo } from "./server-info.js";

export interface McpOptions extends Pick<AgentHost, "sharedView" | "writing"> {
  /** Internal HTTP admission by key (fixed audit actor). */
  readonly httpAccess?: {
    readonly actor: string;
    /** The key one request came with; over stdio there is none, and no limit. */
    readonly key: typeof keyOfRequest;
  };
  /** Told to the client on connecting. */
  readonly instructions?: string;
  /** Borrowed Web owners are closed by Web, never by an MCP connection. */
  readonly sharedApplications?: boolean;
  readonly maintenance?: boolean;
  /** Internal isolation seam; the ordinary command always uses the configuration owner's fixed home. */
  readonly home?: string;
  /** System configuration home when operating on a member/secondary account library (`--account`). */
  readonly systemHome?: string;
  readonly applicationFactory?: () => Promise<Application>;
  readonly queryFactory?: () => Promise<QueryApplication>;
  /** How long `add` waits; tests give less. */
  readonly patience?: number;
}
function unavailable(): never {
  throw Object.assign(new Error("capability unavailable"), {
    code: "capability-unavailable",
  });
}
/** Where a server over stdio gets its library from; over HTTP it borrows the service's. */
function localLibrary(options: McpOptions) {
  const libraryHome = options.home ?? fixedConfigurationHome(),
    systemHome = options.systemHome ?? libraryHome,
    networkBudget = new NetworkBudgetCoordinator(),
    account = async () => {
      const { loadAccountLibraryContext } = await import(
        "../configuration/account-library.js"
      );
      return loadAccountLibraryContext(systemHome, libraryHome);
    };
  return {
    close: () => networkBudget.close(),
    async application(): Promise<Application> {
      if (!options.systemHome) {
        const configurationOwner = createLibraryConfigurationOwner(
          systemHome,
          libraryHome,
        );
        return createApplication(configurationOwner.home, {
          configurationOwner,
          networkBudget,
        });
      }
      const context = await account();
      return createApplication(libraryHome, {
        systemHome: context.systemHome,
        configurationOwner: context.owner,
        configurationSnapshot: context.snapshot,
        startupCredentials: context.credentials,
        networkBudget,
      });
    },
    async query(): Promise<QueryApplication> {
      if (!options.systemHome) return createQueryApplication(libraryHome);
      const { configuration } = (await account()).snapshot,
        { catalog_path, artifact_root } = configuration.paths;
      return createQueryApplication(libraryHome, {
        configuration,
        ...(catalog_path ? { catalog_path } : {}),
        ...(artifact_root ? { artifact_root } : {}),
      });
    },
  };
}
assertMcpAccessTableComplete(AGENT_TOOL_NAMES);
const logger = createLogger("mcp-server");
/** What no tool has said itself; the exception stays in the log. */
function broken(error: unknown): CallToolResult {
  logger.error("MCP call failed", { error: String(error) });
  const text = "服务器出错，没有做成。原样再试一次；还不行就告诉使用者。";
  return { isError: true, content: [{ type: "text", text: said(text) }] };
}

/** Only protocol adaptation lives here. All operations go through the production Application. */
export function createMcpServer(options: McpOptions = {}) {
  const server = new Server(serverInfo, {
    capabilities: { tools: {} },
    ...(options.instructions ? { instructions: options.instructions } : {}),
  });
  const local = localLibrary(options),
    active = new Set<Promise<unknown>>(),
    stop = new AbortController();
  let app: Promise<Application> | undefined,
    query: Promise<QueryApplication> | undefined,
    closing: Promise<void> | undefined;
  const application = () => {
    if (!options.maintenance || stop.signal.aborted) unavailable();
    app ??= (options.applicationFactory ?? local.application)();
    return app;
  };
  const reading = () => {
    if (stop.signal.aborted) unavailable();
    query ??= (options.queryFactory ?? local.query)();
    return query;
  };
  // Not for agents that connect from elsewhere (ADR 0087 point 3).
  const extraction = options.httpAccess
      ? undefined
      : extractionTools(reading, application, !!options.maintenance),
    listed = [
      ...agentTools(options).map(({ tool }) => tool),
      ...(extraction?.tools ?? []),
    ];
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (stop.signal.aborted) unavailable();
    return { tools: listed };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const key = options.httpAccess?.key(extra) ?? LOCAL_KEY,
      { name, arguments: args = {} } = request.params,
      signal = AbortSignal.any([extra.signal, stop.signal]);
    const execute = async (): Promise<CallToolResult> => {
      if (stop.signal.aborted) unavailable();
      const agent = agentToolNamed(name, options);
      if (!agent && !extraction?.has(name))
        return noSuchTool(
          name,
          listed.map((tool) => tool.name),
        );
      const client = server.getClientVersion()?.name,
        actor =
          options.httpAccess?.actor ??
          (client
            ? `mcp:${client.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 80)}`
            : machineActor("mcp"));
      return withActivity({ actor }, async () => {
        if (!agent) return extraction!.call(name, args, signal);
        const needs = classifyMcpToolCall(name, args)!;
        if (!agentKeyTierCovers(key.tier, needs))
          return beyondKeyTier(key, needs);
        return agent.work(await reading(), args, signal, {
          ...options,
          application,
          key,
        });
      }).catch((error: unknown) => damagedCatalog(error) ?? broken(error));
    };
    const pending = withoutRestartAdmission(execute);
    active.add(pending);
    return pending.finally(() => active.delete(pending));
  });
  const close = (): Promise<void> => {
    closing ??= (async () => {
      stop.abort();
      await Promise.allSettled([...active]);
      const opened = await Promise.allSettled([app, query]),
        failures: unknown[] = [];
      for (const value of options.sharedApplications ? [] : opened)
        if (value.status === "fulfilled" && value.value)
          try {
            await value.value.close();
          } catch (error) {
            failures.push(error);
          }
      await server.close();
      local.close();
      if (failures.length)
        throw new AggregateError(failures, "MCP cleanup failed");
    })();
    return closing;
  };
  return {
    server,
    connect: (transport: Transport) => server.connect(transport),
    /** The calls under way have ended, answered or not. */
    settled: () => Promise.allSettled([...active]),
    close,
  };
}

export async function runMcpStdio(
  options: McpOptions = {},
  signal?: AbortSignal,
): Promise<void> {
  const host = createMcpServer(options);
  let finish = () => {};
  const done = new Promise<void>((r) => (finish = r));
  host.server.onclose = finish;
  process.stdin.once("end", finish);
  signal?.addEventListener("abort", finish, { once: true });
  try {
    await host.connect(new StdioServerTransport());
    if (signal?.aborted) finish();
    await done;
  } finally {
    process.stdin.removeListener("end", finish);
    signal?.removeEventListener("abort", finish);
    await host.close();
  }
}
