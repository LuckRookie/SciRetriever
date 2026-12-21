import { join } from "node:path";
import { expect, it } from "vitest";
import { parseLiterature } from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import {
  shouldUseSparseCollectedMaterialPath,
  type MaterialLevelTotalsRow,
} from "../src/storage/sqlite/library-material-levels.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import {
  factId,
  proofreadFactsFixture,
} from "./draft-proofread-facts-fixture.js";
import { drainLibraryState } from "./library-material-levels-fixture.js";

it("selects sparse collected path strictly when bounded and cheaper than scanning collection order", () => {
  const mk = (
    versions: number,
    level_original: number,
    level_text: number,
    level_proofread: number,
  ): MaterialLevelTotalsRow => ({
    versions,
    level_original,
    level_text,
    level_proofread,
  });
  const all1m = mk(1_100_000, 100_000, 10_001, 1);
  const col1m = mk(76_465, 7_649, 765, 1);
  expect(
    shouldUseSparseCollectedMaterialPath(["proofread"], all1m, col1m, 50),
  ).toBe(true);
  expect(
    shouldUseSparseCollectedMaterialPath(
      ["text", "proofread"],
      all1m,
      col1m,
      50,
    ),
  ).toBe(false);
  expect(
    shouldUseSparseCollectedMaterialPath(
      ["original", "text", "proofread"],
      all1m,
      col1m,
      50,
    ),
  ).toBe(false);
  // Bounded at 10,000 and sparse in collected -> true.
  expect(
    shouldUseSparseCollectedMaterialPath(
      ["proofread"],
      mk(1_000_000, 100_000, 20_000, 10_000),
      mk(76_465, 7_649, 765, 100),
      50,
    ),
  ).toBe(true);
  // Dense collected tier (all 10,000 collected are proofread) -> stays on collection order.
  expect(
    shouldUseSparseCollectedMaterialPath(
      ["proofread"],
      mk(10_000, 10_000, 10_000, 10_000),
      mk(10_000, 10_000, 10_000, 10_000),
      50,
    ),
  ).toBe(false);
  // Zero collected hits within bounded global tier -> sparse fast exit.
  expect(
    shouldUseSparseCollectedMaterialPath(
      ["proofread"],
      mk(1_000_000, 50_000, 5_000, 500),
      mk(76_465, 5_000, 500, 0),
      50,
    ),
  ).toBe(true);
  // Conflicting empty allowed levels -> immediate empty.
  expect(shouldUseSparseCollectedMaterialPath([], all1m, col1m, 50)).toBe(true);
});

