import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLiteratureId } from "@sciretriever/contracts";
import { describe, expect, it } from "vitest";
import { createApplication } from "../src/bootstrap/application.js";
import { acquireProcessSqliteTempDir } from "../src/bootstrap/sqlite-tmpdir.js";
import {
  DuplicateError,
  findDuplicatePairs,
} from "../src/literature/duplicates.js";
import {
  runChunkedDuplicateScan,
  type ChunkedDuplicateScanStats,
} from "../src/literature/duplicate-scan-partition.js";
import { MAX_BUCKET_DF } from "../src/literature/duplicate-scan-rules.js";
import { initializeCatalogSchema } from "../src/storage/sqlite/catalog-schema.js";
import type { DuplicateScanPaperRow } from "../src/storage/sqlite/duplicates-engine.js";

function scanRow(input: {
  literature_id: string;
  title: string;
  first_author?: string | null;
  publication_year?: number | null;
  has_stable_id?: boolean;
}): DuplicateScanPaperRow {
  return {
    literature_id: parseLiteratureId(input.literature_id),
    title: input.title,
    publication_year: input.publication_year ?? null,
    author_kind: input.first_author ? "person" : null,
    author_display_name: input.first_author ?? null,
    author_family_name: null,
    has_stable_id: input.has_stable_id ?? false,
  };
}

