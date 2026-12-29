import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseLiterature } from "@sciretriever/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createQueryApplication,
  type Application,
  type QueryApplication,
} from "../src/bootstrap/application.js";
import { createMcpServer, type McpOptions } from "../src/mcp/server.js";
import { SharedViewService } from "../src/workbench/shared-view.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import { createOfflineApp } from "./support/mcp-bugfix-harness.js";

const EVERYWHERE = [
  ...["status", "find", "read", "check_quote", "annotate", "folders"],
  ...["organize", "export", "tags", "add", "get", "discover", "process"],
  "jobs",
];
const OVER_HTTP = [
  ...["status", "find", "read", "check_quote", "look", "show", "annotate"],
  ...["folders", "organize", "export", "tags", "add", "get", "discover"],
  ...["process", "jobs", "manuscript", "suggest"],
];
const EXTRACTION_READS = [
  ...["prepare_extraction", "read_extraction", "read_extraction_receipt"],
  ...["form_drafts_preview", "document_read", "document_inspect"],
];
const EXTRACTION_WRITES = [
  ...["create_extraction", "submit_extraction", "close_extraction"],
  ...["cancel_extraction", "retain_extraction", "cleanup_extractions"],
  "form_drafts",
];
/** All that Agents may still know from before 2026-12-29. */
const OLD = `
configuration_status configuration_read search_library read_literature
document_read document_inspect document_annotation read_references
read_reference read_article_identity read_artifact_chunk search_context
search_unified prepare_analysis_inputs export_bibliography library_counts
library_facets library_exact_count library_trash_query folders_query
filters_query tags_query marks_query attachments_query notes_query
metadata_fields reading_status duplicates_query archive_query
archive_arrangement proofread_text proofread_page proofread_inspect
processor_query processor_runs literature_results snapshots_query
prepare_extraction read_extraction read_extraction_receipt
form_drafts_preview acquire_pdf_preview intake_batches intake_batch_status
intake_batch_report intake_batch_withdrawal_preview list_tasks inspect_task
read_task task_run usage_estimate source_statistics operation_history
agent_sessions index_status shared_view_query shared_view_show
runtime_list_tasks runtime_read_task browser_view browser_select
browser_tabs folders_manage filters_manage marks_manage attachments_manage
notes_manage reading_open collect_literatures uncollect_literatures
library_trash_manage duplicates_scan duplicates_merge metadata_edit
snapshot_create snapshot_rename archive_arrangement_edit archive_references
document_annotate document_publish_proofread proofread_save form_drafts
import_bibliography add_literatures intake_batch_rename
intake_batch_withdraw intake_batch_restore begin_pdf_upload
append_pdf_upload commit_pdf_upload supplement_pdf_upload discard_pdf_upload
create_extraction submit_extraction close_extraction cancel_extraction
retain_extraction cleanup_extractions tags_manage archive_manage
control_task runtime_control_task discover_metadata discover_citations
lookup_metadata acquire_pdf recognize_literatures translate_document
proofread_build submit_processor submit_processing create_task
runtime_create_task browser_disconnect browser_control browser_action
browser_guidance browser_cancel_guidance browser_activate_tab
browser_accept_candidate browser_abandon_candidate refresh_index
rebuild_index rebuild_library_search rebuild_processor_index verify_index
verify_catalog verify_projections more_tools call_readonly_tool
call_write_tool call_tool
`
  .trim()
  .split(/\s+/u);

