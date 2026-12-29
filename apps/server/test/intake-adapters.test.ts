import { executeQuery } from "../src/entry/query-operations.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  parseIntakeBatchPage,
  parseIntakeBatchSummaryPage,
  parseLiterature,
  parseLibrarySearchRequest,
  parseLibraryFacets,
} from "@sciretriever/contracts";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { startQueryOnlyHttp } from "../src/workbench/http.js";
import { startIntake, finishIntake } from "../src/literature/intake.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import { facetTag, facetAssignments } from "./library-facets-fixture.js";
it("shares batch, facets, preview and rename shapes over HTTP and MCP without starting external work", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-intake-parity-")),
    app = await createApplication(home);
  const batch = await startIntake(
      app.database,
      "topic",
      "scope",
      { query: "scope" },
      "cli",
    ),
    id = randomUUID();
  await app.database.putLiterature(
    parseLiterature({
      ...FIXTURE_LITERATURE,
      literature_id: id,
      meta_literature_id: randomUUID(),
      metadata: {
        ...FIXTURE_LITERATURE.metadata,
        keywords: ["Energy"],
        subject_terms: ["Physics"],
      },
    }),
  );
  await app.database.writeIntake({
    operation: "member",
    member: { batch_id: batch, literature_id: id, disposition: "created" },
  });
  await finishIntake(app.database, batch, "completed");
  const tagId = await facetTag(app, "Energy", { name_zh: "能量" });
  facetAssignments(home, [{ literature_id: id, tag_ids: [tagId] }]);
  const queryApp = await createQueryApplication(home);
  const http = await startQueryOnlyHttp({
    application: queryApp,
    maintenance: {
      ingestPdf: app.maintenance!.ingestPdf,
      parseDocuments: app.maintenance!.parseDocuments,
    },
    archiveOperation: (op, request, signal) =>
      executeMaintenance(app, op, request, signal),
  });
  const web = async (operation: string, request: unknown) => {
    const r = await fetch(`${http.origin}/api/v1/query/${operation}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ protocol_version: 1, request }),
    });
    expect(r.status).toBe(200);
    return ((await r.json()) as { result: unknown }).result;
  };
  try {
    const summaryRequest = { operation: "list-summary", request: { limit: 1 } };
    const summaries = parseIntakeBatchSummaryPage(
      await web("intake-batches", summaryRequest),
    );
    expect(summaries).toMatchObject({
      items: [{ batch_id: batch, counts: { hits: 1, created: 1 } }],
      next_cursor: null,
    });
    for (const [operation, request] of [
      ["intake-batches", { operation: "list", request: {} }],
      ["intake-batches", { operation: "get", request: { batch_id: batch } }],
      ["library-facets", { query: { intake_batch_ids: [batch] }, limit: 10 }],
      [
        "acquire-pdf-preview",
        {
          selector: {
            kind: "query",
            query: parseLibrarySearchRequest({
              query: { intake_batch_ids: [batch] },
            }).query,
            sort: "collected-desc",
            limit: 1,
          },
        },
      ],
    ] as const) {
      const expected = await web(operation, request);
      if (operation === "library-facets")
        expect(parseLibraryFacets(expected)).toEqual({
          collection_scope: "all",
          total: 1,
          coverage: { tags: 1, keywords: 1, subject_terms: 1 },
          tags: [{ tag_id: tagId, value: "能量", count: 1 }],
          keywords: [
            { value: "Energy", count: 1, tag: { tag_id: tagId, name: "能量" } },
          ],
          subject_terms: [{ value: "Physics", count: 1 }],
        });
      expect(await executeQuery(queryApp, operation, request)).toEqual(
        expected,
      );
    }
    const changed = await executeMaintenance(app, "intake-batch-rename", {
      batch_id: batch,
      label: "Renamed",
    });
    expect(changed).toMatchObject({ label: "Renamed", renamed: true });
    expect(
      await executeMaintenance(app, "intake-batch-rename", {
        batch_id: batch,
        label: null,
      }),
    ).toMatchObject({ label: "scope", renamed: false });
    const denied = await fetch(
      `${http.origin}/api/v1/maintenance/intake-batch-rename`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          protocol_version: 1,
          request: { batch_id: batch, label: "forbidden" },
        }),
      },
    );
    expect(denied.status).toBe(403);
    expect(
      parseIntakeBatchPage(
        await app.library.intakeBatches({ operation: "list", request: {} }),
      ).items[0]?.label,
    ).toBe("scope");
  } finally {
    await http.close();
    await queryApp.close();
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
});