it("matches original collected order across ties, NULL times, multi-page cursors, and mid-browse path switching", async () => {
  const f = await proofreadFactsFixture();
  const home = f.f.e.home;
  const catalogPath = join(home, "catalog.sqlite");
  const app = await createApplication(home);
  try {
    // Seed 5 proofread (4 collected with ties + NULL collected_at, 1 candidate),
    // 2 collected drafts, and 20 collected bibliography-only papers so proofread/text are sparse.
    const proofIds = [101, 102, 103, 104, 105].map(factId);
    const draftIds = [201, 202].map(factId);
    const noneIds = Array.from({ length: 20 }, (_, i) => factId(301 + i));
    const allSeed = [
      ...proofIds.map((lit, i) => ({
        lit,
        n: 101 + i,
        kind: "proofread" as const,
      })),
      ...draftIds.map((lit, i) => ({
        lit,
        n: 201 + i,
        kind: "draft" as const,
      })),
      ...noneIds.map((lit, i) => ({ lit, n: 301 + i, kind: "none" as const })),
    ];
    for (const row of allSeed) {
      await app.database.putLiterature(
        parseLiterature({
          ...FIXTURE_LITERATURE,
          literature_id: row.lit,
          meta_literature_id: factId(row.n + 5000),
          metadata: {
            ...FIXTURE_LITERATURE.metadata,
            title: `Sparse Collected ${row.n}`,
            identifiers: [],
          },
        }),
      );
      if (row.kind !== "none") f.part(row.lit, row.n + 1000, row.kind);
    }

    // Collect first 4 proofread (leaving proofIds[4] as candidate), both drafts, and all 20 none.
    const collectedProof = proofIds.slice(0, 4);
    const collectedAll = [...collectedProof, ...draftIds, ...noneIds];
    const collectTime = new Map<string, string | null>([
      [proofIds[0]!, "2026-12-10T10:00:00.000Z"],
      [proofIds[1]!, "2026-12-10T10:00:00.000Z"], // tie with proofIds[0]!
      [proofIds[2]!, "2026-12-12T10:00:00.000Z"], // newest
      [proofIds[3]!, null], // NULL collected_at -> must sort last!
      [draftIds[0]!, "2026-12-11T10:00:00.000Z"],
      [draftIds[1]!, null], // tie on NULL with proofIds[3]!
    ]);
    f.db.exec("BEGIN IMMEDIATE");
    for (let i = 0; i < collectedAll.length; i++) {
      const lit = collectedAll[i]!;
      const at = collectTime.has(lit)
        ? collectTime.get(lit)!
        : `2026-12-01T00:${String(i).padStart(2, "0")}:00.000Z`;
      f.db
        .prepare(
          "INSERT OR REPLACE INTO library_collected(literature_id,intake_at) VALUES(?,?)",
        )
        .run(lit, at);
      f.db
        .prepare(
          "INSERT OR REPLACE INTO library_collection_times(literature_id,collected_at) VALUES(?,?)",
        )
        .run(lit, at);
    }
    f.db.exec("COMMIT");

    drainLibraryState(catalogPath);

    // Ground-truth order directly from original library_collection_time_order index path.
    const baselineOrder = (levels: readonly string[]) =>
      (
        f.db
          .prepare(
            `SELECT l.literature_id
             FROM library_collection_times ct INDEXED BY library_collection_time_order
             CROSS JOIN literatures l ON l.literature_id=ct.literature_id
             CROSS JOIN literature_metadata m ON m.literature_id=l.literature_id
             CROSS JOIN library_literature_states ls ON ls.literature_id=l.literature_id
             CROSS JOIN library_collected lc ON lc.literature_id=l.literature_id
             WHERE ls.material_level IN (${levels.map(() => "?").join(",")})
             ORDER BY ct.collected_at DESC, ct.literature_id ASC`,
          )
          .all(...levels) as { literature_id: string }[]
      ).map((r) => r.literature_id);

    const expectedProof = baselineOrder(["proofread"]);
    const expectedText = baselineOrder(["text", "proofread"]);
    expect(expectedProof).toEqual([
      proofIds[2],
      proofIds[0],
      proofIds[1],
      proofIds[3],
    ]);
    expect(expectedText).toEqual([
      f.f.e.parseRequest.literature_id,
      proofIds[2],
      draftIds[0],
      proofIds[0],
      proofIds[1],
      proofIds[3],
      draftIds[1],
    ]);

    // 1. Multi-page pagination on sparse path (limit=1 and limit=2) matches baseline exactly.
    for (const [minLevel, expected] of [
      ["proofread", expectedProof],
      ["text", expectedText],
    ] as const) {
      for (const limit of [1, 2]) {
        const seen: string[] = [];
        let cursor: string | null = null;
        do {
          const page = await app.library.search({
            query: {
              collection_scope: "collected",
              min_material_level: minLevel,
            },
            sort: "added-desc",
            limit,
            cursor,
          });
          expect(page.total_count).toBe(expected.length);
          seen.push(...page.items.map((item) => item.literature.literature_id));
          cursor = page.next_cursor;
        } while (cursor);
        expect(seen).toEqual(expected);
      }
    }

    // 2. Cross-path cursor interoperability: switch mid-browse between sparse and original paths.
    const origAllProof = Number(
      (
        f.db
          .prepare(
            "SELECT level_proofread FROM library_count_totals WHERE scope='all'",
          )
          .get() as { level_proofread: number }
      ).level_proofread,
    );
    const stitched: string[] = [];
    // Page 1: sparse path (all.level_proofread = 5 <= 10,000).
    const p1 = await app.library.search({
      query: { collection_scope: "collected", min_material_level: "proofread" },
      sort: "added-desc",
      limit: 1,
      cursor: null,
    });
    stitched.push(...p1.items.map((i) => i.literature.literature_id));
    expect(p1.next_cursor).not.toBeNull();

    // Force Page 2 onto the original library_collection_time_order path (> 10,000 threshold).
    f.db
      .prepare(
        "UPDATE library_count_totals SET level_proofread=50000 WHERE scope='all'",
      )
      .run();
    const p2 = await app.library.search({
      query: { collection_scope: "collected", min_material_level: "proofread" },
      sort: "added-desc",
      limit: 1,
      cursor: p1.next_cursor,
    });
    stitched.push(...p2.items.map((i) => i.literature.literature_id));
    expect(p2.next_cursor).not.toBeNull();

    // Switch back to sparse path for remaining pages (including tie -> NULL transition!).
    f.db
      .prepare(
        "UPDATE library_count_totals SET level_proofread=? WHERE scope='all'",
      )
      .run(origAllProof);
    let cursor = p2.next_cursor;
    while (cursor) {
      const next = await app.library.search({
        query: {
          collection_scope: "collected",
          min_material_level: "proofread",
        },
        sort: "added-desc",
        limit: 1,
        cursor,
      });
      stitched.push(...next.items.map((i) => i.literature.literature_id));
      cursor = next.next_cursor;
    }
    expect(stitched).toEqual(expectedProof);
  } finally {
    await app.close();
    await f.close();
  }
});
