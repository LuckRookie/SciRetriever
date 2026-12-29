import { withActivity } from "../src/logging/activity.js";
import {
  queryProcessors,
  submitProcessor,
} from "../src/entry/processor-operations.js";
import { createTaskOperations } from "../src/entry/task-operations.js";
import { submitMetadataTask } from "../src/entry/metadata-task.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { executeQuery } from "../src/entry/query-operations.js";
import {
  EXTRACTION_SCHEMA_URI,
  extractionSpecHash,
} from "@sciretriever/contracts";
import { externalManifestFixture } from "./external-manifest-fixture.js";
import { citationLimitsSource } from "./citation-limits-fixture.js";
import { ParsingFailure } from "../src/parsing/ports.js";
import { processorFixture } from "./processor-fixture.js";
import { FIXTURE_DOI } from "../src/workbench/synthetic-fixture.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { createMcpServer } from "../src/mcp/server.js";
import { coreProcessingFixture } from "./core-processing-fixture.js";
import { createQueryApplication } from "../src/bootstrap/application.js";
import {
  libraryFullTextFixture,
  fullTextCatalogRows,
  FULL_TEXT_GLOBAL_EXPECTED,
} from "./library-fulltext-fixture.js";

async function connected(host: ReturnType<typeof createMcpServer>) {
  const [server, transport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "synthetic-client", version: "1" });
  await host.connect(server);
  await client.connect(transport);
  return client;
}
it("keeps previously requested work queued when its session-scoped MCP Application opens and closes", async () => {
  const env = await coreProcessingFixture({
    offline: true,
    analysisModel: false,
  });
  let host: ReturnType<typeof createMcpServer> | undefined;
  let client: Client | undefined;
  try {
    const job = await env.app.jobService!.create({
      target_kind: "selector",
      selector: {
        kind: "literatures",
        literature_ids: [env.parseRequest.literature_id],
      },
      goal: "pdf",
      policy_version: "mcp-no-restore",
      policy: { max_retries: 0 },
      idempotency_key: "mcp-no-restore",
    });
    await env.app.jobs!.requestStart(job.job_id);
    const target = (await env.app.jobs!.listTargets(job.job_id))[0]!;
    await env.app.close();
    host = createMcpServer({
      home: env.home,
      maintenance: true,
    });
    client = await connected(host);
    // This writes, so it constructs the real MCP-owned Application.
    const made = await client.callTool({
      name: "folders",
      arguments: { do: "create", name: "Made meanwhile" },
    });
    expect(made.isError, JSON.stringify(made)).not.toBe(true);
    const state = await client.callTool({
      name: "jobs",
      arguments: { job: job.job_id },
    });
    expect(state.isError, JSON.stringify(state)).not.toBe(true);
    expect(JSON.stringify(state.content)).toContain("排队");
    await client.close();
    await host.close();
    await env.reopen();
    expect((await env.app.jobs!.getJob(job.job_id))?.status).toBe("queued");
    expect(await env.app.jobs!.listAttempts(target.target_id)).toEqual([]);
    expect(env.parseCalls).toBe(0);
    expect(env.modelCalls).toBe(0);
  } finally {
    await client?.close();
    await host?.close();
    await env.close();
  }
});

/** As an Agent asks: a search remembers who asked for it. */
const submit = (...asked: Parameters<typeof submitMetadataTask>) =>
  withActivity({ actor: "mcp:synthetic-client" }, () =>
    submitMetadataTask(...asked),
  );

it("reads durable start requests through the task list and the task itself", async () => {
  const env = await coreProcessingFixture({
    offline: true,
    analysisModel: false,
  });
  const query = await createQueryApplication(env.home),
    tasks = createTaskOperations(env.app)!;
  try {
    const { job_id } = await env.app.processingTasks!.submit({
      schema_version: 1,
      idempotency_key: "mcp-start-marker",
      operations: [
        { operation: "parse-documents", request: env.rawParseRequest },
      ],
    });
    const asked = async (start_requested: boolean) => {
      expect(await tasks.read(job_id)).toMatchObject({ start_requested });
      expect(await query.taskRead!(job_id)).toMatchObject({ start_requested });
      expect(await executeQuery(query, "task-list", {})).toMatchObject({
        tasks: [{ job_id, start_requested }],
      });
    };
    await asked(false);
    await withActivity({ actor: "mcp:synthetic-client" }, () =>
      env.app.processingTasks!.start(job_id),
    );
    await vi.waitFor(
      async () =>
        expect((await env.app.processingTasks!.read(job_id)).job.status).toBe(
          "completed",
        ),
      { timeout: 20_000 },
    );
    await asked(true);
    expect(
      (await env.app.jobs!.listEvents(job_id)).filter(
        (e) => e.kind === "task-start-requested",
      ),
    ).toMatchObject([{ payload: { actor: "mcp:synthetic-client" } }]);
  } finally {
    await query.close();
    await env.close();
  }
});

