import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  EMPTY_METADATA,
  parseMetadataObservation,
  type Identifier,
  type IntakeLookupResult,
} from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { runCli } from "../src/cli/main.js";
import { createMcpServer } from "../src/mcp/server.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { finishIntake, startIntake } from "../src/literature/intake.js";
import { IntakeRecognitionService } from "../src/literature/intake-recognition.js";
import { lookupLines } from "../src/literature/lookup-adapter.js";

function work(
  title: string,
  doi: string,
  source = "crossref",
  family = "Tester",
) {
  return parseMetadataObservation({
    observation_id: randomUUID(),
    metadata: {
      ...EMPTY_METADATA,
      title,
      publication_year: 2026,
      authors: [
        {
          kind: "person",
          display_name: `Ada ${family}`,
          given_name: "Ada",
          family_name: family,
          orcid: null,
          affiliations: [],
        },
      ],
      identifiers: [{ namespace: "doi", value: doi }],
    },
    provenance: {
      provenance_id: randomUUID(),
      source_kind: "metadata-provider",
      source_name: source,
      source_record_id: doi,
      observed_at: "2026-11-25T00:00:00Z",
      input_sha256: "a".repeat(64),
      parameters_sha256: null,
    },
    source_type: null,
    source_type_mapping_version: null,
    version_role: null,
    version_links: [],
    declared_keywords: [],
    reference_texts: [],
    reference_count: null,
    cited_by_count: null,
    asset_hints: [],
  });
}
const KNOWN = work("Nitrogen rich heterocycles by design", "10.5555/known"),
  UNIQUE = work("A uniquely titled synthetic survey", "10.5555/unique"),
  TWIN_A = work("Twin titled synthetic article", "10.5555/twin-a"),
  TWIN_B = work("Twin titled synthetic article", "10.5555/twin-b", "openalex"),
  // Similarity 0.94: close, not the same title.
  NEAR = work("A merely similar synthetic heading", "10.5555/near"),
  KEPT = work("Already collected synthetic paper", "10.5555/kept"),
  CANDIDATE = work("Discovered synthetic candidate paper", "10.5555/found"),
  DELETED = work("Recently deleted synthetic paper", "10.5555/deleted");
const sources = {
  lookup: vi.fn(async (ids: readonly Identifier[]) =>
    [KNOWN, KEPT, CANDIDATE, DELETED].filter((o) =>
      ids.some((id) => id.value === o.metadata.identifiers[0]!.value),
    ),
  ),
  search: vi.fn(async (title: string) =>
    title.startsWith("A uniquely")
      ? [UNIQUE]
      : title.startsWith("Twin")
        ? [TWIN_A, TWIN_B]
        : title.startsWith("A merely")
          ? [NEAR]
          : [],
  ),
};

