import { expect, it } from "vitest";
import { parseLibrarySearchRequest } from "@sciretriever/contracts";
import { startQueryOnlyWorkbench } from "../src/bootstrap/workbench.js";
import { createMcpServer } from "../src/mcp/server.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  sequentialLiteratureId as id,
  withReadOnlyCatalog,
} from "./library-count-fixture.js";

it("counts 9,999 and 10,000 exactly, limits a larger sample, and bounds selection preview", async () => {
  await withReadOnlyCatalog(
    "sciretriever-count-bounds-",
    async ({ home, db, service, prepareLiteratureInserts }) => {
      db.exec("BEGIN");
      const { meta, version, metadata } = prepareLiteratureInserts();
      const word = db.prepare(
        "INSERT INTO literature_metadata_keywords VALUES(?,0,'sample')",
      );
      const fts = db.prepare(
        "INSERT INTO literature_search_fts(literature_id,title) VALUES(?,'sample record')",
      );
      for (let n = 1; n <= 10_001; n++) {
        const key = id(n);
        meta.run(key, key);
        version.run(key, key);
        metadata.run(
          key,
          "a".repeat(64),
          "Sample record",
          n <= 9999 ? 2020 : n === 10_000 ? 2021 : 2022,
        );
        word.run(key);
        fts.run(key);
      }
      db.exec("COMMIT");
      for (const [year, n] of [
        [2020, 9999],
        [2021, 10_000],
        [2022, 10_001],
      ] as const) {
        const query = { text: "sample", publication_year_to: year };
        const total = Math.min(10_000, n);
        const [counts, facets, page] = await Promise.all([
          service.counts(query),
          service.facets({ query, limit: 20 }),
          service.search({ query, sort: "relevance", limit: 2 }),
        ]);
        expect(counts.total).toBe(total);
        expect(counts.statuses.UNREVIEWED).toBe(total);
        expect(counts.full_text.total).toBe(total);
        expect(facets.total).toBe(total);
        expect(facets.coverage.keywords).toBe(total);
        expect(facets.keywords[0]?.count).toBe(total);
        expect(page.total_count).toBe(total);
        expect(page.relevance_limit).toBe(1_000);
        for (const result of [counts, facets, page])
          expect(result.count_truncated).toBe(n > 10_000 ? true : undefined);
        expect(facets.facets_truncated).toBe(n > 10_000 ? true : undefined);
        const title = { query, sort: "title-desc", limit: 2 };
        if (n <= 10_000) {
          expect(
            (await service.search(title)).items.map(
              (row) => row.literature.literature_id,
            ),
          ).toEqual([id(1), id(2)]);
        } else {
          await expect(service.search(title)).rejects.toMatchObject({
            code: "library-sort-scope-limit",
          });
          expect(await service.search({ query, limit: 2 })).toMatchObject({
            relevance_limit: 1_000,
            next_cursor: expect.any(String),
          });
        }
      }

      const full = { text: "sample", publication_year_to: 2022 };
      for (const sort of ["title-desc", "collected-desc"])
        await expect(
          service.search({ query: { collection_scope: "all" }, sort }),
        ).rejects.toMatchObject({ code: "library-sort-scope-limit" });
      const badSort = { query: full, sort: "title-desc", limit: 2 };
      const server = await startQueryOnlyWorkbench({ home, assets: new Map() });
      const mcp = createMcpServer({ home });
      const [hostTransport, clientTransport] =
        InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "sorting-fixture", version: "1" });
      try {
        const http = await fetch(`${server.origin}/api/v1/query/search`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Sciretriever-Protocol-Version": "1",
          },
          body: JSON.stringify({ protocol_version: 1, request: badSort }),
        });
        expect(http.status).toBe(400);
        expect(await http.json()).toEqual({
          protocol_version: 1,
          code: "library-sort-scope-limit",
        });
        await mcp.connect(hostTransport);
        await client.connect(clientTransport);
        const result = await client.callTool({
          name: "search_library",
          arguments: badSort,
        });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).toContain("library-sort-scope-limit");
      } finally {
        await client.close();
        await mcp.close();
        await server.close();
      }
      const exact = await service.exactCount({ kind: "counts", query: full });
      expect(exact).toMatchObject({
        kind: "counts",
        snapshot_at: expect.any(String),
        counts: { total: 10_001 },
      });
      const facets = await service.exactCount({
        kind: "facets",
        query: full,
        limit: 20,
      });
      expect(facets).toMatchObject({
        kind: "facets",
        facets: { total: 10_001, coverage: { keywords: 10_001 } },
      });
      expect(
        await service.facets({ query: { collection_scope: "all" }, limit: 20 }),
      ).toMatchObject({
        total: 10_001,
        facets_truncated: true,
        coverage: { keywords: 10_000 },
      });
      expect(await service.counts({})).toMatchObject({
        total: 10_001,
        counts_backfill_pending: true,
      });

      const selection = await service.pdfSelection({
        kind: "query",
        query: full,
        sort: "relevance",
        limit: 1,
      });
      expect(selection.counts).toEqual({
        collection_scope: "all",
        matched: 10_000,
        process: 1,
        skipped_has_pdf: 0,
        skipped_unavailable: 0,
        over_limit: 9_999,
        count_truncated: true,
      });
      expect(selection.items).toHaveLength(1);

      const request = {
        query: { title: "Sample record", publication_year_to: 2020 },
        sort: "title-asc",
        limit: 2,
      };
      const first = await service.search(request);
      expect(first.total_count).toBe(9999);
      expect(first.next_cursor).not.toBeNull();
      db.prepare(
        "UPDATE literature_metadata SET publication_year=2020 WHERE literature_id=?",
      ).run(id(10_000));
      expect(
        (await service.search({ ...request, cursor: first.next_cursor }))
          .total_count,
      ).toBe(9999);
      expect((await service.search(request)).total_count).toBe(10_000);
      expect(
        await service.exactCount({
          kind: "search-total",
          query: request.query,
        }),
      ).toMatchObject({ total_count: 10_000 });

      const cancellation = new AbortController();
      const pending = service.exactCount(
        { kind: "facets", query: full, limit: 20 },
        cancellation.signal,
      );
      const rejected = expect(pending).rejects.toMatchObject({
        name: "AbortError",
      });
      setTimeout(() => cancellation.abort(), 1).unref();
      await rejected;
      expect(
        await service.exactCount({
          kind: "search-total",
          query: parseLibrarySearchRequest({ query: full }).query,
        }),
      ).toMatchObject({ total_count: 10_001 });

      // Preview and selection agree on large-scope unsupported sort rejection.
      const largeUnsupported = {
        kind: "query" as const,
        query: { collection_scope: "all" as const },
        sort: "title-desc" as const,
        limit: 1,
      };
      await expect(
        service.pdfSelection(largeUnsupported, undefined, {
          previewOnly: true,
        }),
      ).rejects.toMatchObject({ code: "library-sort-scope-limit" });
      await expect(
        service.pdfSelection(largeUnsupported),
      ).rejects.toMatchObject({ code: "library-sort-scope-limit" });

      // When the first 10,000 rows all have PDFs, truncated preview reports process:0
      // as a lower bound, yet selection still finds the 10,001st eligible literature.
      db.exec("BEGIN");
      const hash = "b".repeat(64);
      db.prepare(
        "INSERT INTO provenances VALUES('p-bound','user','fixture',NULL,'2026-01-01T00:00:00Z',NULL,NULL)",
      ).run();
      db.prepare(
        "INSERT INTO artifact_objects VALUES('a-bound',?,4,'application/pdf','objects/b.pdf')",
      ).run(hash);
      db.prepare(
        "INSERT INTO assets VALUES('asset-bound',?,4,'application/pdf','objects/b.pdf')",
      ).run(hash);
      const linkPdf = db.prepare(
        "INSERT INTO literature_assets VALUES(?,?,'asset-bound','primary-pdf','p-bound',NULL)",
      );
      for (let n = 1; n <= 10_000; n++) linkPdf.run(`la-${n}`, id(n));
      db.exec("COMMIT");

      const tailSelector = {
        kind: "query" as const,
        query: { collection_scope: "all" as const },
        sort: "intake-desc" as const,
        limit: 1,
      };
      const zeroPreview = await service.pdfSelection(tailSelector, undefined, {
        previewOnly: true,
      });
      expect(zeroPreview.counts).toEqual({
        collection_scope: "all",
        matched: 10_000,
        process: 0,
        skipped_has_pdf: 10_000,
        skipped_unavailable: 0,
        over_limit: 0,
        count_truncated: true,
      });
      const tailSelection = await service.pdfSelection(tailSelector);
      expect(tailSelection.items.map((item) => item.literature_id)).toEqual([
        id(10_001),
      ]);
      expect(tailSelection.counts.process).toBe(1);
    },
  );
}, 30_000);
