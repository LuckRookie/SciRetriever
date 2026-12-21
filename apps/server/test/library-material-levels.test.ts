import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import {
  parseLibraryCounts,
  parseLiterature,
  parseLiteratureDetail,
  parseLiteratureId,
  parseLiteratureSearchItem,
  parseReference,
  type ArchiveState,
  type MaterialLevel,
  type MinMaterialLevel,
} from "@sciretriever/contracts";
import { readLiteratureQuery } from "../src/entry/document-read-helpers.js";
import { deriveCurrentState } from "../src/literature/state.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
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

it("returns consistent stored material_level across list, search, detail, and counts for all four tiers", async () => {
  const ctx = await fourTierMaterialFixture("Level Projection");
  try {
    const {
      app,
      catalogPath,
      litNone,
      litOrig,
      litDraft,
      litProof,
      baseDraftLit,
      readLevels,
    } = ctx;
    const expected = new Map<string, MaterialLevel>([
      [litNone, "none"],
      [litOrig, "original"],
      [litDraft, "text"],
      [baseDraftLit, "text"],
      [litProof, "proofread"],
    ]);
    const listPage = await app.library.search({
      query: {},
      sort: "intake-desc",
      limit: 20,
    });
    const listById = new Map(
      listPage.items.map((raw) => {
        const item = parseLiteratureSearchItem(raw);
        return [item.literature.literature_id, item.material_level];
      }),
    );
    const searchPage = await app.library.search({
      query: { text: "Level Projection" },
      sort: "relevance",
      limit: 20,
    });
    const searchById = new Map(
      searchPage.items.map((raw) => {
        const item = parseLiteratureSearchItem(raw);
        return [item.literature.literature_id, item.material_level];
      }),
    );
    const batchPage = await app.library.targetedSnapshot({
      literature_ids: [litNone, litOrig, litDraft, litProof].map(
        parseLiteratureId,
      ),
    });
    const batchById = new Map(
      batchPage.items.map((raw) => {
        const item = parseLiteratureSearchItem(raw);
        return [item.literature.literature_id, item.material_level];
      }),
    );
    const stored = readLevels();
    const mcpApp = {
      query: app.library,
    } as unknown as Parameters<typeof readLiteratureQuery>[0];
    for (const [id, level] of expected) {
      const litId = parseLiteratureId(id);
      expect(stored.get(id)).toBe(level);
      expect(listById.get(litId)).toBe(level);
      const detail = await parseLiteratureDetail(await app.library.detail(id));
      expect(detail.material_level).toBe(level);
      const mcpDetail = (await readLiteratureQuery(
        mcpApp,
        { literature_id: id },
        false,
      )) as { material_level: MaterialLevel };
      expect(mcpDetail.material_level).toBe(level);
      if (id !== baseDraftLit) {
        expect(searchById.get(litId)).toBe(level);
        expect(batchById.get(litId)).toBe(level);
      }
    }
    const counts = parseLibraryCounts(await app.library.counts({}));
    const listLevels = [...listById.values()];
    expect(counts.material_levels).toEqual({
      original: listLevels.filter((lv) => lv !== "none").length,
      text: listLevels.filter((lv) => lv === "text" || lv === "proofread")
        .length,
      proofread: listLevels.filter((lv) => lv === "proofread").length,
    });
    // Reading returns the stored column without re-deriving when generation matches and the row is clean.
    const raw = new DatabaseSync(catalogPath);
    try {
      raw
        .prepare(
          "UPDATE library_literature_states SET material_level='original' WHERE literature_id=?",
        )
        .run(litNone);
    } finally {
      raw.close();
    }
    expect((await app.library.detail(litNone)).material_level).toBe("original");
    const afterList = await app.library.targetedSnapshot({
      literature_ids: [parseLiteratureId(litNone)],
    });
    expect(afterList.items[0]?.material_level).toBe("original");
  } finally {
    await ctx.app.close();
    await ctx.f.close();
  }
});

