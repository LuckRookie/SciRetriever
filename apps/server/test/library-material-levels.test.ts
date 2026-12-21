import { expect, it } from "vitest";
import {
  parseLibraryCounts,
  type ArchiveState,
  type MaterialLevel,
  type MinMaterialLevel,
} from "@sciretriever/contracts";
import { deriveCurrentState } from "../src/literature/state.js";
import { factId } from "./draft-proofread-facts-fixture.js";
import { fourTierMaterialFixture } from "./library-material-levels-fixture.js";

function baseArchiveState(overrides: Partial<ArchiveState> = {}): ArchiveState {
  return {
    literature_id: factId(1),
    mode: "full",
    started: false,
    running: false,
    parts: [],
    issues: [],
    article_kind: "research-article",
    metadata_missing: ["title"],
    tag_count: 0,
    description_version: null,
    text_level: null,
    ...overrides,
  };
}

function mainPart(
  overrides: Partial<ArchiveState["parts"][number]> = {},
): ArchiveState["parts"][number] {
  return {
    asset_id: factId(99),
    asset_sha256: "a".repeat(64),
    part: "main",
    format: "arranged-v2",
    raw_profiles: ["vlm-engine"],
    proofread_id: null,
    proofread_complete: false,
    document_version_id: null,
    structure_annotation_id: null,
    structure_satisfied: false,
    content_version: null,
    steps: [],
    ...overrides,
  };
}

it("derives all four material levels independently of metadata/tag readiness", () => {
  expect(deriveCurrentState(baseArchiveState())).toEqual({
    status: "UNREVIEWED",
    missing_step: "primary-pdf",
    material_level: "none",
  });
  expect(
    deriveCurrentState(baseArchiveState({ parts: [mainPart()] })),
  ).toMatchObject({ status: "ASSET_READY", material_level: "original" });
  expect(
    deriveCurrentState(
      baseArchiveState({
        text_level: "draft",
        parts: [mainPart({ document_version_id: factId(10) })],
      }),
    ),
  ).toMatchObject({ status: "ASSET_READY", material_level: "text" });
  // Proofread document reaches material_level=proofread even when metadata/tags are missing.
  expect(
    deriveCurrentState(
      baseArchiveState({
        started: true,
        text_level: "proofread",
        metadata_missing: ["title"],
        tag_count: 0,
        parts: [
          mainPart({
            proofread_complete: true,
            document_version_id: factId(11),
            structure_satisfied: true,
            steps: [
              {
                literature_id: factId(1),
                asset_id: factId(99),
                step: "arrange",
                status: "done",
                input_sha256: "b".repeat(64),
                output: {},
                reason: null,
                elapsed_ms: 1,
                calls: 0,
                input_tokens: 0,
                output_tokens: 0,
              },
            ],
          }),
        ],
      }),
    ),
  ).toMatchObject({
    status: "ASSET_READY",
    missing_step: "metadata",
    material_level: "proofread",
  });
});

it("maintains stored material_level, incremental counts, 3-tier filtering, and legacy aliases", async () => {
  const ctx = await fourTierMaterialFixture("Material Tier");
  try {
    const {
      app,
      litNone,
      litOrig,
      litDraft,
      litProof,
      baseDraftLit,
      readLevels,
    } = ctx;
    const levels = readLevels();
    expect(levels.get(litNone)).toBe("none");
    expect(levels.get(litOrig)).toBe("original");
    expect(levels.get(litDraft)).toBe("text");
    expect(levels.get(baseDraftLit)).toBe("text");
    expect(levels.get(litProof)).toBe("proofread");

    const counts = parseLibraryCounts(await app.library.counts({}));
    expect(counts.total).toBe(5);
    expect(counts.material_levels).toEqual({
      original: 4,
      text: 3,
      proofread: 1,
    });
    const exact = await app.library.exactCount({ kind: "counts", query: {} });
    expect(exact.kind === "counts" && exact.counts.material_levels).toEqual(
      counts.material_levels,
    );
    expect(
      (await app.library.counts({ min_material_level: "proofread" }))
        .material_levels,
    ).toEqual(counts.material_levels);
    expect(
      (await app.library.counts({ title: "Material Tier" })).material_levels,
    ).toEqual({ original: 3, text: 2, proofread: 1 });

    const tierOrder: Record<MaterialLevel, number> = {
      none: 0,
      original: 1,
      text: 2,
      proofread: 3,
    };
    for (const minLevel of [
      "original",
      "text",
      "proofread",
    ] as readonly MinMaterialLevel[]) {
      const expectedIds = [...levels.entries()]
        .filter(([, lv]) => tierOrder[lv] >= tierOrder[minLevel])
        .map(([id]) => id)
        .sort();
      const collectedIds: string[] = [];
      let cursor: string | null = null;
      let total = -1;
      do {
        const page = await app.library.search({
          query: { min_material_level: minLevel },
          sort: "intake-desc",
          limit: 2,
          cursor,
        });
        total = page.total_count;
        collectedIds.push(...page.items.map((i) => i.literature.literature_id));
        cursor = page.next_cursor;
      } while (cursor);
      expect(total).toBe(expectedIds.length);
      expect([...collectedIds].sort()).toEqual(expectedIds);
    }

    const hasPdfTrue = await app.library.search({
      query: { has_primary_pdf: true },
    });
    expect(hasPdfTrue.total_count).toBe(4);
    expect(
      hasPdfTrue.items.map((i) => i.literature.literature_id).sort(),
    ).toEqual([baseDraftLit, litDraft, litOrig, litProof].sort());
    const hasPdfFalse = await app.library.search({
      query: { has_primary_pdf: false },
    });
    expect(hasPdfFalse.total_count).toBe(1);
    expect(hasPdfFalse.items.map((i) => i.literature.literature_id)).toEqual([
      litNone,
    ]);
    const draftsOnly = await app.library.search({
      query: { text_levels: ["draft"] },
    });
    expect(draftsOnly.total_count).toBe(2);
    expect(
      draftsOnly.items.map((i) => i.literature.literature_id).sort(),
    ).toEqual([baseDraftLit, litDraft].sort());
    const proofreadOnly = await app.library.search({
      query: { text_levels: ["proofread"] },
    });
    expect(proofreadOnly.total_count).toBe(1);
    expect(proofreadOnly.items.map((i) => i.literature.literature_id)).toEqual([
      litProof,
    ]);
    const conflicting = await app.library.search({
      query: { min_material_level: "proofread", has_primary_pdf: false },
    });
    expect(conflicting.total_count).toBe(0);
    expect(conflicting.items).toEqual([]);
  } finally {
    await ctx.app.close();
    await ctx.f.close();
  }
});
