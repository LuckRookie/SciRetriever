import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { createApplication } from "../src/bootstrap/application.js";
import { runCli } from "../src/cli/main.js";
import { readCatalogLayout } from "../src/storage/sqlite/catalog-identity.js";
import { catalogConfigFor } from "../src/storage/sqlite/catalog-layout.js";
import { inspectCatalogSchema } from "../src/storage/sqlite/catalog-schema.js";
import {
  CATALOG_ADDITIONS,
  INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION,
  JOB_SOURCE_STATISTICS_ADDITION,
  LIBRARY_ADDED_AT_ORDER_ADDITION,
  LIBRARY_MATERIAL_LEVELS_ADDITION,
  MATERIAL_LEVEL_GATING_ADDITION,
  PROCESSOR_PROJECTION_DIRTY_ADDITION,
  LITERATURE_ATTACHMENTS_ADDITION,
  LITERATURE_VERSION_LINKS_ADDITION,
  PDF_TEXT_ADDITION,
  RETRIEVAL_DOCUMENT_FTS_ADDITION,
  WEB_KEY_INTAKE_ADDITION,
} from "../src/storage/sqlite/schema.js";
import { applyCatalogAddition } from "../src/storage/sqlite/catalog-additions.js";
import { withoutWebKeyIntake } from "./web-key-intake-fixture.js";

