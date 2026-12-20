import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseLiterature } from "@sciretriever/contracts";
import {
  createApplication,
  createQueryApplication,
} from "../../src/bootstrap/application.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { FIXTURE_LITERATURE } from "../../src/workbench/synthetic-fixture.js";

const OFFLINE_APP_OPTIONS = {
  indexRefreshIntervalMs: null,
  metadata: {
    lookup_ports: [],
    topic_search_ports: [],
    reference_query_ports: [],
  },
} as const;

export const fixtureId = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export function fixturePaper(
  n: number,
  metaOffset: number,
  titlePrefix: string,
  keywords: readonly string[] = [],
) {
  return parseLiterature({
    ...FIXTURE_LITERATURE,
    literature_id: fixtureId(n),
    meta_literature_id: fixtureId(metaOffset + n),
    metadata: {
      ...FIXTURE_LITERATURE.metadata,
      title: `${titlePrefix} ${n}`,
      identifiers: [],
      keywords: [...keywords],
    },
  });
}

export function createOfflineApp(home: string) {
  return createApplication(home, OFFLINE_APP_OPTIONS);
}

export async function connectOfflineMcp(home: string, maintenance = true) {
  const mcp = createMcpServer({
    home,
    maintenance,
    queryFactory: () => createQueryApplication(home),
    applicationFactory: () => createOfflineApp(home),
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "bugfix-test", version: "1.0.0" });
  await Promise.all([
    mcp.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args });
  const close = async () => {
    await client.close();
    await mcp.close();
  };
  return { call, close };
}
