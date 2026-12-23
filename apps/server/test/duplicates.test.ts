import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  MARK_LOCATE_METHOD,
  canonicalJsonBytes,
  parseAsset,
  parseLiteratureId,
  parseTagAssignment,
  sha256,
  type DuplicatesMergeResult,
  type DuplicatesQueryResult,
  type ImportRecord,
} from "@sciretriever/contracts";
import { describe, expect, it } from "vitest";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import {
  bandedTitleSimilarity,
  DuplicateError,
  findDuplicatePairs,
  findDuplicatePairsAsync,
} from "../src/literature/duplicates.js";
import type { DuplicateScanPaperRow } from "../src/storage/sqlite/duplicates-engine.js";
import { normalizeRecognitionTitle } from "../src/literature/import-clues.js";
import { recognitionSimilarity } from "../src/literature/intake-recognition.js";
import { IntakeWithdrawalService } from "../src/literature/intake-withdrawal.js";
import { createMcpServer } from "../src/mcp/server.js";
import { MAINTENANCE_TOOLS, QUERY_TOOLS } from "../src/mcp/tools.js";
import {
  ExecutionRepository,
  normalizeExecutionPolicy,
} from "../src/storage/execution/repository.js";
import { startQueryOnlyHttp } from "../src/workbench/http.js";
import { SharedViewService } from "../src/workbench/shared-view.js";
import {
  FIXTURE_LITERATURE,
  workbenchPdf,
} from "../src/workbench/synthetic-fixture.js";
import { withdrawalFixture } from "./intake-withdrawal-fixture.js";

function paperRecord(
  key: string,
  overrides: {
    title: string;
    authors?: readonly { name: string }[];
    publication_year?: number | null;
    venue?: string | null;
    doi?: string | null;
    arxiv?: string | null;
    abstract?: string | null;
  },
): ImportRecord {
  const identifiers = [
    ...(overrides.doi
      ? [{ namespace: "doi" as const, value: overrides.doi }]
      : []),
    ...(overrides.arxiv
      ? [{ namespace: "arxiv" as const, value: overrides.arxiv }]
      : []),
  ];
  return {
    external_id: key,
    metadata: {
      ...FIXTURE_LITERATURE.metadata,
      title: overrides.title,
      authors: (overrides.authors ?? [{ name: "Ada Lovelace" }]).map((a) => ({
        kind: "person" as const,
        display_name: a.name,
        given_name: null,
        family_name: null,
        orcid: null,
        affiliations: [],
      })),
      publication_year:
        overrides.publication_year === undefined
          ? 2024
          : overrides.publication_year,
      publication_date:
        overrides.publication_year === null
          ? null
          : `${overrides.publication_year ?? 2024}-01-01`,
      venue:
        overrides.venue === undefined ? "Synthetic Journal" : overrides.venue,
      abstract:
        overrides.abstract === undefined
          ? "Synthetic abstract."
          : overrides.abstract,
      identifiers,
    },
    source_type: null,
    groups: [],
    user_tags: [],
    files: [],
    annotations: [],
  };
}

async function waitForJobCompleted(
  f: Awaited<ReturnType<typeof withdrawalFixture>>,
  jobId: string,
) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const detail = await f.app.processingTasks!.read(jobId);
    if (
      detail.job.status === "completed" ||
      detail.job.status === "failed" ||
      detail.job.status === "cancelled"
    )
      return detail;
    if (Date.now() > deadline)
      throw new Error(
        `Timed out waiting for job ${jobId} (${detail.job.status})`,
      );
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function attachSupplementaryPdf(
  f: Awaited<ReturnType<typeof withdrawalFixture>>,
  literatureId: string,
  label: string,
) {
  const bytes = workbenchPdf(`10.5555/${label}`);
  const stage = await f.app.files.stage({ maxBytes: bytes.length });
  await stage.write(bytes);
  const path = `objects/${label}.pdf`;
  await f.app.files.publish(stage, path);
  await stage.discard();
  const asset = parseAsset({
    asset_id: randomUUID(),
    sha256: await sha256(bytes),
    size_bytes: bytes.length,
    media_type: "application/pdf",
    path,
  });
  await f.app.database.putLiteratureAsset({
    literature_asset_id: randomUUID(),
    literature_id: literatureId,
    asset,
    role: "supplementary-pdf",
    source_url: null,
    provenance: {
      provenance_id: randomUUID(),
      source_kind: "user",
      source_name: "fixture",
      source_record_id: null,
      observed_at: "2026-12-05T00:00:00Z",
      input_sha256: asset.sha256,
      parameters_sha256: null,
    },
  });
  return asset;
}

function scanRow(row: {
  literature_id: string;
  title: string;
  first_author: string | null;
  publication_year: number | null;
  has_stable_id: boolean;
}): DuplicateScanPaperRow {
  return {
    literature_id: parseLiteratureId(row.literature_id),
    title: row.title,
    author_display_name: row.first_author,
    author_family_name: null,
    author_kind: row.first_author ? "person" : null,
    publication_year: row.publication_year,
    has_stable_id: row.has_stable_id,
  };
}