describe("chunked duplicate scan partition", () => {
  it("matches findDuplicatePairs item-for-item with small pages, fallback keys, CJK, and exclusions", async () => {
    const rows: DuplicateScanPaperRow[] = [
      scanRow({
        literature_id: "40000000-0000-4000-8000-000000000001",
        title: "Short Title",
        first_author: "Alice Brown",
        publication_year: 2024,
        has_stable_id: true,
      }),
      scanRow({
        literature_id: "40000000-0000-4000-8000-000000000002",
        title: "short  title!",
        first_author: "Brown, Alice",
        publication_year: 2024,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "40000000-0000-4000-8000-000000000003",
        title: "Quantum Monte Carlo For Transition Metal Oxides",
        first_author: "Eve Black",
        publication_year: 2023,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "40000000-0000-4000-8000-000000000004",
        title: "Quantum Monte Carlo For Transition Metal Oxide",
        first_author: null,
        publication_year: 2024,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "40000000-0000-4000-8000-000000000005",
        title: "基于深度学习的科学文献自动检索与知识图谱构建方法研究",
        first_author: "张伟",
        publication_year: 2025,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "40000000-0000-4000-8000-000000000006",
        title: "基于深度学习的科学文献自动检索与知识图谱构建方法",
        first_author: "张伟",
        publication_year: 2025,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "40000000-0000-4000-8000-000000000007",
        title: "Catalytic Oxidation Of Methane Over Supported Palladium Part I",
        first_author: "Carl Green",
        publication_year: 2022,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "40000000-0000-4000-8000-000000000008",
        title:
          "Catalytic Oxidation Of Methane Over Supported Palladium Part II",
        first_author: "Carl Green",
        publication_year: 2022,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "40000000-0000-4000-8000-000000000009",
        title: "Duplicate With Two Stable Identifiers Should Skip",
        first_author: "Dan Blue",
        publication_year: 2024,
        has_stable_id: true,
      }),
      scanRow({
        literature_id: "40000000-0000-4000-8000-00000000000a",
        title: "Duplicate With Two Stable Identifiers Should Skip",
        first_author: "Dan Blue",
        publication_year: 2024,
        has_stable_id: true,
      }),
      scanRow({
        literature_id: "40000000-0000-4000-8000-00000000000b",
        title: "Long Range Magnetic Order In Frustrated Spin Liquids",
        first_author: "Fay White",
        publication_year: 2020,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "40000000-0000-4000-8000-00000000000c",
        title: "Long Range Magnetic Order In Frustrated Spin Liquid",
        first_author: "Fay White",
        publication_year: 2023,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "40000000-0000-4000-8000-00000000000d",
        title: "A Very Long Boilerplate Study Of In On At By To For With From",
        first_author: "Grace Park",
        publication_year: 2024,
        has_stable_id: false,
      }),
      scanRow({
        literature_id: "40000000-0000-4000-8000-00000000000e",
        title: "A Very Long Boilerplate Study Of In On At By To For With Form",
        first_author: "Grace Park",
        publication_year: 2024,
        has_stable_id: false,
      }),
    ];
    const sorted = [...rows].sort((a, b) =>
      a.literature_id < b.literature_id ? -1 : 1,
    );
    const expected = findDuplicatePairs(sorted, "chunked-parity");
    let stats: ChunkedDuplicateScanStats | null = null;
    const chunked = await runChunkedDuplicateScan({
      jobId: "chunked-parity",
      pageSize: 4,
      chunkSize: 5,
      onCancelled: () => {
        throw new DuplicateError("duplicate-scan-cancelled");
      },
      onStats: (s) => {
        stats = s;
      },
      fetchPage: async (afterId, limit) => {
        const start =
          afterId === null
            ? 0
            : sorted.findIndex((r) => r.literature_id > afterId);
        return start < 0 ? [] : sorted.slice(start, start + limit);
      },
    });
    expect(chunked.paper_count).toBe(sorted.length);
    expect(chunked.pairs).toEqual(expected);
    expect(chunked.pairs.length).toBeGreaterThanOrEqual(4);
    expect(stats!.max_resident_papers).toBeLessThanOrEqual(5);
  });

  it("keeps resident row count bounded independent of library size and restarts cleanly after cancellation", async () => {
    const buildCorpus = (n: number): DuplicateScanPaperRow[] => {
      const words = [
        "Catalysis",
        "Photonics",
        "Genomics",
        "Topology",
        "Robotics",
        "Hydrology",
        "Acoustics",
        "Metallurgy",
        "Magnetism",
        "Virology",
        "Thermodynamics",
        "Astrophysics",
        "Crystallography",
      ];
      const rows: DuplicateScanPaperRow[] = [];
      for (let i = 0; i < n; i++) {
        const dup = i < 40 ? Math.floor(i / 2) : null;
        const mix = ((i * 2654435761) >>> 0).toString(36);
        rows.push(
          scanRow({
            literature_id: `50000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`,
            title:
              dup !== null
                ? i % 2 === 0
                  ? `Synthetic Duplicate Cluster Record Number ${dup} Spectroscopy`
                  : `Synthetic Duplicate Cluster Record Number ${dup} Spectroscop`
                : `${words[i % words.length]} ${words[(i * 7) % words.length]} ${mix} Sample${i}`,
            first_author: dup !== null ? `Author${dup}` : `Author${i}`,
            publication_year: 2024,
            has_stable_id: false,
          }),
        );
      }
      return rows;
    };

    const runBounded = async (rows: readonly DuplicateScanPaperRow[]) => {
      let stats: ChunkedDuplicateScanStats | null = null;
      let yields = 0;
      const res = await runChunkedDuplicateScan({
        jobId: `bounded-${rows.length}`,
        pageSize: 500,
        chunkSize: 500,
        onCancelled: () => {
          throw new DuplicateError("duplicate-scan-cancelled");
        },
        yieldTurn: async () => {
          yields++;
        },
        onStats: (s) => {
          stats = s;
        },
        fetchPage: async (afterId, limit) => {
          const start =
            afterId === null
              ? 0
              : rows.findIndex((r) => r.literature_id > afterId);
          return start < 0 ? [] : rows.slice(start, start + limit);
        },
      });
      return { res, stats: stats!, yields };
    };

    const small = buildCorpus(2_000);
    const large = buildCorpus(10_000);
    const rSmall = await runBounded(small);
    const rLarge = await runBounded(large);
    expect(rSmall.res.pairs).toEqual(findDuplicatePairs(small, "bounded-2000"));
    expect(rLarge.res.pairs).toEqual(
      findDuplicatePairs(large, "bounded-10000"),
    );
    expect(rSmall.res.pairs).toHaveLength(20);
    expect(rLarge.res.pairs).toHaveLength(20);
    // Resident rows never exceed max(pageSize, chunkSize, MAX_BUCKET_DF), regardless of N.
    expect(rSmall.stats.max_resident_papers).toBeLessThanOrEqual(MAX_BUCKET_DF);
    expect(rLarge.stats.max_resident_papers).toBeLessThanOrEqual(MAX_BUCKET_DF);
    expect(rLarge.yields).toBeGreaterThanOrEqual(rLarge.stats.pages_read);

    // Mid-scan cancellation aborts cleanly; restarting from scratch yields full identical results.
    const controller = new AbortController();
    let fetchedPages = 0;
    await expect(
      runChunkedDuplicateScan({
        jobId: "cancel-restart",
        pageSize: 500,
        chunkSize: 500,
        signal: controller.signal,
        onCancelled: () => {
          throw new DuplicateError("duplicate-scan-cancelled");
        },
        fetchPage: async (afterId, limit) => {
          fetchedPages++;
          if (fetchedPages === 3) controller.abort();
          const start =
            afterId === null
              ? 0
              : small.findIndex((r) => r.literature_id > afterId);
          return start < 0 ? [] : small.slice(start, start + limit);
        },
      }),
    ).rejects.toMatchObject({ code: "duplicate-scan-cancelled" });
    expect(fetchedPages).toBe(3);

    const restarted = await runChunkedDuplicateScan({
      jobId: "cancel-restart",
      pageSize: 500,
      chunkSize: 500,
      onCancelled: () => {
        throw new DuplicateError("duplicate-scan-cancelled");
      },
      fetchPage: async (afterId, limit) => {
        const start =
          afterId === null
            ? 0
            : small.findIndex((r) => r.literature_id > afterId);
        return start < 0 ? [] : small.slice(start, start + limit);
      },
    });
    expect(restarted.pairs).toEqual(
      findDuplicatePairs(small, "cancel-restart"),
    );
  });

  it("matches findDuplicatePairs on >2,000 common-word corpus and fallback-only pairs (B:, G:, H16:, T16:)", async () => {
    const rows: DuplicateScanPaperRow[] = [];
    const push = (hex: string, title: string, author: string) => {
      rows.push(
        scanRow({
          literature_id: `60000000-0000-4000-8000-${hex}`,
          title,
          first_author: author,
          publication_year: 2024,
          has_stable_id: false,
        }),
      );
    };
    const fillerCount = MAX_BUCKET_DF + 50;
    for (let i = 0; i < fillerCount; i++) {
      const tag = i.toString(36).padStart(4, "0");
      // Make every common word (and the two bigrams "network model" / "model review")
      // exceed MAX_BUCKET_DF while avoiding accidental matches among fillers.
      push(
        `0000${i.toString(16).padStart(8, "0")}`,
        `quantum q${tag}a neural q${tag}b network model q${tag}c model review q${tag}d study q${tag}e analysis`,
        `FillerA${i}`,
      );
      // Push H:superc and T:ograph over MAX_BUCKET_DF for single-word anchor fallback pairs.
      push(
        `0001${i.toString(16).padStart(8, "0")}`,
        `superc${tag}filler${tag}ograph`,
        `FillerB${i}`,
      );
    }
    // 1. Pure bigram (B:) fallback pair: all words either df > 2000 or df = 1; no G:, H16:, T16: shared.
    push(
      "000200000001",
      "aa1 quantum neural bb1 study analysis cc1",
      "Alice Bigram",
    );
    push(
      "000200000002",
      "aa2 quantum neural bb2 study analysis cc2",
      "Alice Bigram",
    );
    // 2. Pure trigram (G:) fallback pair: both B:network model and B:model review have df > 2000; H16:/T16: differ.
    push("000200000003", "dd1 network model review ee1", "Bob Trigram");
    push("000200000004", "dd2 network model review ee2", "Bob Trigram");
    // 3. Pure H16: anchor fallback pair: single word -> no B:/G:; H:superc has df > 2000; T16: differs.
    push("000200000005", "superconductivemagnetismx", "Cara Head");
    push("000200000006", "superconductivemagnetismy", "Cara Head");
    // 4. Pure T16: anchor fallback pair: single word -> no B:/G:; T:ograph has df > 2000; H16: differs.
    push("000200000007", "xspectroscopycrystallograph", "Dan Tail");
    push("000200000008", "yspectroscopycrystallograph", "Dan Tail");
    // 5. Common word (df > 2000) paired via remaining rare primary tokens.
    push(
      "000200000009",
      "quantum zirconate perovskite thermodynamics alpha",
      "Eve Primary",
    );
    push(
      "00020000000a",
      "quantum zirconate perovskite thermodynamics alphb",
      "Eve Primary",
    );

    const sorted = [...rows].sort((a, b) =>
      a.literature_id < b.literature_id ? -1 : 1,
    );
    const expected = findDuplicatePairs(sorted, "fallback-parity");
    expect(expected).toHaveLength(5);

    const tempDir = mkdtempSync(join(tmpdir(), "sciretriever-dup-fb-"));
    try {
      const actual = await runChunkedDuplicateScan({
        jobId: "fallback-parity",
        pageSize: 600,
        chunkSize: 600,
        tempDir,
        onCancelled: () => {
          throw new DuplicateError("duplicate-scan-cancelled");
        },
        fetchPage: async (afterId, limit) => {
          const start =
            afterId === null
              ? 0
              : sorted.findIndex((r) => r.literature_id > afterId);
          return start < 0 ? [] : sorted.slice(start, start + limit);
        },
      });
      expect(actual.paper_count).toBe(sorted.length);
      expect(actual.skipped_generic_title_groups).toBe(0);
      expect(actual.skipped_generic_title_papers).toBe(0);
      expect(actual.pairs).toEqual(expected);
      expect(readdirSync(tempDir)).toEqual([]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("skips >2,000 exact-title generic groups, reports counts, unlinks temp DB immediately, and preserves non-generic pairs", async () => {
    const genericCount = MAX_BUCKET_DF + 5;
    const genericRows: DuplicateScanPaperRow[] = [];
    for (let i = 0; i < genericCount; i++) {
      genericRows.push(
        scanRow({
          literature_id: `70000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`,
          title: i % 2 === 0 ? "Editorial" : "editorial!",
          first_author: "Editor Board",
          publication_year: 2024,
          has_stable_id: false,
        }),
      );
    }
    const normalRows: DuplicateScanPaperRow[] = [
      scanRow({
        literature_id: "70000000-0000-4000-8000-000100000001",
        title: "Unique Exact Duplicate Heading",
        first_author: "Fay Exact",
        publication_year: 2024,
      }),
      scanRow({
        literature_id: "70000000-0000-4000-8000-000100000002",
        title: "unique exact duplicate heading",
        first_author: "Fay Exact",
        publication_year: 2024,
      }),
      scanRow({
        literature_id: "70000000-0000-4000-8000-000100000003",
        title: "Spectroscopic Characterization Of Graphene Oxide Sheets",
        first_author: "Gus Fuzzy",
        publication_year: 2023,
      }),
      scanRow({
        literature_id: "70000000-0000-4000-8000-000100000004",
        title: "Spectroscopic Characterization Of Graphene Oxide Sheet",
        first_author: "Gus Fuzzy",
        publication_year: 2023,
      }),
    ];
    const allSorted = [...genericRows, ...normalRows].sort((a, b) =>
      a.literature_id < b.literature_id ? -1 : 1,
    );
    const expectedNormal = findDuplicatePairs(normalRows, "generic-cap");
    expect(expectedNormal).toHaveLength(2);

    const tempDir = mkdtempSync(join(tmpdir(), "sciretriever-dup-cap-"));
    try {
      let stats: ChunkedDuplicateScanStats | null = null;
      let filesSeenMidScan = -1;
      const actual = await runChunkedDuplicateScan({
        jobId: "generic-cap",
        pageSize: 500,
        chunkSize: 500,
        tempDir,
        onCancelled: () => {
          throw new DuplicateError("duplicate-scan-cancelled");
        },
        onStats: (s) => {
          stats = s;
        },
        yieldTurn: async () => {
          // Temp SQLite file is unlinked immediately after opening on POSIX.
          if (filesSeenMidScan === -1) {
            filesSeenMidScan = readdirSync(tempDir).length;
          }
        },
        fetchPage: async (afterId, limit) => {
          const start =
            afterId === null
              ? 0
              : allSorted.findIndex((r) => r.literature_id > afterId);
          return start < 0 ? [] : allSorted.slice(start, start + limit);
        },
      });
      expect(actual.paper_count).toBe(allSorted.length);
      expect(actual.skipped_generic_title_groups).toBe(1);
      expect(actual.skipped_generic_title_papers).toBe(genericCount);
      expect(stats!.skipped_generic_title_groups).toBe(1);
      expect(stats!.skipped_generic_title_papers).toBe(genericCount);
      expect(actual.pairs).toEqual(expectedNormal);
      expect(filesSeenMidScan).toBe(0);
      expect(readdirSync(tempDir)).toEqual([]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("sets process.env.SQLITE_TMPDIR to <libraryDir>/tmp (0700) on library bootstrap without overwriting an existing value", async () => {
    const libHome = mkdtempSync(join(tmpdir(), "sciretriever-sqltmp-"));
    const catalogPath = join(libHome, "catalog.sqlite");
    const expectedTmp = join(libHome, "tmp");
    const saved = process.env.SQLITE_TMPDIR;
    try {
      await initializeCatalogSchema(catalogPath);
      delete process.env.SQLITE_TMPDIR;

      // 1. Default: library bootstrap sets process.env.SQLITE_TMPDIR and creates 0700 tmp dir.
      const app1 = await createApplication(libHome);
      try {
        expect(process.env.SQLITE_TMPDIR).toBe(expectedTmp);
        expect(statSync(expectedTmp).mode & 0o777).toBe(0o700);
      } finally {
        await app1.close();
      }
      expect(process.env.SQLITE_TMPDIR).toBeUndefined();

      // 2. Pre-existing SQLITE_TMPDIR is preserved (never overwritten or cleared).
      const customTmp = join(libHome, "custom-operator-tmp");
      process.env.SQLITE_TMPDIR = customTmp;
      const app2 = await createApplication(libHome);
      try {
        expect(process.env.SQLITE_TMPDIR).toBe(customTmp);
      } finally {
        await app2.close();
      }
      expect(process.env.SQLITE_TMPDIR).toBe(customTmp);

      // 3. Non-filesystem catalog path (":memory:") is ignored.
      const isolatedEnv: NodeJS.ProcessEnv = {};
      const mem = acquireProcessSqliteTempDir(":memory:", isolatedEnv);
      expect(mem.dir).toBeNull();
      expect(isolatedEnv.SQLITE_TMPDIR).toBeUndefined();
      mem.release();
    } finally {
      if (saved === undefined) delete process.env.SQLITE_TMPDIR;
      else process.env.SQLITE_TMPDIR = saved;
      rmSync(libHome, { recursive: true, force: true });
    }
  });
});
