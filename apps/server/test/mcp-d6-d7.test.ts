import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import {
  parseLiterature,
  parseLiteratureDetail,
  parseLiteratureSearchItem,
  type LiteratureDetail,
  type MarkCreateAmbiguousResult,
  type ReadingMark,
} from "@sciretriever/contracts";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { createMcpServer } from "../src/mcp/server.js";
import { startQueryOnlyHttp } from "../src/workbench/http.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import { archiveFixture } from "./archive-fixture.js";

const MULTI_BYTE_QUOTE = "催化反应速率在 420 nm 处达到峰值";
const REPEAT_PHRASE = "repeat phrase appears here";

const sentences = (topic: string, from: number, extra = "") =>
  Array.from(
    { length: 5 },
    (_, i) =>
      `The ${topic} sample ${from + i} showed a stable synthetic spectrum near ${400 + from + i} nm in water.${i === 0 && extra ? ` ${extra}` : ""}`,
  ).join(" ");

const FIXTURE_TEXT =
  "# Abstract\n\n" +
  sentences(
    "abstract",
    1,
    `Alpha context: ${MULTI_BYTE_QUOTE}，并且 ${REPEAT_PHRASE} first.`,
  ) +
  "\n\n# Introduction\n\n" +
  sentences("introduction", 10) +
  "\n\n" +
  sentences("introduction second", 15) +
  "\n\n# Methods\n\n" +
  sentences(
    "methods",
    20,
    `Beta context: 实验中再次观察到 ${REPEAT_PHRASE} second in water.`,
  ) +
  "\n\n" +
  sentences("methods second", 25) +
  "\n\n# Results\n\n" +
  sentences("results", 30) +
  "\n\n" +
  sentences("results second", 35) +
  "\n\n# Conclusion\n\n" +
  sentences("conclusion", 40) +
  "\n\n" +
  sentences("conclusion second", 45) +
  "\n\n# References\n\n" +
  "[1] First Ref Author, Synthetic Journal 2024.\n" +
  "[2] Second Ref Author, Catalysis Letters 2025.\n" +
  "[3] Third Ref Author, Nature Chemistry 2026.\n";