it("expands citations to source exhaustion with nullable run budgets", async () => {
  const source = citationLimitsSource();
  const env = await coreProcessingFixture({
    offline: true,
    analysisModel: false,
    metadata: { reference_query_ports: [source.port] },
  });
  try {
    const reports: string[] = [];
    for (const result_limit of [200, null]) {
      const { job_id } = await submit(
        env.app,
        {
          kind: "citation",
          seed_literature_ids: [env.parseRequest.literature_id],
          ...{ direction: "references", max_depth: 1, result_limit },
        },
        { start: true },
      );
      await vi.waitFor(async () =>
        expect((await env.app.processingTasks!.read(job_id)).job.status).toBe(
          "completed",
        ),
      );
      const detail = await env.app.processingTasks!.read(job_id);
      expect(detail.job.selector).toMatchObject({
        request: {
          operations: [
            {
              request: {
                ...{ max_depth: 1, result_limit },
                providers: [{ scan_limit: null }],
              },
            },
          ],
        },
      });
      const report = (
        detail.results[0] as {
          result: { discovery_run_id: string; result_count: number };
        }
      ).result;
      expect(report.result_count).toBe(source.count);
      expect(
        await env.app.database.getDiscovery(report.discovery_run_id),
      ).toMatchObject({
        run: { max_depth: 1, result_limit },
        providers: [{ provider_name: "crossref", scan_limit: null }],
        source_results: [{ outcome: "EXHAUSTED" }],
      });
      reports.push(report.discovery_run_id);
    }
    expect(new Set(reports).size).toBe(2);
    expect(source.stats).toEqual({
      opens: 2,
      pulls: 2 * (source.count + 1),
      exhausted: 2,
    });
  } finally {
    await env.close();
  }
});

it("accepts large metadata budgets and rejects unsafe integers before durable submission", async () => {
  const open = vi.fn(() => ({
    pull_raw_item: () => null,
    convert_raw_item: () => ({ observations: [], relations: [] }),
  }));
  const env = await coreProcessingFixture({
    offline: true,
    analysisModel: false,
    metadata: {
      topic_search_ports: [
        { provider_name: "crossref", open_topic_search: open },
      ],
      lookup_ports: [{ provider_name: "crossref", open_lookup: open }],
      reference_query_ports: [
        { provider_name: "crossref", open_reference_query: open },
      ],
    },
  });
  try {
    const papers = [env.parseRequest.literature_id],
      citation = {
        ...{ kind: "citation", seed_literature_ids: papers },
        ...{ direction: "both", max_depth: 1, result_limit: 50000 },
      },
      cases = [
        { kind: "topic", query: "synthetic", year_from: null, year_to: null },
        { kind: "lookup", literature_ids: papers },
        citation,
      ];
    for (const input of cases) {
      const { job_id } = await submit(
        env.app,
        { ...input, scan_limit: 50000 },
        { start: true },
      );
      await vi.waitFor(async () => {
        expect((await env.app.jobs!.getJob(job_id))!.status).toBe("completed");
      });
      expect((await env.app.jobs!.getJob(job_id))!.selector).toMatchObject({
        request: {
          operations: [
            {
              operation: "acquire-metadata",
              request: {
                ...(input === citation && { result_limit: 50000 }),
                providers: [{ source: "crossref", scan_limit: 50000 }],
              },
            },
          ],
        },
      });
    }
    const create = (result_limit: number) =>
        executeMaintenance(env.app, "task-create", {
          kind: "metadata",
          idempotency_key: `citation-budget-${result_limit}`,
          request: {
            ...{ ...citation, result_limit },
            providers: [{ source: "crossref", scan_limit: 50000 }],
          },
        }),
      { job_id } = (await create(50000)) as { job_id: string };
    expect((await env.app.jobs!.getJob(job_id))!.selector).toMatchObject({
      request: { operations: [{ request: { result_limit: 50000 } }] },
    });
    const submitted = vi.spyOn(env.app.processingTasks!, "submit");
    const opened = open.mock.calls.length;
    try {
      for (const limit of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        for (const input of cases)
          await expect(
            submit(env.app, { ...input, scan_limit: limit }),
          ).rejects.toMatchObject({ name: "ContractValidationError" });
        await expect((async () => create(limit))()).rejects.toMatchObject({
          name: "ContractValidationError",
        });
      }
      expect(submitted).not.toHaveBeenCalled();
      expect(open).toHaveBeenCalledTimes(opened);
    } finally {
      submitted.mockRestore();
    }
    expect(env.parseCalls).toBe(0);
    expect(env.modelCalls).toBe(0);
  } finally {
    await env.close();
  }
});
it("counts papers with a full text and versions with a primary PDF, and writes nothing", async () => {
  const f = await libraryFullTextFixture(),
    query = await createQueryApplication(f.home);
  try {
    const before = fullTextCatalogRows(f.home);
    expect(
      await executeQuery(query, "library-counts", {
        query: { collection_scope: "all" },
      }),
    ).toEqual({ ...FULL_TEXT_GLOBAL_EXPECTED, collection_scope: "all" });
    expect(f.modelCalls).toBe(0);
    expect(fullTextCatalogRows(f.home)).toEqual(before);
  } finally {
    await query.close();
    await f.close();
  }
});

