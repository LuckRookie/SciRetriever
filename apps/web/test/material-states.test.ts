import { emptyQuery } from "../src/app/data/library.js";
import {
  parseLibraryCounts,
  parseLibrarySearchRequest,
  parseLiteratureSearchItem,
} from "@sciretriever/contracts";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";
import { expect, it } from "vitest";
import {
  MATERIAL_LEVEL_FILTERS,
  MATERIAL_STATES,
  MORE_MATERIAL_STATES,
  levelCount,
  levelQuery,
  materialCount,
  materialCountScope,
  materialQuery,
  queryLevel,
  queryMaterialState,
} from "../src/app/data/material-states.js";
import {
  LEVEL_FILTER_LABELS,
  materialLevel,
} from "../src/app/features/bibliography/material-level.js";
import {
  conditionWords,
  quickFilterFields,
} from "../src/app/features/library/conditions.js";

const counts = parseLibraryCounts({
  total: 100,
  recently_opened: 0,
  statuses: {
    UNREVIEWED: 60,
    ASSET_READY: 15,
    ARCHIVING: 3,
    ARCHIVE_FAILED: 2,
    READY: 18,
    EXCLUDED: 2,
  },
  unavailable_pdf: 7,
  with_primary_pdf: 40,
  material_levels: { original: 40, text: 25, proofread: 18 },
  full_text: { total: 100, obtained: 40, missing: 60, exhausted: 7 },
});

it("offers the three material levels with overlapping counts, and organizing in “更多状态” (ADR 0086 §2, page specs “快速筛选”)", () => {
  expect(
    MATERIAL_LEVEL_FILTERS.map((level) => LEVEL_FILTER_LABELS[level]),
  ).toEqual(["有 PDF", "有全文", "已校对"]);
  // At least this level: the numbers overlap and need not add up.
  expect(
    MATERIAL_LEVEL_FILTERS.map((level) => levelCount(counts, level)),
  ).toEqual([40, 25, 18]);
  expect(MORE_MATERIAL_STATES.map((state) => state.label)).toEqual([
    "整理未完成",
    "正在解析全文",
    "全文解析失败",
    "已排除",
    "只有书目",
    "没找到 PDF",
  ]);
  expect(
    MORE_MATERIAL_STATES.map((state) => materialCount(counts, state.id)),
  ).toEqual([15, 3, 2, 2, 53, 7]);
  // An older service counts no levels: the chips go without a number.
  const { material_levels: _levels, ...older } = counts;
  void _levels;
  expect(levelCount(parseLibraryCounts(older), "text")).toBe(null);
});

it("selects a level with min_material_level, alone, and reads it back", () => {
  const base = { ...emptyQuery(), venue: "Joule" };
  const proofread = parseLibrarySearchRequest({
    query: levelQuery(materialQuery(base, "ARCHIVING"), "proofread"),
  }).query;
  expect(proofread).toMatchObject({
    venue: "Joule",
    min_material_level: "proofread",
    statuses: [],
  });
  expect(queryLevel(proofread)).toBe("proofread");
  expect(queryMaterialState(proofread)).toBe("");
  // Its chip is the condition: no condition chip repeats it.
  expect([...quickFilterFields(proofread)]).toEqual(["min_material_level"]);
  expect(conditionWords(proofread, "")).toEqual(["已校对", "期刊：Joule"]);
  // A category of “更多状态” takes the level away.
  const archiving = parseLibrarySearchRequest({
    query: materialQuery(proofread, "ARCHIVING"),
  }).query;
  expect(queryLevel(archiving)).toBe(null);
  expect(archiving.statuses).toEqual(["ARCHIVING"]);
  // The counts leave the quick filter out, so switching changes no number.
  expect(materialCountScope(proofread)).toEqual(materialCountScope(base));
});

it("selects one category with the existing query fields and reads it back", () => {
  const base = { ...emptyQuery(), venue: "Joule" };
  expect(materialQuery(base, "metadata")).toMatchObject({
    venue: "Joule",
    statuses: ["UNREVIEWED"],
    needs_manual_pdf: false,
    has_primary_pdf: null,
  });
  expect(materialQuery(base, "unavailable")).toMatchObject({
    statuses: [],
    needs_manual_pdf: true,
  });
  for (const state of [...MATERIAL_STATES.map((s) => s.id), ""] as const)
    expect(queryMaterialState(materialQuery(base, state))).toBe(state);
  expect(materialCountScope(materialQuery(base, "metadata"))).toEqual(
    materialCountScope(base),
  );
});

it("reads a paper's level from its primary PDF only, as the service filters (literature/query.ts)", () => {
  const paper = (status: string, extra: Record<string, unknown>) =>
    parseLiteratureSearchItem({
      literature: {
        ...FIXTURE_LITERATURE,
        literature_id: "00000000-0000-4000-8000-000000000001",
        meta_literature_id: "00000000-0000-4000-8000-000000000101",
        status,
      },
      metadata_revision: 1,
      metadata_sha256: "a".repeat(64),
      material_level: "none",
      missing_step: null,
      needs_manual_pdf: false,
      ...extra,
    });
  // A supplement's proofread text does not lift a paper without a primary PDF.
  expect(
    materialLevel(
      paper("UNREVIEWED", {
        missing_step: "primary-pdf",
        text_level: "proofread",
      }),
    ),
  ).toBe("none");
  expect(materialLevel(paper("ASSET_READY", { text_level: "draft" }))).toBe(
    "text",
  );
  expect(materialLevel(paper("READY", { text_level: "proofread" }))).toBe(
    "proofread",
  );
  // No text level: the PDF alone, whatever organizing says.
  expect(materialLevel(paper("READY", { text_level: null }))).toBe("original");
});
