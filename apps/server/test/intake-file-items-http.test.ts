import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import {
  EMPTY_METADATA,
  parseMetadataObservation,
} from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import {
  mupdfBundleCandidates,
  resolveMupdfRuntime,
} from "../src/proofread/mupdf.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";
import { recognitionPdf } from "./intake-recognition-fixture.js";
import { syntheticPage } from "./intake-page-fixture.js";
import { IntakeRecognitionService } from "../src/literature/intake-recognition.js";
import {
  FileClueReader,
  type FileClues,
} from "../src/literature/file-clues.js";

async function fixture(
  recognition?: IntakeRecognitionService,
  availableBytes?: () => Promise<number>,
  clueReader?: FileClueReader,
) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-file-http-"));
  let now = Date.now();
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: {
      now: () => now,
      ...(recognition ? { recognition } : {}),
      ...(availableBytes ? { availableBytes } : {}),
      ...(clueReader ? { clueReader } : {}),
    },
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  const session = new ProductionWorkbenchSession(null, undefined);
  const server = await startWorkbenchHttp({
    session,
    access: workbenchTestAccess,
    assets: new Map([["/", { contentType: "text/html", body: "Synthetic" }]]),
    machine: {
      routes: machineBusinessRoutes(app),
    },
  });
  async function post(
    path: string,
    request: unknown = {},
    token = WORKBENCH_TEST_PASSWORD,
  ) {
    const response = await fetch(server.origin + "/api/v1/intake/" + path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: "chrome-extension://synthetic",
        "Content-Type": "application/json",
        "X-Sciretriever-Protocol-Version": "1",
      },
      body: JSON.stringify({ protocol_version: 1, request }),
    });
    return { status: response.status, ...(await response.json()) };
  }
  async function upload(
    path: string,
    data: Uint8Array,
    name = "Synthetic.pdf",
    relative: string | null = null,
    token = WORKBENCH_TEST_PASSWORD,
    signal?: AbortSignal,
  ) {
    const response = await fetch(server.origin + "/api/v1/intake/" + path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: "chrome-extension://synthetic",
        "Content-Type": "application/pdf",
        "X-Sciretriever-Protocol-Version": "1",
        "X-Sciretriever-File-Name": encodeURIComponent(name),
        ...(relative === null
          ? {}
          : { "X-Sciretriever-Relative-Path": encodeURIComponent(relative) }),
      },
      body: Buffer.from(data),
      ...(signal ? { signal } : {}),
    });
    return { status: response.status, ...(await response.json()) };
  }
  async function batch(format = "file") {
    const created = await post("batches", {
      format,
      source: null,
      scope: "Synthetic file intake",
    });
    expect(created.status).toBe(200);
    return created.result.batch.batch_id as string;
  }
  async function ready(id: string) {
    await vi.waitFor(
      async () => {
        const preview = await post(`batches/${id}/preview`);
        expect(preview.status).toBe(200);
        expect(preview.result.recognition.state).toBe("done");
      },
      { timeout: 20000, interval: 30 },
    );
  }
  async function finish(id: string) {
    const preview = await post(`batches/${id}/preview`);
    expect(preview.status).toBe(200);
    await vi.waitFor(
      async () =>
        expect((await post(`batches/${id}/status`)).result.batch.state).toBe(
          "finished",
        ),
      { timeout: 20000, interval: 30 },
    );
    return post(`batches/${id}/report`);
  }
  function sql(query: string) {
    const db = new DatabaseSync(join(home, "catalog.sqlite"), {
      readOnly: true,
    });
    try {
      return db.prepare(query).all();
    } finally {
      db.close();
    }
  }
  return {
    home,
    app,
    post,
    upload,
    batch,
    ready,
    finish,
    sql,
    advance: () => {
      now += 8 * 86400000;
    },
    async close() {
      await server.close();
      await session.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}
function candidate(source: string, doi: string) {
  return parseMetadataObservation({
    observation_id: randomUUID(),
    metadata: {
      ...EMPTY_METADATA,
      title: "A synthetic candidate article",
      identifiers: [{ namespace: "doi", value: doi }],
      publication_year: 2026,
    },
    provenance: {
      provenance_id: randomUUID(),
      source_kind: "metadata-provider",
      source_name: source,
      source_record_id: doi,
      observed_at: "2026-11-15T00:00:00Z",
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
it("admits a file-only item with multiple recognition candidates using fallback title and needs_metadata without re-querying", async () => {
  let calls = 0;
  const crossref = candidate("crossref", "10.5555/choice"),
    openalex = candidate("openalex", "10.5555/alternative");
  const f = await fixture(
    new IntakeRecognitionService({
      lookup: async () => [],
      search: async () => {
        calls++;
        return [crossref, openalex];
      },
    }),
  );
  try {
    const id = await f.batch("file"),
      uploaded = await f.upload(
        `batches/${id}/file-items`,
        recognitionPdf({
          info: { title: "A synthetic candidate article" },
          pages: [[{ text: "A synthetic candidate article 2026" }]],
        }),
      );
    const itemId = uploaded.result.item.item_id;
    const report = await f.finish(id);
    expect(report.result.batch.result).toBe("completed");
    expect(report.result.summary.records.created).toBe(1);
    expect(report.result.summary.records.needs_metadata).toBe(1);
    expect(calls).toBeGreaterThan(0);
    const after = calls;
    await f.post(`batches/${id}/preview`);
    expect(calls).toBe(after);
    const item = (await f.post(`batches/${id}/items/${itemId}/status`)).result
      .item;
    expect(item.recognition.state).toBe("candidates");
    expect(item).not.toHaveProperty("needs_decision");
    const found = (await f.app.library.search({ query: {} })).items[0]!;
    expect(found.literature.metadata.title).toBe(
      "A synthetic candidate article",
    );
    expect(found.needs_metadata).toBe(true);
  } finally {
    await f.close();
  }
}, 40000);
it("uploads a single PDF over HTTP, auto-admits after preview and matches its hash on a second batch", async () => {
  const f = await fixture();
  try {
    const pdf = recognitionPdf({ info: { title: "Synthetic HTTP file" } });
    for (let i = 0; i < 2; i++) {
      const id = await f.batch();
      const uploaded = await f.upload(`batches/${id}/file-items`, pdf);
      expect(uploaded.status).toBe(200);
      expect(uploaded.result.item).toMatchObject({
        origin: "file",
        unpaired: false,
        disposition: null,
      });
      expect(uploaded.result.item).not.toHaveProperty("needs_decision");
      const report = await f.finish(id);
      expect(report.result.batch.result).toBe("completed");
      expect(report.result.summary.records[i ? "matched" : "created"]).toBe(1);
      const files = await f.post(`batches/${id}/files`, { pending: false });
      expect(files.result.items[0].status).toBe(i ? "existing" : "uploaded");
    }
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(1);
    const only = (await f.app.library.search({ query: {} })).items[0]!
      .literature.literature_id;
    expect(
      (await f.app.library.detail(only)).primary_pdf!.article_identity_status,
    ).toBe("unverified");
    expect(f.sql("SELECT * FROM literature_needs_metadata")).toHaveLength(1);
    expect(f.sql("PRAGMA foreign_key_check")).toEqual([]);
  } finally {
    await f.close();
  }
}, 40000);
it("streams a PDF above 16 MiB as an item outside the JSON data budget and refuses insufficient disk space", async () => {
  const f = await fixture();
  try {
    const pdf = Buffer.from(recognitionPdf()),
      xref = /startxref\s+(\d+)/u.exec(pdf.toString())![1]!;
    const large = Buffer.concat([
      pdf,
      Buffer.alloc(17 * 1024 * 1024, 32),
      Buffer.from(`\nstartxref\n${xref}\n%%EOF\n`),
    ]);
    const id = await f.batch();
    expect((await f.upload(`batches/${id}/file-items`, large)).status).toBe(
      200,
    );
    expect(f.sql("SELECT * FROM import_parts")).toEqual([]);
    await f.ready(id);
    expect((await f.finish(id)).result.batch.result).toBe("completed");
    expect(
      (
        await f.app.library.detail(
          (await f.app.library.search({ query: {} })).items[0]!.literature
            .literature_id,
        )
      ).primary_pdf!.asset.size_bytes,
    ).toBe(large.length);
  } finally {
    await f.close();
  }
  const unavailable = await fixture(undefined, async () => 0);
  try {
    const id = await unavailable.batch();
    expect(
      await unavailable.upload(`batches/${id}/file-items`, recognitionPdf()),
    ).toMatchObject({ status: 507, code: "intake-disk-space" });
    expect(unavailable.sql("SELECT * FROM execution_candidates")).toEqual([]);
  } finally {
    await unavailable.close();
  }
}, 40000);
it("restores a hash-matched literature and refuses a conflicting recognized identifier without importing its observation", async () => {
  let identify = false;
  const f = await fixture(
    new IntakeRecognitionService({
      lookup: async () =>
        identify ? [candidate("crossref", "10.5555/contradicting")] : [],
      search: async () => [],
    }),
  );
  try {
    const pdf = recognitionPdf({
      info: {
        title: "A synthetic candidate article",
        subject: "10.5555/contradicting",
      },
    });
    const first = await f.batch();
    expect((await f.upload(`batches/${first}/file-items`, pdf)).status).toBe(
      200,
    );
    await f.ready(first);
    await f.finish(first);
    const lit = (await f.app.library.search({ query: {} })).items[0]!.literature
      .literature_id;
    const raw = new DatabaseSync(join(f.home, "catalog.sqlite"));
    try {
      raw
        .prepare(
          "INSERT INTO intake_withdrawn_objects VALUES('literature',?,?,?)",
        )
        .run(lit, first, "2026-11-15T00:00:00Z");
    } finally {
      raw.close();
    }
    const second = await f.batch();
    expect((await f.upload(`batches/${second}/file-items`, pdf)).status).toBe(
      200,
    );
    await f.ready(second);
    expect((await f.finish(second)).result.summary.records.restored).toBe(1);
    expect(f.sql("SELECT * FROM intake_withdrawn_objects")).toEqual([]);
    const current = await f.app.metadataFields.read(lit);
    await f.app.metadataFields.edit({
      literature_id: lit,
      expected_revision: current.metadata_revision,
      set: [
        {
          field: "identifiers",
          value: [{ namespace: "doi", value: "10.5555/original" }],
        },
      ],
      unlock: [],
    });
    identify = true;
    const third = await f.batch();
    expect((await f.upload(`batches/${third}/file-items`, pdf)).status).toBe(
      200,
    );
    await f.ready(third);
    const failed = await f.finish(third);
    expect(failed.result.items[0]).toMatchObject({
      disposition: "conflict",
      reason: "file-identity-conflict",
    });
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(1);
    expect(
      f.sql("SELECT * FROM provenances WHERE source_name='crossref'"),
    ).toEqual([]);
  } finally {
    await f.close();
  }
}, 40000);
it("matches an existing supplementary PDF by hash without creating literature or promoting it to primary", async () => {
  const f = await fixture();
  try {
    const pdf = recognitionPdf({
      info: { title: "Synthetic supplementary PDF" },
    });
    const first = await f.batch();
    expect((await f.upload(`batches/${first}/file-items`, pdf)).status).toBe(
      200,
    );
    await f.ready(first);
    const initial = await f.finish(first);
    const literatureId = initial.result.items[0].literature_id;
    const raw = new DatabaseSync(join(f.home, "catalog.sqlite"));
    try {
      raw
        .prepare(
          "UPDATE literature_assets SET role='supplementary' WHERE literature_id=? AND role='primary-pdf'",
        )
        .run(literatureId);
    } finally {
      raw.close();
    }
    const second = await f.batch();
    expect((await f.upload(`batches/${second}/file-items`, pdf)).status).toBe(
      200,
    );
    await f.ready(second);
    const report = await f.finish(second);
    expect(report.result.batch.result).toBe("completed");
    expect(report.result.summary.records.matched).toBe(1);
    expect(report.result.items[0]).toMatchObject({
      literature_id: literatureId,
      reason: "matched-by-supplementary",
    });
    expect(
      (await f.post(`batches/${second}/files`, { pending: false })).result
        .items[0].status,
    ).toBe("existing");
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(1);
    expect(f.sql("SELECT role FROM literature_assets")).toEqual([
      { role: "supplementary" },
    ]);
  } finally {
    await f.close();
  }
}, 40000);
it("cancels a running recognition query and cancels the batch without library writes", async () => {
  let entered!: () => void;
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let cancelled = false;
  const recognition = new IntakeRecognitionService({
    lookup: async (_ids, signal) =>
      new Promise((resolve, reject) => {
        entered();
        if (cancelled) {
          resolve([]);
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            cancelled = true;
            reject(signal.reason);
          },
          { once: true },
        );
      }),
    search: async () => [],
  });
  const f = await fixture(recognition);
  try {
    const id = await f.batch();
    expect(
      (
        await f.upload(
          `batches/${id}/file-items`,
          recognitionPdf({
            info: { title: "Cancellable input", subject: "10.5555/cancel" },
          }),
        )
      ).status,
    ).toBe(200);
    const before = JSON.stringify(f.sql("SELECT * FROM metadata_observations"));
    expect(
      (await f.post(`batches/${id}/preview`)).result.recognition.state,
    ).toBe("running");
    await reached;
    const cancelRes = await f.post(`batches/${id}/preview/cancel`);
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.result.recognition.state).toBe("cancelled");
    expect(cancelRes.result.batch.state).toBe("cancelled");
    expect(cancelled).toBe(true);
    expect(JSON.stringify(f.sql("SELECT * FROM metadata_observations"))).toBe(
      before,
    );
    expect(f.sql("SELECT * FROM literatures")).toEqual([]);
    // Cancelled batch cannot be previewed again.
    expect(await f.post(`batches/${id}/preview`)).toMatchObject({
      status: 409,
      code: "intake-batch-state",
    });
  } finally {
    await f.close();
  }
}, 40000);
it("pairs relative paths and excludes unmatched PDFs without admitting them, marking batch partial", async () => {
  const f = await fixture();
  try {
    const id = await f.batch("bibtex");
    expect(
      (
        await f.post(`batches/${id}/data`, {
          sequence: 0,
          data: "@article{one,title={Paired record},doi={10.5555/paired},file={:files/123/a.pdf:PDF}}",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await f.upload(
          `batches/${id}/file-items`,
          recognitionPdf(),
          "a.pdf",
          "Export/files/123/a.pdf",
        )
      ).status,
    ).toBe(200);
    const extra = await f.upload(
      `batches/${id}/file-items`,
      recognitionPdf({ info: { title: "Unmatched extra file" } }),
      "extra.pdf",
      "Export/extra.pdf",
    );
    expect(extra.status).toBe(200);
    const report = await f.finish(id);
    expect(report.result.batch.result).toBe("partial");
    expect(report.result.summary.records.created).toBe(1);
    expect(report.result.summary.files.missing).toBe(0);
    expect(
      report.result.items.some(
        (i: { disposition: string; reason: string }) =>
          i.disposition === "excluded" && i.reason === "unpaired-file",
      ),
    ).toBe(true);
    const unpaired = await f.post(`batches/${id}/items`, { needs: "unpaired" });
    expect(unpaired.result.items).toHaveLength(1);
    expect(unpaired.result.items[0].item_id).toBe(extra.result.item.item_id);
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(1);
    await vi.waitFor(
      () =>
        expect(
          f.sql(
            "SELECT * FROM execution_candidates WHERE transfer_id LIKE 'intake-%'",
          ),
        ).toHaveLength(0),
      { timeout: 20000 },
    );
  } finally {
    await f.close();
  }
}, 40000);
it("discards unmatched files by default and deletes staged candidates on cancellation or expiry", async () => {
  const f = await fixture();
  try {
    const id = await f.batch("records");
    const uploaded = await f.upload(
      `batches/${id}/file-items`,
      recognitionPdf(),
    );
    expect(uploaded.status).toBe(200);
    await f.ready(id);
    const report = await f.finish(id);
    expect(report.result.summary.records.created).toBe(0);
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(0);
    await vi.waitFor(
      () =>
        expect(
          f.sql(
            "SELECT * FROM execution_candidates WHERE transfer_id LIKE 'intake-%'",
          ),
        ).toHaveLength(0),
      { timeout: 20000 },
    );
    for (const expired of [false, true]) {
      const other = await f.batch();
      expect(
        (await f.upload(`batches/${other}/file-items`, recognitionPdf()))
          .status,
      ).toBe(200);
      const candidate = JSON.parse(
        String(
          f.sql("SELECT record_json FROM execution_candidates")[0]!.record_json,
        ),
      );
      if (expired) {
        f.advance();
        await f.app.importSessions.sweep();
      } else expect((await f.post(`batches/${other}/cancel`)).status).toBe(200);
      expect(f.sql("SELECT * FROM execution_candidates")).toHaveLength(0);
      await expect(
        stat(join(f.app.files.root, candidate.reference)),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect((await f.post(`batches/${other}/status`)).result.batch.state).toBe(
        "cancelled",
      );
    }
  } finally {
    await f.close();
  }
}, 40000);
it("checks filename, relative paths, and credentials, and reports non-PDF and encrypted file items", async () => {
  const f = await fixture();
  try {
    const id = await f.batch();
    expect(
      await f.upload(
        `batches/${id}/file-items`,
        recognitionPdf(),
        "a.pdf",
        null,
        "srd1_retired_token",
      ),
    ).toMatchObject({ status: 401, code: "login-failed" });
    for (const path of [
      "/a.pdf",
      "x//a.pdf",
      "x/../a.pdf",
      "x/./a.pdf",
      "x\\a.pdf",
      "x/b.pdf",
      "x/" + "a".repeat(1024) + "/a.pdf",
    ])
      expect(
        (
          await f.upload(
            `batches/${id}/file-items`,
            recognitionPdf(),
            "a.pdf",
            path,
          )
        ).status,
      ).toBe(400);
    expect(
      (await f.upload(`batches/${id}/file-items`, Buffer.from("not a PDF")))
        .result.item.disposition,
    ).toBe("rejected");
    const mupdf = await resolveMupdfRuntime(mupdfBundleCandidates(undefined));
    if (!mupdf) throw new Error("MuPDF runtime required");
    const encDir = await mkdtemp(join(tmpdir(), "sciretriever-http-enc-"));
    let encrypted: Buffer;
    try {
      const src = join(encDir, "in.pdf"),
        out = join(encDir, "out.pdf");
      await writeFile(src, recognitionPdf());
      const run = spawnSync(
        mupdf.executable,
        [
          "clean",
          "-E",
          "aes-128",
          "-U",
          "userpass",
          "-O",
          "ownerpass",
          src,
          out,
        ],
        { encoding: "utf8" },
      );
      if (run.status !== 0)
        throw new Error(`mutool clean failed: ${run.stderr || run.stdout}`);
      encrypted = await readFile(out);
    } finally {
      await rm(encDir, { recursive: true, force: true });
    }
    expect(
      (await f.upload(`batches/${id}/file-items`, encrypted)).result.item
        .disposition,
    ).toBe("rejected");
    const report = await f.finish(id);
    expect(
      report.result.items.map((item: { reason: string }) => item.reason).sort(),
    ).toEqual(["encrypted-pdf", "non-pdf-file"]);
    expect(f.sql("SELECT * FROM execution_candidates")).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 40000);
it("checks a PDF page's declared hash and size before recognition and leaves no literature or candidate on mismatch", async () => {
  const f = await fixture();
  try {
    for (const [descriptor, code] of [
      [{ sha256: "0".repeat(64) }, "intake-file-hash-mismatch"],
      [{ size_bytes: 1 }, "intake-file-size-mismatch"],
    ] as const) {
      const saved = await f.post("pages/save", {
        request_id: randomUUID(),
        page: { ...syntheticPage(), is_pdf: true },
        file: {
          file_name: "page.pdf",
          source_url: "https://synthetic.invalid/page.pdf",
          ...descriptor,
        },
      });
      expect(saved.status).toBe(200);
      expect(
        await f.upload(
          `batches/${saved.result.batch_id}/files/${saved.result.file.file_id}/bytes`,
          recognitionPdf(),
        ),
      ).toMatchObject({ status: 400, code });
      expect(f.sql("SELECT * FROM literatures")).toEqual([]);
      expect(f.sql("SELECT * FROM execution_candidates")).toEqual([]);
    }
  } finally {
    await f.close();
  }
}, 40000);
it("recognizes a PDF page by the DOI typed for it when the file has none, and the same save then returns the final receipt (E06)", async () => {
  const asked: string[][] = [];
  const f = await fixture(
    new IntakeRecognitionService({
      lookup: async (ids) => {
        asked.push(ids.map((id) => `${id.namespace}:${id.value}`));
        return [candidate("crossref", "10.5555/typed")];
      },
      search: async () => [],
    }),
  );
  try {
    // A scan: no title, no identifier in the file; the address has none either.
    const request = {
      request_id: randomUUID(),
      page: {
        url: "https://synthetic.invalid/download/scan.pdf",
        title: null,
        meta: [
          { attribute: "name", key: "citation_doi", content: "10.5555/typed" },
        ],
        json_ld: [],
        is_pdf: true,
      },
      file: {
        file_name: "scan.pdf",
        source_url: "https://synthetic.invalid/download/scan.pdf",
      },
    };
    const saved = await f.post("pages/save", request);
    expect(saved).toMatchObject({
      status: 200,
      result: { literature_id: null, file: { status: "pending" } },
    });
    const uploaded = await f.upload(
      `batches/${saved.result.batch_id}/files/${saved.result.file.file_id}/bytes`,
      recognitionPdf({ pages: [[]] }),
    );
    expect(uploaded).toMatchObject({
      status: 200,
      result: { file: { status: "uploaded" } },
    });
    expect(asked).toEqual([["doi:10.5555/typed"]]);
    const final = await f.post("pages/save", request);
    expect(final).toMatchObject({
      status: 200,
      result: { disposition: "created" },
    });
    expect(final.result.literature_id).toEqual(expect.any(String));
    expect(
      (await f.app.library.detail(final.result.literature_id)).literature
        .metadata.identifiers,
    ).toContainEqual({ namespace: "doi", value: "10.5555/typed" });
  } finally {
    await f.close();
  }
}, 40000);
it("discards a PDF page upload aborted while recognition is pending, before any literature is admitted", async () => {
  let entered = false;
  const f = await fixture(
    new IntakeRecognitionService({
      lookup: async (_ids, signal) =>
        new Promise((_, reject) => {
          entered = true;
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
      search: async () => [],
    }),
  );
  try {
    const saved = await f.post("pages/save", {
      request_id: randomUUID(),
      page: { ...syntheticPage(), is_pdf: true },
      file: {
        file_name: "page.pdf",
        source_url: "https://synthetic.invalid/page.pdf",
      },
    });
    expect(saved.status).toBe(200);
    const controller = new AbortController();
    const uploaded = f.upload(
      `batches/${saved.result.batch_id}/files/${saved.result.file.file_id}/bytes`,
      recognitionPdf({
        info: {
          title: "A synthetic candidate article",
          subject: "10.5555/aborted",
        },
      }),
      "Synthetic.pdf",
      null,
      WORKBENCH_TEST_PASSWORD,
      controller.signal,
    );
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 20000 });
    controller.abort();
    await expect(uploaded).rejects.toThrow();
    await vi.waitFor(
      () => expect(f.sql("SELECT * FROM execution_candidates")).toEqual([]),
      { timeout: 20000 },
    );
    expect(f.sql("SELECT * FROM literatures")).toEqual([]);
  } finally {
    await f.close();
  }
}, 40000);
it("reports paired bytes as a file conflict when the stored primary differs or a declared size is wrong, without failing the accepted metadata", async () => {
  const f = await fixture();
  try {
    const saved = await f.post("pages/save", {
      request_id: randomUUID(),
      page: syntheticPage({
        title: "Existing paper",
        identifiers: [{ namespace: "doi", value: "10.5555/existing" }],
      }),
      file: {
        file_name: "original.pdf",
        source_url: "https://synthetic.invalid/original.pdf",
      },
    });
    expect(
      (
        await f.upload(
          `batches/${saved.result.batch_id}/files/${saved.result.file.file_id}/bytes`,
          recognitionPdf(),
        )
      ).status,
    ).toBe(200);
    const old = (await f.app.library.detail(saved.result.literature_id))
      .primary_pdf!.asset.sha256;
    for (const sizeMismatch of [false, true]) {
      const id = await f.batch("records");
      const metadata = {
        ...EMPTY_METADATA,
        title: sizeMismatch ? "Declared file size" : "Existing paper",
        identifiers: [
          {
            namespace: "doi",
            value: sizeMismatch ? "10.5555/size" : "10.5555/existing",
          },
        ],
      };
      expect(
        (
          await f.post(`batches/${id}/data`, {
            sequence: 0,
            data: {
              records: [
                {
                  external_id: "record",
                  metadata,
                  files: [
                    {
                      external_id: "files/a.pdf",
                      file_name: "a.pdf",
                      media_type: "application/pdf",
                      preferred: true,
                      ...(sizeMismatch ? { size_bytes: 1 } : {}),
                    },
                  ],
                },
              ],
            },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await f.upload(
            `batches/${id}/file-items`,
            recognitionPdf({ info: { title: "Different bytes" } }),
            "a.pdf",
            "files/a.pdf",
          )
        ).status,
      ).toBe(200);
      await f.ready(id);
      const report = await f.finish(id);
      if (sizeMismatch) {
        expect(report.result.batch.result).toBe("partial");
        expect(report.result.summary.files.conflicts).toBe(1);
      } else {
        expect(report.result.batch.result).toBe("completed");
        expect(report.result.summary.files.attached).toBe(1);
        expect(report.result.summary.files.conflicts).toBe(0);
      }
      expect(report.result.items[0].literature_id).not.toBeNull();
    }
    expect(
      (await f.app.library.detail(saved.result.literature_id)).primary_pdf!
        .asset.sha256,
    ).toBe(old);
  } finally {
    await f.close();
  }
}, 40000);
it("counts malformed JSON-LD in a captured page's batch report", async () => {
  const f = await fixture();
  try {
    const saved = await f.post("pages/save", {
      request_id: randomUUID(),
      page: {
        ...syntheticPage({ title: "Original tag title" }),
        json_ld: ["{"],
      },
    });
    expect(saved.status).toBe(200);
    expect(
      (await f.post(`batches/${saved.result.batch_id}/report`)).result.summary
        .excluded,
    ).toContainEqual({ kind: "invalid-json-ld", count: 1 });
  } finally {
    await f.close();
  }
}, 40000);
it("captures original tags and a PDF page, preserving only a scrubbed actual PDF address", async () => {
  const f = await fixture();
  try {
    const raw = syntheticPage({ title: "Original page" });
    const preview = await f.post("pages/preview", { page: raw });
    expect(preview).toMatchObject({
      status: 200,
      result: { metadata: { title: "Original page" } },
    });
    const page = {
      ...raw,
      is_pdf: true,
      url: "https://synthetic.invalid/original.pdf?context=synthetic-context",
      meta: [
        ...raw.meta,
        {
          attribute: "name",
          key: "private-context",
          content: "synthetic-not-retained",
        },
      ],
    };
    const request = {
      request_id: randomUUID(),
      page,
      file: {
        file_name: "page.pdf",
        source_url: "https://synthetic.invalid/actual.pdf?download=1#page=2",
      },
    };
    const saved = await f.post("pages/save", request);
    expect(saved).toMatchObject({
      status: 200,
      result: {
        literature_id: null,
        disposition: null,
        file: { literature_id: null, status: "pending" },
      },
    });
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(0);
    expect(
      JSON.stringify(f.sql("SELECT recognition_json FROM intake_items")),
    ).not.toMatch(/synthetic-context|synthetic-not-retained/u);
    const uploaded = await f.upload(
      `batches/${saved.result.batch_id}/files/${saved.result.file.file_id}/bytes`,
      recognitionPdf({ info: { title: "PDF page article" } }),
    );
    expect(uploaded).toMatchObject({
      status: 200,
      result: { file: { status: "uploaded" } },
    });
    const replay = await f.post("pages/save", request);
    expect(replay.result.literature_id).toBe(
      uploaded.result.file.literature_id,
    );
    expect(f.sql("SELECT source_url FROM literature_assets")).toEqual([
      { source_url: "https://synthetic.invalid/actual.pdf" },
    ]);
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 40000);

const duplicateTitle = "Solid electrolytes: a comprehensive review";
const duplicateRecord = (title = duplicateTitle) => ({
  title,
  author: [{ family: "Doe", given: "Jane" }],
  issued: { "date-parts": [[2020]] },
  type: "article-journal",
});
async function duplicateBatch(
  f: Awaited<ReturnType<typeof fixture>>,
  title = duplicateTitle,
) {
  const id = await f.batch("csl-json");
  expect(
    (
      await f.post(`batches/${id}/data`, {
        sequence: 0,
        data: JSON.stringify([duplicateRecord(title)]),
      })
    ).status,
  ).toBe(200);
  return id;
}
it("admits sequential similar HTTP records as created while recording possible_duplicates", async () => {
  const f = await fixture();
  try {
    const id = await f.batch("csl-json");
    expect(
      (
        await f.post(`batches/${id}/data`, {
          sequence: 0,
          data: JSON.stringify([
            duplicateRecord(),
            duplicateRecord(duplicateTitle + "s"),
          ]),
        })
      ).status,
    ).toBe(200);
    const preview = await f.post(`batches/${id}/preview`);
    expect(preview.result.summary.records).toMatchObject({
      created: 2,
      possible_duplicates: 0,
    });
    const report = await f.finish(id);
    expect(report.result.batch.result).toBe("completed");
    expect(report.result.summary.records).toMatchObject({
      created: 2,
      possible_duplicates: 1,
      pending_decision: 0,
    });
    const [first, second] = report.result.items;
    expect(first.disposition).toBe("created");
    expect(second).toMatchObject({
      disposition: "created",
      literature_id: expect.any(String),
    });
    const items = (await f.post(`batches/${id}/items`)).result.items;
    const flagged = items.filter(
      (i: { possible_duplicates: unknown[] }) =>
        i.possible_duplicates.length > 0,
    );
    expect(flagged).toHaveLength(1);
    expect(
      flagged[0].possible_duplicates.map(
        (c: { literature_id: string }) => c.literature_id,
      ),
    ).toEqual([first.literature_id]);
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(2);
  } finally {
    await f.close();
  }
}, 30000);
it("admits suspected duplicate records as created while preserving strict and identified matches", async () => {
  const f = await fixture();
  try {
    const first = await duplicateBatch(f);
    const original = (await f.finish(first)).result.items[0].literature_id;
    const second = await duplicateBatch(f, duplicateTitle + "s");
    const preview = await f.post(`batches/${second}/preview`);
    expect(preview.result.summary.records).toMatchObject({
      created: 1,
      possible_duplicates: 1,
    });
    const secondReport = await f.finish(second);
    expect(secondReport.result.batch.result).toBe("completed");
    expect(secondReport.result.summary.records).toMatchObject({
      created: 1,
      possible_duplicates: 1,
      pending_decision: 0,
    });
    expect(secondReport.result.items[0].literature_id).not.toBe(original);
    const secondItem = (await f.post(`batches/${second}/items`)).result
      .items[0];
    expect(secondItem.possible_duplicates).toMatchObject([
      { literature_id: original },
    ]);
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(2);
    const strict = await duplicateBatch(f);
    const strictPreview = await f.post(`batches/${strict}/preview`);
    expect(strictPreview.result.summary.records).toMatchObject({
      matched: 1,
      possible_duplicates: 0,
    });
    expect((await f.finish(strict)).result.items[0].literature_id).toBe(
      original,
    );
    const identified = await f.batch("csl-json");
    await f.post(`batches/${identified}/data`, {
      sequence: 0,
      data: JSON.stringify([
        { ...duplicateRecord(), DOI: "10.5555/identified-duplicate" },
      ]),
    });
    expect(
      (await f.post(`batches/${identified}/preview`)).result.summary.records
        .possible_duplicates,
    ).toBe(0);
    await f.finish(identified);
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(3);
  } finally {
    await f.close();
  }
}, 30000);
it("finishes suspected duplicate batches immediately without pending decisions or expiry after thirty days", async () => {
  const f = await fixture();
  try {
    const originalBatch = await duplicateBatch(f);
    const original = (await f.finish(originalBatch)).result.items[0]
      .literature_id;
    const dup = await duplicateBatch(f, duplicateTitle + "s");
    const report = (await f.finish(dup)).result;
    expect(report.batch).toMatchObject({
      batch_id: dup,
      state: "finished",
      result: "completed",
    });
    expect(report.summary.records).toMatchObject({
      created: 1,
      possible_duplicates: 1,
      pending_decision: 0,
    });
    const item = (await f.post(`batches/${dup}/items`)).result.items[0];
    expect(item.possible_duplicates).toMatchObject([
      { literature_id: original },
    ]);
    for (let i = 0; i < 4; i++) f.advance();
    await f.app.importSessions.sweep();
    expect(
      (await f.post(`batches/${dup}/report`)).result.items[0],
    ).toMatchObject({
      disposition: "created",
      reason: null,
    });
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(2);
    expect(f.sql("PRAGMA foreign_key_check")).toEqual([]);
  } finally {
    await f.close();
  }
}, 30000);
// ADR 0086 §4 (b4a55e66): similarity creates a new paper with possible_duplicates.
const dupOf = (id: string, head: object) => ({
  ...head,
  matched_by: null,
  library_title: null,
  possible_duplicates: [
    expect.objectContaining({ literature_id: id, title: duplicateTitle }),
  ],
});
const dupPreview = (id: string) =>
  dupOf(id, { found: false, literature_id: null });
const dupCreated = (id: string) => dupOf(id, { disposition: "created" });
it("creates a new paper linked via possible_duplicates for single-page HTTP capture with stable replay and rejects duplicate_decision", async () => {
  const f = await fixture();
  try {
    const batch = await duplicateBatch(f);
    const original = (await f.finish(batch)).result.items[0].literature_id;
    const page = syntheticPage({
      title: duplicateTitle + "s",
      publication_year: 2020,
      authors: [
        {
          kind: "person",
          display_name: "Jane Doe",
          given_name: "Jane",
          family_name: "Doe",
          orcid: null,
          affiliations: [],
        },
      ],
    });
    const preview = await f.post("pages/preview", { page });
    expect(preview.result).toMatchObject(dupPreview(original));
    const request = {
      request_id: randomUUID(),
      page,
      folder_ids: [],
      file: null,
    };
    expect(
      await f.post("pages/save", {
        ...request,
        duplicate_decision: { kind: "merge", literature_id: original },
      }),
    ).toMatchObject({ status: 400, code: "intake-input-invalid" });
    const saved = await f.post("pages/save", request);
    expect(saved.status).toBe(200);
    expect(saved.result.literature_id).not.toBe(original);
    expect(saved.result).toMatchObject(dupCreated(original));
    await vi.waitFor(
      async () =>
        expect(
          (await f.post("pages/save", request)).result.metadata.status,
        ).toBe("partial"),
      { timeout: 20000 },
    );
    const settled = (await f.post("pages/save", request)).result;
    expect((await f.post("pages/save", request)).result).toEqual(settled);
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(2);
    const detail = await f.app.library.detail(saved.result.literature_id);
    expect(
      detail.metadata_observations.some(
        (o) => o.provenance.source_name === "web-capture",
      ),
    ).toBe(true);
  } finally {
    await f.close();
  }
}, 30000);
it("admits suspected duplicate PDF file-items immediately with possible_duplicates and cleans up staged bytes", async () => {
  const f = await fixture();
  try {
    const first = await f.batch();
    const title = "Solid electrolytes and molecular transport review";
    await f.upload(
      `batches/${first}/file-items`,
      recognitionPdf({ info: { title } }),
    );
    await f.finish(first);
    const dup = await f.batch();
    await f.upload(
      `batches/${dup}/file-items`,
      recognitionPdf({ info: { title: title + "s" } }),
    );
    const report = (await f.finish(dup)).result;
    expect(report.batch.result).toBe("completed");
    expect(report.summary.records).toMatchObject({
      created: 1,
      possible_duplicates: 1,
      pending_decision: 0,
    });
    expect(report.items[0].disposition).toBe("created");
    const item = (await f.post(`batches/${dup}/items`)).result.items[0];
    expect(item.possible_duplicates).toHaveLength(1);
    expect(
      f.sql("SELECT * FROM literature_assets WHERE role='primary-pdf'"),
    ).toHaveLength(2);
    await vi.waitFor(
      () =>
        expect(
          f.sql(
            "SELECT * FROM execution_candidates WHERE transfer_id LIKE 'intake-%'",
          ),
        ).toHaveLength(0),
      { timeout: 20000 },
    );
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(2);
    expect(f.sql("PRAGMA foreign_key_check")).toEqual([]);
  } finally {
    await f.close();
  }
}, 30000);
it("preserves different same-title papers and source-library matching without fuzzy decisions", async () => {
  const f = await fixture();
  try {
    const id = await f.batch("csl-json");
    await f.post(`batches/${id}/data`, {
      sequence: 0,
      data: JSON.stringify([
        {
          ...duplicateRecord("Introduction"),
          author: [{ family: "Alpha", given: "Alice" }],
        },
        {
          ...duplicateRecord("Introduction"),
          author: [{ family: "Beta", given: "Bob" }],
        },
      ]),
    });
    expect((await f.finish(id)).result.summary.records).toMatchObject({
      created: 2,
      possible_duplicates: 0,
    });
    const original = (await f.sql("SELECT literature_id FROM literatures"))[0]!
      .literature_id;
    expect(original).toBeTypeOf("string");
    const library = {
      system: "synthetic",
      library_id: "stable-library",
      identity: "global",
      name: "Synthetic",
    };
    for (const title of [duplicateTitle, duplicateTitle + "s"]) {
      const created = await f.post("batches", {
        format: "records",
        source: library,
        scope: "Synthetic source library",
      });
      const batch = created.result.batch.batch_id;
      await f.post(`batches/${batch}/data`, {
        sequence: 0,
        data: {
          records: [
            {
              external_id: "same-record",
              metadata: { ...EMPTY_METADATA, title },
              source_type: null,
              groups: [],
              user_tags: [],
              annotations: [],
              files: [],
            },
          ],
          groups: [],
        },
      });
      expect(
        (await f.post(`batches/${batch}/preview`)).result.summary.records
          .possible_duplicates,
      ).toBe(0);
      await f.finish(batch);
    }
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(3);
    expect(
      f.sql(
        "SELECT * FROM external_object_mappings WHERE object_kind='record'",
      ),
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 30000);
it("links a suspected duplicate via possible_duplicates across PDF-page preview, save and byte admission", async () => {
  const f = await fixture();
  try {
    const original = (await f.finish(await duplicateBatch(f))).result.items[0]
      .literature_id;
    const title = duplicateTitle + "s";
    const page = { ...syntheticPage({ title }), is_pdf: true };
    expect((await f.post("pages/preview", { page })).result).toMatchObject(
      dupPreview(original),
    );
    const data = recognitionPdf({ info: { title } });
    const request = {
      request_id: randomUUID(),
      page,
      folder_ids: [],
      file: {
        file_name: "Synthetic.pdf",
        size_bytes: data.byteLength,
        sha256: null,
        source_url: "https://synthetic.invalid/paper.pdf",
      },
    };
    const saved = await f.post("pages/save", request);
    expect(saved.status).toBe(200);
    expect(
      (
        await f.upload(
          `batches/${saved.result.batch_id}/files/${saved.result.file.file_id}/bytes`,
          data,
        )
      ).status,
    ).toBe(200);
    const replay = await f.post("pages/save", request);
    expect(replay.result.literature_id).not.toBe(original);
    expect(replay.result).toMatchObject(dupCreated(original));
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(2);
    expect(
      f.sql(
        "SELECT literature_id FROM literature_assets WHERE role='primary-pdf'",
      ),
    ).toEqual([{ literature_id: replay.result.literature_id }]);
  } finally {
    await f.close();
  }
}, 30000);
it("creates a second paper linked via possible_duplicates for a newly discovered PDF-page suspected duplicate", async () => {
  const f = await fixture();
  try {
    const original = (await f.finish(await duplicateBatch(f))).result.items[0]
      .literature_id;
    const title = duplicateTitle + "s";
    const data = recognitionPdf({ info: { title } });
    const request = {
      request_id: randomUUID(),
      page: { ...syntheticPage(), is_pdf: true },
      folder_ids: [],
      file: {
        file_name: "Untitled.pdf",
        size_bytes: data.byteLength,
        sha256: null,
        source_url: "https://synthetic.invalid/paper.pdf",
      },
    };
    const saved = await f.post("pages/save", request);
    expect(saved.status).toBe(200);
    const uploaded = await f.upload(
      `batches/${saved.result.batch_id}/files/${saved.result.file.file_id}/bytes`,
      data,
    );
    expect(uploaded.status).toBe(200);
    expect(uploaded.result.file.literature_id).not.toBe(original);
    expect(uploaded.result.file).toMatchObject({
      status: "uploaded",
    });
    const replay = await f.post("pages/save", request);
    expect(replay.result).toMatchObject({
      literature_id: uploaded.result.file.literature_id,
      ...dupCreated(original),
    });
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(2);
    expect(
      f.sql(
        "SELECT * FROM execution_candidates WHERE transfer_id LIKE 'intake-%'",
      ),
    ).toHaveLength(0);
    expect(
      f.sql(
        "SELECT literature_id FROM literature_assets WHERE role='primary-pdf'",
      ),
    ).toEqual([{ literature_id: replay.result.literature_id }]);
  } finally {
    await f.close();
  }
}, 30000);
it("attaches a paired PDF immediately when a suspected duplicate record is admitted", async () => {
  const f = await fixture();
  try {
    await f.finish(await duplicateBatch(f));
    const id = await f.batch("records");
    const bytes = recognitionPdf({ info: { title: "Synthetic paired bytes" } });
    await f.post(`batches/${id}/data`, {
      sequence: 0,
      data: {
        records: [
          {
            external_id: "paired-paper",
            metadata: {
              ...EMPTY_METADATA,
              title: duplicateTitle + "s",
              authors: [
                {
                  kind: "person",
                  display_name: "Jane Doe",
                  given_name: "Jane",
                  family_name: "Doe",
                  orcid: null,
                  affiliations: [],
                },
              ],
              publication_year: 2020,
              publication_form: "journal-article",
            },
            source_type: null,
            groups: [],
            user_tags: [],
            annotations: [],
            files: [
              {
                external_id: "folder/paper.pdf",
                file_name: "paper.pdf",
                media_type: "application/pdf",
                preferred: true,
                size_bytes: bytes.byteLength,
                sha256: null,
              },
            ],
          },
        ],
        groups: [],
      },
    });
    expect(
      (
        await f.upload(
          `batches/${id}/file-items`,
          bytes,
          "paper.pdf",
          "folder/paper.pdf",
        )
      ).status,
    ).toBe(200);
    expect(
      (await f.post(`batches/${id}/preview`)).result.summary.records
        .possible_duplicates,
    ).toBe(1);
    const report = (await f.finish(id)).result;
    expect(report.batch.result).toBe("completed");
    expect(report.summary.records).toMatchObject({
      created: 1,
      possible_duplicates: 1,
      pending_decision: 0,
    });
    expect(report.summary.files.uploaded).toBe(1);
    await vi.waitFor(
      () =>
        expect(
          f.sql(
            "SELECT * FROM execution_candidates WHERE transfer_id LIKE 'intake-%'",
          ),
        ).toHaveLength(0),
      { timeout: 20000 },
    );
    expect(
      f.sql(
        `SELECT * FROM literature_assets WHERE literature_id='${report.items[0].literature_id}' AND role='primary-pdf'`,
      ),
    ).toHaveLength(1);
    expect(f.sql("PRAGMA foreign_key_check")).toEqual([]);
  } finally {
    await f.close();
  }
}, 30000);
it("receives missing PDF for a suspected duplicate record immediately without stopping for a decision", async () => {
  const f = await fixture();
  try {
    await f.finish(await duplicateBatch(f));
    const id = await f.batch("bibtex");
    const text = `@article{k,title={${duplicateTitle}s},author={Doe, Jane},year={2020},journal={J},file={Full Text PDF:paper.pdf:application/pdf}}`;
    await f.post(`batches/${id}/data`, { sequence: 0, data: text });
    expect((await f.post(`batches/${id}/preview`)).status).toBe(200);
    await vi.waitFor(
      async () =>
        expect(
          (await f.post(`batches/${id}/status`)).result.batch.progress?.phase,
        ).toBe("files"),
      { timeout: 20000, interval: 30 },
    );
    const [file] = (await f.post(`batches/${id}/files`, { pending: true }))
      .result.items;
    expect(file.status).toBe("pending");
    expect(
      (
        await f.upload(
          `batches/${id}/files/${file.file_id}/bytes`,
          recognitionPdf(),
        )
      ).status,
    ).toBe(200);
    expect((await f.post(`batches/${id}/report`)).result.batch.result).toBe(
      "completed",
    );
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(2);
  } finally {
    await f.close();
  }
}, 30000);
it("clears materialized work after a failed background admission without undoing its accepted identity", async () => {
  const f = await fixture();
  try {
    // 1) Single-record admission path (adhoc records without identifiers bypass batching).
    const singleId = await f.batch("csl-json");
    await f.post(`batches/${singleId}/data`, {
      sequence: 0,
      data: JSON.stringify([
        { title: "Accepted before single-path failure" },
        { title: "Never processed single-path" },
      ]),
    });
    const run = f.app.database.run.bind(f.app.database);
    const singleSpy = vi
      .spyOn(f.app.database, "run")
      .mockImplementation(async (command, ...rest) => {
        if (command.kind === "import_write" && command.action.op === "result")
          throw new Error("Synthetic failed record checkpoint");
        return run(command, ...rest);
      });
    try {
      expect((await f.finish(singleId)).result.batch.result).toBe("failed");
      await vi.waitFor(
        () =>
          expect(
            f.sql(
              `SELECT recognition_json FROM intake_items WHERE batch_id='${singleId}'`,
            ),
          ).toEqual([{ recognition_json: null }, { recognition_json: null }]),
        { timeout: 20000 },
      );
    } finally {
      singleSpy.mockRestore();
    }
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(1);
    expect(f.sql("SELECT * FROM import_parts")).toHaveLength(0);

    // 2) Bulk admission path (importAdmitBatch): first chunk commits, second chunk fails.
    const bulkId = await f.batch("csl-json");
    await f.post(`batches/${bulkId}/data`, {
      sequence: 0,
      data: JSON.stringify([
        {
          title: "Accepted before bulk failure 1",
          DOI: "10.5555/bulk-before-1",
        },
        {
          title: "Accepted before bulk failure 2",
          DOI: "10.5555/bulk-before-2",
        },
      ]),
    });
    await f.post(`batches/${bulkId}/data`, {
      sequence: 1,
      data: JSON.stringify([
        { title: "Never processed bulk 1", DOI: "10.5555/bulk-after-1" },
        { title: "Never processed bulk 2", DOI: "10.5555/bulk-after-2" },
      ]),
    });
    const admitBatch = f.app.database.importAdmitBatch.bind(f.app.database);
    let bulkCalls = 0;
    const bulkSpy = vi
      .spyOn(f.app.database, "importAdmitBatch")
      .mockImplementation(async (command, ...rest) => {
        bulkCalls++;
        if (bulkCalls >= 2)
          throw new Error("Synthetic failed bulk admission checkpoint");
        return admitBatch(command, ...rest);
      });
    try {
      expect((await f.finish(bulkId)).result.batch.result).toBe("failed");
      expect(bulkCalls).toBe(2);
      await vi.waitFor(
        () =>
          expect(
            f.sql(
              `SELECT recognition_json FROM intake_items WHERE batch_id='${bulkId}'`,
            ),
          ).toEqual([
            { recognition_json: null },
            { recognition_json: null },
            { recognition_json: null },
            { recognition_json: null },
          ]),
        { timeout: 20000 },
      );
    } finally {
      bulkSpy.mockRestore();
    }
    // 1 from single-record path + 2 from bulk chunk 1 remain accepted; parts are cleared.
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(3);
    expect(f.sql("SELECT * FROM import_parts")).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 40000);
it("serializes concurrent similar page saves as distinct papers linked via possible_duplicates", async () => {
  const f = await fixture();
  try {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        f.post("pages/save", {
          request_id: randomUUID(),
          page: syntheticPage({
            title: `Solid electrolytes and molecular transport review ${i}`,
          }),
          folder_ids: [],
          file: null,
        }),
      ),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.every((r) => r.result.disposition === "created")).toBe(true);
    expect(results.every((r) => r.result.matched_by === null)).toBe(true);
    expect(new Set(results.map((r) => r.result.literature_id)).size).toBe(8);
    expect(
      results.filter((r) => r.result.possible_duplicates.length > 0),
    ).toHaveLength(7);
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(8);
    expect(f.sql("SELECT * FROM intake_page_requests")).toHaveLength(8);
  } finally {
    await f.close();
  }
}, 30000);

it("supplements an existing PDF-less literature via a single-file batch when DOI and title match, refuses overwriting an existing primary PDF, and flags boundary cases", async () => {
  const f = await fixture();
  try {
    const title = "Synthetic tetrazole salt library paper";
    const doi = "10.5555/synth.supplement-batch";
    const imported = await f.app.importSessions.importBibliography(
      Buffer.from(
        `TY  - JOUR\nTI  - ${title}\nDO  - ${doi}\nPY  - 2024\nER  - \n`,
      ),
      "ris",
      null,
      "cli",
    );
    const existingId = imported.items[0]!.literature_id!;
    expect((await f.app.library.detail(existingId)).primary_pdf).toBeNull();

    // 1 & 2: Single-file batch with matching DOI and title recognizes the
    // existing paper (without external sources) and attaches the PDF as primary.
    const pdf1 = recognitionPdf({
      pages: [[{ text: `${title} doi:${doi}` }]],
    });
    const sha1 = createHash("sha256").update(pdf1).digest("hex");
    const first = await f.batch("file");
    expect(
      (await f.upload(`batches/${first}/file-items`, pdf1, "paper.pdf")).status,
    ).toBe(200);
    const report1 = await f.finish(first);
    expect(report1.result.summary.records).toMatchObject({
      matched: 1,
      created: 0,
      possible_duplicates: 0,
    });
    const item1 = (await f.post(`batches/${first}/items`)).result.items[0];
    expect(item1.recognition).toMatchObject({
      state: "recognized",
      step: 2,
      literature_id: existingId,
    });
    expect(item1.possible_duplicates).toEqual([]);
    expect(item1).not.toHaveProperty("needs_decision");
    expect(report1.result.batch.result).toBe("completed");
    expect(report1.result.items[0]).toMatchObject({
      literature_id: existingId,
      disposition: "matched",
    });
    expect(
      (await f.post(`batches/${first}/files`, { pending: false })).result
        .items[0],
    ).toMatchObject({
      literature_id: existingId,
      status: "uploaded",
      sha256: sha1,
      reason: null,
    });
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(1);
    expect(f.sql("SELECT * FROM literature_needs_metadata")).toEqual([]);
    expect(await f.app.library.detail(existingId)).toMatchObject({
      primary_pdf: {
        asset: { sha256: sha1 },
        article_identity_status: "unverified",
      },
    });
    expect(
      f.sql(
        `SELECT role FROM literature_assets WHERE literature_id='${existingId}'`,
      ),
    ).toEqual([{ role: "primary-pdf" }]);

    // 3a: Existing primary PDF with identical bytes settles as existing.
    const same = await f.batch("file");
    expect(
      (await f.upload(`batches/${same}/file-items`, pdf1, "paper.pdf")).status,
    ).toBe(200);
    await f.ready(same);
    const reportSame = await f.finish(same);
    expect(reportSame.result.batch.result).toBe("completed");
    expect(reportSame.result.summary.records.matched).toBe(1);
    expect(reportSame.result.summary.files).toMatchObject({
      existing: 1,
      uploaded: 0,
      conflicts: 0,
    });
    expect(
      (await f.post(`batches/${same}/files`, { pending: false })).result
        .items[0],
    ).toMatchObject({
      literature_id: existingId,
      status: "existing",
      sha256: sha1,
      reason: null,
    });

    // 3b: Existing primary PDF with different bytes reports a file conflict,
    // keeps the original primary PDF untouched, and adds no second part.
    const pdf2 = recognitionPdf({
      pages: [[{ text: `${title} doi:${doi} second edition` }]],
    });
    const sha2 = createHash("sha256").update(pdf2).digest("hex");
    expect(sha2).not.toBe(sha1);
    const diff = await f.batch("file");
    expect(
      (await f.upload(`batches/${diff}/file-items`, pdf2, "paper-v2.pdf"))
        .status,
    ).toBe(200);
    const reportDiff = await f.finish(diff);
    expect(reportDiff.result.summary.records).toMatchObject({
      matched: 1,
      created: 0,
      possible_duplicates: 0,
    });
    expect(reportDiff.result.batch.result).toBe("completed");
    expect(reportDiff.result.summary.files).toMatchObject({
      conflicts: 0,
      attached: 1,
      uploaded: 0,
      existing: 0,
    });
    expect(
      (await f.post(`batches/${diff}/files`, { pending: false })).result
        .items[0],
    ).toMatchObject({
      literature_id: existingId,
      status: "attached",
      sha256: sha2,
      reason: null,
    });
    expect(
      (await f.app.library.detail(existingId)).primary_pdf!.asset.sha256,
    ).toBe(sha1);
    expect(
      f.sql(
        `SELECT role FROM literature_assets WHERE literature_id='${existingId}'`,
      ),
    ).toEqual([{ role: "primary-pdf" }]);
    expect(
      f.sql(
        `SELECT label FROM literature_attachments WHERE literature_id='${existingId}' AND removed_at IS NULL`,
      ),
    ).toHaveLength(1);
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(1);

    // Boundary A: Scanned/image-only PDF carrying only DOI in metadata without
    // readable title text fails title corroboration and creates a new paper.
    const scannedTarget = await f.app.importSessions.importBibliography(
      Buffer.from(
        "TY  - JOUR\nTI  - Synthetic scanned target paper\nDO  - 10.5555/synth.scanned-target\nPY  - 2024\nER  - \n",
      ),
      "ris",
      null,
      "cli",
    );
    const scannedId = scannedTarget.items[0]!.literature_id!;
    const scannedBatch = await f.batch("file");
    expect(
      (
        await f.upload(
          `batches/${scannedBatch}/file-items`,
          recognitionPdf({
            info: { subject: "10.5555/synth.scanned-target" },
            pages: [[]],
          }),
          "scan.pdf",
        )
      ).status,
    ).toBe(200);
    const scannedReport = await f.finish(scannedBatch);
    expect(scannedReport.result.summary.records).toMatchObject({
      created: 1,
      matched: 0,
      possible_duplicates: 0,
    });
    expect(scannedReport.result.items[0]).toMatchObject({
      disposition: "created",
    });
    expect(scannedReport.result.items[0].literature_id).not.toBe(scannedId);
    expect((await f.app.library.detail(scannedId)).primary_pdf).toBeNull();

    // Boundary B: Existing DOI-less paper + PDF without DOI having matching
    // title is admitted as created and flagged with possible_duplicates (ADR 0079).
    const noDoiTitle = "Synthetic monograph without stable identifier";
    const noDoi = await f.app.importSessions.importBibliography(
      Buffer.from(
        `TY  - JOUR\nTI  - ${noDoiTitle}\nAU  - Doe, Jane\nPY  - 2024\nER  - \n`,
      ),
      "ris",
      null,
      "cli",
    );
    const noDoiId = noDoi.items[0]!.literature_id!;
    const noDoiBatch = await f.batch("file");
    expect(
      (
        await f.upload(
          `batches/${noDoiBatch}/file-items`,
          recognitionPdf({
            info: { title: noDoiTitle },
            pages: [[{ text: noDoiTitle }]],
          }),
          "monograph.pdf",
        )
      ).status,
    ).toBe(200);
    const noDoiReport = await f.finish(noDoiBatch);
    expect(noDoiReport.result.summary.records).toMatchObject({
      matched: 0,
      created: 1,
      possible_duplicates: 1,
      pending_decision: 0,
    });
    const noDoiItem = (await f.post(`batches/${noDoiBatch}/items`)).result
      .items[0];
    expect(noDoiItem).not.toHaveProperty("needs_decision");
    expect(noDoiItem.possible_duplicates).toMatchObject([
      { literature_id: noDoiId },
    ]);
  } finally {
    await f.close();
  }
}, 60000);

it("names sourceless file batches from uploaded files in arrival order and stops updating after rename", async () => {
  const f = await fixture();
  try {
    const created = await f.post("batches", {
      format: "file",
      source: null,
      scope: "网页上传 PDF",
      file_name: null,
    });
    expect(created.status).toBe(200);
    const id = created.result.batch.batch_id as string;
    // Never uses format name "file" as default label.
    expect(created.result.batch.default_label).toBe("文件导入");
    expect(created.result.batch.label).toBe("文件导入");
    expect(created.result.batch.renamed).toBe(false);

    // 1st file -> stem without extension.
    expect(
      (
        await f.upload(
          `batches/${id}/file-items`,
          recognitionPdf({ pages: [[{ text: "Alpha content" }]] }),
          "PhysRevB.57.12397.pdf",
        )
      ).status,
    ).toBe(200);
    let batch = (await f.post(`batches/${id}/status`)).result.batch;
    expect(batch.default_label).toBe("PhysRevB.57.12397");
    expect(batch.label).toBe("PhysRevB.57.12397");
    expect(batch.renamed).toBe(false);

    // 2nd & 3rd files -> "<first stem> 等 <n> 个文件" in upload order.
    expect(
      (
        await f.upload(
          `batches/${id}/file-items`,
          recognitionPdf({ pages: [[{ text: "Beta content" }]] }),
          "SecondPaper.pdf",
        )
      ).status,
    ).toBe(200);
    batch = (await f.post(`batches/${id}/status`)).result.batch;
    expect(batch.default_label).toBe("PhysRevB.57.12397 等 2 个文件");
    expect(batch.label).toBe("PhysRevB.57.12397 等 2 个文件");

    expect(
      (
        await f.upload(
          `batches/${id}/file-items`,
          recognitionPdf({ pages: [[{ text: "Gamma content" }]] }),
          "ThirdPaper.pdf",
        )
      ).status,
    ).toBe(200);
    batch = (await f.post(`batches/${id}/status`)).result.batch;
    expect(batch.default_label).toBe("PhysRevB.57.12397 等 3 个文件");
    expect(batch.label).toBe("PhysRevB.57.12397 等 3 个文件");

    // A name given while batches could be renamed stays, whatever comes in after it.
    const named = new DatabaseSync(join(f.home, "catalog.sqlite"));
    named
      .prepare("UPDATE intake_batches SET label=? WHERE batch_id=?")
      .run("金刚石表面研究", id);
    named.close();
    expect(
      (
        await f.upload(
          `batches/${id}/file-items`,
          recognitionPdf({ pages: [[{ text: "Delta content" }]] }),
          "FourthPaper.pdf",
        )
      ).status,
    ).toBe(200);
    batch = (await f.post(`batches/${id}/status`)).result.batch;
    expect(batch.renamed).toBe(true);
    expect(batch.label).toBe("金刚石表面研究");
    expect(batch.default_label).toBe("PhysRevB.57.12397 等 3 个文件");

    // Non-file export batches keep their export filename as default_label.
    const exportCreated = await f.post("batches", {
      format: "ris",
      source: null,
      scope: "网页上传 refs.ris",
      file_name: "refs.ris",
    });
    const exportId = exportCreated.result.batch.batch_id as string;
    expect(
      (
        await f.upload(
          `batches/${exportId}/file-items`,
          recognitionPdf({ pages: [[{ text: "Attachment" }]] }),
          "Attached.pdf",
        )
      ).status,
    ).toBe(200);
    const exportBatch = (await f.post(`batches/${exportId}/status`)).result
      .batch;
    expect(exportBatch.default_label).toBe("refs.ris");
    expect(exportBatch.label).toBe("refs.ris");
  } finally {
    await f.close();
  }
}, 40000);

it("reports recognition.current (earliest file and step 1-3) while running and null once done or cancelled", async () => {
  const gate = () => {
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((r) => {
      entered = r;
    });
    const wait = new Promise<void>((r) => {
      release = r;
    });
    return { ready, wait, enter: () => entered(), release: () => release() };
  };

  const step1Gate = gate();
  const step2Gate = gate();
  const step3Gate = gate();
  const secondStep1Gate = gate();
  const cancelStep1Gate = gate();

  class ControlledClueReader extends FileClueReader {
    override async read(
      _file: Parameters<FileClueReader["read"]>[0],
      fileName: string,
      signal?: AbortSignal,
    ): Promise<FileClues> {
      if (fileName === "First-Upload.pdf") {
        step1Gate.enter();
        await Promise.race([
          step1Gate.wait,
          new Promise<never>((_, reject) =>
            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            }),
          ),
        ]);
      } else if (fileName === "Second-Upload.pdf") {
        secondStep1Gate.enter();
        await Promise.race([
          secondStep1Gate.wait,
          new Promise<never>((_, reject) =>
            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            }),
          ),
        ]);
      } else if (fileName === "Cancel-Target.pdf") {
        cancelStep1Gate.enter();
        await Promise.race([
          cancelStep1Gate.wait,
          new Promise<never>((_, reject) =>
            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            }),
          ),
        ]);
      }
      signal?.throwIfAborted();
      const stem = fileName.replace(/\.[^.]+$/u, "");
      return {
        file_name: stem,
        status: "read",
        reason: null,
        unread: null,
        info: {
          title: `Title for ${stem}`,
          subject: null,
          keywords: null,
        },
        xmp: { title: null, identifier: null, dois: [] },
        pages: [{ page_index: 0, text: `Title for ${stem} 2026` }],
        prominent_titles: [`Title for ${stem}`],
        identifiers: [{ namespace: "doi", value: `10.5555/${stem}` }],
      };
    }
  }

  const recognition = new IntakeRecognitionService({
    async lookup(ids, signal) {
      if (ids.some((i) => i.value === "10.5555/First-Upload")) {
        step2Gate.enter();
        await Promise.race([
          step2Gate.wait,
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            }),
          ),
        ]);
      }
      signal.throwIfAborted();
      return [];
    },
    async search(title, signal) {
      if (title === "Title for First-Upload") {
        step3Gate.enter();
        await Promise.race([
          step3Gate.wait,
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            }),
          ),
        ]);
      }
      signal.throwIfAborted();
      return [];
    },
  });

  const f = await fixture(recognition, undefined, new ControlledClueReader());
  try {
    const id = await f.batch("file");
    expect(
      (
        await f.upload(
          `batches/${id}/file-items`,
          recognitionPdf({ pages: [[{ text: "First file" }]] }),
          "First-Upload.pdf",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await f.upload(
          `batches/${id}/file-items`,
          recognitionPdf({ pages: [[{ text: "Second file" }]] }),
          "Second-Upload.pdf",
        )
      ).status,
    ).toBe(200);

    // Initial preview starts recognition immediately at file 1, step 1.
    const p0 = await f.post(`batches/${id}/preview`);
    expect(p0.status).toBe(200);
    expect(p0.result.recognition).toMatchObject({
      state: "running",
      recognized: 0,
      total: 2,
      current: { file_name: "First-Upload.pdf", step: 1 },
    });

    await step1Gate.ready;
    const p1 = await f.post(`batches/${id}/preview`);
    expect(p1.result.recognition.current).toEqual({
      file_name: "First-Upload.pdf",
      step: 1,
    });

    // Release step 1 -> advances to step 2 (identifier lookup).
    step1Gate.release();
    await step2Gate.ready;
    const p2 = await f.post(`batches/${id}/preview`);
    expect(p2.result.recognition.current).toEqual({
      file_name: "First-Upload.pdf",
      step: 2,
    });

    // Release step 2 (miss) -> advances to step 3 (title search).
    step2Gate.release();
    await step3Gate.ready;
    const p3 = await f.post(`batches/${id}/preview`);
    expect(p3.result.recognition.current).toEqual({
      file_name: "First-Upload.pdf",
      step: 3,
    });

    // Release step 3 -> file 1 finishes; file 2 (still paused at step 1) becomes earliest current.
    step3Gate.release();
    await secondStep1Gate.ready;
    let p4 = await f.post(`batches/${id}/preview`);
    for (let i = 0; i < 40 && p4.result.recognition.recognized < 1; i++) {
      await new Promise((r) => setTimeout(r, 15));
      p4 = await f.post(`batches/${id}/preview`);
    }
    expect(p4.result.recognition).toMatchObject({
      state: "running",
      recognized: 1,
      total: 2,
      current: { file_name: "Second-Upload.pdf", step: 1 },
    });

    // Release file 2 -> finishes with current: null.
    secondStep1Gate.release();
    await f.ready(id);
    const done = await f.post(`batches/${id}/preview`);
    expect(done.result.recognition).toEqual({
      state: "done",
      recognized: 2,
      total: 2,
      current: null,
    });

    // Cancelling while running also reports current: null.
    const cancelBatchId = await f.batch("file");
    expect(
      (
        await f.upload(
          `batches/${cancelBatchId}/file-items`,
          recognitionPdf({ pages: [[{ text: "Third file" }]] }),
          "Cancel-Target.pdf",
        )
      ).status,
    ).toBe(200);
    const startCancel = await f.post(`batches/${cancelBatchId}/preview`);
    expect(startCancel.result.recognition.state).toBe("running");
    expect(startCancel.result.recognition.current).toEqual({
      file_name: "Cancel-Target.pdf",
      step: 1,
    });
    await cancelStep1Gate.ready;
    const cancelled = await f.post(`batches/${cancelBatchId}/preview/cancel`);
    expect(cancelled.status).toBe(200);
    expect(cancelled.result.recognition).toMatchObject({
      state: "cancelled",
      current: null,
    });
  } finally {
    await f.close();
  }
}, 40000);

it("keeps 0-file batches in collecting and cancels unpreviewed file batches explicitly or on 7-day expiry", async () => {
  const f = await fixture();
  try {
    // 1) A file batch with 0 uploaded files stays in collecting even after preview.
    const emptyId = await f.batch("file");
    const emptyPreview = await f.post(`batches/${emptyId}/preview`);
    expect(emptyPreview.status).toBe(200);
    expect(emptyPreview.result.batch.state).toBe("collecting");
    expect(emptyPreview.result.recognition).toEqual({
      state: "done",
      recognized: 0,
      total: 0,
      current: null,
    });
    expect((await f.post(`batches/${emptyId}/confirm`)).status).toBe(403);
    const emptyCancelled = await f.post(`batches/${emptyId}/cancel`);
    expect(emptyCancelled.status).toBe(200);
    expect(emptyCancelled.result.batch.state).toBe("cancelled");

    // 2) An unpreviewed file batch stays collecting (record_count=1, hits=0);
    //    cancel or 7-day sweep ends it and removes its staged candidate transfer.
    const unpreviewedId = await f.batch("file");
    expect(
      (
        await f.upload(
          `batches/${unpreviewedId}/file-items`,
          recognitionPdf({ pages: [[{ text: "Unpreviewed PDF" }]] }),
          "Unpreviewed.pdf",
        )
      ).status,
    ).toBe(200);
    const status = (await f.post(`batches/${unpreviewedId}/status`)).result
      .batch;
    expect(status.state).toBe("collecting");
    expect(status.counts.hits).toBe(0);
    expect(
      (await f.post(`batches/${unpreviewedId}/items`)).result.items,
    ).toHaveLength(1);

    // After 7 days, maintenance sweep cancels the unpreviewed collecting batch
    // and removes its staged candidate transfer.
    f.advance();
    await f.app.importSessions.sweep();
    const expired = (await f.post(`batches/${unpreviewedId}/status`)).result
      .batch;
    expect(expired.state).toBe("cancelled");
    expect(
      f.sql(
        `SELECT transfer_id FROM execution_candidates WHERE json_extract(record_json,'$.capture.session_id')='${unpreviewedId}'`,
      ),
    ).toEqual([]);
  } finally {
    await f.close();
  }
}, 40000);