async function fixture(recognition = new IntakeRecognitionService(sources)) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-lookup-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { recognition },
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  // Only the fake recognition sources above answer; no source port exists.
  expect(app.metadata.lookup_selection).toEqual([]);
  expect(app.metadata.topic_selection).toEqual([]);
  const actor = { kind: "local" as const, origin: "web" as const };
  return {
    home,
    app,
    async batch(text: string) {
      const batch = await app.importSessions.create(
        { format: "lookup", source: null, scope: "Synthetic lookup" },
        actor,
      );
      await app.importSessions.putData(batch.batch_id, 0, text);
      return batch.batch_id as string;
    },
    async items(id: string) {
      return (await app.importSessions.items(id, null, 200)).items;
    },
    async finish(id: string) {
      await app.importSessions.preview(id);
      await vi.waitFor(
        async () =>
          expect((await app.importSessions.status(id)).state).toBe("finished"),
        { timeout: 20000, interval: 20 },
      );
      const report = await app.importSessions.report(id, null, 200);
      expect(report.batch.state).toBe("finished");
      return report;
    },
    trashed(id: string) {
      const db = new DatabaseSync(join(home, "catalog.sqlite"), {
        readOnly: true,
      });
      try {
        return !!db
          .prepare("SELECT 1 FROM library_trash WHERE literature_id=?")
          .get(id);
      } finally {
        db.close();
      }
    },
    needs(id: string) {
      const db = new DatabaseSync(join(home, "catalog.sqlite"), {
        readOnly: true,
      });
      try {
        return !!db
          .prepare(
            "SELECT 1 FROM literature_needs_metadata WHERE literature_id=?",
          )
          .get(id);
      } finally {
        db.close();
      }
    },
    async close() {
      await app.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

it("classifies lookup lines in the specified order without any lookup", () => {
  const lines = lookupLines(
    [
      "10.5555/Bare.DOI",
      "doi: 10.5555/prefixed",
      "https://doi.org/10.5555/resolver",
      "https://pubs.example.org/doi/full/10.5555/publisher",
      "",
      "   ",
      "arXiv:2101.00001v2",
      "https://arxiv.org/abs/hep-th/9901001",
      "PMID: 12345678",
      "https://pubmed.ncbi.nlm.nih.gov/23456789/",
      "https://example.org/some/article",
      "Too short",
      `A${" very long synthetic title".repeat(20)}`,
      "A complete synthetic title about energetic salts",
      "doi:10.5555/bare.doi",
      "a complete SYNTHETIC title about energetic salts!",
    ].join("\r\n"),
  );
  expect(
    lines.map((l) => [
      l.line,
      l.kind,
      l.identifier?.value ?? l.title,
      l.reason,
    ]),
  ).toEqual([
    [1, "doi", "10.5555/bare.doi", null],
    [2, "doi", "10.5555/prefixed", null],
    [3, "doi", "10.5555/resolver", null],
    [4, "doi", "10.5555/publisher", null],
    [7, "arxiv", "2101.00001", null],
    [8, "arxiv", "hep-th/9901001", null],
    [9, "pmid", "12345678", null],
    [10, "pmid", "23456789", null],
    [11, null, null, "lookup-unsupported-url"],
    [12, null, null, "lookup-too-short"],
    [13, null, null, "lookup-too-long"],
    [14, "title", "A complete synthetic title about energetic salts", null],
    [15, null, null, "duplicate-line"],
    [16, null, null, "duplicate-line"],
  ]);
  expect(lines[4]!.text).toBe("arXiv:2101.00001v2");
  expect(() =>
    lookupLines(
      Array.from({ length: 201 }, (_, i) => `10.5555/line-${i}`).join("\n"),
    ),
  ).toThrow(expect.objectContaining({ code: "intake-lookup-too-many" }));
  expect(
    lookupLines(
      Array.from({ length: 200 }, (_, i) => `10.5555/line-${i}`).join("\n\n"),
    ),
  ).toHaveLength(200);
});

it("recognizes lookup lines and automatically admits unique/existing hits while excluding ambiguous/unrecognized lines with report candidates", async () => {
  const f = await fixture();
  try {
    // One paper already collected, one only a candidate of a topic search.
    const kept = await f.batch("10.5555/kept");
    const keptId = (await f.finish(kept)).items[0]!.literature_id!;
    const topic = await startIntake(
      f.app.database,
      "topic",
      "Topic",
      {},
      "cli",
    );
    const found = await f.app.identity.observe(CANDIDATE, {
      intake_batch_id: topic,
    });
    await finishIntake(f.app.database, topic, "completed");
    if (found.disposition !== "accepted") throw new Error("fixture");
    expect((await f.app.library.detail(found.literature_id)).collected).toBe(
      false,
    );
    // One recently deleted paper: deleted papers still match by identifier.
    const later = await startIntake(
      f.app.database,
      "topic",
      "Topic",
      {},
      "cli",
    );
    const deleted = await f.app.identity.observe(DELETED, {
      intake_batch_id: later,
    });
    await finishIntake(f.app.database, later, "completed");
    if (deleted.disposition !== "accepted") throw new Error("fixture");
    await executeMaintenance(f.app, "library-trash", {
      operation: "delete",
      selector: {
        kind: "literatures",
        literature_ids: [deleted.literature_id],
      },
    });
    expect(f.trashed(deleted.literature_id)).toBe(true);

    // 200 non-empty lines per batch, whatever the segments.
    const lines = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => `10.5555/limit-${from + i}`).join(
        "\n\n",
      );
    const limited = await f.batch(lines(0, 150));
    await expect(
      f.app.importSessions.putData(limited, 1, lines(150, 51)),
    ).rejects.toMatchObject({ code: "intake-lookup-too-many" });
    await f.app.importSessions.putData(limited, 1, lines(150, 50));
    await expect(
      f.app.importSessions.putData(limited, 2, "10.5555/limit-one-more"),
    ).rejects.toMatchObject({ code: "intake-lookup-too-many" });
    expect((await f.app.importSessions.status(limited)).state).toBe(
      "collecting",
    );

    sources.lookup.mockClear();

    const id = await f.batch(
      [
        "https://doi.org/10.5555/known",
        "10.5555/missing",
        "A uniquely titled synthetic survey",
        "Twin titled synthetic article",
        "A merely similar synthetic headline",
        "An unknown synthetic title nobody indexed",
        "10.5555/kept",
        "doi:10.5555/found",
        "https://example.org/not-a-paper",
        "short",
        "10.5555/KNOWN",
        "https://doi.org/10.5555/deleted",
      ].join("\n"),
    );
    expect((await f.app.importSessions.status(id)).label).toBe("指定文献");
    const report = await f.finish(id);
    expect(report.batch.result).toBe("partial");
    expect(report.summary.lookup).toEqual({
      lines: 12,
      recognized: 2,
      existing: 3,
      candidates: 2,
      unrecognized: 2,
      included: 0,
      rejected: 2,
      duplicates: 1,
      pending: 0,
    });
    expect(report.summary.records.rejected).toBe(2);
    expect(report.summary.excluded).toContainEqual({
      kind: "duplicate-line",
      count: 1,
    });
    // Once post-finish cleanup discards settled work, only excluded candidate
    // rows keep lookup/recognition_json (for report candidates); report.items
    // permanently carries all 12 lines (import-http contract).
    let items!: Awaited<ReturnType<typeof f.items>>;
    await vi.waitFor(
      async () => {
        items = await f.items(id);
        expect(items.filter((i) => i.lookup)).toHaveLength(2);
      },
      { timeout: 20_000, interval: 20 },
    );
    expect(items).toHaveLength(12);
    const candidateItems = items
      .filter((i) => i.lookup)
      .sort((a, b) => a.lookup!.line - b.lookup!.line);
    expect(
      candidateItems.map((i) => [
        i.lookup!.line,
        i.lookup!.outcome,
        i.lookup!.reason,
      ]),
    ).toEqual([
      [4, "candidates", null],
      [5, "candidates", null],
    ]);
    // Decision fields and lookup.included are omitted under ADR 0079.
    for (const item of items) {
      expect(item).not.toHaveProperty("needs_decision");
      expect(item).not.toHaveProperty("decision");
      if (item.lookup) expect(item.lookup).not.toHaveProperty("included");
    }
    // Library papers are matched without asking any source.
    const asked = sources.lookup.mock.calls.flatMap(([ids]) =>
      ids.map((id) => id.value),
    );
    expect(asked.sort()).toEqual(["10.5555/known", "10.5555/missing"]);
    expect(
      candidateItems[0]!.recognition!.candidates.map((c) => c.identifiers),
    ).toEqual([
      [{ namespace: "doi", value: "10.5555/twin-a" }],
      [{ namespace: "doi", value: "10.5555/twin-b" }],
    ]);
    // Recognition of the title goes once per line, never with the title check.
    expect(sources.search).not.toHaveBeenCalledWith(
      "https://doi.org/10.5555/known",
      expect.anything(),
    );
    const byLine = new Map(report.items.map((i) => [i.line!.number, i]));
    expect(byLine.get(1)).toMatchObject({
      disposition: "created",
      reason: null,
      line: { number: 1, text: "https://doi.org/10.5555/known" },
    });
    expect(byLine.get(2)).toMatchObject({
      disposition: "excluded",
      reason: "lookup-unrecognized",
    });
    expect(byLine.get(3)).toMatchObject({ disposition: "created" });
    expect(byLine.get(4)).toMatchObject({
      disposition: "excluded",
      reason: "lookup-candidates",
      candidates: [
        expect.objectContaining({
          title: "Twin titled synthetic article",
          identifiers: [{ namespace: "doi", value: "10.5555/twin-a" }],
        }),
        expect.objectContaining({
          title: "Twin titled synthetic article",
          identifiers: [{ namespace: "doi", value: "10.5555/twin-b" }],
        }),
      ],
    });
    expect(byLine.get(5)).toMatchObject({
      disposition: "excluded",
      reason: "lookup-candidates",
      candidates: [
        expect.objectContaining({
          title: "A merely similar synthetic heading",
          identifiers: [{ namespace: "doi", value: "10.5555/near" }],
        }),
      ],
    });
    expect(byLine.get(6)).toMatchObject({
      disposition: "excluded",
      reason: "lookup-unrecognized",
    });
    expect(byLine.get(7)).toMatchObject({
      disposition: "matched",
      literature_id: keptId,
    });
    expect(byLine.get(8)).toMatchObject({
      disposition: "matched",
      literature_id: found.literature_id,
    });
    expect(byLine.get(9)).toMatchObject({
      disposition: "rejected",
      reason: "lookup-unsupported-url",
      line: { number: 9, text: "https://example.org/not-a-paper" },
    });
    expect(byLine.get(10)).toMatchObject({
      disposition: "rejected",
      reason: "lookup-too-short",
    });
    expect(byLine.get(11)).toMatchObject({
      disposition: "excluded",
      reason: "duplicate-line",
    });
    expect(byLine.get(12)).toMatchObject({
      disposition: "restored",
      literature_id: deleted.literature_id,
    });
    expect(f.trashed(deleted.literature_id)).toBe(false);
    expect(report.summary.records.needs_metadata).toBe(0);
    expect(report.batch.kind).toBe("import");
    expect(sources.lookup.mock.calls.length).toBe(2);
    for (const line of [1, 3, 7, 8, 12]) {
      const literature = byLine.get(line)!.literature_id!;
      expect((await f.app.library.detail(literature)).collected).toBe(true);
    }
    expect(f.needs(byLine.get(3)!.literature_id!)).toBe(false);
    // While a lookup batch is still open, every line carries its lookup view.
    const openId = await f.batch(
      [
        "A uniquely titled synthetic survey",
        "10.5555/missing",
        "Twin titled synthetic article",
        "10.5555/kept",
        "short",
        "10.5555/KEPT",
      ].join("\n"),
    );
    await f.app.importSessions.preview(openId, { autoAdmit: false });
    await f.app.importSessions.lookupItems.wait(openId);
    const openItems = (await f.items(openId)).sort(
      (a, b) => a.lookup!.line - b.lookup!.line,
    );
    expect(
      openItems.map((i) => [
        i.lookup!.line,
        i.lookup!.outcome,
        i.lookup!.reason,
      ]),
    ).toEqual([
      [1, "recognized", null],
      [2, "unrecognized", null],
      [3, "candidates", null],
      [4, "existing", null],
      [5, "rejected", "lookup-too-short"],
      [6, "duplicate", "duplicate-line"],
    ]);
    for (const item of openItems)
      expect(item.lookup).not.toHaveProperty("included");
  } finally {
    await f.close();
  }
}, 60000);

it("adds named papers synchronously over CLI and stdio MCP and lists the lines not added", async () => {
  const f = await fixture();
  const host = createMcpServer({
    home: f.home,
    maintenance: true,
    sharedApplications: true,
    applicationFactory: async () => f.app,
  });
  const [server, transport] = InMemoryTransport.createLinkedPair(),
    client = new Client({ name: "lookup-fixture", version: "1" });
  const cliHome = await mkdtemp(join(tmpdir(), "sciretriever-lookup-cli-"));
  try {
    await host.connect(server);
    await client.connect(transport);
    const mcp = await client.callTool({
      name: "add_literatures",
      arguments: {
        lines: [
          "10.5555/known",
          "Twin titled synthetic article",
          "",
          "https://example.org/x",
        ],
      },
    });
    expect(mcp.isError).not.toBe(true);
    const result = (mcp.structuredContent as { result: IntakeLookupResult })
      .result;
    expect(result.added).toMatchObject([
      {
        line: 1,
        text: "10.5555/known",
        disposition: "created",
        title: KNOWN.metadata.title,
      },
    ]);
    expect(result.not_added).toEqual([
      {
        line: 2,
        text: "Twin titled synthetic article",
        disposition: "excluded",
        reason: "lookup-candidates",
        candidates: [
          {
            title: "Twin titled synthetic article",
            first_author: "Ada Tester",
            publication_year: 2026,
            identifiers: [{ namespace: "doi", value: "10.5555/twin-a" }],
          },
          {
            title: "Twin titled synthetic article",
            first_author: "Ada Tester",
            publication_year: 2026,
            identifiers: [{ namespace: "doi", value: "10.5555/twin-b" }],
          },
        ],
      },
      {
        line: 4,
        text: "https://example.org/x",
        disposition: "rejected",
        reason: "lookup-unsupported-url",
        candidates: [],
      },
    ]);
    expect(
      await f.app.library.intakeBatches({
        operation: "get",
        request: { batch_id: result.intake_batch_id },
      }),
    ).toMatchObject({ kind: "import", origin: "mcp", state: "finished" });
    const tooMany = await client.callTool({
      name: "add_literatures",
      arguments: {
        text: Array.from({ length: 201 }, (_, i) => `10.5555/n${i}`).join("\n"),
      },
    });
    expect(tooMany.isError).toBe(true);
    expect(JSON.stringify(tooMany.structuredContent)).toContain(
      "intake-lookup-too-many",
    );

    // CLI with no metadata sources configured: nothing is recognized.
    await mkdir(join(cliHome, ".sciretriever"), { mode: 0o700 });
    await writeFile(
      join(cliHome, ".sciretriever", "config.toml"),
      '[sources.metadata]\nmode = "custom"\nproviders = []\n',
      { mode: 0o600 },
    );
    // The CLI builds this same application: prove it selects no source.
    const probe = await createApplication(cliHome, {
      indexRefreshIntervalMs: null,
    });
    try {
      expect(probe.metadata.lookup_selection).toEqual([]);
      expect(probe.metadata.topic_selection).toEqual([]);
    } finally {
      await probe.close();
    }
    const request = join(cliHome, "lookup.json");
    await writeFile(
      request,
      JSON.stringify({ text: "10.5555/offline\nshort\n" }),
    );
    const printed: string[] = [];
    const cli = await runCli(["import", "lookup", "--request", request], {
      home: cliHome,
      stdout: (value) => printed.push(value),
      stderr: () => {},
    });
    expect(cli.code).toBe(0);
    const value = JSON.parse(printed.join("")).result as IntakeLookupResult;
    expect(value.added).toEqual([]);
    expect(value.not_added).toEqual([
      {
        line: 1,
        text: "10.5555/offline",
        disposition: "excluded",
        reason: "lookup-unrecognized",
        candidates: [],
      },
      {
        line: 2,
        text: "short",
        disposition: "rejected",
        reason: "lookup-too-short",
        candidates: [],
      },
    ]);
    expect(value.summary).toMatchObject({ lines: 2, unrecognized: 1 });
  } finally {
    await client.close();
    await host.close();
    await f.close();
    await rm(cliHome, { recursive: true, force: true });
  }
}, 60000);

it("cancels lookup recognition promptly when recognizeNamed ignores AbortSignal", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  let entered!: () => void;
  let rejectLate!: (error: Error) => void;
  const ready = new Promise<void>((r) => (entered = r));
  const recognition = new IntakeRecognitionService(sources);
  recognition.recognizeNamed = () => {
    entered();
    return new Promise((_, reject) => (rejectLate = reject));
  };
  const f = await fixture(recognition);
  try {
    const id = await f.batch("10.5555/slow-lookup\n");
    await f.app.importSessions.preview(id);
    await ready;
    expect((await f.app.importSessions.cancel(id)).state).toBe("cancelled");
    rejectLate(new Error("late lookup reject"));
    await new Promise((r) => setTimeout(r, 20));
    expect(unhandled).toEqual([]);
    expect((await f.app.library.search({ query: {} })).items).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await f.close();
  }
}, 20_000);

