import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  parseFolderNode,
  parseLibrarySearchRequest,
} from "@sciretriever/contracts";
import { expect, it, vi } from "vitest";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { runCli } from "../src/cli/main.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { executeQuery } from "../src/entry/query-operations.js";
import { createMcpServer } from "../src/mcp/server.js";
import {
  HTTP_CORE_TOOL_SET,
  HTTP_ON_DEMAND_TOOL_SET,
} from "../src/mcp/tools.js";
import { manifestObject } from "../src/storage/sqlite/catalog-ddl.js";
import { readCatalogLayout } from "../src/storage/sqlite/catalog-identity.js";
import {
  catalogConfigFor,
  initializeCurrentCatalog,
} from "../src/storage/sqlite/catalog-layout.js";
import {
  applyDeclaredCatalogAddition,
  inspectCatalogSchema,
} from "../src/storage/sqlite/catalog-schema.js";
import {
  libraryCounts,
  libraryPageIds,
} from "../src/storage/sqlite/library-page.js";
import { StoredLibraryState } from "../src/storage/sqlite/library-state.js";
import { runLibraryTrashStorage } from "../src/storage/sqlite/library-trash-engine.js";
import { ftsMatchQuery } from "../src/literature/query.js";
import { archiveFixture } from "./archive-fixture.js";
import {
  defaultLayersReply,
  defaultLayersTranslationReply,
} from "./core-processing-fixture.js";
import {
  ARCHIVE_ISSUES_ADDITION,
  CATALOG_ADDITIONS,
  LIBRARY_SCALE_ADDITION,
  LIBRARY_TRASH_ADDITION,
  SCHEMA_FINGERPRINT,
} from "../src/storage/sqlite/schema.js";
import { startQueryOnlyHttp } from "../src/workbench/http.js";
import { withoutDocumentTranslations } from "./document-translations-fixture.js";
import {
  withdrawalFixture,
  withdrawalRecord as record,
} from "./intake-withdrawal-fixture.js";

const selector = (literature_ids: readonly string[]) => ({
  kind: "literatures",
  literature_ids,
});

async function trashFixture(keys: readonly string[]) {
  const f = await withdrawalFixture();
  const imported = await f.batch(keys.map((key) => record(key)));
  const ids = imported.report.items.map((item) => item.literature_id!);
  const trash = (operation: "delete" | "restore", literature_ids: string[]) =>
    executeMaintenance(f.app, "library-trash", {
      operation,
      selector: selector(literature_ids),
    });
  const query = (value: unknown): Promise<unknown> => f.app.trash.query(value);
  return { ...f, ids, imported, trash, query };
}

/** Every read the tests compare before deletion and after restore. */
async function reads(
  f: Awaited<ReturnType<typeof trashFixture>>,
  folderId: string,
) {
  const page = await f.app.library.search({
    query: {},
    sort: "title-asc",
  });
  const counts = await f.app.library.counts({});
  const folders = (
    (await f.app.folders.query({ operation: "list", request: {} })) as {
      items: unknown[];
    }
  ).items.map(parseFolderNode);
  const inFolder = await f.app.library.search({
    query: { folder: { id: folderId, include_descendants: true } },
    sort: "title-asc",
  });
  const text = await f.app.library.search({
    query: { text: "Withdrawal" },
    sort: "relevance",
  });
  return {
    ids: page.items.map((item) => item.literature.literature_id),
    total: page.total_count,
    counts: { total: counts.total, statuses: counts.statuses },
    folder: folders.map(({ own_count, total_count }) => ({
      own_count,
      total_count,
    })),
    folderIds: inFolder.items.map((item) => item.literature.literature_id),
    text: text.items.map((item) => item.literature.literature_id).sort(),
  };
}

