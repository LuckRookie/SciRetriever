import { executeQuery } from "../src/entry/query-operations.js";
import { submitMetadataTask } from "../src/entry/metadata-task.js";
import { DatabaseSync } from "node:sqlite";
import { citationLimitsSource } from "./citation-limits-fixture.js";
import { withActivity } from "../src/logging/activity.js";
const runMetadataTask: typeof runMetadataTaskInternal = (...args) =>
  withActivity({ actor: "cli:test" }, () => runMetadataTaskInternal(...args));
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  parseMetadataObservation,
  parseLiteratureId,
  parseMetaLiteratureId,
  parseSourceStatistics,
  parseTaskSourceResults,
} from "@sciretriever/contracts";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { createTaskReader } from "../src/entry/task-read.js";
import { runMetadataTask as runMetadataTaskInternal } from "../src/entry/metadata-task.js";
import { startQueryOnlyHttp } from "../src/workbench/http.js";
import { networkRequestDispatched } from "../src/network/request-activity.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
it("reads identical metadata task summaries and source statistics over HTTP and MCP without reopening a provider", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-source-parity-"));
  const open = vi.fn(() => {
    let delivered = false;
    return {
      pull_raw_item() {
        networkRequestDispatched();
        if (delivered) return null;
        delivered = true;
        return { raw_item: null, source_exhausted_after: true };
      },
      convert_raw_item() {
        return {
          observations: [
            parseMetadataObservation({
              source_type: null,
              source_type_mapping_version: null,
              observation_id: randomUUID(),
              provenance: {
                provenance_id: randomUUID(),
                source_kind: "metadata-provider",
                source_name: "crossref",
                source_record_id: "synthetic",
                observed_at: new Date().toISOString(),
                input_sha256: "a".repeat(64),
                parameters_sha256: null,
              },
              metadata: FIXTURE_LITERATURE.metadata,
              version_role: "published",
              version_links: [],
              declared_keywords: [],
              reference_texts: [],
              reference_count: null,
              cited_by_count: null,
              asset_hints: [],
            }),
          ],
          relations: [],
        };
      },
    };
  });
  const app = await createApplication(home, {
    metadata: {
      topic_search_ports: [
        { provider_name: "crossref", open_topic_search: open },
      ],
      lookup_ports: [{ provider_name: "crossref", open_lookup: open }],
    },
  });
  const query = await createQueryApplication(home);
  const web = await startQueryOnlyHttp({ application: query });
  const http = async (operation: string, request: unknown) => {
    const res = await fetch(web.origin + "/api/v1/query/" + operation, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ protocol_version: 1, request }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { result: unknown }).result;
  };
  try {
    const job = await runMetadataTask(app, {
      kind: "topic",
      query: "synthetic",
      year_from: null,
      year_to: null,
    });
    const taskOf = (job_id: string) => createTaskReader(app.jobs!).read(job_id);
    const expected = parseTaskSourceResults(
      (await taskOf(job.job_id)).source_results,
    );
    const args = { job_id: job.job_id };
    for (const raw of [
      await http("task-run", args),
      await executeQuery(query, "task-run", args),
    ])
      expect(
        parseTaskSourceResults(
          (raw as { source_results: unknown }).source_results,
        ),
      ).toEqual(expected);
    const records = [];
    for (const raw of [
      await http("source-statistics", { range: "all" }),
      await executeQuery(query, "source-statistics", { range: "all" }),
    ]) {
      const { as_of, ...rest } = parseSourceStatistics(raw);
      expect(Date.parse(as_of)).not.toBeNaN();
      records.push(rest);
    }
    expect(records[1]).toEqual(records[0]);
    expect(open).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(expected)).not.toMatch(
      /https|authorization|cookie|headers|token/,
    );
    expect(
      (await http("source-statistics", { range: "last-30-days" })) as unknown,
    ).toMatchObject({ history: "recorded-only" });
    /** Begun as an Agent does, then read when it is done. */
    const done = async (request: unknown) => {
      const begun = await withActivity({ actor: "mcp:test" }, () =>
        submitMetadataTask(app, request, { start: true }),
      );
      return vi.waitFor(
        async () => {
          const task = await taskOf(begun.job_id);
          expect(task.job.status).toBe("completed");
          return { begun, source_results: task.source_results };
        },
        { timeout: 20_000 },
      );
    };
    expect(
      await done({
        kind: "topic",
        query: "synthetic",
        year_from: null,
        year_to: null,
        providers: [{ source: "crossref", scan_limit: 50000 }],
      }),
    ).toMatchObject({
      begun: {
        scan_limit: 50000,
        providers: [{ provider_name: "crossref", scan_limit: 50000 }],
      },
      source_results: { metadata: { returned: 1, merged: 1 } },
    });
    const literatureId = (
      await app.database.findLiteratureByIdentifiers(
        FIXTURE_LITERATURE.metadata.identifiers,
      )
    )[0]!.literature_id;
    expect(
      await done({
        kind: "lookup",
        literature_ids: [literatureId],
        scan_limit: 50000,
      }),
    ).toMatchObject({
      source_results: {
        metadata: {
          records: [{ purpose: "lookup", requested: true, result: "hit" }],
        },
      },
    });
  } finally {
    await web.close();
    await query.close();
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it("keeps citation limits null through execution, stored Runs and read-only task reports", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-citation-mcp-"));
  const source = citationLimitsSource();
  const app = await createApplication(home, {
    metadata: { reference_query_ports: [source.port] },
    indexRefreshIntervalMs: null,
  });
  await app.database.putLiterature(FIXTURE_LITERATURE);
  const jobId = (
    await withActivity({ actor: "mcp:test" }, () =>
      submitMetadataTask(
        app,
        {
          kind: "citation",
          seed_literature_ids: [FIXTURE_LITERATURE.literature_id],
          direction: "references",
          max_depth: 1,
          result_limit: null,
        },
        { start: true },
      ),
    )
  ).job_id;
  await vi.waitFor(async () => {
    expect((await app.processingTasks!.read(jobId)).job.status).toBe(
      "completed",
    );
  });
  const detail = await app.processingTasks!.read(jobId);
  const first = (
    detail.results[0] as {
      result: { discovery_run_id: string; result_count: number };
    }
  ).result;
  const report = {
    job_id: jobId,
    discovery_run_id: first.discovery_run_id,
    result_count: first.result_count,
  };
  expect(report.result_count).toBe(source.count);
  expect(source.stats).toEqual({
    opens: 1,
    pulls: source.count + 1,
    exhausted: 1,
  });
  const db = new DatabaseSync(join(home, "catalog.sqlite"), { readOnly: true });
  try {
    expect(
      db
        .prepare(
          "SELECT max_depth,result_limit FROM citation_discovery_inputs WHERE discovery_run_id=?",
        )
        .get(report.discovery_run_id),
    ).toEqual({ max_depth: 1, result_limit: null });
    expect(
      db
        .prepare(
          "SELECT scan_limit FROM discovery_run_providers WHERE discovery_run_id=?",
        )
        .get(report.discovery_run_id),
    ).toEqual({ scan_limit: null });
  } finally {
    db.close();
  }
  const query = await createQueryApplication(home);
  const web = await startQueryOnlyHttp({ application: query });
  try {
    const response = await fetch(web.origin + "/api/v1/query/task-run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        protocol_version: 1,
        request: { job_id: report.job_id },
      }),
    });
    expect(response.status).toBe(200);
    const http = (await response.json()) as { result: unknown };
    expect(http).toMatchObject({
      result: {
        job: { status: "completed" },
        source_results: { metadata: { returned: source.count } },
      },
    });
    expect(await createTaskReader(app.jobs!).read(report.job_id)).toMatchObject(
      {
        job: {
          selector: {
            request: {
              operations: [
                {
                  request: {
                    max_depth: 1,
                    result_limit: null,
                    providers: [{ scan_limit: null }],
                  },
                },
              ],
            },
          },
        },
      },
    );
    expect(source.stats).toEqual({
      opens: 1,
      pulls: source.count + 1,
      exhausted: 1,
    });
  } finally {
    await web.close();
    await query.close();
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it.each([
  { result_limit: 2, scan_limit: null, max_depth: 1, expected: 2 },
  { result_limit: null, scan_limit: 2, max_depth: 1, expected: 2 },
  { result_limit: null, scan_limit: null, max_depth: 0, expected: 0 },
])(
  "retains run-wide explicit caps and zero depth with $result_limit/$scan_limit/$max_depth",
  async ({ result_limit, scan_limit, max_depth, expected }) => {
    const home = await mkdtemp(
      join(tmpdir(), "sciretriever-citation-explicit-"),
    );
    const source = citationLimitsSource();
    const app = await createApplication(home, {
      metadata: { reference_query_ports: [source.port] },
      indexRefreshIntervalMs: null,
    });
    try {
      await app.database.putLiterature(FIXTURE_LITERATURE);
      const secondId = parseLiteratureId(randomUUID());
      await app.database.putLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: secondId,
        meta_literature_id: parseMetaLiteratureId(randomUUID()),
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title: "Second synthetic seed",
          identifiers: [{ namespace: "doi", value: "10.5555/second-seed" }],
        },
      });
      const report = await app.citations.run({
        origin: "cli",
        seed_literature_ids: [FIXTURE_LITERATURE.literature_id, secondId],
        direction: "references",
        max_depth,
        result_limit,
        providers: [{ provider_name: "crossref", scan_limit }],
      });
      expect(report.result_count).toBe(expected);
      expect(source.stats).toEqual({
        opens: max_depth === 0 ? 0 : 1,
        pulls: expected,
        exhausted: 0,
      });
      expect(
        await app.database.getDiscovery(report.discovery_run_id),
      ).toMatchObject({
        run: { max_depth, result_limit },
        providers: [{ scan_limit }],
      });
    } finally {
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);
