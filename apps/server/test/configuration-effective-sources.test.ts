import { parseIntakeBatchId } from "@sciretriever/contracts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import {
  CitationDiscoveryService,
  TopicDiscoveryService,
} from "../src/entry/discovery.js";
import { createApplication } from "../src/bootstrap/application.js";
import { TypeScriptConfigurationOwner } from "../src/configuration/owner.js";
import { createMcpServer } from "../src/mcp/server.js";

describe("effective metadata source configuration", () => {
  it("uses the saved per-source limit for topic discovery and leaves citation discovery unlimited", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-source-limit-"));
    const owner = new TypeScriptConfigurationOwner(home);
    const topic = vi
      .spyOn(TopicDiscoveryService.prototype, "run")
      .mockResolvedValue({
        intake_batch_id: parseIntakeBatchId(
          "00000000-0000-0000-0000-000000001008",
        ),
        discovery_run_id: "00000000-0000-0000-0000-000000000001",
        status: "COMPLETED",
        accepted_count: 0,
        matched_count: 0,
        source_results: [],
      });
    const citations = vi
      .spyOn(CitationDiscoveryService.prototype, "run")
      .mockResolvedValue({
        intake_batch_id: parseIntakeBatchId(
          "00000000-0000-0000-0000-000000001008",
        ),
        discovery_run_id: "00000000-0000-0000-0000-000000000002",
        status: "COMPLETED",
        result_count: 0,
        source_results: [],
      });
    let app: Awaited<ReturnType<typeof createApplication>> | undefined;
    let host: ReturnType<typeof createMcpServer> | undefined;
    let client: Client | undefined;
    try {
      await owner.publish(
        '[sources.metadata]\nmode = "custom"\nproviders = ["openalex"]\nlimit = 7\n',
        "missing",
        ["sources"],
      );
      app = await createApplication(home, { indexRefreshIntervalMs: null });
      host = createMcpServer({
        home,
        maintenance: true,
        applicationFactory: async () => app!,
      });
      client = new Client({ name: "effective-sources", version: "1" });
      const [s, c] = InMemoryTransport.createLinkedPair();
      await host.connect(s);
      await client.connect(c);
      const runAndWait = async (
        name: string,
        args: Record<string, unknown>,
      ) => {
        const res = await client!.callTool({ name, arguments: args });
        expect(res.isError, JSON.stringify(res)).not.toBe(true);
        const { job_id } = (
          res.structuredContent as { result: { job_id: string } }
        ).result;
        await vi.waitFor(
          async () => {
            expect((await app!.processingTasks!.read(job_id)).job.status).toBe(
              "completed",
            );
          },
          { timeout: 20_000 },
        );
      };

      await runAndWait("discover_metadata", { query: "synthetic query" });
      await runAndWait("discover_citations", {
        seed_literature_id: "00000000-0000-0000-0000-000000000003",
      });
      await runAndWait("discover_metadata", {
        query: "synthetic query",
        scan_limit: 3,
      });

      expect(topic.mock.calls[0]![0].providers).toEqual([
        { provider_name: "openalex", scan_limit: 7 },
      ]);
      expect(citations.mock.calls[0]![0].providers).toEqual([
        { provider_name: "openalex", scan_limit: null },
      ]);
      expect(topic.mock.calls[1]![0].providers).toEqual([
        { provider_name: "openalex", scan_limit: 3 },
      ]);
    } finally {
      await client?.close();
      await host?.close();
      await app?.close();
      topic.mockRestore();
      citations.mockRestore();
      await rm(home, { recursive: true, force: true });
    }
  });
});
