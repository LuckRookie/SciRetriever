import { submitMetadataTask } from "../src/entry/metadata-task.js";
import { parseIntakeBatchId } from "@sciretriever/contracts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CitationDiscoveryService,
  TopicDiscoveryService,
} from "../src/entry/discovery.js";
import { createApplication } from "../src/bootstrap/application.js";
import { TypeScriptConfigurationOwner } from "../src/configuration/owner.js";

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
    try {
      await owner.publish(
        '[sources.metadata]\nmode = "custom"\nproviders = ["openalex"]\nlimit = 7\n',
        "missing",
        ["sources"],
      );
      app = await createApplication(home, { indexRefreshIntervalMs: null });
      const query = {
        query: "synthetic query",
        year_from: null,
        year_to: null,
      };
      const runAndWait = async (request: Record<string, unknown>) => {
        const { job_id } = await submitMetadataTask(app!, request, {
          start: true,
        });
        await vi.waitFor(
          async () => {
            expect((await app!.processingTasks!.read(job_id)).job.status).toBe(
              "completed",
            );
          },
          { timeout: 20_000 },
        );
      };

      await runAndWait({ kind: "topic", ...query });
      await runAndWait({
        ...{
          kind: "citation",
          direction: "both",
          max_depth: 1,
          result_limit: null,
        },
        seed_literature_ids: ["00000000-0000-0000-0000-000000000003"],
      });
      await runAndWait({ kind: "topic", ...query, scan_limit: 3 });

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
      await app?.close();
      topic.mockRestore();
      citations.mockRestore();
      await rm(home, { recursive: true, force: true });
    }
  });
});
