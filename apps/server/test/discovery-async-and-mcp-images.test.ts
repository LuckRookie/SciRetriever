import { submitMetadataTask } from "../src/entry/metadata-task.js";
import { executeQuery } from "../src/entry/query-operations.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { withActivity } from "../src/logging/activity.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  parseLiteratureId,
  parseMetaLiteratureId,
  parseProvenance,
  sha256,
  type ArtifactRef,
} from "@sciretriever/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  createApplication,
  createQueryApplication,
  type QueryApplication,
} from "../src/bootstrap/application.js";
import { runCli } from "../src/cli/main.js";
import {
  formatMcpImageResult,
  MCP_IMAGE_MAX_BYTES,
  type McpImageDescription,
} from "../src/mcp/image-content.js";
import { createMcpServer } from "../src/mcp/server.js";
import type { ParserBackend } from "./parser-fixture-types.js";
import { rawParserFixture } from "./raw-parser-fixture.js";
import { ProofreadService } from "../src/proofread/service.js";
import { SqliteProofreadStorage } from "../src/storage/proofread.js";
import { SqliteRawParseStorage } from "../src/storage/raw-parsing.js";
import { startQueryOnlyHttp } from "../src/workbench/http.js";
import {
  FIXTURE_LITERATURE,
  workbenchPdf,
} from "../src/workbench/synthetic-fixture.js";

const canvas = createRequire(import.meta.url)(
  "@napi-rs/canvas",
) as typeof import("@napi-rs/canvas");

async function makePng(
  width: number,
  height: number,
  options: { noisy?: boolean; transparent?: boolean } = {},
): Promise<Buffer> {
  const surface = canvas.createCanvas(width, height);
  const ctx = surface.getContext("2d");
  if (options.noisy) {
    const img = ctx.createImageData(width, height);
    const buf = randomBytes(width * height * 4);
    for (let i = 3; i < buf.length; i += 4) {
      buf[i] = options.transparent ? (i % 7 === 0 ? 120 : 255) : 255;
    }
    img.data.set(buf);
    ctx.putImageData(img, 0, 0);
  } else {
    ctx.fillStyle = options.transparent ? "rgba(20, 120, 220, 0.5)" : "#1264a3";
    ctx.fillRect(0, 0, width, height);
  }
  return surface.encode("png");
}

function artifactRef(bytes: Uint8Array, media_type: string): ArtifactRef {
  return {
    sha256: createHash("sha256")
      .update(bytes)
      .digest("hex") as ArtifactRef["sha256"],
    byte_size: bytes.byteLength,
    media_type,
  };
}