async function createD6D7Fixture() {
  const e = await archiveFixture({ offline: true });
  e.setText(FIXTURE_TEXT);
  await e.submit("d6-d7-build");
  const litId = e.id;
  await e.app.database.collectLiteratures([litId]);
  const detail = await e.app.library.detail(litId);
  const documentVersionId =
    detail.primary_pdf!.default_text!.document_version_id;
  const segs = await e.app.documentRead.segments({
    document_version_id: documentVersionId,
    section_id: null,
    limit: 200,
    cursor: null,
  });
  const totalBytes = segs.segments.at(-1)!.end_utf8;
  const fullSlice = await e.app.documentRead.slice({
    document_version_id: documentVersionId,
    selector: { kind: "range", start_utf8: 0, end_utf8: totalBytes },
    max_bytes: 65536,
    continuation: null,
  });
  const mdBytes = Buffer.from(fullSlice.text, "utf8");

  // Uncollected candidate with unique searchable token (no PDF).
  const candidateId = randomUUID();
  await e.app.database.putLiterature(
    parseLiterature({
      ...FIXTURE_LITERATURE,
      literature_id: candidateId,
      meta_literature_id: randomUUID(),
      metadata: {
        ...FIXTURE_LITERATURE.metadata,
        title: "Uncollected Candidate Zirconium Token Paper",
        abstract:
          "Contains unique candidate token zirconprobe42 for scope tests.",
        identifiers: [{ namespace: "doi", value: "10.1000/candidate-only" }],
      },
    }),
  );

  await e.app.maintenance!.rebuildIndex();

  for (const name of [
    "Catalysis Alpha",
    "Catalysis Beta",
    "Catalysis Gamma",
    "Spectroscopy Notes",
  ]) {
    await e.app.folders.manage({
      operation: "create",
      request: { name, parent_id: null, position: null },
    });
  }

  const queryApp = await createQueryApplication(e.home);
  const http = await startQueryOnlyHttp({
    application: queryApp,
    maintenance: e.app.maintenance!,
    archiveOperation: (op, req, sig) => executeMaintenance(e.app, op, req, sig),
    assets: new Map([
      ["/", { contentType: "text/html", body: "<html>test</html>" }],
    ]),
  });
  const landing = await fetch(http.origin);
  const maintenanceCookie =
    landing.headers.get("set-cookie")?.split(";")[0] ?? "";
  const sessionRes = await fetch(`${http.origin}/api/v1/maintenance/session`, {
    headers: { cookie: maintenanceCookie },
  });
  const { csrf: maintenanceCsrf } = (await sessionRes.json()) as {
    csrf: string;
  };
  const mcpServer = createMcpServer({
    home: e.home,
    maintenance: true,
    sharedApplications: true,
    applicationFactory: async () => e.app,
    queryFactory: async () => queryApp,
  });
  const mcpClient = new Client({ name: "d6-d7-test", version: "1" });
  const [clientTr, serverTr] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcpServer.connect(serverTr), mcpClient.connect(clientTr)]);

  const post = async (path: string, request: unknown) => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (path.startsWith("/api/v1/maintenance/")) {
      headers.origin = http.origin;
      headers.cookie = maintenanceCookie;
      headers["x-sciretriever-csrf"] = maintenanceCsrf;
      headers["x-sciretriever-protocol-version"] = "1";
    }
    const res = await fetch(`${http.origin}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ protocol_version: 1, request }),
    });
    return {
      status: res.status,
      body: (await res.json()) as Record<string, unknown>,
    };
  };

  const callMcp = async (name: string, args: Record<string, unknown>) => {
    const res = await mcpClient.callTool({ name, arguments: args });
    const data = res.structuredContent as Record<string, unknown>;
    const resultObj = data.result as Record<string, unknown> | undefined;
    return {
      isError: Boolean(res.isError),
      data,
      failure: resultObj?.failure as Record<string, unknown> | undefined,
    };
  };

  return {
    e,
    litId,
    candidateId,
    documentVersionId,
    mdBytes,
    post,
    callMcp,
    async close() {
      await mcpClient.close();
      await mcpServer.close();
      await http.close();
      await queryApp.close();
      await e.close();
    },
  };
}

describe("Task 176 (1-D6 step 1, 1-D7): MCP response slimming & quote positioning", () => {
  it("covers all 9 items across both MCP and HTTP", async () => {
    const f = await createD6D7Fixture();
    try {
      // 1. search_library returns default document_version_id (and null when absent)
      const mcpSearch = await f.callMcp("search_library", {
        query: { collection_scope: "all" },
      });
      expect(mcpSearch.isError).toBe(false);
      const searchItems = (
        mcpSearch.data.result as { items: unknown[] }
      ).items.map(parseLiteratureSearchItem);
      expect(
        searchItems.find((i) => i.literature.literature_id === f.litId)
          ?.document_version_id,
      ).toBe(f.documentVersionId);
      expect(
        searchItems.find((i) => i.literature.literature_id === f.candidateId)
          ?.document_version_id,
      ).toBeNull();

      const httpSearch = await f.post("/api/v1/query/search", {
        query: { collection_scope: "all" },
      });
      expect(httpSearch.status).toBe(200);
      const httpItems = (
        httpSearch.body.page as { items: unknown[] }
      ).items.map(parseLiteratureSearchItem);
      expect(
        httpItems.find((i) => i.literature.literature_id === f.litId)
          ?.document_version_id,
      ).toBe(f.documentVersionId);
      expect(
        httpItems.find((i) => i.literature.literature_id === f.candidateId)
          ?.document_version_id,
      ).toBeNull();

      // 2. document_read accepts literature_id directly and echoes locked document_version_id
      const mcpDesc = await f.callMcp("document_read", {
        operation: "describe",
        request: { literature_id: f.litId },
      });
      expect(mcpDesc.isError).toBe(false);
      expect(
        (mcpDesc.data.result as { document: { document_version_id: string } })
          .document.document_version_id,
      ).toBe(f.documentVersionId);

      const httpDesc = await f.post("/api/v1/query/document-describe", {
        literature_id: f.litId,
      });
      expect(httpDesc.status).toBe(200);
      expect(
        (httpDesc.body.result as { document: { document_version_id: string } })
          .document.document_version_id,
      ).toBe(f.documentVersionId);

      const mcpBoth = await f.callMcp("document_read", {
        operation: "describe",
        request: {
          literature_id: f.litId,
          document_version_id: f.documentVersionId,
        },
      });
      expect(mcpBoth.isError).toBe(true);

      const mcpNoDoc = await f.callMcp("document_read", {
        operation: "describe",
        request: { literature_id: f.candidateId },
      });
      expect(mcpNoDoc.isError).toBe(true);
      expect(mcpNoDoc.failure?.code).toBe("document-missing");

      // 3. read_literature omits raw metadata_observations by default, opt-in via include
      const mcpReadDefault = await f.callMcp("read_literature", {
        literature_id: f.litId,
      });
      expect(mcpReadDefault.isError).toBe(false);
      const rawDefault = mcpReadDefault.data.result as Record<string, unknown>;
      expect("metadata_observations" in rawDefault).toBe(false);
      expect(typeof rawDefault.metadata_observations_count).toBe("number");
      const parsedSlim: LiteratureDetail =
        await parseLiteratureDetail(rawDefault);
      expect(parsedSlim.metadata_observations).toEqual([]);

      const mcpReadWithObs = await f.callMcp("read_literature", {
        literature_id: f.litId,
        include: ["observations"],
      });
      expect(mcpReadWithObs.isError).toBe(false);
      expect(
        Array.isArray(
          (mcpReadWithObs.data.result as Record<string, unknown>)
            .metadata_observations,
        ),
      ).toBe(true);

      // HTTP /api/v1/query/read without new params keeps full metadata_observations unchanged
      const httpReadDefault = await f.post("/api/v1/query/read", {
        literature_id: f.litId,
      });
      expect(httpReadDefault.status).toBe(200);
      const httpDetail = httpReadDefault.body.detail as Record<string, unknown>;
      expect(Array.isArray(httpDetail.metadata_observations)).toBe(true);
      expect("metadata_observations_count" in httpDetail).toBe(false);
      // Explicit include: [] on HTTP can still opt into slim payload
      const httpReadSlim = await f.post("/api/v1/query/read", {
        literature_id: f.litId,
        include: [],
      });
      expect(httpReadSlim.status).toBe(200);
      expect(
        "metadata_observations" in
          (httpReadSlim.body.detail as Record<string, unknown>),
      ).toBe(false);

      // 4. layers(overview): MCP defaults to brief (points: [], no paragraph points in md);
      // HTTP without `detail` keeps full sections[].points unchanged for Web.
      const mcpOverview = await f.callMcp("document_read", {
        operation: "layers",
        request: { literature_id: f.litId, part: "overview" },
      });
      expect(mcpOverview.isError).toBe(false);
      const ov = mcpOverview.data.result as {
        document: { document_version_id: string };
        sections: {
          title: string;
          statement: string | null;
          points: unknown[];
        }[];
      };
      expect(ov.document.document_version_id).toBe(f.documentVersionId);
      expect(ov.sections.length).toBeGreaterThanOrEqual(5);
      expect(ov.sections.every((s) => s.points.length === 0)).toBe(true);

      const mcpOverviewMd = await f.callMcp("document_read", {
        operation: "layers",
        request: {
          literature_id: f.litId,
          part: "overview",
          format: "markdown",
        },
      });
      expect(mcpOverviewMd.isError).toBe(false);
      const ovMd = (mcpOverviewMd.data.result as { markdown: string }).markdown;
      expect(ovMd).toContain("节旨：");
      expect(ovMd).not.toContain("**¶");

      // HTTP regression: layers(overview) without `detail` returns full section points & markdown
      const httpOverviewFull = await f.post("/api/v1/query/document-layers", {
        document_version_id: f.documentVersionId,
        part: "overview",
      });
      expect(httpOverviewFull.status).toBe(200);
      const httpOv = httpOverviewFull.body.result as {
        sections: { points: unknown[] }[];
      };
      expect(httpOv.sections.some((s) => s.points.length > 0)).toBe(true);

      const httpOverviewMdFull = await f.post("/api/v1/query/document-layers", {
        document_version_id: f.documentVersionId,
        part: "overview",
        format: "markdown",
      });
      expect(httpOverviewMdFull.status).toBe(200);
      expect(
        (httpOverviewMdFull.body.result as { markdown: string }).markdown,
      ).toContain("**¶");

      const httpOutline = await f.post("/api/v1/query/document-layers", {
        literature_id: f.litId,
        part: "outline",
        limit: 2,
      });
      expect(httpOutline.status).toBe(200);
      const outPage1 = httpOutline.body.result as {
        points: { statement: string }[];
        total: number;
        next_cursor: string | null;
      };
      expect(outPage1.total).toBeGreaterThanOrEqual(5);
      expect(outPage1.points).toHaveLength(2);
      expect(outPage1.next_cursor).not.toBeNull();

      // 5. folders_query list: request:{} keeps original {items} shape; name/limit/cursor returns paged shape
      const httpFoldersPlain = await f.post("/api/v1/query/folders", {
        operation: "list",
        request: {},
      });
      expect(httpFoldersPlain.status).toBe(200);
      const plainFolders = httpFoldersPlain.body.result as Record<
        string,
        unknown
      >;
      expect(Object.keys(plainFolders)).toEqual(["items"]);
      expect(plainFolders.items).toHaveLength(4);

      const mcpFolders1 = await f.callMcp("folders_query", {
        operation: "list",
        request: { name: "catalysis", limit: 2 },
      });
      expect(mcpFolders1.isError).toBe(false);
      const fp1 = mcpFolders1.data.result as {
        items: { name: string }[];
        total: number;
        next_cursor: string | null;
      };
      expect(fp1.total).toBe(3);
      expect(fp1.items).toHaveLength(2);
      expect(fp1.next_cursor).not.toBeNull();

      const httpFolders2 = await f.post("/api/v1/query/folders", {
        operation: "list",
        request: { name: "catalysis", limit: 2, cursor: fp1.next_cursor },
      });
      expect(httpFolders2.status).toBe(200);
      const fp2 = httpFolders2.body.result as {
        items: { name: string }[];
        total: number;
        next_cursor: string | null;
      };
      expect(fp2.total).toBe(3);
      expect(fp2.items).toHaveLength(1);
      expect(fp2.next_cursor).toBeNull();
      expect([...fp1.items, ...fp2.items].map((i) => i.name).sort()).toEqual([
        "Catalysis Alpha",
        "Catalysis Beta",
        "Catalysis Gamma",
      ]);

      // 6. search_context optional defaults (collected-only default!) + field-path errors
      const mcpCtxDefault = await f.callMcp("search_context", {
        kind: "material",
        request: { query: "zirconprobe42" },
      });
      expect(mcpCtxDefault.isError).toBe(false);
      expect(
        (mcpCtxDefault.data.result as { items: unknown[] }).items,
      ).toHaveLength(0);

      const httpCtxAll = await f.post("/api/v1/query/context", {
        query: "zirconprobe42",
        scope: { kind: "library", collection_scope: "all" },
      });
      expect(httpCtxAll.status).toBe(200);
      expect(
        (
          httpCtxAll.body.result as { items: { literature_id: string }[] }
        ).items.map((i) => i.literature_id),
      ).toContain(f.candidateId);

      const mcpCtxCollected = await f.callMcp("search_context", {
        kind: "knowledge",
        request: { query: "420" },
      });
      expect(mcpCtxCollected.isError).toBe(false);
      expect(
        (mcpCtxCollected.data.result as { items: { literature_id: string }[] })
          .items.length,
      ).toBeGreaterThan(0);

      const mcpCtxBad = await f.callMcp("search_context", {
        kind: "material",
        request: { query: "test", budget: { max_items: 999 } },
      });
      expect(mcpCtxBad.isError).toBe(true);
      expect(
        (mcpCtxBad.failure?.fields as { path: string }[]).some((fld) =>
          fld.path.includes("budget.max_items"),
        ),
      ).toBe(true);

      const httpCtxBad = await f.post("/api/v1/query/context", {
        query: "test",
        scope: { kind: "invalid-scope" },
      });
      expect(httpCtxBad.status).toBe(400);
      expect(
        (httpCtxBad.body.fields as { path: string }[]).some(
          (fld) => fld.path === "scope.kind",
        ),
      ).toBe(true);

      // 7. reference-texts paged complete JSON objects on MCP & HTTP (+ legacy byte stream on HTTP)
      const mcpRefPage1 = await f.callMcp("document_inspect", {
        operation: "reference-texts",
        request: { literature_id: f.litId, limit: 2 },
      });
      expect(mcpRefPage1.isError).toBe(false);
      const rp1 = mcpRefPage1.data.result as {
        document_version_id: string;
        annotation_id: string;
        items: { reference_index: number; text: string }[];
        total: number;
        next_cursor: string | null;
      };
      expect(rp1.document_version_id).toBe(f.documentVersionId);
      expect(rp1.total).toBe(3);
      expect(rp1.items.map((r) => r.reference_index)).toEqual([0, 1]);
      expect(rp1.next_cursor).not.toBeNull();

      const httpRefPage2 = await f.post(
        "/api/v1/query/document-reference-texts",
        {
          document_version_id: f.documentVersionId,
          limit: 2,
          cursor: rp1.next_cursor,
        },
      );
      expect(httpRefPage2.status).toBe(200);
      const rp2 = httpRefPage2.body.result as {
        items: { reference_index: number; text: string }[];
        total: number;
        next_cursor: string | null;
      };
      expect(rp2.items.map((r) => r.reference_index)).toEqual([2]);
      expect(rp2.next_cursor).toBeNull();

      const httpRefLegacy = await f.post(
        "/api/v1/query/document-reference-texts",
        {
          document_version_id: f.documentVersionId,
          annotation_id: rp1.annotation_id,
          max_bytes: 1024,
          continuation: null,
        },
      );
      expect(httpRefLegacy.status).toBe(200);
      expect(typeof (httpRefLegacy.body.result as { text: string }).text).toBe(
        "string",
      );

      // 9. document_read locate: multi-byte UTF-8, multiple matches, disambiguation, 0 matches
      const mcpLocateMulti = await f.callMcp("document_read", {
        operation: "locate",
        request: { literature_id: f.litId, quote: MULTI_BYTE_QUOTE },
      });
      expect(mcpLocateMulti.isError).toBe(false);
      const locMb = mcpLocateMulti.data.result as {
        document_version_id: string;
        ambiguous: boolean;
        matches: {
          start_utf8: number;
          end_utf8: number;
          matched_text: string;
          sentence: string;
          document: {
            document_version_id: string;
            start_utf8: number;
            end_utf8: number;
          };
        }[];
      };
      expect(locMb.document_version_id).toBe(f.documentVersionId);
      expect(locMb.ambiguous).toBe(false);
      expect(locMb.matches).toHaveLength(1);
      const m0 = locMb.matches[0]!;
      expect(
        f.mdBytes.subarray(m0.start_utf8, m0.end_utf8).toString("utf8"),
      ).toBe(MULTI_BYTE_QUOTE);
      expect(m0.sentence).toContain("Alpha context:");
      expect(m0.document).toEqual({
        document_version_id: f.documentVersionId,
        start_utf8: m0.start_utf8,
        end_utf8: m0.end_utf8,
      });

      const httpLocateDup = await f.post("/api/v1/query/document-locate", {
        literature_id: f.litId,
        quote: REPEAT_PHRASE,
      });
      expect(httpLocateDup.status).toBe(200);
      const locDup = httpLocateDup.body.result as {
        ambiguous: boolean;
        total_matches: number;
        matches: {
          start_utf8: number;
          prefix_context: string;
          suffix_context: string;
        }[];
      };
      expect(locDup.ambiguous).toBe(true);
      expect(locDup.total_matches).toBe(2);

      // 8. marks_manage create with quote + prefix/suffix positioning
      // 8a. Multi-byte UTF-8 single match -> creates mark directly with verified UTF-8 range
      const mcpMarkCreate = await f.callMcp("marks_manage", {
        operation: "create",
        request: {
          literature_id: f.litId,
          kind: "highlight",
          color: "yellow",
          quote: MULTI_BYTE_QUOTE,
          note: "Multi-byte quote mark",
        },
      });
      expect(mcpMarkCreate.isError).toBe(false);
      const createdMb = mcpMarkCreate.data.result as ReadingMark;
      expect(createdMb.mark_id).toBeTruthy();
      expect(createdMb.document).toEqual(m0.document);
      expect(
        f.mdBytes
          .subarray(
            createdMb.document!.start_utf8,
            createdMb.document!.end_utf8,
          )
          .toString("utf8"),
      ).toBe(MULTI_BYTE_QUOTE);

      // 8b. Multiple matches without disambiguating context -> does NOT create, returns candidates
      const mcpMarkAmbig = await f.callMcp("marks_manage", {
        operation: "create",
        request: {
          literature_id: f.litId,
          kind: "highlight",
          color: "blue",
          quote: REPEAT_PHRASE,
        },
      });
      expect(mcpMarkAmbig.isError).toBe(false);
      const ambig = mcpMarkAmbig.data.result as MarkCreateAmbiguousResult;
      expect(ambig.created).toBe(false);
      expect(ambig.ambiguous).toBe(true);
      expect(ambig.total_matches).toBe(2);
      expect(ambig.truncated).toBeUndefined();
      expect(ambig.candidates).toHaveLength(2);
      const listedAfterAmbig = (await f.e.app.marks.query({
        operation: "list",
        request: { literature_id: f.litId },
      })) as { items: ReadingMark[] };
      expect(listedAfterAmbig.items).toHaveLength(1);

      // 8b2. Anchorless highlight is rejected on manageForIntake and direct DB write paths
      const anchorlessCreate = {
        operation: "create",
        request: {
          literature_id: f.litId,
          kind: "highlight",
          color: "yellow",
          quote: MULTI_BYTE_QUOTE,
        },
      };
      await expect(
        f.e.app.marks.manageForIntake(anchorlessCreate),
      ).rejects.toThrow();
      await expect(
        f.e.app.database.marks({
          ...anchorlessCreate,
          actor: "test",
          now: new Date().toISOString(),
          mark_id: randomUUID(),
        }),
      ).rejects.toThrow();

      // 8c. Multiple matches disambiguated by suffix via HTTP -> creates exact 2nd match
      const httpMarkDisambig = await f.post("/api/v1/maintenance/marks", {
        operation: "create",
        request: {
          literature_id: f.litId,
          kind: "highlight",
          color: "green",
          quote: REPEAT_PHRASE,
          suffix: " second in water",
        },
      });
      expect(httpMarkDisambig.status).toBe(200);
      const disambigMark = httpMarkDisambig.body.result as ReadingMark;
      expect(disambigMark.mark_id).toBeTruthy();
      expect(disambigMark.document!.start_utf8).toBe(
        locDup.matches[1]!.start_utf8,
      );

      // 8d. 0 matches -> error with closest snippet on both MCP and HTTP
      const mcpMarkMiss = await f.callMcp("marks_manage", {
        operation: "create",
        request: {
          literature_id: f.litId,
          kind: "highlight",
          color: "red",
          quote: "催化反应速率在 999 nm 处达到峰值",
        },
      });
      expect(mcpMarkMiss.isError).toBe(true);
      const missFailure = mcpMarkMiss.failure as {
        code: string;
        closest: { snippet: string; similarity: number } | null;
      };
      expect(missFailure.code).toBe("mark-quote-not-found");
      expect(missFailure.closest).not.toBeNull();
      expect(missFailure.closest!.snippet).toContain("催化反应速率");

      const httpMarkMiss = await f.post("/api/v1/maintenance/marks", {
        operation: "create",
        request: {
          literature_id: f.litId,
          kind: "highlight",
          color: "red",
          quote: "催化反应速率在 999 nm 处达到峰值",
        },
      });
      expect(httpMarkMiss.status).toBe(422);
      expect(httpMarkMiss.body.code).toBe("mark-quote-not-found");
      expect(httpMarkMiss.body.closest).not.toBeNull();

      // 8e. Direct start_utf8/end_utf8 anchor path remains unchanged
      const directMark = await f.callMcp("marks_manage", {
        operation: "create",
        request: {
          literature_id: f.litId,
          kind: "highlight",
          color: "purple",
          quote: "Arbitrary legacy quote text",
          document: m0.document,
        },
      });
      expect(directMark.isError).toBe(false);
      expect((directMark.data.result as ReadingMark).document).toEqual(
        m0.document,
      );
    } finally {
      await f.close();
    }
  }, 60_000);
});