describe("work and reads behind the tools", () => {
  // Reached 2.6 s under Full (36/12) load, too close to the 5 s default.
  it("exposes a failed raw parsing attempt and completes the same task after repair and explicit retry", async () => {
    const env = await coreProcessingFixture({ analysisModel: false });
    env.setParseHook(async () => {
      throw new ParsingFailure("parser-unavailable");
    });
    const read = (job_id: string) => env.app.processingTasks!.read(job_id);
    try {
      const job = await env.app.jobService!.create({
        target_kind: "selector",
        selector: {
          kind: "literatures",
          literature_ids: [env.parseRequest.literature_id],
        },
        goal: "parser",
        policy_version: "fixture",
        policy: { max_retries: 0 },
        idempotency_key: "raw-parser-failure",
      });
      await env.app.taskService!.runJob(job.job_id);
      const failure = {
        failure: {
          code: "completion-parsing-failed",
          reason: expect.any(String),
          action: expect.any(String),
        },
      };
      expect(await read(job.job_id)).toMatchObject({
        job: { status: "completed" },
        targets: [{ stage: "skipped" }],
        skipped: [failure],
        failures: [failure],
      });
      expect(env.parseCalls).toBe(1);
      const detail = await env.app.library.detail(
        env.parseRequest.literature_id,
      );
      env.setText(
        `# ${detail.literature.metadata.title}\n\nThe fixture studies spectroscopy.\n\n# References\n\n1. Fixture reference.\n`,
      );
      env.setParseHook(async () => {});
      await env.reopen();
      await env.app.processingTasks!.control(job.job_id, "retry");
      await env.app.processingTasks!.start(job.job_id, "retry");
      // Retry is accepted before its durable task finishes. Use the same
      // asynchronous completion budget as the other MCP task tests.
      await vi.waitFor(
        async () => {
          const state = await env.app.processingTasks!.read(job.job_id);
          expect(state.targets[0]?.stage, JSON.stringify(state)).toBe(
            "completed",
          );
          expect(state.job.status).toBe("completed");
        },
        { timeout: 20_000 },
      );
      const target = (await env.app.jobs!.listTargets(job.job_id))[0]!;
      expect(await env.app.jobs!.listAttempts(target.target_id)).toHaveLength(
        2,
      );
      expect(
        await env.app.library.detail(env.parseRequest.literature_id),
      ).not.toHaveProperty("content");
      expect(await read(job.job_id)).toMatchObject({
        job: { status: "completed" },
        targets: [{ stage: "completed" }],
        failures: [failure],
      });
      expect(env.parseCalls).toBe(2);
      expect(env.modelCalls).toBe(0);
      await expect(
        (async () => env.app.processingTasks!.control(job.job_id, "retry"))(),
      ).rejects.toThrow();
    } finally {
      await env.close();
    }
  }, 30000);
  it("uses the production graph for parse, identity, summary and snapshot synthesis", async () => {
    const env = await processorFixture();
    env.setText(`# Article\nDOI: ${FIXTURE_DOI}\nA synthetic finding.`);
    const submit = async (idempotency_key: string, operation: object) => {
      const { job_id } = await env.app.processingTasks!.submit({
        ...{ schema_version: 1, idempotency_key, operations: [operation] },
      });
      await env.app.processingTasks!.start(job_id);
      return wait(job_id);
    };
    const wait = async (job: string) => {
      await vi.waitFor(
        async () =>
          expect((await env.app.processingTasks!.read(job)).job.status).toBe(
            "completed",
          ),
        { timeout: 20_000 },
      );
      return env.app.processingTasks!.read(job);
    };
    try {
      const parsedTask = await submit("mcp-parse", {
        operation: "parse-documents",
        request: env.rawParseRequest,
      });
      expect(parsedTask.results).toHaveLength(1);
      expect(parsedTask.results).toMatchObject([
        {
          result: { draft: { status: "formed", default_text_level: "draft" } },
        },
      ]);
      expect(
        (
          await env.app.documentRead.default({
            literature_id: env.parseRequest.literature_id,
            asset_id: env.asset.asset_id,
            asset_sha256: env.asset.sha256,
          })
        ).default,
      ).not.toBeNull();
      await env.build(env.parseRequest);
      const parseCalls = env.parseCalls;
      env.setModel((input) => {
        if (input.purpose)
          return {
            outcome: "completed",
            title: "Synthetic finding",
            statements: [
              {
                statement_id: "s1",
                category: "finding",
                epistemic: "reported",
                text: "A synthetic finding.",
                conditions: [],
                quantity: null,
                evidence_segment_ids: [input.segments![0]!.segment_id],
              },
            ],
          };
        if (Array.isArray(input.candidates))
          return {
            claims: [
              {
                text: "A synthetic synthesis.",
                source_ids: (input.candidates as { id: string }[]).map(
                  (c) => c.id,
                ),
              },
            ],
          };
        const segment = input.segments!.find((s) => s.text.includes("DOI:"))!;
        return {
          document_kind: "article",
          fields: [
            {
              field: "doi",
              value: FIXTURE_DOI,
              quote: `DOI: ${FIXTURE_DOI}`,
              segment_id: segment.segment_id,
            },
          ],
        };
      });
      await submit("mcp-identity", {
        operation: "assess-article-identity",
        request: await env.identityRequest(),
      });
      expect(
        await env.app.library.detail(env.parseRequest.literature_id),
      ).toMatchObject({
        primary_pdf: { article_identity_status: "match-supported" },
      });
      const run = async (
        key: string,
        processor: string,
        spec: object,
        inputs: object[],
      ) => {
        const { job_id: job } = (await submitProcessor(
          env.app,
          {
            ...{ schema_version: 1, idempotency_key: key, name: key },
            processor: { id: processor, version: "2" },
            ...{ spec, inputs },
          },
          true,
        )) as { job_id: string };
        await wait(job);
        // Background work started here can outlast the 1 s poll default under Full load.
        await expect
          .poll(
            async () => (await env.app.processorRead!.collections(job)).length,
            { timeout: 20_000 },
          )
          .toBe(1);
        const collections = await env.app.processorRead!.collections(job);
        expect(collections).toHaveLength(1);
        const collection = (await env.app.processorRead!.collection(
          String(collections[0]!.collection_id),
        ))!;
        const ref = collection.members[0]!.result!;
        const saved = await queryProcessors(env.app, "read", {
          result_id: ref.result_id,
        });
        expect(saved).toMatchObject({
          ref,
          result: {
            content: {
              kind: "report",
              claims: [{ sources: expect.any(Array) }],
            },
          },
        });
        return ref;
      };
      for (const purpose of ["overview", "detailed"])
        await run(`mcp-${purpose}`, "summary", { purpose, question: null }, [
          { kind: "literature", literature_id: env.parseRequest.literature_id },
        ]);
      const snapshot = await env.app.snapshots.create({
        kind: "literatures",
        literature_ids: [env.parseRequest.literature_id],
      });
      const synthesis = await run(
        "mcp-synthesis",
        "knowledge-synthesis",
        { question: "What was found?", policy: "require-all" },
        [{ kind: "snapshot", snapshot_id: snapshot.snapshot_id }],
      );
      const before = env.modelCalls;
      const evidence = (await queryProcessors(env.app, "evidence", {
        ...{ kind: "result", ...synthesis },
        ...{ record_id: "claim0", pointer: "/text" },
      })) as unknown as { evidence: unknown[] };
      expect(evidence.evidence).not.toHaveLength(0);
      expect(env.modelCalls).toBe(before);
      expect(env.parseCalls).toBe(parseCalls);
    } finally {
      await env.close();
    }
  }, 60000);

  it("keeps query mode read-only and reports invalid calls without opening maintenance or leaking exception details", async () => {
    const env = await coreProcessingFixture();
    const maintenance = vi.fn(async () => env.app);
    const queryFactory = () => createQueryApplication(env.home);
    const host = createMcpServer({
      applicationFactory: maintenance,
      queryFactory,
    });
    const client = await connected(host);
    try {
      const tools = (await client.listTools()).tools;
      const documentRead = tools.find(
        (tool) => tool.name === "document_read",
      )!.description!;
      for (const word of ["describe", "outline", "layers", "slice"])
        expect(documentRead).toContain(word);
      const documentInspect = tools.find(
        (tool) => tool.name === "document_inspect",
      )!.description!;
      for (const word of [
        "draft|proofread",
        "segments",
        "draft-differences",
        "reference-texts",
      ])
        expect(documentInspect).toContain(word);
      expect(tools.some((t) => t.name === "create_extraction")).toBe(false);
      const miss = await client.callTool({
        name: "find",
        arguments: { query: "No matching material", limit: 10 },
      });
      expect(miss.isError).not.toBe(true);
      expect(maintenance).not.toHaveBeenCalled();
      expect(env.parseCalls).toBe(0);
      expect(env.modelCalls).toBe(0);
      expect(
        (await client.callTool({ name: "create_extraction", arguments: {} }))
          .isError,
      ).toBe(true);
      expect(
        (
          await client.callTool({
            name: "read",
            arguments: { paper: "invalid", secret: "never echo" },
          })
        ).isError,
      ).toBe(true);
      expect(maintenance).not.toHaveBeenCalled();
      const [base, input, sub] = JSON.parse(
        `[{"schema_version":1,"spec_id":"ro.spec","spec_version":"1","record_meaning":"obs","output_schema":{"$schema":"${EXTRACTION_SCHEMA_URI}","type":"object","properties":{"v":{"type":"string"}},"required":["v"],"additionalProperties":false},"field_instructions":[],"inclusion_rules":[],"missing_value_rules":[],"evidence_policy":{"field_granularity":"file","required_pointers":"record-root","cross_input_relation":"optional"},"required_capabilities":["material-file-v1"]},{"input_id":"s1","literature_id":"${env.parseRequest.literature_id}","asset_id":"${env.asset.asset_id}","asset_sha256":"${env.asset.sha256}","document_version_id":null},{"schema_version":1,"submission_key":"k1","batch_id":"b1","records":[],"relations":[],"coverage":[{"input_id":"s1","status":"processed-no-records","reason":null}],"producer":{"method_id":"m","method_version":"1","usage":{}}}]`,
      );
      const specIn = { ...base, spec_sha256: await extractionSpecHash(base) };
      const { spec, manifest } = await externalManifestFixture(
        env.app.documentRead,
        { spec: specIn, inputs: [input] },
      );
      const d = env.app.extractionDelivery;
      const op = await d.create({ caller_id: "ro", spec, manifest });
      const acc = await d.submit({ ...sub, operation_id: op.operation_id });
      const rw = createMcpServer({
        maintenance: true,
        applicationFactory: async () => env.app,
        queryFactory,
      });
      const wc = await connected(rw);
      try {
        for (const [name, key, hit] of [
          ["read_extraction", "operation_id", op.operation_id],
          ["read_extraction_receipt", "receipt_id", acc.receipt.receipt_id],
        ] as const) {
          expect(tools.some((t) => t.name === name)).toBe(true);
          for (const val of [hit, "missing", "!bad!"]) {
            const req = { name, arguments: { [key]: val } };
            expect(await client.callTool(req)).toEqual(await wc.callTool(req));
          }
        }
      } finally {
        await Promise.all([wc.close(), rw.close()]);
      }
      expect(maintenance).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await host.close();
      await env.close();
    }
  });
});