it("rebuilds the three intake tables via web-key-intake keeping all rows, foreign keys clean, device_* untouched, and old releases refused", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-web-key-intake-"));
  const catalogPath = join(home, "catalog.sqlite");
  let app: Awaited<ReturnType<typeof createApplication>> | undefined;
  let reopened: Awaited<ReturnType<typeof createApplication>> | undefined;
  try {
    app = await createApplication(home, {
      indexRefreshIntervalMs: null,
      metadata: { lookup_ports: [], topic_search_ports: [] },
    });
    const localBatch = await app.importSessions.create(
      { format: "bibtex", source: null, scope: "Pre-upgrade local batch" },
      { kind: "local", origin: "web" },
    );
    await app.close();
    app = undefined;

    // Seed legacy device_connections + device:<id> batch + open batch + page request
    // on the pre-web-key-intake layout to exercise real FK/row preservation during rebuild.
    const legacyConnId = randomUUID();
    const legacyBatchId = randomUUID();
    const legacyItemId = randomUUID();
    const legacyReqId = randomUUID();
    const now = "2026-12-01T00:00:00Z";
    const db = new DatabaseSync(catalogPath);
    let countsBefore: Record<string, number>;
    let deviceDdlsBefore: unknown[];
    try {
      withoutWebKeyIntake(db);
      db.exec("PRAGMA foreign_keys=ON");
      db.prepare(
        "INSERT INTO device_connections(connection_id,name,purposes_json,kind,token_sha256,created_at) VALUES(?,?,?,?,?,?)",
      ).run(
        legacyConnId,
        "Legacy extension",
        '["intake"]',
        "extension",
        "1".repeat(64),
        now,
      );
      db.prepare(
        "INSERT INTO import_libraries(library_key,system,external_library_id,identity_scope,name,created_at) VALUES(?,?,?,?,?,?)",
      ).run(
        "2".repeat(64),
        "web-page",
        "",
        `adhoc:${legacyBatchId}`,
        "网页收藏",
        now,
      );
      db.prepare(
        "INSERT INTO intake_batches(batch_id,kind,default_label,label,origin,created_at,state,confirmation,confirmed_at,initiated_by,request_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        legacyBatchId,
        "import",
        "网页收藏 2026-12-01",
        "网页收藏 2026-12-01",
        "web",
        now,
        "running",
        "per-item",
        now,
        `device:${legacyConnId}`,
        '{"format":"web-page","file_name":null}',
      );
      db.prepare(
        "INSERT INTO import_sessions(batch_id,library_key,library_json,format,scope,file_name,import_user_tags,active,phase,created_at,updated_at,metadata_complete,record_count) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        legacyBatchId,
        "2".repeat(64),
        '{"system":"web-page","library_id":"","identity":"adhoc","name":"网页收藏"}',
        "web-page",
        "single-page capture",
        null,
        0,
        1,
        "files",
        now,
        now,
        1,
        1,
      );
      db.prepare(
        "INSERT INTO intake_open_batches(opener,day,batch_id) VALUES(?,?,?)",
      ).run(`device:${legacyConnId}`, "2026-12-01", legacyBatchId);
      db.prepare(
        "INSERT INTO intake_items(item_id,batch_id,origin,external_id,title,created_at) VALUES(?,?,?,?,?,?)",
      ).run(
        legacyItemId,
        legacyBatchId,
        "page",
        legacyItemId,
        "Legacy captured article",
        now,
      );
      db.prepare(
        "INSERT INTO intake_page_requests(connection_id,request_id,request_sha256,item_id,batch_id) VALUES(?,?,?,?,?)",
      ).run(
        legacyConnId,
        legacyReqId,
        "3".repeat(64),
        legacyItemId,
        legacyBatchId,
      );

      const count = (t: string) =>
        Number(
          (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number })
            .n,
        );
      countsBefore = {
        intake_batches: count("intake_batches"),
        intake_open_batches: count("intake_open_batches"),
        intake_page_requests: count("intake_page_requests"),
        device_connections: count("device_connections"),
        import_sessions: count("import_sessions"),
        intake_items: count("intake_items"),
      };
      deviceDdlsBefore = db
        .prepare(
          "SELECT name,sql FROM sqlite_schema WHERE name LIKE 'device_%' ORDER BY name",
        )
        .all();
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }

    // Before applying web-key-intake, schema inspection refuses naming it.
    await expect(inspectCatalogSchema(catalogPath)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: WEB_KEY_INTAKE_ADDITION.name,
    });
    expect(WEB_KEY_INTAKE_ADDITION.rebuilds).toEqual([
      "intake_batches",
      "intake_open_batches",
      "intake_page_requests",
    ]);

    const applied = await runCli(
      [
        "storage",
        "schema-apply",
        "--catalog",
        catalogPath,
        "--addition",
        WEB_KEY_INTAKE_ADDITION.name,
      ],
      { home, stdout: () => {}, stderr: () => {} },
    );
    expect(applied).toMatchObject({
      code: 0,
      value: {
        name: WEB_KEY_INTAKE_ADDITION.name,
        ddl_fingerprint: WEB_KEY_INTAKE_ADDITION.ddl_fingerprint,
      },
    });
    await expect(inspectCatalogSchema(catalogPath)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION.name,
    });
    expect(
      await runCli(
        [
          "storage",
          "schema-apply",
          "--catalog",
          catalogPath,
          "--addition",
          INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION.name,
        ],
        { home, stdout: () => {}, stderr: () => {} },
      ),
    ).toMatchObject({
      code: 0,
      value: {
        name: INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION.name,
        ddl_fingerprint: INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION.ddl_fingerprint,
      },
    });
    await expect(inspectCatalogSchema(catalogPath)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: LITERATURE_ATTACHMENTS_ADDITION.name,
    });
    expect(
      await runCli(
        [
          "storage",
          "schema-apply",
          "--catalog",
          catalogPath,
          "--addition",
          LITERATURE_ATTACHMENTS_ADDITION.name,
        ],
        { home, stdout: () => {}, stderr: () => {} },
      ),
    ).toMatchObject({
      code: 0,
      value: {
        name: LITERATURE_ATTACHMENTS_ADDITION.name,
        ddl_fingerprint: LITERATURE_ATTACHMENTS_ADDITION.ddl_fingerprint,
      },
    });
    await expect(inspectCatalogSchema(catalogPath)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: JOB_SOURCE_STATISTICS_ADDITION.name,
    });
    expect(
      await runCli(
        [
          "storage",
          "schema-apply",
          "--catalog",
          catalogPath,
          "--addition",
          JOB_SOURCE_STATISTICS_ADDITION.name,
        ],
        { home, stdout: () => {}, stderr: () => {} },
      ),
    ).toMatchObject({
      code: 0,
      value: {
        name: JOB_SOURCE_STATISTICS_ADDITION.name,
        ddl_fingerprint: JOB_SOURCE_STATISTICS_ADDITION.ddl_fingerprint,
      },
    });
    await expect(inspectCatalogSchema(catalogPath)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: LIBRARY_ADDED_AT_ORDER_ADDITION.name,
    });
    expect(
      await runCli(
        [
          "storage",
          "schema-apply",
          "--catalog",
          catalogPath,
          "--addition",
          LIBRARY_ADDED_AT_ORDER_ADDITION.name,
        ],
        { home, stdout: () => {}, stderr: () => {} },
      ),
    ).toMatchObject({
      code: 0,
      value: {
        name: LIBRARY_ADDED_AT_ORDER_ADDITION.name,
        ddl_fingerprint: LIBRARY_ADDED_AT_ORDER_ADDITION.ddl_fingerprint,
      },
    });
    await expect(inspectCatalogSchema(catalogPath)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: PROCESSOR_PROJECTION_DIRTY_ADDITION.name,
    });
    expect(
      await runCli(
        [
          "storage",
          "schema-apply",
          "--catalog",
          catalogPath,
          "--addition",
          PROCESSOR_PROJECTION_DIRTY_ADDITION.name,
        ],
        { home, stdout: () => {}, stderr: () => {} },
      ),
    ).toMatchObject({
      code: 0,
      value: {
        name: PROCESSOR_PROJECTION_DIRTY_ADDITION.name,
        ddl_fingerprint: PROCESSOR_PROJECTION_DIRTY_ADDITION.ddl_fingerprint,
      },
    });
    await expect(inspectCatalogSchema(catalogPath)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: LIBRARY_MATERIAL_LEVELS_ADDITION.name,
    });
    expect(
      await runCli(
        [
          "storage",
          "schema-apply",
          "--catalog",
          catalogPath,
          "--addition",
          LIBRARY_MATERIAL_LEVELS_ADDITION.name,
        ],
        { home, stdout: () => {}, stderr: () => {} },
      ),
    ).toMatchObject({
      code: 0,
      value: {
        name: LIBRARY_MATERIAL_LEVELS_ADDITION.name,
        ddl_fingerprint: LIBRARY_MATERIAL_LEVELS_ADDITION.ddl_fingerprint,
      },
    });
    await expect(inspectCatalogSchema(catalogPath)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: MATERIAL_LEVEL_GATING_ADDITION.name,
    });
    expect(
      await runCli(
        [
          "storage",
          "schema-apply",
          "--catalog",
          catalogPath,
          "--addition",
          MATERIAL_LEVEL_GATING_ADDITION.name,
        ],
        { home, stdout: () => {}, stderr: () => {} },
      ),
    ).toMatchObject({
      code: 0,
      value: {
        name: MATERIAL_LEVEL_GATING_ADDITION.name,
        ddl_fingerprint: MATERIAL_LEVEL_GATING_ADDITION.ddl_fingerprint,
      },
    });
    await expect(inspectCatalogSchema(catalogPath)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: LITERATURE_VERSION_LINKS_ADDITION.name,
    });
    expect(
      await runCli(
        [
          "storage",
          "schema-apply",
          "--catalog",
          catalogPath,
          "--addition",
          LITERATURE_VERSION_LINKS_ADDITION.name,
        ],
        { home, stdout: () => {}, stderr: () => {} },
      ),
    ).toMatchObject({
      code: 0,
      value: {
        name: LITERATURE_VERSION_LINKS_ADDITION.name,
        ddl_fingerprint: LITERATURE_VERSION_LINKS_ADDITION.ddl_fingerprint,
      },
    });
    await expect(inspectCatalogSchema(catalogPath)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: RETRIEVAL_DOCUMENT_FTS_ADDITION.name,
    });
    expect(
      await runCli(
        [
          "storage",
          "schema-apply",
          "--catalog",
          catalogPath,
          "--addition",
          RETRIEVAL_DOCUMENT_FTS_ADDITION.name,
        ],
        { home, stdout: () => {}, stderr: () => {} },
      ),
    ).toMatchObject({
      code: 0,
      value: {
        name: RETRIEVAL_DOCUMENT_FTS_ADDITION.name,
        ddl_fingerprint: RETRIEVAL_DOCUMENT_FTS_ADDITION.ddl_fingerprint,
      },
    });
    await applyCatalogAddition(catalogPath, PDF_TEXT_ADDITION);
    await expect(inspectCatalogSchema(catalogPath)).resolves.toMatchObject({
      status: "ready",
    });

    const check = new DatabaseSync(catalogPath);
    try {
      const count = (t: string) =>
        Number(
          (
            check.prepare(`SELECT count(*) AS n FROM ${t}`).get() as {
              n: number;
            }
          ).n,
        );
      expect({
        intake_batches: count("intake_batches"),
        intake_open_batches: count("intake_open_batches"),
        intake_page_requests: count("intake_page_requests"),
        device_connections: count("device_connections"),
        import_sessions: count("import_sessions"),
        intake_items: count("intake_items"),
      }).toEqual(countsBefore);
      expect(check.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(
        check
          .prepare(
            "SELECT name,sql FROM sqlite_schema WHERE name LIKE 'device_%' ORDER BY name",
          )
          .all(),
      ).toEqual(deviceDdlsBefore);
      // Old releases that expect pre-web-key-intake DDL refuse to open the upgraded catalog.
      const prevConfig = catalogConfigFor(
        CATALOG_ADDITIONS.slice(
          0,
          CATALOG_ADDITIONS.indexOf(WEB_KEY_INTAKE_ADDITION),
        ),
      );
      expect(() => readCatalogLayout(check, prevConfig)).toThrow();
    } finally {
      check.close();
    }

    // Reopen: old local batch and legacy device:<id> batch are both readable/resumable,
    // and new web-key batches + page saves succeed without touching device_connections.
    reopened = await createApplication(home, {
      indexRefreshIntervalMs: null,
      metadata: { lookup_ports: [], topic_search_ports: [] },
    });
    expect(
      (await reopened.importSessions.status(localBatch.batch_id)).initiated_by,
    ).toBe("local:web");
    expect(
      (await reopened.importSessions.status(legacyBatchId)).initiated_by,
    ).toBe(`device:${legacyConnId}`);
    const newBatch = await reopened.importSessions.create(
      { format: "bibtex", source: null, scope: "Web-key batch after rebuild" },
      { kind: "web-key" },
    );
    expect(newBatch.initiated_by).toBe("web-key");
    const saved = await reopened.capture.save({
      request_id: randomUUID(),
      page: {
        url: "https://example.org/paper-after-rebuild",
        title: "Paper saved via web-key after rebuild",
        meta: [],
        json_ld: [],
        is_pdf: false,
      },
    });
    expect(saved.batch_id).toBeTruthy();
    expect(
      (await reopened.importSessions.status(saved.batch_id)).initiated_by,
    ).toBe("web-key");
  } finally {
    await app?.close();
    await reopened?.close();
    await rm(home, { recursive: true, force: true });
  }
}, 40000);
