import { expect, it } from "vitest";
import { coreProcessingFixture } from "./core-processing-fixture.js";
import {
  queryProcessors,
  submitProcessor,
} from "../src/entry/processor-operations.js";

it(
  "removes caller chunk size from the registry and rejects it consistently before a job is created",
  { timeout: 0 },
  async () => {
    const e = await coreProcessingFixture();
    try {
      const registry = await queryProcessors({}, "list", {});
      expect(JSON.stringify(registry)).not.toContain("max_chunk_bytes");
      const request = {
        schema_version: 1,
        idempotency_key: "obsolete-reading-limit",
        name: "Boundary",
        processor: { id: "records", version: "2" },
        spec: {
          record_meaning: "observations",
          fields: [{ name: "note", description: "reported note" }],
          reading: { max_chunk_bytes: 12000 },
        },
        inputs: [
          { kind: "literature", literature_id: e.parseRequest.literature_id },
        ],
      };
      await expect(
        submitProcessor(e.app, request, false),
      ).rejects.toMatchObject({ code: "processor-spec" });
      expect(await e.app.jobs!.listJobs()).toEqual([]);
      expect(e.modelCalls).toBe(0);
    } finally {
      await e.close();
    }
  },
);