describe("Duplicate scan and merge (03 6.4.17 & 01)", () => {
  it("matches exact recognitionSimilarity with bandedTitleSimilarity and enforces 6.4.8 rules", () => {
    const titlePairs: readonly [string, string][] = [
      [
        "Deep Learning for Molecular Dynamics",
        "Deep Learning for Molecular Dynamics",
      ],
      [
        "Deep Learning for Molecular Dynamics Simulation",
        "Deep Learning for Molecular Dynamic Simulations",
      ],
      ["Short Title", "Short Titles"],
      ["Tiny", "Tinx"],
      ["量子计算中的误差缓解综述", "量子计算中的误差缓解方法综述"],
      ["Completely Unrelated First Title", "Another Entirely Different Paper"],
      ["A".repeat(40), "A".repeat(36) + "BBBB"],
      ["A".repeat(40), "A".repeat(35) + "BBBBB"],
    ];
    for (const [left, right] of titlePairs) {
      const a = normalizeRecognitionTitle(left);
      const b = normalizeRecognitionTitle(right);
      const exact = recognitionSimilarity(left, right);
      const banded = bandedTitleSimilarity(a, b, 0.9);
      if (exact >= 0.9) expect(banded).toBeCloseTo(exact, 10);
      else expect(banded).toBeNull();
    }

    const rows: DuplicateScanPaperRow[] = [
      // Pair 1: one has DOI, one does not; near-identical title, same first author, year diff 1.
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000001",
        title: "Scalable Graph Neural Networks for Materials Discovery",
        first_author: "Alice Zhang",
        publication_year: 2024,
        has_stable_id: true,
      }),
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000002",
        title: "Scalable Graph Neural Network for Materials Discovery",
        first_author: "Zhang, A.",
        publication_year: 2025,
        has_stable_id: false,
      }),
      // Pair 2: neither has stable id; missing author on one, missing year on the other.
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000003",
        title: "Thermodynamic Analysis of Solid State Electrolytes",
        first_author: null,
        publication_year: 2023,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000004",
        title: "Thermodynamic Analysis of Solid State Electrolytes",
        first_author: "Bob Chen",
        publication_year: null,
        has_stable_id: false,
      }),
      // Pair 3: CJK near-duplicate (no spaces, tested via CJK 3-gram blocking).
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000011",
        title: "量子计算中的误差缓解综述研究进展",
        first_author: "张伟",
        publication_year: 2024,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000012",
        title: "量子计算中的误差缓解综述研究进",
        first_author: "张伟",
        publication_year: 2024,
        has_stable_id: false,
      }),
      // Non-pair 4: BOTH have stable IDs -> excluded even with identical title!
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000005",
        title: "Identical Title With Two Stable Identifiers Present",
        first_author: "Carol Lin",
        publication_year: 2024,
        has_stable_id: true,
      }),
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000006",
        title: "Identical Title With Two Stable Identifiers Present",
        first_author: "Carol Lin",
        publication_year: 2024,
        has_stable_id: true,
      }),
      // Non-pair 5: different first author family name -> excluded.
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000007",
        title: "Catalytic Reduction of Carbon Dioxide on Copper Surfaces",
        first_author: "David Smith",
        publication_year: 2024,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000008",
        title: "Catalytic Reduction of Carbon Dioxide on Copper Surfaces",
        first_author: "Elena Jones",
        publication_year: 2024,
        has_stable_id: false,
      }),
      // Non-pair 6: year difference > 1 -> excluded.
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000009",
        title: "High Efficiency Perovskite Solar Cells Under Ambient Humidity",
        first_author: "Frank Wang",
        publication_year: 2020,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000010",
        title: "High Efficiency Perovskite Solar Cells Under Ambient Humidity",
        first_author: "Frank Wang",
        publication_year: 2022,
        has_stable_id: false,
      }),
    ];

    const jobA = findDuplicatePairs(rows, "scan-job-a");
    const jobB = findDuplicatePairs(rows, "scan-job-b");
    expect(jobA).toHaveLength(3);
    // Higher similarity (1.0) sorts before lower similarity (< 1.0).
    expect(jobA[0]!.literature_ids).toEqual([
      "00000000-0000-4000-8000-000000000003",
      "00000000-0000-4000-8000-000000000004",
    ]);
    expect(jobA[0]!.similarity).toBe(1);
    expect(jobA[0]!.reasons).toEqual(["title-similarity"]);

    expect(jobA[1]!.literature_ids).toEqual([
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
    ]);
    expect(jobA[1]!.similarity).toBeGreaterThanOrEqual(0.9);
    expect(jobA[1]!.reasons).toEqual([
      "title-similarity",
      "first-author",
      "year",
    ]);

    expect(jobA[2]!.literature_ids).toEqual([
      "00000000-0000-4000-8000-000000000011",
      "00000000-0000-4000-8000-000000000012",
    ]);

    // Shared 6.4.8 refinements: HTML entities, surname U+2010 vs ASCII '-',
    // Part I vs Part II exclusion, and asymmetric Correction/Erratum exclusion.
    const refinedRows: DuplicateScanPaperRow[] = [
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000101",
        title:
          "&lt;i&gt;In situ&lt;/i&gt; spectroscopy of energetic tetrazole salts",
        first_author: "Maria García\u2010López",
        publication_year: 2024,
        has_stable_id: true,
      }),
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000102",
        title: "<i>In situ</i> spectroscopy of energetic tetrazole salts",
        first_author: "Maria García-López",
        publication_year: 2024,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000103",
        title: "Molecular Rearrangements in Energetic Heterocycles: Part I",
        first_author: "Jane Doe",
        publication_year: 2023,
        has_stable_id: true,
      }),
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000104",
        title: "Molecular Rearrangements in Energetic Heterocycles: Part II",
        first_author: "Jane Doe",
        publication_year: 2023,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000105",
        title:
          "Palladium nanoparticles supported on graphene as catalysts for dehydrogenative coupling of hydrosilanes",
        first_author: "Wei Li",
        publication_year: 2022,
        has_stable_id: true,
      }),
      scanRow({
        literature_id: "00000000-0000-4000-8000-000000000106",
        title:
          "Correction: Palladium nanoparticles supported on graphene as catalysts for dehydrogenative coupling of hydrosilanes",
        first_author: "Wei Li",
        publication_year: 2022,
        has_stable_id: false,
      }),
    ];
    const refined = findDuplicatePairs(refinedRows, "scan-job-refined");
    expect(refined).toHaveLength(1);
    expect(refined[0]!.literature_ids).toEqual([
      "00000000-0000-4000-8000-000000000101",
      "00000000-0000-4000-8000-000000000102",
    ]);
    expect(jobA[2]!.similarity).toBeGreaterThanOrEqual(0.9);

    // pair_id is scan-scoped (differs across job IDs).
    expect(jobA[0]!.pair_id).not.toBe(jobB[0]!.pair_id);
  });

  it("scales cleanly on a 100,000-paper synthetic library and recovers all planted duplicate pairs", () => {
    const total = 100_000;
    const rows: DuplicateScanPaperRow[] = [];
    for (let i = 0; i < total; i++) {
      const hex = i.toString(16).padStart(12, "0");
      rows.push(
        scanRow({
          literature_id: `00000000-0000-4000-8000-${hex}`,
          title: `Synthetic Paper Topic ${i.toString(36)} Domain ${((i * 2654435761) >>> 0).toString(36)} Investigation`,
          first_author: `Author${i % 500} Family${i % 1000}`,
          publication_year: 1990 + (i % 37),
          has_stable_id: i % 2 === 0,
        }),
      );
    }
    const planted = new Set<string>();
    for (let k = 0; k < 20; k++) {
      const idA = `10000000-0000-4000-8000-${(k * 2).toString(16).padStart(12, "0")}`;
      const idB = `10000000-0000-4000-8000-${(k * 2 + 1).toString(16).padStart(12, "0")}`;
      const baseTitle = `Planted Benchmark Duplicate Study Number ${k} On Quantum Catalysts`;
      const altTitle =
        k % 3 === 0
          ? baseTitle
          : k % 3 === 1
            ? `X${baseTitle.slice(1, -1)}z` // BOTH head and tail perturbed -> matched via middle rare tokens!
            : `${baseTitle.slice(0, -1)}z`; // tail perturbed
      rows.push(
        scanRow({
          literature_id: idA,
          title: baseTitle,
          first_author: `Researcher Bench${k}`,
          publication_year: 2024,
          has_stable_id: true,
        }),
        scanRow({
          literature_id: idB,
          title: altTitle,
          first_author: `Bench${k}, R.`,
          publication_year: 2024 + (k % 2),
          has_stable_id: false,
        }),
      );
      planted.add(`${idA}|${idB}`);
    }
    const started = performance.now();
    const pairs = findDuplicatePairs(rows, "bench-100k");
    const elapsedMs = performance.now() - started;
    expect(pairs).toHaveLength(20);
    for (const pair of pairs) {
      expect(
        planted.has(`${pair.literature_ids[0]}|${pair.literature_ids[1]}`),
      ).toBe(true);
    }
    expect(elapsedMs).toBeLessThan(10_000);
  });

  it("matches synchronous findDuplicatePairs byte-for-byte on 25,000 synthetic papers while yielding in bounded slices", async () => {
    const total = 25_000;
    const rows: DuplicateScanPaperRow[] = [];
    for (let i = 0; i < total; i++) {
      const hex = i.toString(16).padStart(12, "0");
      rows.push(
        scanRow({
          literature_id: `00000000-0000-4000-8000-${hex}`,
          title: `Synthetic Paper Topic ${i.toString(36)} Domain ${((i * 2654435761) >>> 0).toString(36)} Investigation`,
          first_author: `Author${i % 400} Family${i % 800}`,
          publication_year: 1995 + (i % 30),
          has_stable_id: i % 2 === 0,
        }),
      );
    }
    // Plant exact, fuzzy head/tail, CJK, and fallback duplicate pairs.
    for (let k = 0; k < 15; k++) {
      const idA = `20000000-0000-4000-8000-${(k * 2).toString(16).padStart(12, "0")}`;
      const idB = `20000000-0000-4000-8000-${(k * 2 + 1).toString(16).padStart(12, "0")}`;
      const baseTitle =
        k % 4 === 0
          ? `固态电解质界面演化与分子动力学研究编号${k}`
          : `Sliced Parity Benchmark Study Number ${k} On Topological Insulators`;
      const altTitle =
        k % 4 === 0
          ? `固态电解质界面演化与分子动力学研究编${k}`
          : k % 4 === 1
            ? baseTitle
            : k % 4 === 2
              ? `X${baseTitle.slice(1, -1)}z`
              : `${baseTitle.slice(0, -1)}z`;
      rows.push(
        scanRow({
          literature_id: idA,
          title: baseTitle,
          first_author: `Researcher Slice${k}`,
          publication_year: 2024,
          has_stable_id: k % 2 === 0,
        }),
        scanRow({
          literature_id: idB,
          title: altTitle,
          first_author: `Slice${k}, R.`,
          publication_year: 2024 + (k % 2),
          has_stable_id: false,
        }),
      );
    }

    const syncPairs = findDuplicatePairs(rows, "parity-25k");
    const slices: number[] = [];
    const t0 = performance.now();
    const asyncPairs = await findDuplicatePairsAsync(rows, "parity-25k", {
      budgetMs: 20,
      onSlice: (ms) => slices.push(ms),
    });
    const totalMs = performance.now() - t0;
    const maxSliceMs = Math.max(...slices);

    expect(asyncPairs).toHaveLength(15);
    expect(JSON.stringify(asyncPairs)).toBe(JSON.stringify(syncPairs));
    expect(slices.length).toBeGreaterThan(1);
    expect(maxSliceMs).toBeLessThan(120);
    expect(totalMs).toBeLessThan(10_000);
  });

  it("yields the event loop so 10ms timers and setImmediate run during a scan, and honors mid-scan cancellation", async () => {
    const total = 40_000;
    const rows: DuplicateScanPaperRow[] = [];
    for (let i = 0; i < total; i++) {
      const hex = i.toString(16).padStart(12, "0");
      rows.push(
        scanRow({
          literature_id: `00000000-0000-4000-8000-${hex}`,
          title: `Event Loop Responsiveness Paper ${i.toString(36)} Material ${((i * 2654435761) >>> 0).toString(36)} Study`,
          first_author: `Author${i % 300} Family${i % 600}`,
          publication_year: 2000 + (i % 25),
          has_stable_id: false,
        }),
      );
    }

    // 1. Timer & setImmediate scheduling during active scan.
    let intervalTicks = 0;
    let immediateTicks = 0;
    let scanning = true;
    const interval = setInterval(() => {
      if (scanning) intervalTicks++;
    }, 10);
    const pumpImmediate = () => {
      if (!scanning) return;
      immediateTicks++;
      setImmediate(pumpImmediate);
    };
    setImmediate(pumpImmediate);
    const fullSlices: number[] = [];
    try {
      await findDuplicatePairsAsync(rows, "event-loop-40k", {
        budgetMs: 20,
        onSlice: (ms) => fullSlices.push(ms),
      });
    } finally {
      scanning = false;
      clearInterval(interval);
    }
    expect(fullSlices.length).toBeGreaterThanOrEqual(3);
    expect(intervalTicks).toBeGreaterThanOrEqual(2);
    expect(immediateTicks).toBeGreaterThanOrEqual(2);

    // 2. Cancellation triggered asynchronously mid-scan stops within one slice.
    const controller = new AbortController();
    const cancelledSlices: number[] = [];
    let abortedAt = 0;
    const cancelTimer = setTimeout(() => {
      abortedAt = performance.now();
      controller.abort();
    }, 25);
    try {
      await expect(
        findDuplicatePairsAsync(rows, "cancel-40k", {
          budgetMs: 15,
          signal: controller.signal,
          onSlice: (ms) => cancelledSlices.push(ms),
        }),
      ).rejects.toMatchObject({
        name: "DuplicateError",
        code: "duplicate-scan-cancelled",
      });
      const stopLatencyMs = performance.now() - abortedAt;
      expect(abortedAt).toBeGreaterThan(0);
      expect(cancelledSlices.length).toBeLessThan(fullSlices.length);
      expect(stopLatencyMs).toBeLessThan(100);
    } finally {
      clearTimeout(cancelTimer);
    }
  });

  it("matches synchronous results byte-for-byte when chunked merge sort handles >16,384 pairs", async () => {
    // 200 papers with the same title -> 200 * 199 / 2 = 19,900 pairs (> CHUNKED_SORT_THRESHOLD).
    const rows: DuplicateScanPaperRow[] = [];
    for (let i = 0; i < 200; i++) {
      rows.push(
        scanRow({
          literature_id: `30000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`,
          title:
            "Identical High Cardinality Title For Chunked Sort Verification",
          first_author: "Same Author",
          publication_year: 2024,
          has_stable_id: false,
        }),
      );
    }
    const syncPairs = findDuplicatePairs(rows, "chunked-sort");
    const slices: number[] = [];
    const asyncPairs = await findDuplicatePairsAsync(rows, "chunked-sort", {
      budgetMs: 10,
      onSlice: (ms) => slices.push(ms),
    });
    expect(asyncPairs).toHaveLength(19_900);
    expect(JSON.stringify(asyncPairs)).toBe(JSON.stringify(syncPairs));
    expect(slices.length).toBeGreaterThan(1);
    expect(new DuplicateError("duplicate-scan-cancelled").code).toBe(
      "duplicate-scan-cancelled",
    );
  });

  it("runs single active duplicate-scan task, serves paged duplicates_query, filters live deletions, and preserves previous scan during a new run", async () => {
    const f = await withdrawalFixture();
    try {
      // Before any scan: scan is null, items empty.
      const before = await f.app.duplicates.query({});
      expect(before).toEqual({ scan: null, items: [], next_cursor: null });

      const imported = await f.batch([
        paperRecord("p1a", {
          title: "Attention Is All You Need For Scientific Retrieval",
          authors: [
            { name: "Alice Brown" },
            { name: "Bob White" },
            { name: "Cara Green" },
            { name: "Dan Blue" },
          ],
          publication_year: 2024,
          doi: "10.5555/p1a",
        }),
        paperRecord("p1b", {
          title: "Attention Is All You Need For Scientific Retrieval",
          authors: [{ name: "Brown, Alice" }],
          publication_year: 2024,
          doi: null,
        }),
        paperRecord("p2a", {
          title: "Quantum Monte Carlo For Transition Metal Oxides",
          authors: [{ name: "Eve Black" }],
          publication_year: 2023,
          doi: null,
        }),
        paperRecord("p2b", {
          title: "Quantum Monte Carlo For Transition Metal Oxide",
          authors: [{ name: "Eve Black" }],
          publication_year: 2024,
          doi: null,
        }),
        paperRecord("p3a", {
          title:
            "High Temperature Superconductivity In Hydrides Under Pressure",
          authors: [{ name: "Frank Gray" }],
          publication_year: 2022,
          doi: null,
        }),
        paperRecord("p3b", {
          title: "High Temperature Superconductivity In Hydride Under Pressure",
          authors: [{ name: "Frank Gray" }],
          publication_year: 2022,
          doi: null,
        }),
        // Excluded because both have DOIs.
        paperRecord("both-doi-a", {
          title: "Excluded Because Both Sides Have Valid DOIs",
          authors: [{ name: "Grace Park" }],
          publication_year: 2024,
          doi: "10.5555/both-a",
        }),
        paperRecord("both-doi-b", {
          title: "Excluded Because Both Sides Have Valid DOIs",
          authors: [{ name: "Grace Park" }],
          publication_year: 2024,
          doi: "10.5555/both-b",
        }),
      ]);
      const idByKey = new Map(
        imported.report.items.map((item) => [
          item.external_id,
          item.literature_id!,
        ]),
      );

      // Attach a primary PDF to p1a so has_pdf is true on one side and false on the other.
      await f.app.maintenance!.ingestPdf({
        literature_id: idByKey.get("p1a")!,
        bytes: workbenchPdf("10.5555/p1a"),
      });

      const scan1 = (await executeMaintenance(
        f.app,
        "duplicates-scan",
        {},
      )) as { job_id: string };
      expect(scan1.job_id).toMatch(/^[A-Za-z0-9._:-]+$/u);
      const finished = await waitForJobCompleted(f, scan1.job_id);
      expect(finished.job.status).toBe("completed");

      // Paginate limit 2 -> 2 items + cursor, then 1 item + null.
      const page1 = await f.app.duplicates.query({
        limit: 2,
      });
      expect(page1.scan).toMatchObject({
        job_id: scan1.job_id,
        state: "completed",
      });
      expect(page1.scan?.finished_at).toEqual(expect.any(String));
      expect(page1.items).toHaveLength(2);
      expect(page1.next_cursor).toBe(page1.items[1]!.pair_id);
      // Exact title pair (similarity 1) comes first; authors capped at 3; sides sorted by literature_id.
      const firstPair = page1.items[0]!;
      expect(firstPair.similarity).toBe(1);
      expect(
        firstPair.literatures[0].literature_id <
          firstPair.literatures[1].literature_id,
      ).toBe(true);
      const p1aSide = firstPair.literatures.find(
        (s) => s.literature_id === idByKey.get("p1a"),
      )!;
      const p1bSide = firstPair.literatures.find(
        (s) => s.literature_id === idByKey.get("p1b"),
      )!;
      expect(p1aSide.authors).toHaveLength(3);
      expect(p1aSide.has_pdf).toBe(true);
      expect(p1aSide.doi).toBe("10.5555/p1a");
      expect(p1bSide.has_pdf).toBe(false);
      expect(p1bSide.doi).toBeNull();

      const page2 = await f.app.duplicates.query({
        limit: 2,
        cursor: page1.next_cursor,
      });
      expect(page2.items).toHaveLength(1);
      expect(page2.next_cursor).toBeNull();

      // Deleting one paper hides its pair immediately from duplicates_query.
      await executeMaintenance(f.app, "library-trash", {
        operation: "delete",
        selector: {
          kind: "literatures",
          literature_ids: [idByKey.get("p3b")!],
        },
      });
      const afterTrash = await f.app.duplicates.query({});
      expect(afterTrash.items).toHaveLength(2);

      // Active scan deduplication: submit a duplicate-scan job (queued, not yet started) and also mark it running;
      // calling duplicates-scan returns that active job_id, and duplicates_query still serves scan1's completed list!
      const activeJob = await f.app.processingTasks!.submit({
        schema_version: 1,
        idempotency_key: `dup-active-${randomUUID()}`,
        operations: [{ operation: "duplicate-scan", request: {} }],
      });
      expect(activeJob.status).toBe("queued");

      const reusedQueued = (await executeMaintenance(
        f.app,
        "duplicates-scan",
        {},
      )) as { job_id: string };
      expect(reusedQueued).toEqual({ job_id: activeJob.job_id });

      const repo = new ExecutionRepository(f.app.database);
      await repo.updateJob(activeJob.job_id, "running");

      const reusedRunning = (await executeMaintenance(
        f.app,
        "duplicates-scan",
        {},
      )) as { job_id: string };
      expect(reusedRunning).toEqual({ job_id: activeJob.job_id });

      const duringActive = await f.app.duplicates.query({});
      expect(duringActive.scan?.job_id).toBe(scan1.job_id);
      expect(duringActive.items).toHaveLength(2);
    } finally {
      await f.close();
    }
  });

  it("merges observations (preserving manual locks), folders, manual tags only, supplementary assets, missing primary PDF, same-sha256 marks, library_collected, trash, audit, and withdrawal protection", async () => {
    const f = await withdrawalFixture();
    try {
      const batchA = await f.batch([
        paperRecord("kept-side", {
          title: "Electron Transport In Layered Dichalcogenides",
          authors: [{ name: "Niels Bohr" }],
          publication_year: 2024,
          doi: null,
          abstract: "Original kept abstract.",
        }),
        paperRecord("removed-side", {
          title: "Electron Transport In Layered Dichalcogenide",
          authors: [{ name: "Bohr, N." }],
          publication_year: 2024,
          doi: "10.5555/bohr-2024",
          abstract: "Enriched provider abstract.",
        }),
      ]);
      const keptId = batchA.report.items.find(
        (i) => i.external_id === "kept-side",
      )!.literature_id!;
      const removedId = batchA.report.items.find(
        (i) => i.external_id === "removed-side",
      )!.literature_id!;

      // Make kept a candidate (uncollect it) while removed stays collected in library_collected.
      await executeMaintenance(f.app, "library-collect", {
        selector: { kind: "literatures", literature_ids: [removedId] },
      });
      await executeMaintenance(f.app, "library-uncollect", {
        selector: { kind: "literatures", literature_ids: [keptId] },
      });

      // Lock kept's abstract via manual metadata edit (should survive merge while DOI is adopted!).
      const metaBefore = await f.app.metadataFields.read(keptId);
      await f.app.metadataFields.edit({
        literature_id: keptId,
        expected_revision: metaBefore.metadata_revision,
        set: [{ field: "abstract", value: "User locked abstract" }],
        unlock: [],
      });

      // Add folders: kept in folderA, removed in folderA + folderB.
      const folderA = await f.folder("Folder A");
      const folderB = await f.folder("Folder B");
      await f.add(folderA, keptId);
      await f.add(folderA, removedId);
      await f.add(folderB, removedId);

      // Add manual + auto tags on removed, manual tag on kept.
      const createTag = async (name: string) =>
        (
          await f.app.tags.change({
            mutation: {
              op: "create",
              tag: {
                name_zh: "",
                name_en: name,
                aliases: [],
                definition: { includes: name, excludes: "" },
                parent_id: null,
                category: "Synthetic",
                kind: "topic",
              },
            },
            expected_version: (await f.app.tags.state()).version,
            reason: "Synthetic tag",
          })
        ).inverse[0]!.tag_id;
      const tagKept = await createTag("Kept Manual");
      const tagManual = await createTag("Removed Manual");
      const tagAuto = await createTag("Removed Auto");
      const vocabVersion = (await f.app.tags.state()).version;
      const seedAssignment = async (
        litId: string,
        items: {
          tag_id: string;
          rank: number;
          reason: string;
          origin: "manual" | "auto";
          locked: boolean;
        }[],
      ) => {
        const fullItems = items.map((item) => ({
          ...item,
          evidence: [
            { document_version_id: randomUUID(), segment_ids: ["s1"] },
          ],
        }));
        const assignment = parseTagAssignment({
          literature_id: litId,
          items: fullItems,
          vocab_version: vocabVersion,
          model: null,
          revision: 1,
          assignment_sha256: await sha256(
            canonicalJsonBytes({ literature_id: litId, items: fullItems }),
          ),
        });
        const body = JSON.stringify(assignment);
        f.transaction(() => {
          f.db
            .prepare(
              "INSERT INTO literature_tag_assignments(literature_id,revision,vocab_version,assignment_sha256,row_json) VALUES(?,?,?,?,?)",
            )
            .run(
              litId,
              assignment.revision,
              assignment.vocab_version,
              assignment.assignment_sha256,
              body,
            );
          for (const item of assignment.items) {
            f.db
              .prepare(
                "INSERT INTO literature_tag_items(literature_id,tag_id,rank,locked) VALUES(?,?,?,?)",
              )
              .run(litId, item.tag_id, item.rank, item.locked ? 1 : 0);
          }
        });
      };
      await seedAssignment(keptId, [
        {
          tag_id: tagKept,
          rank: 1,
          reason: "Kept manual",
          origin: "manual",
          locked: true,
        },
      ]);
      await seedAssignment(removedId, [
        {
          tag_id: tagManual,
          rank: 1,
          reason: "Removed manual",
          origin: "manual",
          locked: true,
        },
        {
          tag_id: tagAuto,
          rank: 2,
          reason: "Removed auto",
          origin: "auto",
          locked: false,
        },
      ]);

      // Add exhaustion on kept, primary PDF + mark on removed, supplementary PDFs on both.
      f.transaction(() => {
        f.db
          .prepare(
            "INSERT INTO automatic_pdf_acquisition_exhaustions(literature_id,job_id,failure_code,updated_at) VALUES(?,?,?,?)",
          )
          .run(keptId, "old-job", "source-not-found", "2026-12-05T00:00:00Z");
      });
      const pdfBytes = workbenchPdf("10.5555/bohr-2024");
      const pdfSha = await sha256(pdfBytes);
      await f.app.maintenance!.ingestPdf({
        literature_id: removedId,
        bytes: pdfBytes,
      });
      await attachSupplementaryPdf(f, keptId, "supp-kept");
      const suppRemoved = await attachSupplementaryPdf(
        f,
        removedId,
        "supp-removed",
      );
      await f.app.marks.manage({
        operation: "create",
        request: {
          literature_id: removedId,
          kind: "highlight",
          color: "yellow",
          quote: "Important Bohr quote",
          pdf: { sha256: pdfSha, page: 1, rects: [[10, 10, 40, 6]] },
        },
      });

      // Scan and merge keeping keptId.
      const scan = (await executeMaintenance(f.app, "duplicates-scan", {})) as {
        job_id: string;
      };
      await waitForJobCompleted(f, scan.job_id);
      const queried = await f.app.duplicates.query({});
      expect(queried.items).toHaveLength(1);
      const pairId = queried.items[0]!.pair_id;

      const merged = await executeMaintenance(f.app, "duplicates-merge", {
        pair_id: pairId,
        keep: keptId,
      });
      expect(merged).toEqual({
        pair_id: pairId,
        kept: keptId,
        removed: removedId,
      });

      // Verify metadata: DOI adopted, manually locked abstract preserved!
      const detail = await f.app.library.detail(keptId);
      expect(detail.literature.metadata.abstract).toBe("User locked abstract");
      expect(
        detail.literature.metadata.identifiers.some(
          (id) => id.namespace === "doi" && id.value === "10.5555/bohr-2024",
        ),
      ).toBe(true);

      // Verify primary PDF adopted and exhaustion cleared.
      expect(detail.primary_pdf?.asset.sha256).toBe(pdfSha);
      expect(
        f.rows(
          "SELECT * FROM automatic_pdf_acquisition_exhaustions WHERE literature_id=?",
          keptId,
        ),
      ).toEqual([]);

      // Verify supplementary assets include both kept's and removed's.
      expect(
        detail.additional_assets.some(
          (a) => a.asset.asset_id === suppRemoved.asset_id,
        ),
      ).toBe(true);
      expect(detail.additional_assets).toHaveLength(2);

      // Verify folders merged.
      const inFolderB = await f.app.library.search({
        query: { folder: { id: folderB, include_descendants: false } },
      });
      expect(inFolderB.items.map((i) => i.literature.literature_id)).toEqual([
        keptId,
      ]);

      // Verify manual tags merged and auto tag NOT copied.
      const keptTags = await f.app.tags.assignment(keptId);
      expect(keptTags?.items.map((i) => i.tag_id)).toEqual([
        tagKept,
        tagManual,
      ]);

      // Verify reading marks moved because effective primary PDF sha256 matches!
      const keptMarks = (await f.app.marks.query({
        operation: "list",
        request: { literature_id: keptId },
      })) as { items: { quote: string }[] };
      expect(keptMarks.items.map((m) => m.quote)).toEqual([
        "Important Bohr quote",
      ]);

      // Verify library_collected inherited from removed.
      expect(
        f.rows(
          "SELECT literature_id FROM library_collected WHERE literature_id=?",
          keptId,
        ),
      ).toHaveLength(1);

      // Verify removed is in library_trash: hidden from list/search, readable by ID with deleted_at.
      const removedDetail = await f.app.library.detail(removedId);
      expect(removedDetail.deleted_at).toEqual(expect.any(String));
      expect(removedDetail.deleted_folder_paths).toEqual([
        ["Folder A"],
        ["Folder B"],
      ]);
      expect(
        (await f.app.library.search({ query: {} })).items.map(
          (i) => i.literature.literature_id,
        ),
      ).not.toContain(removedId);
      expect(
        f.rows(
          "SELECT literature_id FROM library_trash WHERE literature_id=?",
          removedId,
        ),
      ).toHaveLength(1);

      // Verify operation_records logged duplicates-merge with kept, removed, moved.
      const auditRows = f.rows(
        "SELECT operation, status, scope_json, result_json FROM operation_records WHERE operation='duplicates-merge'",
      ) as {
        operation: string;
        status: string;
        scope_json: string;
        result_json: string;
      }[];
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]!.status).toBe("completed");
      expect(JSON.parse(auditRows[0]!.scope_json)).toMatchObject({
        pair_id: pairId,
        keep: keptId,
      });
      expect(JSON.parse(auditRows[0]!.result_json)).toMatchObject({
        pair_id: pairId,
        kept: keptId,
        removed: removedId,
        moved: {
          observations: expect.any(Number),
          folders: 1,
          manual_tags: 1,
          supplementary_assets: 1,
          primary_pdf: true,
          marks: 1,
          collected: false,
        },
      });

      // Verify intake-withdrawal sees identity-merged protection on keptId.
      const preview = await new IntakeWithdrawalService(f.app.database).preview(
        batchA.id,
      );
      expect(
        preview.kept_items.some(
          (item) =>
            item.literature_id === keptId &&
            item.reasons.includes("identity-merged"),
        ),
      ).toBe(true);

      // Merging the same pair again returns duplicate-pair-stale.
      await expect(
        executeMaintenance(f.app, "duplicates-merge", {
          pair_id: pairId,
          keep: keptId,
        }),
      ).rejects.toMatchObject({ code: "duplicate-pair-stale" });

      // Restoring removed from trash leaves merged content intact on kept.
      await executeMaintenance(f.app, "library-trash", {
        operation: "restore",
        selector: { kind: "literatures", literature_ids: [removedId] },
      });
      expect(
        (await f.app.library.detail(keptId)).primary_pdf?.asset.sha256,
      ).toBe(pdfSha);
      // Verify candidate kept inherits library_collected when removed is collected.
      const batchC = await f.batch([
        paperRecord("cand-kept", {
          title: "Candidate Collection Inheritance Verification Paper",
          authors: [{ name: "Richard Feynman" }],
          publication_year: 2024,
          doi: null,
        }),
        paperRecord("coll-removed", {
          title: "Candidate Collection Inheritance Verification Paper",
          authors: [{ name: "Richard Feynman" }],
          publication_year: 2024,
          doi: "10.5555/feynman-2024",
        }),
      ]);
      const candKeptId = batchC.report.items.find(
        (i) => i.external_id === "cand-kept",
      )!.literature_id!;
      const collRemovedId = batchC.report.items.find(
        (i) => i.external_id === "coll-removed",
      )!.literature_id!;
      await executeMaintenance(f.app, "library-collect", {
        selector: { kind: "literatures", literature_ids: [collRemovedId] },
      });
      await executeMaintenance(f.app, "library-uncollect", {
        selector: { kind: "literatures", literature_ids: [candKeptId] },
      });
      expect(
        f.rows(
          "SELECT literature_id FROM library_collected WHERE literature_id=?",
          candKeptId,
        ),
      ).toEqual([]);
      const scan2 = (await executeMaintenance(
        f.app,
        "duplicates-scan",
        {},
      )) as {
        job_id: string;
      };
      await waitForJobCompleted(f, scan2.job_id);
      const q2 = await f.app.duplicates.query({});
      const pair2 = q2.items.find((p) =>
        p.literatures.some((s) => s.literature_id === candKeptId),
      )!;
      await executeMaintenance(f.app, "duplicates-merge", {
        pair_id: pair2.pair_id,
        keep: candKeptId,
      });
      expect(
        f.rows(
          "SELECT literature_id FROM library_collected WHERE literature_id=?",
          candKeptId,
        ),
      ).toHaveLength(1);
      const latestAudit = f.rows(
        "SELECT result_json FROM operation_records WHERE operation='duplicates-merge' ORDER BY created_at DESC LIMIT 1",
      ) as { result_json: string }[];
      expect(JSON.parse(latestAudit[0]!.result_json)).toMatchObject({
        kept: candKeptId,
        removed: collRemovedId,
        moved: { collected: true },
      });
      expect(f.rows("PRAGMA foreign_key_check")).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it("moves reading marks only when both primary PDFs have identical sha256 and leaves them when sha256 differs", async () => {
    const f = await withdrawalFixture();
    try {
      const imported = await f.batch([
        paperRecord("same-a", {
          title: "Same PDF Bytes Mark Transfer Test Paper",
          authors: [{ name: "Marie Curie" }],
          publication_year: 2024,
          doi: "10.5555/same-pdf",
        }),
        paperRecord("same-b", {
          title: "Same PDF Bytes Mark Transfer Test Paper",
          authors: [{ name: "M. Curie" }],
          publication_year: 2024,
          doi: null,
        }),
        paperRecord("diff-a", {
          title: "Different PDF Bytes Mark Stay Test Paper",
          authors: [{ name: "Max Planck" }],
          publication_year: 2024,
          doi: "10.5555/diff-pdf",
        }),
        paperRecord("diff-b", {
          title: "Different PDF Bytes Mark Stay Test Paper",
          authors: [{ name: "M. Planck" }],
          publication_year: 2024,
          doi: null,
        }),
      ]);
      const id = (k: string) =>
        imported.report.items.find((i) => i.external_id === k)!.literature_id!;

      const sameBytes = workbenchPdf("10.5555/same-pdf");
      const sameSha = await sha256(sameBytes);
      await f.app.maintenance!.ingestPdf({
        literature_id: id("same-a"),
        bytes: sameBytes,
      });
      await f.app.maintenance!.ingestPdf({
        literature_id: id("same-b"),
        bytes: sameBytes,
      });
      await f.app.marks.manage({
        operation: "create",
        request: {
          literature_id: id("same-b"),
          kind: "highlight",
          color: "blue",
          quote: "Moves on same sha256",
          pdf: { sha256: sameSha, page: 1, rects: [[10, 10, 30, 5]] },
        },
      });

      const diffBytesA = workbenchPdf("10.5555/diff-a");
      const diffBytesB = workbenchPdf("10.5555/diff-b-different-content");
      const diffShaB = await sha256(diffBytesB);
      await f.app.maintenance!.ingestPdf({
        literature_id: id("diff-a"),
        bytes: diffBytesA,
      });
      await f.app.maintenance!.ingestPdf({
        literature_id: id("diff-b"),
        bytes: diffBytesB,
      });
      await f.app.marks.manage({
        operation: "create",
        request: {
          literature_id: id("diff-b"),
          kind: "highlight",
          color: "green",
          quote: "Stays on different sha256",
          pdf: { sha256: diffShaB, page: 1, rects: [[10, 10, 30, 5]] },
        },
      });

      const scan = (await executeMaintenance(f.app, "duplicates-scan", {})) as {
        job_id: string;
      };
      await waitForJobCompleted(f, scan.job_id);
      const queried = await f.app.duplicates.query({});
      const samePair = queried.items.find((p) =>
        p.literatures.some((s) => s.literature_id === id("same-a")),
      )!;
      const diffPair = queried.items.find((p) =>
        p.literatures.some((s) => s.literature_id === id("diff-a")),
      )!;

      await executeMaintenance(f.app, "duplicates-merge", {
        pair_id: samePair.pair_id,
        keep: id("same-a"),
      });
      await executeMaintenance(f.app, "duplicates-merge", {
        pair_id: diffPair.pair_id,
        keep: id("diff-a"),
      });

      const sameMarks = (await f.app.marks.query({
        operation: "list",
        request: { literature_id: id("same-a") },
      })) as { items: { quote: string }[] };
      expect(sameMarks.items.map((m) => m.quote)).toEqual([
        "Moves on same sha256",
      ]);

      const diffMarks = (await f.app.marks.query({
        operation: "list",
        request: { literature_id: id("diff-a") },
      })) as { items: { quote: string }[] };
      expect(diffMarks.items).toEqual([]);
      // The mark on diff-b was preserved on diff-b.
      expect(
        f.rows(
          "SELECT quote FROM reading_marks WHERE literature_id=?",
          id("diff-b"),
        ),
      ).toEqual([{ quote: "Stays on different sha256" }]);
    } finally {
      await f.close();
    }
  });

  it("exposes matching HTTP routes, MCP on-demand tools, annotations, and error codes (400/404/409/mcp-input-invalid)", async () => {
    // Check MCP tool annotations directly.
    const scanTool = MAINTENANCE_TOOLS.find(
      (t) => t.name === "duplicates_scan",
    )!;
    const queryTool = QUERY_TOOLS.find((t) => t.name === "duplicates_query")!;
    const mergeTool = MAINTENANCE_TOOLS.find(
      (t) => t.name === "duplicates_merge",
    )!;
    expect(scanTool.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(queryTool.annotations).toEqual({
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(mergeTool.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });

    const f = await withdrawalFixture();
    const q = await createQueryApplication(f.home);
    const sharedView = await SharedViewService.create();
    const mcpHost = createMcpServer({
      home: f.home,
      maintenance: true,
      httpAccess: { actor: "mcp", key: () => ({ tier: "organize-intake" }) },
      sharedView,
      sharedApplications: true,
      applicationFactory: async () => f.app,
      queryFactory: async () => q,
    });
    const mcpClient = new Client({ name: "dup-mcp", version: "1" });
    const [cTr, sTr] = InMemoryTransport.createLinkedPair();
    const web = await startQueryOnlyHttp({
      application: q,
      maintenance: f.app.maintenance!,
      archiveOperation: (operation, request, signal) =>
        executeMaintenance(f.app, operation, request, signal),
    });

    const landing = await fetch(web.origin + "/");
    const cookie = (landing.headers.get("set-cookie") ?? "").split(";")[0]!;
    const sessionRes = await fetch(web.origin + "/api/v1/maintenance/session", {
      headers: { Cookie: cookie, Origin: web.origin },
    });
    const { csrf } = (await sessionRes.json()) as { csrf: string };

    const post = (path: string, request: unknown) =>
      fetch(web.origin + path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: web.origin,
          Cookie: cookie,
          "X-SciRetriever-Csrf": csrf,
          "X-SciRetriever-Protocol-Version": "1",
        },
        body: JSON.stringify({ protocol_version: 1, request }),
      });

    try {
      await Promise.all([mcpHost.connect(sTr), mcpClient.connect(cTr)]);

      const imported = await f.batch([
        paperRecord("http-a", {
          title: "HTTP And MCP Duplicate Scan Integration Paper",
          authors: [{ name: "Alan Turing" }],
          publication_year: 2024,
          doi: "10.5555/turing",
        }),
        paperRecord("http-b", {
          title: "HTTP And MCP Duplicate Scan Integration Paper",
          authors: [{ name: "A. Turing" }],
          publication_year: 2024,
          doi: null,
        }),
      ]);
      const aId = imported.report.items[0]!.literature_id!;
      const bId = imported.report.items[1]!.literature_id!;

      // Trigger scan via HTTP.
      const scanRes = await post("/api/v1/maintenance/duplicates-scan", {});
      expect(scanRes.status).toBe(200);
      const scanBody = (await scanRes.json()) as {
        protocol_version: number;
        result: { job_id: string };
      };
      await waitForJobCompleted(f, scanBody.result.job_id);

      // Query via HTTP and via MCP call_tool.
      const queryRes = await post("/api/v1/query/duplicates", { limit: 10 });
      expect(queryRes.status).toBe(200);
      const queryBody = (await queryRes.json()) as {
        protocol_version: number;
        result: DuplicatesQueryResult;
      };
      expect(queryBody.result.items).toHaveLength(1);
      const pairId = queryBody.result.items[0]!.pair_id;

      const mcpQuery = await mcpClient.callTool({
        name: "call_tool",
        arguments: { name: "duplicates_query", arguments: { limit: 10 } },
      });
      expect(mcpQuery.isError).not.toBe(true);
      expect(mcpQuery.structuredContent).toEqual(queryBody);

      // 404 duplicate-pair-missing over HTTP and MCP.
      const missingHttp = await post("/api/v1/maintenance/duplicates-merge", {
        pair_id: "nonexistent-pair",
        keep: aId,
      });
      expect(missingHttp.status).toBe(404);
      expect(await missingHttp.json()).toEqual({
        protocol_version: 1,
        code: "duplicate-pair-missing",
      });
      const missingMcp = await mcpClient.callTool({
        name: "call_tool",
        arguments: {
          name: "duplicates_merge",
          arguments: { pair_id: "nonexistent-pair", keep: aId },
        },
      });
      expect(missingMcp.isError).toBe(true);
      expect(missingMcp.structuredContent).toMatchObject({
        result: { failure: { code: "duplicate-pair-missing" } },
      });

      // 400 duplicate-keep-invalid over HTTP, mcp-input-invalid over MCP!
      const badKeep = randomUUID();
      const badKeepHttp = await post("/api/v1/maintenance/duplicates-merge", {
        pair_id: pairId,
        keep: badKeep,
      });
      expect(badKeepHttp.status).toBe(400);
      expect(await badKeepHttp.json()).toEqual({
        protocol_version: 1,
        code: "duplicate-keep-invalid",
      });
      const badKeepMcp = await mcpClient.callTool({
        name: "call_tool",
        arguments: {
          name: "duplicates_merge",
          arguments: { pair_id: pairId, keep: badKeep },
        },
      });
      expect(badKeepMcp.isError).toBe(true);
      expect(badKeepMcp.structuredContent).toMatchObject({
        result: {
          failure: {
            code: "mcp-input-invalid",
            data: { hint: expect.stringContaining("keep") },
          },
        },
      });

      // 409 duplicate-pair-busy when a queued/running job targets one paper.
      const repo = new ExecutionRepository(f.app.database);
      const busyJobId = `busy-${randomUUID()}`;
      await repo.createJob({
        job_id: busyJobId,
        target_kind: "literature",
        selector: { literature_ids: [bId] },
        policy_version: randomUUID(),
        idempotency_key: randomUUID(),
        policy: normalizeExecutionPolicy({}),
        targets: [
          {
            target_id: randomUUID(),
            job_id: busyJobId,
            ordinal: 0,
            literature_id: bId,
            version_role: "published",
            stage: "acquisition",
            disposition: "pending",
            next_eligible_at: null,
          },
        ],
      });
      await repo.updateJob(busyJobId, "running");
      const busyHttp = await post("/api/v1/maintenance/duplicates-merge", {
        pair_id: pairId,
        keep: aId,
      });
      expect(busyHttp.status).toBe(409);
      expect(await busyHttp.json()).toEqual({
        protocol_version: 1,
        code: "duplicate-pair-busy",
      });
      await repo.controlJob(busyJobId, "cancelled");

      // Successful merge via MCP call_tool.
      const mergedMcp = await mcpClient.callTool({
        name: "call_tool",
        arguments: {
          name: "duplicates_merge",
          arguments: { pair_id: pairId, keep: aId },
        },
      });
      expect(mergedMcp.isError).not.toBe(true);
      expect(mergedMcp.structuredContent).toEqual({
        protocol_version: 1,
        result: { pair_id: pairId, kept: aId, removed: bId },
      });

      // 409 duplicate-pair-stale on second merge over HTTP.
      const staleHttp = await post("/api/v1/maintenance/duplicates-merge", {
        pair_id: pairId,
        keep: aId,
      });
      expect(staleHttp.status).toBe(409);
      expect(await staleHttp.json()).toEqual({
        protocol_version: 1,
        code: "duplicate-pair-stale",
      });
    } finally {
      await web.close();
      await mcpClient.close();
      await mcpHost.close();
      await q.close();
      await f.close();
    }
  });

  it("rebinds document-only highlights to a matching document version on kept, and leaves them unmoved (reported in unmoved_marks) when none matches", async () => {
    const f = await withdrawalFixture();
    try {
      const imported = await f.batch([
        paperRecord("doc-match-kept", {
          title: "Document Anchor Matching Version Merge Paper",
          authors: [{ name: "Niels Bohr" }],
          publication_year: 2024,
          doi: "10.5555/doc-match",
        }),
        paperRecord("doc-match-removed", {
          title: "Document Anchor Matching Version Merge Paper",
          authors: [{ name: "N. Bohr" }],
          publication_year: 2024,
          doi: null,
        }),
        paperRecord("doc-nomatch-kept", {
          title: "Document Anchor Unmatched Version Merge Paper",
          authors: [{ name: "Paul Dirac" }],
          publication_year: 2024,
          doi: "10.5555/doc-nomatch",
        }),
        paperRecord("doc-nomatch-removed", {
          title: "Document Anchor Unmatched Version Merge Paper",
          authors: [{ name: "P. Dirac" }],
          publication_year: 2024,
          doi: null,
        }),
      ]);
      const id = (k: string) =>
        imported.report.items.find((i) => i.external_id === k)!.literature_id!;

      const pdfBytes = workbenchPdf("10.5555/doc-anchor-merge");
      const pdfSha = await sha256(pdfBytes);
      // Pair 1: both have the same primary PDF and a document_version with identical representation_sha256.
      await f.app.maintenance!.ingestPdf({
        literature_id: id("doc-match-kept"),
        bytes: pdfBytes,
      });
      await f.app.maintenance!.ingestPdf({
        literature_id: id("doc-match-removed"),
        bytes: pdfBytes,
      });
      // Pair 2: only removed has the PDF and document_version; kept adopts the PDF during merge but has NO document_version.
      await f.app.maintenance!.ingestPdf({
        literature_id: id("doc-nomatch-removed"),
        bytes: pdfBytes,
      });

      const insertDocVersion = async (
        litId: string,
        reprSha: string,
        tag: string,
      ) => {
        const asset = f.rows(
          `SELECT a.asset_id,a.sha256,a.size_bytes,a.media_type,a.relative_path
           FROM literature_assets la
           JOIN assets a ON a.asset_id=la.asset_id
           WHERE la.literature_id=? AND la.role='primary-pdf'`,
          litId,
        )[0] as {
          asset_id: string;
          sha256: string;
          size_bytes: number;
          media_type: string;
          relative_path: string;
        };
        const now = "2026-12-12T00:00:00.000Z";
        const proofreadId = randomUUID();
        const docVersionId = randomUUID();
        const docId = `doc:${litId}:${tag}`;
        const proofSha = await sha256(Buffer.from(`proof-${tag}`));
        const mdSha = await sha256(Buffer.from(`md-${tag}`));
        const structSha = await sha256(Buffer.from(`struct-${tag}`));
        await f.transaction(() => {
          const putArtifact = f.db.prepare(
            "INSERT OR IGNORE INTO artifact_objects(artifact_id,relative_path,sha256,byte_size,media_type) VALUES(?,?,?,?,?)",
          );
          putArtifact.run(
            randomUUID(),
            `objects/proof-${tag}.json`,
            proofSha,
            100,
            "application/json",
          );
          putArtifact.run(
            randomUUID(),
            `objects/doc-${tag}.md`,
            mdSha,
            100,
            "text/markdown",
          );
          putArtifact.run(
            randomUUID(),
            `objects/struct-${tag}.json`,
            structSha,
            100,
            "application/json",
          );
          f.db
            .prepare(
              "INSERT INTO proofread_versions(proofread_id,part_asset_id,part_sha256,content_sha256,status,manifest_reference,manifest_sha256,manifest_size,manifest_media_type,created_at) VALUES(?,?,?,?,'complete',?,?,100,'application/json',?)",
            )
            .run(
              proofreadId,
              asset.asset_id,
              asset.sha256,
              proofSha,
              `objects/proof-${tag}.json`,
              proofSha,
              now,
            );
          f.db
            .prepare(
              "INSERT INTO document_versions(document_version_id,document_id,schema_version,literature_id,source_asset_id,source_sha256,source_byte_size,source_media_type,source_artifact_path,builder_version,locator_scheme,representation_sha256,markdown_artifact_path,markdown_sha256,markdown_byte_size,markdown_media_type,structure_artifact_path,structure_sha256,structure_byte_size,structure_media_type,proofread_id,proofread_content_sha256,created_at) VALUES(?,?,2,?,?,?,?,?,?,'source-order-leaves-v4','utf8-byte-range',?,?,?,100,'text/markdown',?,?,100,'application/json',?,?,?)",
            )
            .run(
              docVersionId,
              docId,
              litId,
              asset.asset_id,
              asset.sha256,
              asset.size_bytes,
              asset.media_type,
              asset.relative_path,
              reprSha,
              `objects/doc-${tag}.md`,
              mdSha,
              `objects/struct-${tag}.json`,
              structSha,
              proofreadId,
              proofSha,
              now,
            );
        });
        return docVersionId;
      };

      const sharedRepr = "c".repeat(64);
      const keptMatchedVersion = await insertDocVersion(
        id("doc-match-kept"),
        sharedRepr,
        "match-kept",
      );
      const removedMatchedVersion = await insertDocVersion(
        id("doc-match-removed"),
        sharedRepr,
        "match-removed",
      );
      const removedUnmatchedVersion = await insertDocVersion(
        id("doc-nomatch-removed"),
        "d".repeat(64),
        "nomatch-removed",
      );

      // Create document-only highlights on both removed papers.
      const markMatched = await f.app.marks.manage({
        operation: "create",
        request: {
          literature_id: id("doc-match-removed"),
          kind: "highlight",
          color: "yellow",
          quote: "Rebound highlight text",
          document: {
            document_version_id: removedMatchedVersion,
            start_utf8: 0,
            end_utf8: 22,
          },
        },
      });
      const markUnmatched = await f.app.marks.manage({
        operation: "create",
        request: {
          literature_id: id("doc-nomatch-removed"),
          kind: "highlight",
          color: "blue",
          quote: "Unmatched highlight text",
          document: {
            document_version_id: removedUnmatchedVersion,
            start_utf8: 0,
            end_utf8: 24,
          },
        },
      });

      const scan = (await executeMaintenance(f.app, "duplicates-scan", {})) as {
        job_id: string;
      };
      await waitForJobCompleted(f, scan.job_id);
      const queried = await f.app.duplicates.query({});
      const matchPair = queried.items.find((p) =>
        p.literatures.some((s) => s.literature_id === id("doc-match-kept")),
      )!;
      const nomatchPair = queried.items.find((p) =>
        p.literatures.some((s) => s.literature_id === id("doc-nomatch-kept")),
      )!;

      // Merge pair 1: document-only highlight rebinds cleanly to keptMatchedVersion.
      const resMatched = (await executeMaintenance(f.app, "duplicates-merge", {
        pair_id: matchPair.pair_id,
        keep: id("doc-match-kept"),
      })) as DuplicatesMergeResult;
      expect(resMatched).toEqual({
        pair_id: matchPair.pair_id,
        kept: id("doc-match-kept"),
        removed: id("doc-match-removed"),
      });
      const keptMarks1 = (await f.app.marks.query({
        operation: "list",
        request: { literature_id: id("doc-match-kept") },
      })) as {
        items: {
          mark_id: string;
          document: { document_version_id: string } | null;
        }[];
      };
      expect(keptMarks1.items).toHaveLength(1);
      expect(keptMarks1.items[0]!.mark_id).toBe(markMatched.mark_id);
      expect(keptMarks1.items[0]!.document?.document_version_id).toBe(
        keptMatchedVersion,
      );
      // Placing the rebound highlight onto kept's PDF succeeds (no mark-anchor-invalid).
      const placed = await f.app.marks.manage({
        operation: "place",
        request: {
          mark_id: markMatched.mark_id,
          target: {
            pdf: { sha256: pdfSha, page: 1, rects: [[10, 10, 40, 6]] },
          },
          similarity: 0.95,
          method: MARK_LOCATE_METHOD,
        },
      });
      expect(placed.places).toHaveLength(1);

      // Merge pair 2: kept has no matching document version -> highlight stays on removed and is reported.
      const resUnmatched = (await executeMaintenance(
        f.app,
        "duplicates-merge",
        {
          pair_id: nomatchPair.pair_id,
          keep: id("doc-nomatch-kept"),
        },
      )) as DuplicatesMergeResult;
      expect(resUnmatched).toEqual({
        pair_id: nomatchPair.pair_id,
        kept: id("doc-nomatch-kept"),
        removed: id("doc-nomatch-removed"),
        unmoved_marks: [markUnmatched.mark_id],
      });
      const keptMarks2 = (await f.app.marks.query({
        operation: "list",
        request: { literature_id: id("doc-nomatch-kept") },
      })) as { items: unknown[] };
      expect(keptMarks2.items).toEqual([]);
      expect(
        f.rows(
          "SELECT literature_id,document_version_id FROM reading_marks WHERE mark_id=?",
          markUnmatched.mark_id,
        ),
      ).toEqual([
        {
          literature_id: id("doc-nomatch-removed"),
          document_version_id: removedUnmatchedVersion,
        },
      ]);

      // Invariant: zero cross-literature document anchors across the whole catalog.
      expect(
        f.rows(
          "SELECT r.mark_id FROM reading_marks r JOIN document_versions v USING(document_version_id) WHERE v.literature_id<>r.literature_id",
        ),
      ).toEqual([]);
    } finally {
      await f.close();
    }
  });
});