it("supports optional folder_ids on synchronous add_literatures and CLI import lookup", async () => {
  const f = await fixture();
  const host = createMcpServer({
    home: f.home,
    maintenance: true,
    sharedApplications: true,
    applicationFactory: async () => f.app,
  });
  const [server, transport] = InMemoryTransport.createLinkedPair(),
    client = new Client({ name: "lookup-folder-fixture", version: "1" });
  const cliHome = await mkdtemp(join(tmpdir(), "sciretriever-lookup-folder-"));
  try {
    await host.connect(server);
    await client.connect(transport);
    const seed = await f.app.importSessions.addLiteratures(
      "10.5555/kept",
      "web",
    );
    const keptId = seed.added[0]!.literature_id;
    const targetFolder = (
      (await f.app.folders.manage({
        operation: "create",
        request: {
          name: "Lookup Sync Folder",
          parent_id: null,
          position: null,
        },
      })) as { folder_id: string }
    ).folder_id;

    // 1. MCP add_literatures with folder_ids: existing (matched) + new (created) enter folder; unrecognized does not.
    const ok = await client.callTool({
      name: "add_literatures",
      arguments: {
        lines: [
          "10.5555/kept",
          "10.5555/known",
          "Completely unrecognized synthetic title here",
        ],
        folder_ids: [targetFolder],
      },
    });
    expect(ok.isError).not.toBe(true);
    const result = (ok.structuredContent as { result: IntakeLookupResult })
      .result;
    expect(result.added).toMatchObject([
      {
        line: 1,
        text: "10.5555/kept",
        disposition: "matched",
        literature_id: keptId,
      },
      { line: 2, text: "10.5555/known", disposition: "created" },
    ]);
    const knownId = result.added[1]!.literature_id;
    expect(result.not_added).toMatchObject([
      {
        line: 3,
        text: "Completely unrecognized synthetic title here",
        disposition: "excluded",
        reason: "lookup-unrecognized",
      },
    ]);
    const members = await f.app.library.search({
      query: { folder: { id: targetFolder, include_descendants: false } },
      limit: 20,
    });
    expect(
      members.items.map((item) => item.literature.literature_id).sort(),
    ).toEqual([keptId, knownId].sort());
    expect(
      await f.app.library.intakeBatches({
        operation: "get",
        request: { batch_id: result.intake_batch_id },
      }),
    ).toMatchObject({ folder_ids: [targetFolder], state: "finished" });

    // 2. Missing folder UUID or duplicate folder UUID fails whole request with intake-folder-target-missing before recognition.
    const lookupBefore = sources.lookup.mock.calls.length,
      searchBefore = sources.search.mock.calls.length;
    const missing = await client.callTool({
      name: "add_literatures",
      arguments: {
        lines: ["A uniquely titled synthetic survey"],
        folder_ids: [randomUUID()],
      },
    });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.structuredContent)).toContain(
      "intake-folder-target-missing",
    );
    const dup = await client.callTool({
      name: "add_literatures",
      arguments: {
        lines: ["A uniquely titled synthetic survey"],
        folder_ids: [targetFolder, targetFolder],
      },
    });
    expect(dup.isError).toBe(true);
    expect(JSON.stringify(dup.structuredContent)).toContain(
      "intake-folder-target-missing",
    );
    expect(sources.lookup.mock.calls.length).toBe(lookupBefore);
    expect(sources.search.mock.calls.length).toBe(searchBefore);
    expect(
      (await f.app.library.search({ query: {}, limit: 20 })).items
        .map((item) => item.literature.literature_id)
        .sort(),
    ).toEqual([keptId, knownId].sort());

    // 3. from_reference + folder_ids is rejected.
    const refWithFolder = await client.callTool({
      name: "add_literatures",
      arguments: {
        from_reference: { literature_id: keptId, reference_id: "1" },
        folder_ids: [targetFolder],
      },
    });
    expect(refWithFolder.isError).toBe(true);
    expect(JSON.stringify(refWithFolder.structuredContent)).toContain(
      "invalid-contract",
    );

    // 4. CLI import lookup with missing folder_ids fails whole request with intake-folder-target-missing.
    await mkdir(join(cliHome, ".sciretriever"), { mode: 0o700 });
    await writeFile(
      join(cliHome, ".sciretriever", "config.toml"),
      '[sources.metadata]\nmode = "custom"\nproviders = []\n',
      { mode: 0o600 },
    );
    const cliReq = join(cliHome, "lookup-missing-folder.json");
    await writeFile(
      cliReq,
      JSON.stringify({ text: "10.5555/offline\n", folder_ids: [randomUUID()] }),
    );
    const err: string[] = [];
    const cli = await runCli(["import", "lookup", "--request", cliReq], {
      home: cliHome,
      stdout: () => {},
      stderr: (v) => err.push(v),
    });
    expect(cli.code).not.toBe(0);
    expect(err.join("")).toContain("intake-folder-target-missing");
  } finally {
    await client.close();
    await host.close();
    await f.close();
    await rm(cliHome, { recursive: true, force: true });
  }
}, 60_000);