it("hides deleted papers from every read and restores them with their folders and history", async () => {
  const f = await trashFixture(["a", "b", "c", "d"]);
  try {
    const [a, b, c, d] = f.ids as [string, string, string, string];
    const folder = await f.folder("Kept");
    await f.app.folders.manage({
      operation: "add",
      request: { folder_id: folder, literature_ids: [a, b, c] },
    });
    await executeMaintenance(f.app, "reading-open", { literature_id: a });
    const before = await reads(f, folder);
    expect(before).toMatchObject({
      total: 4,
      counts: { total: 4 },
      folder: [{ own_count: 3, total_count: 3 }],
    });
    expect(before.text).toHaveLength(4);

    expect(await f.trash("delete", [a, c, randomUUID()])).toEqual({
      operation: "delete",
      target_count: 3,
      changed: 2,
    });
    const hidden = await reads(f, folder);
    expect(hidden.ids).toEqual(before.ids.filter((id) => id !== a && id !== c));
    expect(hidden).toMatchObject({
      total: 2,
      counts: { total: 2 },
      folder: [{ own_count: 1, total_count: 1 }],
      folderIds: [b],
      text: [b, d].sort(),
    });
    expect(
      Object.values(hidden.counts.statuses).reduce((n, v) => n + v, 0),
    ).toBe(2);
    // Deleted papers remain readable by ID with deleted_at and preserved folder paths.
    const deletedDetailA = await f.app.library.detail(a);
    expect(deletedDetailA.literature.literature_id).toBe(a);
    expect(deletedDetailA.deleted_at).toEqual(expect.any(String));
    expect(deletedDetailA.deleted_folder_paths).toEqual([["Kept"]]);
    expect(await f.app.database.getLiterature(c)).toBeNull();
    // Nothing about the paper itself is removed.
    expect(
      f.rows(
        "SELECT (SELECT count(*) FROM literatures WHERE literature_id=?) AS lit,(SELECT count(*) FROM folder_members WHERE literature_id=?) AS member,(SELECT open_count FROM reading_history WHERE literature_id=?) AS opened",
        a,
        a,
        a,
      ),
    ).toEqual([{ lit: 1, member: 1, opened: 1 }]);
    expect(await f.query({ operation: "count", request: {} })).toEqual({
      total_count: 2,
      attachments_total: 0,
    });

    expect(await f.trash("delete", [a])).toMatchObject({ changed: 0 });
    expect(await f.trash("restore", [a, b])).toEqual({
      operation: "restore",
      target_count: 2,
      changed: 1,
    });
    expect(await f.trash("restore", [c])).toMatchObject({ changed: 1 });
    expect(await f.trash("restore", [c])).toMatchObject({ changed: 0 });
    expect(await reads(f, folder)).toEqual(before);
    const restoredDetailA = await f.app.library.detail(a);
    expect(restoredDetailA.literature.literature_id).toBe(a);
    expect(restoredDetailA.deleted_at).toBeUndefined();
    expect(restoredDetailA.deleted_folder_paths).toBeUndefined();
    expect(await f.query({ operation: "count", request: {} })).toEqual({
      total_count: 0,
      attachments_total: 0,
    });
    expect(f.rows("PRAGMA foreign_key_check")).toEqual([]);
  } finally {
    await f.close();
  }
});