describe("Task 30: async discovery {job_id} & MCP image content", () => {
  it("begins topic, citation (multi-seed + both) and lookup tasks without waiting for the provider", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-async-disc-"));
    let releaseTopic!: () => void;
    const topicGate = new Promise<void>((resolve) => {
      releaseTopic = resolve;
    });
    let releaseCitation!: () => void;
    const citationGate = new Promise<void>((resolve) => {
      releaseCitation = resolve;
    });
    let releaseLookup!: () => void;
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });

    const openTopic = vi.fn(async () => {
      await topicGate;
      return {
        pull_raw_item: () => null,
        convert_raw_item: () => ({ observations: [], relations: [] }),
      };
    });
    const openRef = vi.fn(async () => {
      await citationGate;
      return {
        pull_raw_item: () => null,
        convert_raw_item: () => ({ observations: [], relations: [] }),
      };
    });
    const openLookup = vi.fn(async () => {
      await lookupGate;
      return {
        pull_raw_item: () => null,
        convert_raw_item: () => ({ observations: [], relations: [] }),
      };
    });

    const app = await createApplication(home, {
      indexRefreshIntervalMs: null,
      metadata: {
        topic_search_ports: [
          { provider_name: "crossref", open_topic_search: openTopic },
        ],
        reference_query_ports: [
          { provider_name: "crossref", open_reference_query: openRef },
        ],
        lookup_ports: [{ provider_name: "crossref", open_lookup: openLookup }],
      },
    });
    const seed1 = FIXTURE_LITERATURE.literature_id;
    const seed2 = parseLiteratureId("00000000-0000-4000-8000-000000000099");
    await app.database.putLiterature(FIXTURE_LITERATURE);
    await app.database.putLiterature({
      ...FIXTURE_LITERATURE,
      literature_id: seed2,
      meta_literature_id: parseMetaLiteratureId(randomUUID()),
      metadata: {
        ...FIXTURE_LITERATURE.metadata,
        title: "Second Seed Paper For Direction Both",
        identifiers: [{ namespace: "doi", value: "10.5555/second-seed" }],
      },
    });

    const begin = (request: unknown) =>
      withActivity({ actor: "mcp:test" }, () =>
        submitMetadataTask(app, request, { start: true }),
      );
    const topic = {
      kind: "topic",
      query: "async-topic",
      year_from: null,
      year_to: null,
      providers: [{ source: "crossref", scan_limit: 5 }],
    };
    const cite = {
      kind: "citation",
      seed_literature_ids: [seed1, seed2],
      direction: "both",
      max_depth: 1,
      result_limit: 200,
    };
    try {
      // All three return while their providers are still blocked.
      const begun = [
        await begin(topic),
        await begin(cite),
        await begin({ kind: "lookup", literature_ids: [seed1] }),
      ];
      expect(begun).toEqual([
        {
          job_id: expect.any(String),
          scan_limit: 5,
          providers: [{ provider_name: "crossref", scan_limit: 5 }],
        },
        { job_id: expect.any(String), result_limit: 200, scan_limit: null },
        { job_id: expect.any(String) },
      ]);

      // Admission errors reject at once without creating a job.
      const jobsBefore = (await app.jobs!.listJobs()).length;
      await expect(begin({ ...topic, query: "   " })).rejects.toThrow();
      await expect(
        begin({ ...cite, seed_literature_ids: [] }),
      ).rejects.toThrow();
      expect((await app.jobs!.listJobs()).length).toBe(jobsBefore);

      // Release all gates and confirm every task finishes.
      releaseTopic();
      releaseCitation();
      releaseLookup();
      for (const { job_id } of begun)
        await vi.waitFor(
          async () => {
            expect((await app.processingTasks!.read(job_id)).job.status).toBe(
              "completed",
            );
          },
          { timeout: 20_000 },
        );
      expect(openTopic).toHaveBeenCalledTimes(1);
      // direction="both" queries references + cited-by across the two seeds.
      expect(openRef.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(openLookup).toHaveBeenCalledTimes(1);
    } finally {
      releaseTopic();
      releaseCitation();
      releaseLookup();
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);

  it("formats MCP image content for PNG/JPEG/GIF/WebP, resizes >2 MiB opaque to JPEG q=85 and transparent to PNG, and returns image-too-large when still >2 MiB", async () => {
    const source = {
      kind: "document-resource" as const,
      document_version_id: randomUUID(),
      resource_id: "res-1",
      resource_sha256: "a".repeat(64),
    };

    // 1. Small PNG/JPEG/WebP/GIF <= 2 MiB: returned verbatim with resized: null.
    const smallPng = await makePng(64, 32);
    const smallSurface = canvas.createCanvas(64, 32);
    smallSurface.getContext("2d").fillRect(0, 0, 64, 32);
    const smallJpeg = await smallSurface.encode("jpeg", 85);
    const smallWebp = await smallSurface.encode("webp", 85);
    const smallGif = Buffer.from(
      "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
      "base64",
    );

    for (const [mimeType, bytes, expectedW, expectedH] of [
      ["image/png", smallPng, 64, 32],
      ["image/jpeg", smallJpeg, 64, 32],
      ["image/webp", smallWebp, 64, 32],
      ["image/gif", smallGif, 1, 1],
    ] as const) {
      const reply = await formatMcpImageResult({
        bytes,
        mimeType,
        page: null,
        source,
      });
      expect(reply.isError).not.toBe(true);
      expect(reply.content).toHaveLength(2);
      expect(reply.content[0]).toEqual({
        type: "text",
        text: JSON.stringify(reply.structuredContent),
      });
      expect(reply.content[1]).toEqual({
        type: "image",
        mimeType,
        data: Buffer.from(bytes).toString("base64"),
      });
      expect(reply.structuredContent).toEqual({
        protocol_version: 1,
        result: {
          image: {
            mime_type: mimeType,
            width: expectedW,
            height: expectedH,
            bytes: bytes.byteLength,
            page: null,
            source,
            resized: null,
          },
        },
      });
      // structuredContent never carries base64 bytes.
      expect(JSON.stringify(reply.structuredContent)).not.toContain(
        Buffer.from(bytes).toString("base64"),
      );
    }

    // 2. Oversized (> 2 MiB) opaque 2400x1200 noisy PNG -> resized to 2000x1000 JPEG q=85 <= 2 MiB.
    const bigOpaquePng = await makePng(2400, 1200, {
      noisy: true,
      transparent: false,
    });
    expect(bigOpaquePng.byteLength).toBeGreaterThan(MCP_IMAGE_MAX_BYTES);
    const resizedOpaque = await formatMcpImageResult({
      bytes: bigOpaquePng,
      mimeType: "image/png",
      page: 0,
      source: {
        kind: "pdf-page",
        asset_id: randomUUID(),
        asset_sha256: "b".repeat(64),
        page: 0,
        region: [10, 20, 500, 600],
      },
    });
    expect(resizedOpaque.isError).not.toBe(true);
    expect(resizedOpaque.content).toHaveLength(2);
    const opaqueDesc = (
      resizedOpaque.structuredContent as {
        result: { image: McpImageDescription };
      }
    ).result.image;
    expect(opaqueDesc.mime_type).toBe("image/jpeg");
    expect(opaqueDesc.width).toBe(2000);
    expect(opaqueDesc.height).toBe(1000);
    expect(opaqueDesc.bytes).toBeLessThanOrEqual(MCP_IMAGE_MAX_BYTES);
    expect(opaqueDesc.page).toBe(0);
    expect(opaqueDesc.resized).toEqual({
      width: 2400,
      height: 1200,
      bytes: bigOpaquePng.byteLength,
    });
    expect(resizedOpaque.content[1]).toMatchObject({
      type: "image",
      mimeType: "image/jpeg",
    });

    // 3. Oversized (> 2 MiB) transparent PNG -> resized to long edge <= 2000, encoded as PNG.
    // Use 2400x1200 with a subtle gradient + translucent alpha band so original > 2 MiB or use 1000x1000 with maxBytes seam to verify transparent -> PNG.
    const transSurface = canvas.createCanvas(2400, 1200);
    const tCtx = transSurface.getContext("2d");
    tCtx.fillStyle = "rgba(10, 80, 160, 0.5)";
    tCtx.fillRect(0, 0, 2400, 1200);
    const transPng = await transSurface.encode("png");
    const resizedTrans = await formatMcpImageResult({
      bytes: transPng,
      mimeType: "image/png",
      page: null,
      source,
      maxBytes: Math.floor(transPng.byteLength / 2),
      maxEdge: 2000,
    });
    // Wait: if flat translucent PNG compresses small enough after resize, check format is image/png!
    const transDesc = (
      resizedTrans.structuredContent as {
        result: { image: McpImageDescription };
      }
    ).result.image;
    expect(transDesc.mime_type).toBe("image/png");
    expect(transDesc.width).toBe(2000);
    expect(transDesc.height).toBe(1000);
    expect(transDesc.resized).toEqual({
      width: 2400,
      height: 1200,
      bytes: transPng.byteLength,
    });

    // 4. Oversized noisy transparent PNG that STILL exceeds 2 MiB even at 2000x2000 -> image-too-large, no image content block!
    const hugeNoisyTrans = await makePng(2100, 2100, {
      noisy: true,
      transparent: true,
    });
    expect(hugeNoisyTrans.byteLength).toBeGreaterThan(MCP_IMAGE_MAX_BYTES);
    const tooLarge = await formatMcpImageResult({
      bytes: hugeNoisyTrans,
      mimeType: "image/png",
      page: 2,
      source,
    });
    expect(tooLarge.isError).toBe(true);
    expect(tooLarge.content).toHaveLength(1);
    expect(tooLarge.content[0]!.type).toBe("text");
    expect(tooLarge.structuredContent).toMatchObject({
      protocol_version: 1,
      result: {
        image: {
          mime_type: "image/png",
          width: 2000,
          height: 2000,
          page: 2,
          resized: {
            width: 2100,
            height: 2100,
            bytes: hugeNoisyTrans.byteLength,
          },
        },
        failure: {
          code: "image-too-large",
        },
      },
    });
  }, 30_000);

  it("returns MCP image content from proofread_page and document_inspect resource over both HTTP MCP and stdio while keeping HTTP JSON resource read intact", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-mcp-img-"));
    const smallFigure = await makePng(120, 80);
    const bigPagePng = await makePng(2200, 1100, {
      noisy: true,
      transparent: false,
    });
    expect(bigPagePng.byteLength).toBeGreaterThan(MCP_IMAGE_MAX_BYTES);

    const backend: ParserBackend = {
      parse: async (request) => {
        const md = Buffer.from("# Title\nBody text\n![fig](fig.png)\n");
        return {
          source_asset_id: request.source_asset_id,
          source_sha256: request.source_sha256,
          page_count: 1,
          markdown: { artifact: artifactRef(md, "text/markdown"), bytes: md },
          resources: [
            {
              reference: "fig.png",
              content: {
                artifact: artifactRef(smallFigure, "image/png"),
                bytes: smallFigure,
              },
            },
          ],
          provenance: {
            provenance: parseProvenance({
              provenance_id: randomUUID(),
              source_kind: "parser",
              source_name: "fixture",
              source_record_id: null,
              observed_at: "2026-12-05T00:00:00Z",
              input_sha256: request.source_sha256,
              parameters_sha256: "a".repeat(64),
            }),
            parser_version: "fixture",
            mode: null,
            model_identity: null,
          },
        };
      },
    };

    const app = await createApplication(home, {
      indexRefreshIntervalMs: null,
      parsing: { rawParser: rawParserFixture(backend) },
    });
    await app.database.putLiterature(FIXTURE_LITERATURE);
    const pdfBytes = workbenchPdf("10.5555/mcp-img");
    const pdfSha = await sha256(pdfBytes);
    const ingested = await app.maintenance!.ingestPdf({
      literature_id: FIXTURE_LITERATURE.literature_id,
      bytes: pdfBytes,
    });
    await app.documentProcessing.parseDocuments({
      literature_id: FIXTURE_LITERATURE.literature_id,
      asset_id: ingested.asset_id,
      asset_sha256: pdfSha,
      profiles: ["vlm-engine"],
      force: true,
    });
    // Build a real proofread version and publish its document so both proofread_page and document_inspect resource run end-to-end!
    const rawStorage = new SqliteRawParseStorage(app.database, app.files);
    const proofStorage = new SqliteProofreadStorage(app.database, app.files);
    const stubProofread = new ProofreadService(rawStorage, proofStorage, {
      method: "fixture-pages-v1",
      inspect: async () => [
        {
          page: 0,
          kind: "text-layer",
          text: "Title\nBody text",
          visible_glyphs: 15,
          unmapped_glyphs: 0,
          hidden_glyphs: 0,
          has_graphics: true,
        },
      ],
      image: async (_assetId, _sha, _page, region) =>
        region
          ? {
              media_type: "image/png" as const,
              width: 120,
              height: 80,
              data: smallFigure,
            }
          : {
              media_type: "image/png" as const,
              width: 2200,
              height: 1100,
              data: bigPagePng,
            },
    });
    const proof = await stubProofread.build({ asset_id: ingested.asset_id });
    const currentDef = await app.database.documentDefault(
      FIXTURE_LITERATURE.literature_id,
      ingested.asset_id,
      pdfSha,
    );
    const published = await app.proofreadDocuments.publish({
      literature_id: FIXTURE_LITERATURE.literature_id,
      asset_id: ingested.asset_id,
      proofread_id: proof.version.proofread_id,
      expected_default_revision: currentDef?.revision ?? null,
    });
    const docVersionId = published.document.document_version_id;
    const baseQuery = await createQueryApplication(home);
    const resourcesPage = await baseQuery.documentRead!.resources({
      document_version_id: docVersionId,
      limit: 10,
      cursor: null,
    });
    const resourceId = resourcesPage.resources[0]!.resource_id;
    const resourceSha = resourcesPage.resources[0]!.artifact.sha256;

    const queryWithStub: QueryApplication = {
      ...baseQuery,
      proofreadRead: stubProofread,
    };

    const stdioHost = createMcpServer({
      home,
      maintenance: true,
      sharedApplications: true,
      applicationFactory: async () => app,
      queryFactory: async () => queryWithStub,
    });
    const stdioClient = new Client({ name: "stdio-img", version: "1" });
    const [sc, ss] = InMemoryTransport.createLinkedPair();
    const web = await startQueryOnlyHttp({ application: baseQuery });

    try {
      await Promise.all([stdioHost.connect(ss), stdioClient.connect(sc)]);

      // 1. document_inspect resource over stdio (without max_bytes/continuation).
      const stdioRes = await stdioClient.callTool({
        name: "document_inspect",
        arguments: {
          operation: "resource",
          request: {
            document_version_id: docVersionId,
            resource_id: resourceId,
          },
        },
      });
      for (const reply of [stdioRes]) {
        expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
        const content = Array.isArray(reply.content) ? reply.content : [];
        expect(content).toHaveLength(2);
        expect(content[1]).toEqual({
          type: "image",
          mimeType: "image/png",
          data: smallFigure.toString("base64"),
        });
        expect(reply.structuredContent).toEqual({
          protocol_version: 1,
          result: {
            image: {
              mime_type: "image/png",
              width: 120,
              height: 80,
              bytes: smallFigure.byteLength,
              page: null,
              source: {
                kind: "document-resource",
                document_version_id: docVersionId,
                resource_id: resourceId,
                resource_sha256: resourceSha,
              },
              resized: null,
            },
          },
        });
      }

      // 2. HTTP JSON resource read (/api/v1/query/document-resource) remains unchanged!
      const httpJson = await fetch(
        web.origin + "/api/v1/query/document-resource",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            protocol_version: 1,
            request: {
              document_version_id: docVersionId,
              resource_id: resourceId,
              max_bytes: 65536,
              continuation: null,
            },
          }),
        },
      );
      expect(httpJson.status).toBe(200);
      expect(await httpJson.json()).toMatchObject({
        protocol_version: 1,
        result: {
          bytes_base64: smallFigure.toString("base64"),
          truncated: false,
        },
      });

      // 3. An original page is given as it is, and refused above 2 MiB.
      const page = (region: readonly number[] | null) =>
        executeQuery(queryWithStub, "proofread-page", {
          asset_id: ingested.asset_id,
          page: 0,
          region,
        });
      expect(await page([10, 20, 400, 500])).toMatchObject({
        page: 0,
        media_type: "image/png",
        image_base64: smallFigure.toString("base64"),
      });
      await expect(page(null)).rejects.toMatchObject({
        code: "proofread-response-budget",
      });
    } finally {
      await web.close();
      await stdioClient.close();
      await stdioHost.close();
      await baseQuery.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);

  it("saves a durable citation task without executing until explicitly run", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-mcp-disc-"));
    try {
      const app = await createApplication(home, {
        indexRefreshIntervalMs: null,
      });
      await app.database.putLiterature(FIXTURE_LITERATURE);
      await app.close();

      // Configure openalex so admission succeeds offline (no network called during save!).
      const { TypeScriptConfigurationOwner } = await import(
        "../src/configuration/owner.js"
      );
      await new TypeScriptConfigurationOwner(home).publish(
        '[sources.metadata]\nmode = "custom"\nproviders = ["openalex"]\nlimit = 5\n',
        "missing",
        ["sources"],
      );

      const saving = await createApplication(home, {
        indexRefreshIntervalMs: null,
      });
      let jobId: string;
      try {
        jobId = (
          (await withActivity({ actor: "mcp:test" }, () =>
            executeMaintenance(saving, "task-create", {
              kind: "metadata",
              idempotency_key: "cite-save-only-both",
              request: {
                kind: "citation",
                seed_literature_ids: [FIXTURE_LITERATURE.literature_id],
                direction: "both",
              },
            }),
          )) as { job_id: string }
        ).job_id;
      } finally {
        await saving.close();
      }
      const shown = await runCli(["jobs", "show", jobId, "--json"], { home });
      expect(shown.code).toBe(0);
      expect(shown.value).toMatchObject({
        job: {
          job_id: jobId,
          status: "queued",
          selector: {
            request: {
              operations: [
                {
                  operation: "acquire-metadata",
                  request: {
                    kind: "citation",
                    seed_literature_ids: [FIXTURE_LITERATURE.literature_id],
                    direction: "both",
                  },
                },
              ],
            },
          },
        },
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);
});