it("keeps material_level consistent across list, detail, counts when rows are dirty, and on other_versions and references", async () => {
  const ctx = await fourTierMaterialFixture("Dirty Level");
  try {
    const { app, catalogPath, litNone, litOrig, litProof, drain, readLevels } =
      ctx;
    const litSibling = factId(805);
    await app.database.putLiterature(
      parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: litSibling,
        meta_literature_id: factId(804 + 2000),
        version_role: "preprint",
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title: "Dirty Level 805",
          identifiers: [],
        },
      }),
    );
    await app.observations.publish({
      source_type: null,
      source_type_mapping_version: null,
      observation_id: factId(850),
      literature_id: litNone,
      provenance: {
        provenance_id: factId(851),
        source_kind: "metadata-provider",
        source_name: "fixture",
        source_record_id: null,
        observed_at: "2026-09-10T00:00:00Z",
        input_sha256: null,
        parameters_sha256: null,
      },
      version_role: "published",
      reference_count: 1,
      cited_by_count: 0,
      metadata: FIXTURE_LITERATURE.metadata,
      declared_keywords: [],
      reference_texts: ["Ref to proofread"],
    });
    const refId = factId(852);
    await app.references.publish(
      parseReference({
        reference_id: refId,
        source_literature_id: litNone,
        target_literature_id: litProof,
      }),
    );
    await app.references.supportWithMetadataReferenceText(
      refId,
      factId(850),
      0,
    );
    drain();

    const proofDetail = await parseLiteratureDetail(
      await app.library.detail(litProof),
    );
    expect(proofDetail.other_versions).toHaveLength(1);
    expect(proofDetail.other_versions[0]?.literature.literature_id).toBe(
      litSibling,
    );
    expect(proofDetail.other_versions[0]?.material_level).toBe("none");

    const siblingDetail = await parseLiteratureDetail(
      await app.library.detail(litSibling),
    );
    expect(siblingDetail.other_versions).toHaveLength(1);
    expect(siblingDetail.other_versions[0]?.literature.literature_id).toBe(
      litProof,
    );
    expect(siblingDetail.other_versions[0]?.material_level).toBe("proofread");

    const refPage = await app.library.references({
      literature_id: litNone,
      direction: "references",
      limit: 10,
    });
    expect(refPage.items).toHaveLength(1);
    expect(refPage.items[0]?.related_literature.literature.literature_id).toBe(
      litProof,
    );
    expect(refPage.items[0]?.related_literature.material_level).toBe(
      "proofread",
    );

    // Mark rows dirty with stale stored material_level='none'; list, detail, and counts must all fall back to derive.
    const raw = new DatabaseSync(catalogPath);
    try {
      const stale = raw.prepare(
        "UPDATE library_literature_states SET material_level='none' WHERE literature_id=?",
      );
      const dirty = raw.prepare(
        "INSERT INTO library_state_dirty(literature_id) VALUES(?) ON CONFLICT(literature_id) DO NOTHING",
      );
      for (const lit of [litOrig, litProof]) {
        stale.run(lit);
        dirty.run(lit);
      }
    } finally {
      raw.close();
    }
    const storedAfter = readLevels();
    expect(storedAfter.get(litOrig)).toBe("none");
    expect(storedAfter.get(litProof)).toBe("none");

    const dirtyList = await app.library.search({
      query: {},
      sort: "intake-desc",
      limit: 20,
    });
    const dirtyById = new Map(
      dirtyList.items.map((rawItem) => {
        const item = parseLiteratureSearchItem(rawItem);
        return [item.literature.literature_id, item.material_level];
      }),
    );
    expect(dirtyById.get(parseLiteratureId(litOrig))).toBe("original");
    expect(dirtyById.get(parseLiteratureId(litProof))).toBe("proofread");
    expect((await app.library.detail(litOrig)).material_level).toBe("original");
    expect((await app.library.detail(litProof)).material_level).toBe(
      "proofread",
    );
    const dirtyRefPage = await app.library.references({
      literature_id: litNone,
      direction: "references",
      limit: 10,
    });
    expect(dirtyRefPage.items[0]?.related_literature.material_level).toBe(
      "proofread",
    );
    const dirtyCounts = parseLibraryCounts(await app.library.counts({}));
    const dirtyLevels = [...dirtyById.values()];
    expect(dirtyCounts.material_levels).toEqual({
      original: dirtyLevels.filter((lv) => lv !== "none").length,
      text: dirtyLevels.filter((lv) => lv === "text" || lv === "proofread")
        .length,
      proofread: dirtyLevels.filter((lv) => lv === "proofread").length,
    });
  } finally {
    await ctx.app.close();
    await ctx.f.close();
  }
});
