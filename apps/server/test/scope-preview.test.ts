import { expect, it } from "vitest";
import {
  parseLibrarySearchRequest,
  parseLiterature,
  parseScopePreview,
  type LiteratureSearchItem,
  type ScopePreview,
} from "@sciretriever/contracts";
import { SnapshotService } from "../src/analysis/snapshots.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import { factId } from "./draft-proofread-facts-fixture.js";
import { fourTierMaterialFixture } from "./library-material-levels-fixture.js";

const { query } = parseLibrarySearchRequest({ query: {} });

it("reads an operator's scope at once, with the papers and levels that single reads give", async () => {
  const t = await fourTierMaterialFixture("Scope");
  const { app } = t;
  const scope = async (request: unknown): Promise<ScopePreview> =>
    parseScopePreview(
      await app.snapshots.query({ operation: "scope", request }),
    );
  /** What the dialog did before: every page, then every paper by itself. */
  const oneByOne = async (ids: readonly string[]) => {
    const papers = [];
    for (const id of ids) papers.push(await app.library.detail(id));
    return papers;
  };
  const agrees = async (preview: ScopePreview, ids: readonly string[]) => {
    expect(preview.literature_ids).toEqual(ids);
    expect(preview.total_count).toBe(ids.length);
    const papers = await oneByOne(ids);
    for (const [level, count] of Object.entries(preview.levels))
      expect(
        papers.filter((paper) => paper.material_level === level),
      ).toHaveLength(count);
    expect(
      preview.below_proofread
        .map((paper) => `${paper.material_level} ${paper.title}`)
        .sort(),
    ).toEqual(
      papers
        .filter((paper) => paper.material_level !== "proofread")
        .map(
          (paper) =>
            `${paper.material_level} ${paper.literature.metadata.title}`,
        )
        .sort(),
    );
  };
  try {
    const pages = async (request: object) => {
      const items: LiteratureSearchItem[] = [];
      let cursor: string | null = null;
      do {
        const page = await app.library.search(
          { ...request, limit: 2, cursor },
          undefined,
          "browse",
        );
        items.push(...page.items);
        cursor = page.next_cursor;
      } while (cursor);
      return items.map((item) => item.literature.literature_id);
    };
    for (const request of [
      { query, sort: "title-asc" },
      { query, sort: "added-desc" },
      { query: { ...query, text: "Scope" }, sort: "relevance" },
      { query: { ...query, min_material_level: "text" }, sort: "title-desc" },
    ]) {
      const ids = await pages(request);
      expect(ids.length).toBeGreaterThan(0);
      await agrees(await scope({ kind: "query", ...request }), ids);
    }
    // Chosen papers keep their order; a stale state row is derived again.
    t.f.part(t.litNone, 901, "missing");
    const chosen = [t.litProof, t.litNone, t.litDraft, t.litOrig];
    const preview = await scope({
      kind: "literatures",
      literature_ids: chosen,
    });
    await agrees(preview, chosen);
    expect(preview.levels).toEqual({
      none: 0,
      original: 2,
      text: 1,
      proofread: 1,
    });

    const stored = await app.snapshots.create({
      kind: "literatures",
      literature_ids: [t.litDraft, t.baseDraftLit],
      min_material_level: "text",
    });
    await agrees(
      await scope({ kind: "snapshot", snapshot_id: stored.snapshot_id }),
      (await app.snapshots.all(stored.snapshot_id)).members.map(
        (member) => member.literature_id,
      ),
    );
    await expect(
      scope({ kind: "literatures", literature_ids: [factId(7777)] }),
    ).rejects.toMatchObject({ code: "literature-not-found" });
    await expect(
      scope({ kind: "snapshot", snapshot_id: factId(7777) }),
    ).rejects.toMatchObject({ code: "snapshot-not-found" });

    // The names are bounded, those lacking the most first; the numbers are not.
    const many = [];
    for (let n = 0; n < 201; n++) {
      many.push(factId(5000 + n));
      await app.database.putLiterature(
        parseLiterature({
          ...FIXTURE_LITERATURE,
          literature_id: many.at(-1),
          meta_literature_id: factId(6000 + n),
          metadata: {
            ...FIXTURE_LITERATURE.metadata,
            title: `Bibliography ${n}`,
            identifiers: [],
          },
        }),
      );
    }
    const long = await scope({
      kind: "literatures",
      literature_ids: [t.litDraft, ...many],
    });
    expect(long.levels).toMatchObject({ none: 201, text: 1 });
    expect(long.below_proofread).toHaveLength(200);
    expect(
      new Set(long.below_proofread.map((paper) => paper.material_level)),
    ).toEqual(new Set(["none"]));
  } finally {
    await app.close();
    await t.f.f.e.close();
  }
}, 120_000);

it("says how many when a scope is too large or not wholly known, and names none", async () => {
  const t = await fourTierMaterialFixture("Large");
  const item = (await t.app.library.search({ query })).items[0]!;
  const read = (page: object) =>
    new SnapshotService(t.app.database, {
      search: async () => ({
        items: [item],
        total_count: 5,
        next_cursor: null,
        ...page,
      }),
    }).query({
      operation: "scope",
      request: { kind: "query", query, sort: "title-asc" },
    });
  try {
    expect(await read({ total_count: 1000 })).toMatchObject({
      total_count: 1000,
      literature_ids: [item.literature.literature_id],
    });
    expect(await read({ total_count: 1001 })).toMatchObject({
      total_count: 1001,
      literature_ids: [],
      below_proofread: [],
    });
    expect(
      parseScopePreview(
        await read({ total_count: 10_000, count_truncated: true }),
      ),
    ).toMatchObject({ count_truncated: true, literature_ids: [] });
    expect(
      parseScopePreview(
        await read({ scan_incomplete: true, scan_side: "members" }),
      ),
    ).toMatchObject({
      scan_incomplete: true,
      scan_side: "members",
      literature_ids: [],
    });
  } finally {
    await t.app.close();
    await t.f.f.e.close();
  }
}, 120_000);