it("lists newest deletions first in stable pages and counts from the trash table alone", async () => {
  const f = await trashFixture(["p", "q", "r", "s", "t"]);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const sorted = [...f.ids].sort();
    vi.setSystemTime(new Date("2026-11-25T01:00:00.000Z"));
    await f.trash("delete", [sorted[4]!]);
    vi.setSystemTime(new Date("2026-11-25T02:00:00.000Z"));
    await f.trash("delete", [sorted[3]!, sorted[0]!, sorted[2]!]);
    vi.setSystemTime(new Date("2026-11-25T03:00:00.000Z"));
    await f.trash("delete", [sorted[1]!]);
    const expected = [sorted[1], sorted[0], sorted[2], sorted[3], sorted[4]];
    const seen: unknown[] = [];
    let cursor: string | null = null,
      pages = 0;
    do {
      const page = (await f.query({
        operation: "list",
        request: { limit: 2, cursor },
      })) as {
        items: {
          literature: { literature_id: string; title: string };
          deleted_at: string;
          deleted_by: string;
        }[];
        next_cursor: string | null;
      };
      seen.push(...page.items);
      cursor = page.next_cursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(
      seen.map(
        (item) =>
          (item as { literature: { literature_id: string } }).literature
            .literature_id,
      ),
    ).toEqual(expected);
    expect(seen[0]).toEqual({
      literature: {
        literature_id: sorted[1],
        identifiers: [
          { namespace: "doi", value: expect.stringMatching(/^10\.5555\//u) },
        ],
        title: expect.stringMatching(/^Withdrawal /u),
        year: expect.anything(),
      },
      deleted_at: "2026-11-25T03:00:00.000Z",
      deleted_by: expect.any(String),
    });
    expect(await f.query({ operation: "count", request: {} })).toEqual({
      total_count: 5,
      attachments_total: 0,
    });
    const q = await createQueryApplication(f.home);
    try {
      for (const request of [
        { operation: "list", request: { limit: 101, cursor: null } },
        { operation: "list", request: { limit: 1, cursor: "not-a-cursor" } },
        { operation: "count", request: { limit: 1 } },
      ])
        await expect(
          executeQuery(q, "library-trash", request),
        ).rejects.toMatchObject({ code: "invalid-request" });
    } finally {
      await q.close();
    }
  } finally {
    vi.useRealTimers();
    await f.close();
  }

  // Both reads walk only library_trash (and the page's own bibliography).
  const db = new DatabaseSync(":memory:");
  try {
    initializeCurrentCatalog(db);
    const prepare = vi.spyOn(db, "prepare");
    runLibraryTrashStorage(db, { kind: "count" });
    runLibraryTrashStorage(db, {
      kind: "list",
      limit: 10,
      after: ["2026-11-25T00:00:00.000Z", randomUUID()],
    });
    const statements = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    const plans = statements.map((sql) =>
      db
        .prepare("EXPLAIN QUERY PLAN " + sql)
        .all(...Array(sql.split("?").length - 1).fill(null))
        .map(({ detail }) => String(detail)),
    );
    const scans = plans.flat().filter((detail) => detail.startsWith("SCAN"));
    expect(
      scans.every((detail) =>
        /library_trash|literature_(?:attachments|links|notes)_removed|json_each/u.test(
          detail,
        ),
      ),
    ).toBe(true);
    // count walks library_trash_order and the partial removed_at indexes; list seeks library_trash_order from the cursor.
    expect(plans[0]).toEqual([
      "SCAN library_trash USING COVERING INDEX library_trash_order",
    ]);
    expect(plans[4]![0]).toMatch(
      /^SEARCH t USING INDEX library_trash_order \(deleted_at<\?\)$/u,
    );
  } finally {
    db.close();
  }
});

it("refuses oversized, duplicated and busy requests atomically and keeps the folder delete permission on MCP", async () => {
  const f = await trashFixture(["x", "y"]);
  try {
    const [x, y] = f.ids as [string, string];
    for (const literature_ids of [
      Array.from({ length: 1001 }, () => randomUUID()),
      [x, x],
      [],
    ])
      await expect(
        executeMaintenance(f.app, "library-trash", {
          operation: "delete",
          selector: selector(literature_ids),
        }),
      ).rejects.toMatchObject({ code: "invalid-request" });
    const { ExecutionRepository, normalizeExecutionPolicy } = await import(
      "../src/storage/execution/repository.js"
    );
    const repo = new ExecutionRepository(f.app.database);
    const jobId = `job-${randomUUID()}`;
    await repo.createJob({
      job_id: jobId,
      target_kind: "literature",
      selector: { literature_ids: [y] },
      policy_version: randomUUID(),
      idempotency_key: randomUUID(),
      policy: normalizeExecutionPolicy({}),
      targets: [
        {
          target_id: randomUUID(),
          job_id: jobId,
          ordinal: 0,
          literature_id: y,
          version_role: "published",
          stage: "acquisition",
          disposition: "pending",
          next_eligible_at: null,
        },
      ],
    });
    for (const state of ["queued", "running"] as const) {
      await repo.updateJob(jobId, state);
      await expect(f.trash("delete", [x, y])).rejects.toMatchObject({
        code: "library-trash-busy",
      });
      expect(f.rows("SELECT * FROM library_trash")).toEqual([]);
    }
    await repo.controlJob(jobId, "cancelled");
    expect(await f.trash("delete", [x, y])).toMatchObject({ changed: 2 });
    expect(f.rows("SELECT deleted_by FROM library_trash")).toHaveLength(2);

    for (const name of ["library_trash_query", "library_trash_manage"])
      expect(
        HTTP_CORE_TOOL_SET.has(name) || HTTP_ON_DEMAND_TOOL_SET.has(name),
      ).toBe(true);
  } finally {
    await f.close();
  }
});

it("answers the same over CLI, MCP and HTTP", async () => {
  const f = await trashFixture(["m", "n"]);
  const server = createMcpServer({ home: f.home, maintenance: true }),
    client = new Client({ name: "trash-tests", version: "1" });
  let q: Awaited<ReturnType<typeof createQueryApplication>> | undefined,
    web: Awaited<ReturnType<typeof startQueryOnlyHttp>> | undefined;
  async function* stdin(request: unknown) {
    yield Buffer.from(JSON.stringify(request));
  }
  const cli = (args: string[], request?: unknown, stderr?: string[]) =>
    runCli(["literature", "trash", ...args, "--json"], {
      home: f.home,
      ...(request === undefined ? {} : { stdin: stdin(request) }),
      stdout: () => {},
      stderr: (line) => stderr?.push(line),
    });
  try {
    const [m, n] = f.ids as [string, string];
    expect(
      await cli(["delete", "--request", "-"], { selector: selector([m]) }),
    ).toEqual({
      code: 0,
      value: {
        protocol_version: 1,
        result: { operation: "delete", target_count: 1, changed: 1 },
      },
    });
    const stderr: string[] = [];
    expect(
      (
        await cli(
          ["delete", "--request", "-"],
          { selector: selector([n, n]) },
          stderr,
        )
      ).code,
    ).not.toBe(0);
    expect(JSON.parse(stderr.join(""))).toMatchObject({
      code: "invalid-request",
    });
    expect(await cli(["count"])).toMatchObject({
      code: 0,
      value: { protocol_version: 1, result: { total_count: 1 } },
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    const listed = await client.callTool({
      name: "library_trash_query",
      arguments: { operation: "list", request: { limit: 10, cursor: null } },
    });
    expect(listed.isError, JSON.stringify(listed)).not.toBe(true);
    expect(listed.structuredContent).toMatchObject({
      result: {
        items: [{ literature: { literature_id: m } }],
        next_cursor: null,
      },
    });
    const restored = await client.callTool({
      name: "library_trash_manage",
      arguments: { operation: "restore", selector: selector([m, n]) },
    });
    expect(restored.structuredContent).toMatchObject({
      result: { operation: "restore", target_count: 2, changed: 1 },
    });
    q = await createQueryApplication(f.home);
    web = await startQueryOnlyHttp({ application: q });
    const response = await fetch(web.origin + "/api/v1/query/library-trash", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        protocol_version: 1,
        request: { operation: "count", request: {} },
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      protocol_version: 1,
      result: { total_count: 0, attachments_total: 0 },
    });
  } finally {
    await web?.close();
    await q?.close();
    await client.close();
    await server.close();
    await f.close();
  }
});

it("restores a deleted paper when it is imported again instead of creating a duplicate", async () => {
  const f = await trashFixture(["again"]);
  try {
    const [id] = f.ids as [string];
    await f.trash("delete", [id]);
    const again = await f.batch([record("again")]);
    expect(again.report.items.map((item) => item.literature_id)).toEqual([id]);
    expect(
      f.rows(
        "SELECT disposition FROM intake_batch_members WHERE batch_id=?",
        again.id,
      ),
    ).toEqual([{ disposition: "restored" }]);
    expect(f.rows("SELECT * FROM library_trash")).toEqual([]);
    expect(f.rows("SELECT count(*) AS n FROM literatures")).toEqual([{ n: 1 }]);
    expect((await f.app.library.search({ query: {} })).total_count).toBe(1);
  } finally {
    await f.close();
  }
});

it("requires the library-trash addition, applies it explicitly and leaves older layouts readable", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-library-trash-"));
  const path = join(home, "catalog.sqlite");
  const db = new DatabaseSync(path);
  try {
    initializeCurrentCatalog(db);
    withoutDocumentTranslations(db);
    for (const sql of [...LIBRARY_TRASH_ADDITION.statements].reverse()) {
      const object = manifestObject(sql);
      db.exec(`DROP ${object.type.toUpperCase()} ${object.name}`);
    }
    db.prepare("DELETE FROM catalog_schema_additions WHERE name=?").run(
      LIBRARY_TRASH_ADDITION.name,
    );
    const previous = catalogConfigFor([
      LIBRARY_SCALE_ADDITION,
      ARCHIVE_ISSUES_ADDITION,
    ]);
    expect(readCatalogLayout(db, previous)?.extra_objects).toEqual([]);
    const required = {
      code: "catalog-addition-required",
      addition: LIBRARY_TRASH_ADDITION.name,
    };
    await expect(inspectCatalogSchema(path)).rejects.toMatchObject(required);
    await expect(
      createApplication(home, { metadata: {}, indexRefreshIntervalMs: null }),
    ).rejects.toMatchObject(required);

    const applied = await runCli(
      [
        "storage",
        "schema-apply",
        "--catalog",
        path,
        "--addition",
        LIBRARY_TRASH_ADDITION.name,
      ],
      { home, stdout: () => {}, stderr: () => {} },
    );
    expect(applied).toMatchObject({
      code: 0,
      value: {
        name: "library-trash",
        ddl_fingerprint: LIBRARY_TRASH_ADDITION.ddl_fingerprint,
      },
    });
    // An older build still opens it and lists the new objects as extra.
    expect(
      readCatalogLayout(db, previous)
        ?.extra_objects.map((object) => object.name)
        .sort(),
    ).toEqual(
      LIBRARY_TRASH_ADDITION.statements
        .map((sql) => manifestObject(sql).name)
        .sort(),
    );
    const later = CATALOG_ADDITIONS.slice(
      CATALOG_ADDITIONS.indexOf(LIBRARY_TRASH_ADDITION) + 1,
    );
    for (const addition of later)
      await applyDeclaredCatalogAddition(path, addition.name);
    await expect(inspectCatalogSchema(path)).resolves.toMatchObject({
      status: "ready",
      schema_fingerprint: SCHEMA_FINGERPRINT,
    });
  } finally {
    db.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("serves deleted: true as a library view with full projection, deleted_at ordering, text search, counts, MCP parity, task exclusion and trash-only plans", async () => {
  const f = await trashFixture(["alpha", "beta", "gamma", "delta", "active"]);
  const server = createMcpServer({ home: f.home, maintenance: false }),
    client = new Client({ name: "trash-view-tests", version: "1" });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const [alpha, beta, gamma, delta, active] = f.ids as [
      string,
      string,
      string,
      string,
      string,
    ];
    // Build a nested folder tree ("Energetic" -> "Tetrazole") and a sibling folder ("Review").
    const parentFolder = (
      (await f.app.folders.manage({
        operation: "create",
        request: { name: "Energetic", parent_id: null },
      })) as { folder_id: string }
    ).folder_id;
    const childFolder = (
      (await f.app.folders.manage({
        operation: "create",
        request: { name: "Tetrazole", parent_id: parentFolder },
      })) as { folder_id: string }
    ).folder_id;
    const reviewFolder = (
      (await f.app.folders.manage({
        operation: "create",
        request: { name: "Review", parent_id: null },
      })) as { folder_id: string }
    ).folder_id;
    await f.app.folders.manage({
      operation: "add",
      request: { folder_id: childFolder, literature_ids: [alpha] },
    });
    await f.app.folders.manage({
      operation: "add",
      request: { folder_id: reviewFolder, literature_ids: [alpha] },
    });
    // Turn delta into a candidate before deletion so the deleted view covers both library and candidates.
    await executeMaintenance(f.app, "library-uncollect", {
      selector: selector([delta]),
    });

    // Delete in known order; tie beta and gamma at the exact same timestamp.
    const tied = [beta, gamma].sort();
    vi.setSystemTime(new Date("2026-12-10T01:00:00.000Z"));
    await f.trash("delete", [delta]);
    vi.setSystemTime(new Date("2026-12-10T02:00:00.000Z"));
    await f.trash("delete", [tied[1]!, tied[0]!]);
    vi.setSystemTime(new Date("2026-12-10T03:00:00.000Z"));
    await f.trash("delete", [alpha]);

    const expectedOrder = [alpha, tied[0]!, tied[1]!, delta];
    // 1. Paginated browse with query: { deleted: true } (no sort passed) -> deleted_at DESC, literature_id ASC.
    const seen: {
      literature: { literature_id: string; metadata: { title: string | null } };
      deleted_at?: string | null;
      collected?: boolean;
      folder_ids?: readonly string[];
      discovery_origin?: unknown;
    }[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await f.app.library.search(
        { query: { deleted: true }, limit: 2, cursor },
        undefined,
        "browse",
      );
      expect(page.total_count).toBe(4);
      seen.push(...page.items);
      cursor = page.next_cursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(2);
    expect(seen.map((item) => item.literature.literature_id)).toEqual(
      expectedOrder,
    );
    expect(seen[0]).toMatchObject({
      literature: { literature_id: alpha },
      collected: true,
      deleted_at: "2026-12-10T03:00:00.000Z",
    });
    expect(seen[0]!.folder_ids).toEqual([childFolder, reviewFolder].sort());
    expect(seen[3]).toMatchObject({
      literature: { literature_id: delta },
      collected: false,
      deleted_at: "2026-12-10T01:00:00.000Z",
    });
    expect(Object.hasOwn(seen[3]!, "discovery_origin")).toBe(true);

    // Explicit deleted-desc works on deleted: true and is rejected when deleted is absent/false.
    const explicit = await f.app.library.search({
      query: { deleted: true },
      sort: "deleted-desc",
      limit: 10,
      cursor: null,
    });
    expect(explicit.items.map((i) => i.literature.literature_id)).toEqual(
      expectedOrder,
    );
    await expect(
      f.app.library.search({ query: {}, sort: "deleted-desc" }),
    ).rejects.toThrow();
    await expect(
      f.app.library.search({ query: { deleted: false }, sort: "deleted-desc" }),
    ).rejects.toThrow();

    // 2. Default queries & counts remain untouched and never include deleted papers or deleted_at.
    const activePage = await f.app.library.search(
      { query: {} },
      undefined,
      "browse",
    );
    expect(activePage.items.map((i) => i.literature.literature_id)).toEqual([
      active,
    ]);
    expect(activePage.items[0]!.deleted_at).toBeUndefined();
    expect((await f.app.library.counts({})).total).toBe(1);

    // 3. Text search, counts and combined filters inside deleted: true.
    const textHit = await f.app.library.search(
      { query: { deleted: true, text: "alpha" } },
      undefined,
      "browse",
    );
    expect(textHit.items.map((i) => i.literature.literature_id)).toEqual([
      alpha,
    ]);
    expect(textHit.items[0]!.deleted_at).toBe("2026-12-10T03:00:00.000Z");
    const activeTermInDeleted = await f.app.library.search(
      { query: { deleted: true, text: "active" } },
      undefined,
      "browse",
    );
    expect(activeTermInDeleted.items).toEqual([]);
    expect((await f.app.library.counts({ deleted: true })).total).toBe(4);
    expect(
      (await f.app.library.counts({ deleted: true, text: "alpha" })).total,
    ).toBe(1);
    const inParentFolder = await f.app.library.search(
      {
        query: {
          deleted: true,
          folder: { id: parentFolder, include_descendants: true },
        },
      },
      undefined,
      "browse",
    );
    expect(inParentFolder.items.map((i) => i.literature.literature_id)).toEqual(
      [alpha],
    );
    const deletedCandidates = await f.app.library.search(
      { query: { deleted: true, collection_scope: "candidates" } },
      undefined,
      "browse",
    );
    expect(
      deletedCandidates.items.map((i) => i.literature.literature_id),
    ).toEqual([delta]);

    // 4. Detail for deleted papers includes deleted_at and sorted root-to-leaf deleted_folder_paths.
    const detailAlpha = await f.app.library.detail(alpha);
    expect(detailAlpha.deleted_at).toBe("2026-12-10T03:00:00.000Z");
    expect(detailAlpha.deleted_folder_paths).toEqual([
      ["Energetic", "Tetrazole"],
      ["Review"],
    ]);
    const detailDelta = await f.app.library.detail(delta);
    expect(detailDelta.deleted_at).toBe("2026-12-10T01:00:00.000Z");
    expect(detailDelta.deleted_folder_paths).toEqual([]);
    expect(detailDelta.collected).toBe(false);

    // 5. Task / selection / collect / uncollect scopes still exclude deleted papers and reject deleted targets.
    expect(
      (
        await f.app.library.search(
          { query: { deleted: true } },
          undefined,
          "selection",
        )
      ).items,
    ).toEqual([]);
    expect(
      await f.app.library.selectionSnapshot(
        parseLibrarySearchRequest({ query: { deleted: true } }).query,
      ),
    ).toEqual({ matches: [], members: [] });
    expect(
      await executeMaintenance(f.app, "library-collect", {
        selector: { kind: "query", query: { deleted: true } },
      }),
    ).toEqual({ target_count: 0, newly_collected: 0 });
    await expect(
      executeMaintenance(f.app, "library-collect", {
        selector: selector([delta]),
      }),
    ).rejects.toMatchObject({ code: "literature-not-found" });
    const { ExecutionRepository, normalizeExecutionPolicy } = await import(
      "../src/storage/execution/repository.js"
    );
    const repo = new ExecutionRepository(f.app.database);
    const jobId = `job-${randomUUID()}`;
    await expect(
      repo.createJob({
        job_id: jobId,
        target_kind: "literature",
        selector: { literature_ids: [alpha] },
        policy_version: randomUUID(),
        idempotency_key: randomUUID(),
        policy: normalizeExecutionPolicy({}),
        targets: [
          {
            target_id: randomUUID(),
            job_id: jobId,
            ordinal: 0,
            literature_id: alpha,
            version_role: "published",
            stage: "acquisition",
            disposition: "pending",
            next_eligible_at: null,
          },
        ],
      }),
    ).rejects.toThrow();

    // 6. MCP search_library and read_literature expose the deleted view and detail.
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    const mcpSearch = await client.callTool({
      name: "search_library",
      arguments: { query: { deleted: true }, limit: 10 },
    });
    expect(mcpSearch.isError, JSON.stringify(mcpSearch)).not.toBe(true);
    expect(
      (
        mcpSearch.structuredContent as {
          result: {
            items: {
              literature: { literature_id: string };
              deleted_at: string;
            }[];
          };
        }
      ).result.items.map((i) => i.literature.literature_id),
    ).toEqual(expectedOrder);
    const mcpRead = await client.callTool({
      name: "read_literature",
      arguments: { literature_id: alpha },
    });
    expect(mcpRead.isError, JSON.stringify(mcpRead)).not.toBe(true);
    expect(mcpRead.structuredContent).toMatchObject({
      result: {
        literature: { literature_id: alpha },
        deleted_at: "2026-12-10T03:00:00.000Z",
        deleted_folder_paths: [["Energetic", "Tetrazole"], ["Review"]],
      },
    });

    // 7. Restore removes the paper from deleted: true and drops deleted_at/deleted_folder_paths from detail.
    await f.trash("restore", [alpha]);
    const afterRestore = await f.app.library.search(
      { query: { deleted: true } },
      undefined,
      "browse",
    );
    expect(afterRestore.items.map((i) => i.literature.literature_id)).toEqual([
      tied[0]!,
      tied[1]!,
      delta,
    ]);
    const restoredAlpha = await f.app.library.detail(alpha);
    expect(restoredAlpha.deleted_at).toBeUndefined();
    expect(restoredAlpha.deleted_folder_paths).toBeUndefined();
    expect(restoredAlpha.folder_ids).toEqual(
      [childFolder, reviewFolder].sort(),
    );
  } finally {
    vi.useRealTimers();
    await client.close();
    await server.close();
    await f.close();
  }

  // 8. Scale guard: list, cursor seek, counts and text search for deleted: true scan only library_trash.
  const db = new DatabaseSync(":memory:");
  try {
    initializeCurrentCatalog(db);
    new StoredLibraryState(db, { max_tags: 6, archive_profile: "vlm-engine" });
    db.function("sr_query_continue", () => 1);
    db.function("sr_normalize", (v: unknown) =>
      typeof v === "string" ? v.toLowerCase() : "",
    );
    const deletedQuery = parseLibrarySearchRequest({
      query: { deleted: true },
    }).query;
    const textQuery = parseLibrarySearchRequest({
      query: { deleted: true, text: "withdrawal" },
    }).query;
    const prepare = vi.spyOn(db, "prepare");
    libraryPageIds(db, {
      query: deletedQuery,
      ftsQuery: null,
      sort: "deleted-desc",
      after: null,
      limit: 20,
    });
    libraryPageIds(db, {
      query: deletedQuery,
      ftsQuery: null,
      sort: "deleted-desc",
      after: {
        literature_id: randomUUID(),
        value: "2026-12-10T02:00:00.000Z",
      },
      limit: 20,
    });
    libraryCounts(db, deletedQuery, null);
    libraryPageIds(db, {
      query: textQuery,
      ftsQuery: ftsMatchQuery("withdrawal"),
      sort: "deleted-desc",
      after: null,
      limit: 20,
    });
    const statements = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    const plans = statements
      .filter((sql) => /\bFROM\b/iu.test(sql) && !sql.includes("PRAGMA"))
      .map((sql) =>
        db
          .prepare("EXPLAIN QUERY PLAN " + sql)
          .all(...Array(sql.split("?").length - 1).fill(null))
          .map(({ detail }) => String(detail)),
      );
    const tableScans = plans
      .flat()
      .filter(
        (detail) =>
          detail.startsWith("SCAN ") &&
          !/CONSTANT ROW|SUBQUERY|\(subquery-\d+\)|MATERIALIZED|json_each|library_state_progress|library_counters|library_collection_progress|library_paging_progress|VIRTUAL TABLE INDEX 0:=|SCAN (?:window|matches|selected|[svpe])\b|one_primary_pdf_per_literature|automatic_pdf_acquisition_exhaustions/u.test(
            detail,
          ),
      );
    expect(tableScans.length).toBeGreaterThan(0);
    expect(
      tableScans.every((detail) => /library_trash/u.test(detail)),
      JSON.stringify(tableScans),
    ).toBe(true);
    // Explicitly assert no full-catalog table or global FTS scan occurred.
    expect(
      plans
        .flat()
        .filter((detail) =>
          /SCAN (?:literatures|literature_metadata|literature_intake|library_collected|library_ordered_members)\b|SCAN literature_search_fts VIRTUAL TABLE INDEX 0:M/u.test(
            detail,
          ),
        ),
    ).toEqual([]);
  } finally {
    db.close();
  }
});

it("keeps reader-page single-paper reads (detail, document, PDF, marks, layers, translation) working for a deleted paper while blocking writes, retrieval and jobs", async () => {
  const e = await archiveFixture({ offline: true });
  try {
    const sentences = (topic: string, from: number) =>
      Array.from(
        { length: 5 },
        (_, i) =>
          `The ${topic} sample ${from + i} showed a stable synthetic spectrum near ${400 + from + i} nm in water.`,
      ).join(" ");
    const longText =
      "# Abstract\n\n" +
      sentences("abstract", 1) +
      "\n\n" +
      ["Introduction", "Methods", "Results", "Conclusion"]
        .map(
          (title, s) =>
            `# ${title}\n\n${sentences(title.toLowerCase(), 10 * s + 10)}\n\n${sentences(`${title.toLowerCase()} second`, 10 * s + 15)}`,
        )
        .join("\n\n") +
      "\n\n# References\n\n[1] Example synthetic reference.\n";
    e.setText(longText);
    e.setLayers(defaultLayersReply);
    e.setLayersTranslation(defaultLayersTranslationReply);
    await e.submit("trash-reader-setup");
    const folderId = (
      (await e.app.folders.manage({
        operation: "create",
        request: { name: "ArchivedPapers", parent_id: null },
      })) as { folder_id: string }
    ).folder_id;
    await e.app.folders.manage({
      operation: "add",
      request: { folder_id: folderId, literature_ids: [e.id] },
    });
    const beforeDetail = await e.app.library.detail(e.id);
    const versionId =
      beforeDetail.primary_pdf!.default_text!.document_version_id;
    const assetId = beforeDetail.primary_pdf!.asset.asset_id;
    const assetSha = beforeDetail.primary_pdf!.asset.sha256;
    const createdMark = (await executeMaintenance(e.app, "marks", {
      operation: "create",
      request: {
        literature_id: e.id,
        kind: "highlight",
        color: "yellow",
        note: "Kept across delete",
        quote: "synthetic",
        document: {
          document_version_id: versionId,
          start_utf8: 0,
          end_utf8: 9,
        },
      },
    })) as { mark_id: string };

    // Delete the paper.
    await executeMaintenance(e.app, "library-trash", {
      operation: "delete",
      selector: selector([e.id]),
    });

    const q = await createQueryApplication(e.home);
    try {
      // 1. Detail + reader-page reads all work by ID.
      const detail = (await executeQuery(q, "literature-read", {
        literature_id: e.id,
      })) as Awaited<ReturnType<typeof e.app.library.detail>>;
      expect(detail.literature.literature_id).toBe(e.id);
      expect(detail.deleted_at).toEqual(expect.any(String));
      expect(detail.deleted_folder_paths).toEqual([["ArchivedPapers"]]);
      expect(detail.primary_pdf?.default_text?.document_version_id).toBe(
        versionId,
      );

      const parts = (await executeQuery(q, "document-parts", {
        literature_id: e.id,
        offset: 0,
        limit: 10,
      })) as { parts: { asset_id: string }[] };
      expect(parts.parts.map((p) => p.asset_id)).toContain(assetId);
      expect(
        await executeQuery(q, "document-material", {
          literature_id: e.id,
          asset_id: assetId,
        }),
      ).toMatchObject({
        evidence: { material: { literature_id: e.id, asset_id: assetId } },
      });
      expect(
        await executeQuery(q, "document-default", {
          literature_id: e.id,
          asset_id: assetId,
          asset_sha256: assetSha,
        }),
      ).toMatchObject({ default: { document_version_id: versionId } });
      expect(
        await executeQuery(q, "document-describe", {
          document_version_id: versionId,
        }),
      ).toMatchObject({
        document: { document_version_id: versionId },
      });
      expect(
        await executeQuery(q, "document-slice", {
          document_version_id: versionId,
          selector: { kind: "range", start_utf8: 0, end_utf8: 64 },
          max_bytes: 1024,
          continuation: null,
        }),
      ).toMatchObject({ text: expect.any(String) });
      expect(
        await executeQuery(q, "document-layers", {
          document_version_id: versionId,
          part: "overview",
        }),
      ).toBeTruthy();
      expect(
        await executeQuery(q, "document-translation", {
          document_version_id: versionId,
          section_id: null,
          limit: 50,
          cursor: null,
        }),
      ).toMatchObject({ state: expect.any(String) });
      expect(
        await executeQuery(q, "archive", {
          operation: "status",
          request: { literature_id: e.id },
        }),
      ).toMatchObject({ literature_id: e.id });
      expect(
        await executeQuery(q, "marks", {
          operation: "list",
          request: { literature_id: e.id },
        }),
      ).toMatchObject({
        items: [expect.objectContaining({ mark_id: createdMark.mark_id })],
      });

      // 2. Deleted paper is still excluded from library list, search and full-text context retrieval.
      expect(
        (
          (await executeQuery(q, "library-search", { query: {} })) as {
            items: unknown[];
          }
        ).items,
      ).toEqual([]);
      expect(
        (
          (await executeQuery(q, "library-search", {
            query: { deleted: true },
          })) as {
            items: {
              literature: { literature_id: string };
              deleted_at: string;
            }[];
          }
        ).items,
      ).toMatchObject([
        {
          literature: { literature_id: e.id },
          deleted_at: detail.deleted_at,
        },
      ]);
      const retrieval = (await executeQuery(q, "context", {
        query: "synthetic",
        scope: { kind: "library" },
        kinds: ["metadata", "document"],
        versions: { kind: "default" },
        budget: { max_items: 10, max_bytes: 16384, token_limit: null },
        continuation: null,
      })) as { items: unknown[] };
      expect(retrieval.items).toEqual([]);

      // 3. Writes and new jobs targeting the deleted paper remain rejected.
      await expect(
        executeMaintenance(e.app, "marks", {
          operation: "create",
          request: {
            literature_id: e.id,
            kind: "highlight",
            color: "yellow",
            note: "Refused while deleted",
            quote: "synthetic",
            document: {
              document_version_id: versionId,
              start_utf8: 0,
              end_utf8: 9,
            },
          },
        }),
      ).rejects.toMatchObject({ code: "literature-not-found" });
      await expect(
        e.app.archive.build({
          schema_version: 2,
          idempotency_key: `archive-deleted-${randomUUID()}`,
          selector: selector([e.id]),
          mode: "resume",
          from_step: null,
        }),
      ).rejects.toMatchObject({ code: "archive-literature-missing" });
    } finally {
      await q.close();
    }
  } finally {
    await e.close();
  }
}, 60_000);