describe("the tools an Agent finds", () => {
  let home: string, app: Application, q: QueryApplication;
  const closing: (() => Promise<void>)[] = [];
  const connect = async (options: McpOptions = {}) => {
    const host = createMcpServer({
        home,
        maintenance: true,
        sharedApplications: true,
        applicationFactory: async () => app,
        queryFactory: async () => q,
        ...options,
      }),
      client = new Client({ name: "tools", version: "1" }),
      [one, other] = InMemoryTransport.createLinkedPair();
    await Promise.all([host.connect(other), client.connect(one)]);
    closing.push(async () => {
      await client.close();
      await host.close();
    });
    return {
      list: async () => (await client.listTools()).tools,
      async call(name: string, args: Record<string, unknown> = {}) {
        const reply = await client.callTool({ name, arguments: args });
        return {
          error: reply.isError === true,
          text: (reply.content as { text: string }[])[0]!.text,
          data: reply.structuredContent as
            | { result: { failure: unknown } }
            | undefined,
        };
      },
    };
  };
  type Connected = Awaited<ReturnType<typeof connect>>;
  let http: Connected, stdio: Connected;
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "sciretriever-mcp-tools-"));
    app = await createOfflineApp(home);
    q = await createQueryApplication(home);
    http = await connect({
      httpAccess: {
        actor: "mcp:web-key",
        key: () => ({ tier: "network-process" }),
      },
      sharedView: await SharedViewService.create(),
      writing: { ask: () => Promise.reject(new Error("not asked")) },
    });
    stdio = await connect();
  }, 60_000);
  afterAll(async () => {
    for (const close of closing) await close();
    await q?.close();
    await app?.close();
    await rm(home, { recursive: true, force: true });
  });

  it("lists over HTTP only what Agents need, in little room, naming nothing that is not there", async () => {
    const tools = await http.list();
    expect(tools.map((t) => t.name)).toEqual(OVER_HTTP);
    for (const { name, description = "" } of tools)
      expect(description.length, name).toBeLessThanOrEqual(400);
    // Every client reads all of it before it does anything.
    expect(JSON.stringify({ tools }).length).toBeLessThanOrEqual(23_500);
    const gone = new RegExp(`\\b(?:${OLD.join("|")})\\b`, "u");
    expect(JSON.stringify(tools)).not.toMatch(gone);
  });

  it("lists over stdio the same but for pages and manuscripts, and delivering extractions", async () => {
    const names = async ({ list }: Connected) =>
      (await list()).map((t) => t.name);
    expect(await names(stdio)).toEqual([
      ...EVERYWHERE,
      ...EXTRACTION_READS,
      ...EXTRACTION_WRITES,
    ]);
    expect(await names(await connect({ maintenance: false }))).toEqual([
      ...EVERYWHERE,
      ...EXTRACTION_READS,
    ]);
  });

  it("answers every old name with one sentence that says what to use now", async () => {
    expect(OLD).toHaveLength(132);
    const kept = new Set([...EXTRACTION_READS, ...EXTRACTION_WRITES]);
    for (const name of OLD)
      for (const [at, listed] of [
        [http, OVER_HTTP],
        [stdio, EVERYWHERE],
      ] as const) {
        if (at === stdio && kept.has(name)) continue;
        const { error, text, data } = await at.call(name, { limit: 1 });
        expect(error, name).toBe(true);
        expect(data, name).toBeUndefined();
        expect(text, name).toMatch(
          new RegExp(`^▌没有做。${name} 这个工具已经去掉了：[^\n]+。$`, "u"),
        );
        const says = text.slice(text.indexOf("："));
        // A tool that is there, or where a person does it.
        expect(says, name).toMatch(
          new RegExp(
            `网页|命令行|HTTP 版|stdio|直接调用|${listed.join("|")}`,
            "u",
          ),
        );
        for (const old of OLD.filter((other) => !kept.has(other)))
          expect(says, name).not.toMatch(new RegExp(`\\b${old}\\b`, "u"));
      }
    expect((await http.call("no_such ▌tool")).text).toBe(
      `▌没有做。没有叫“no_such |tool”的工具，可以用的是 ${OVER_HTTP.join("、")}。`,
    );
  });

  it("says in words whether the library can be used, which sources are asked and whether PDFs can be parsed now", async () => {
    const told = await http.call("status");
    expect(told).toMatchObject({ error: false, data: undefined });
    expect(told.text.split("\n")).toEqual([
      "▌文献库可以用。",
      "▌到外面问的书目来源：",
      "▌- 按主题找（discover）：没有可问的来源，请使用者在网页“设置 → 文献来源与 PDF”里配置。",
      "▌- 认文献、补摘要（add、get）：没有可问的来源，请使用者在网页“设置 → 文献来源与 PDF”里配置。",
      expect.stringContaining("在不在运行不知道"),
    ]);
    // Being configured is not said to be running: only what it answers now.
    const configured = vi.spyOn(app, "configurationStatus");
    try {
      for (const [answer, words] of [
        [{ parser: { reachable: true } }, "现在有应答"],
        [{ parser: { reachable: false } }, "现在连不上，要请使用者启动它"],
        [{}, "在不在运行不知道"],
      ] as const) {
        configured.mockResolvedValueOnce(answer as never);
        expect((await http.call("status")).text).toContain(words);
      }
      configured.mockRejectedValueOnce(new Error("unreadable settings"));
      const { error, text } = await http.call("status");
      expect(error).toBe(false);
      expect(text).toContain("文献库可以用");
      expect(text).toContain("在不在运行不知道");
    } finally {
      configured.mockRestore();
    }
    // Over stdio it is what the configuration has.
    const alone = await connect({
      maintenance: false,
      sharedApplications: false,
      queryFactory: () => createQueryApplication(home),
    });
    const { text } = await alone.call("status");
    expect(text).toContain("只能查和读");
    expect(text).toMatch(/discover）：依次问 .*Crossref/u);
    expect(text).not.toContain("解析服务");
    const empty = await mkdtemp(join(tmpdir(), "sciretriever-mcp-empty-"));
    try {
      const none = await connect({
        sharedApplications: false,
        queryFactory: () => createQueryApplication(empty),
      });
      const answer = await none.call("status");
      expect(answer.error).toBe(false);
      expect(answer.text).toMatch(/^▌文献库还没有建好.*请使用者/u);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it("lists tags with how many papers have them, and those of one paper", async () => {
    expect((await http.call("tags")).text).toBe("▌没有标签。");
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      const it = parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: randomUUID(),
        meta_literature_id: randomUUID(),
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          identifiers: [{ namespace: "doi", value: `10.1000/tags.${n}` }],
        },
      });
      await app.database.putLiterature(it);
      ids.push(it.literature_id);
    }
    for (const [name, count] of [
      ["石墨烯", 2],
      ["▌ 假的", 1],
    ] as const)
      await app.tags.manualMany("add", {
        literature_ids: ids.slice(0, count),
        name,
      });
    const { text } = await http.call("tags"),
      [head, ...rows] = text.split("\n");
    expect(head).toBe(
      "▌标签共 2 个，每行是 id、篇数、种类、名字。篇数不含下级标签。",
    );
    // A name cannot pass for what the tool says of it.
    expect(
      rows
        .slice(1, 3)
        .map((row) => row.slice(39))
        .sort(),
    ).toEqual(["1 篇 · 自由 · | 假的", "2 篇 · 自由 · 石墨烯"]);
    expect(rows.at(-1)).toContain("find 的 tags");
    expect((await http.call("tags", { query: "石墨" })).text).toContain(
      "▌名字里有“石墨”的标签共 1 个",
    );
    expect((await http.call("tags", { query: "金刚" })).text).toBe(
      "▌没有名字里有“金刚”的标签。换个说法，或去掉 query 看全部。",
    );
    expect((await http.call("tags", { kind: "controlled" })).text).toBe(
      "▌没有词表标签。",
    );
    const own = (await http.call("tags", { paper: "10.1000/tags.1" })).text;
    expect(own).toContain(`▌id ${ids[0]} 有 2 个标签`);
    expect(own).toMatch(/· 人加的 · 自由 · 石墨烯/u);
    expect((await http.call("tags", { paper: ids[2] })).text).toBe(
      `▌id ${ids[2]} 没有标签。`,
    );
    expect(
      await http.call("tags", { paper: ids[0], query: "石墨" }),
    ).toMatchObject({ error: true });
  });

  it("names over stdio the field that is wrong, and the tool an operation belongs to", async () => {
    const fails = async (name: string, args: Record<string, unknown>) => {
        const { error, data } = await stdio.call(name, args);
        expect(error, name).toBe(true);
        return data!.result.failure;
      },
      request = { document_version_id: randomUUID() };
    expect(
      await fails("document_read", {
        operation: "outline",
        request: { ...request, cursor: null },
      }),
    ).toMatchObject({
      code: "invalid-contract",
      fields: [{ path: "request.limit", reason: "missing required field" }],
    });
    expect(
      await fails("document_read", { operation: "bogus", request: {} }),
    ).toMatchObject({
      code: "invalid-request",
      fields: [{ path: "operation" }],
    });
    for (const [name, operation, other] of [
      ["document_read", "segments", "document_inspect"],
      ["document_inspect", "outline", "document_read"],
    ] as const)
      expect(await fails(name, { operation, request })).toMatchObject({
        code: "mcp-input-invalid",
        data: { hint: expect.stringContaining(`call ${other}`) },
      });
    expect(await fails("close_extraction", { id: "x" })).toMatchObject({
      code: "invalid-request",
      fields: [
        { path: "operation_id", reason: "required" },
        { path: "id", reason: "unknown field" },
      ],
    });
    expect(
      await fails("create_extraction", {
        request: { x: "x".repeat(1_100_000) },
      }),
    ).toMatchObject({
      code: "invalid-request",
      fields: [{ path: "$", reason: expect.stringContaining("size limit") }],
    });
  });
});
