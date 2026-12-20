import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import {
  parseLiterature,
  parseReference,
  parseReferenceDetail,
} from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { normalizeQueryText } from "../src/literature/unicode-casefold.js";
import { archiveReferenceSupports } from "../src/storage/sqlite/archive-reference-engine.js";
import { visibleLiteratureSql } from "../src/storage/sqlite/intake-visibility.js";
import {
  countVisibleSupportedReferences,
  hasReferenceSupportSql,
  readReferencePage,
} from "../src/storage/sqlite/reference-query.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";

const id = (n: number) =>
  `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

it("reads supported references in both directions with stable v1 pagination and exact support locators", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-reference-query-"));
  const app = await createApplication(home);
  try {
    for (const [n, title, year] of [
      [1, "Source", 2025],
      [2, "Zulu", 2026],
      [3, "Alpha", 2026],
      [4, null, 2026],
      [5, "Aaron", null],
      [6, "Unsupported", 2027],
    ] as const) {
      await app.database.putLiterature(
        parseLiterature({
          ...FIXTURE_LITERATURE,
          literature_id: id(n),
          meta_literature_id: id(n + 100),
          metadata: {
            ...FIXTURE_LITERATURE.metadata,
            title,
            publication_year: year,
            identifiers: [{ namespace: "doi", value: `10.5555/ref.${n}` }],
          },
        }),
      );
    }
    const provenance = (n: number) => ({
      provenance_id: id(n),
      source_kind: "metadata-provider" as const,
      source_name: "fixture",
      source_record_id: null,
      observed_at: "2026-09-10T00:00:00Z",
      input_sha256: null,
      parameters_sha256: null,
    });
    await app.observations.publish({
      source_type: null,
      source_type_mapping_version: null,
      observation_id: id(200),
      literature_id: id(1),
      provenance: provenance(201),
      version_role: "published",
      reference_count: 900,
      cited_by_count: 800,
      metadata: FIXTURE_LITERATURE.metadata,
      declared_keywords: [],
      reference_texts: [
        "Zulu source text",
        "Alpha source text",
        "Untitled source text",
        "Undated source text",
      ],
    });
    for (let n = 2; n <= 6; n++) {
      await app.references.publish(
        parseReference({
          reference_id: id(n + 300),
          source_literature_id: id(1),
          target_literature_id: id(n),
        }),
      );
      if (n < 6)
        await app.references.supportWithMetadataReferenceText(
          id(n + 300),
          id(200),
          n - 2,
        );
    }
    await app.observations.publishProviderRelation({
      observation_id: id(210),
      provenance: provenance(211),
      citing: {
        record_id: null,
        identifiers: [{ namespace: "doi", value: "10.5555/ref.1" }],
      },
      cited: {
        record_id: null,
        identifiers: [{ namespace: "doi", value: "10.5555/ref.3" }],
      },
    });
    await app.references.supportWithProviderObservation(id(303), id(210));
    await app.references.supportWithProviderObservation(id(303), id(210));
    const request = { literature_id: id(1), direction: "references" as const };
    const first = await app.library.references({ ...request, limit: 1 });
    expect(first.total_count).toBe(4);
    expect(first.items[0]?.related_literature.literature.literature_id).toBe(
      id(3),
    );
    expect(first.items[0]?.support_count).toBe(2);
    expect(first.items[0]).not.toHaveProperty("supports");
    const second = await app.library.references({
      ...request,
      cursor: first.next_cursor,
      limit: 2,
    });
    expect(
      second.items.map(
        (item) => item.related_literature.literature.literature_id,
      ),
    ).toEqual([id(2), id(4)]);
    const last = await app.library.references({
      ...request,
      cursor: second.next_cursor,
    });
    expect(
      last.items.map(
        (item) => item.related_literature.literature.literature_id,
      ),
    ).toEqual([id(5)]);
    expect(last.next_cursor).toBeNull();
    const inverse = await app.library.references({
      literature_id: id(3),
      direction: "cited-by",
    });
    expect(inverse.total_count).toBe(1);
    expect(inverse.items[0]?.reference).toEqual(first.items[0]?.reference);
    expect(inverse.items[0]?.related_literature.literature.literature_id).toBe(
      id(1),
    );
    const detail = await app.library.referenceDetail(id(303));
    expect(detail.source.literature.literature_id).toBe(id(1));
    expect(detail.target.literature.literature_id).toBe(id(3));
    expect(detail.supports).toEqual([
      {
        reference_id: id(303),
        source: { kind: "provider_relation", observation_id: id(210) },
      },
      {
        reference_id: id(303),
        source: {
          kind: "metadata_reference_text",
          metadata_observation_id: id(200),
          reference_index: 1,
        },
      },
    ]);
    expect(Object.isFrozen(detail.supports[0]?.source)).toBe(true);
    expect(() =>
      parseReferenceDetail({ ...detail, target: detail.source }),
    ).toThrow();
    expect(() =>
      parseReferenceDetail({
        ...detail,
        supports: [...detail.supports, detail.supports[0]],
      }),
    ).toThrow();
    await expect(app.library.referenceDetail(id(306))).rejects.toMatchObject({
      code: "literature-not-found",
    });
    await expect(
      app.library.references({
        literature_id: id(999),
        direction: "references",
      }),
    ).rejects.toMatchObject({ code: "literature-not-found" });
    expect(
      (
        await app.library.references({
          literature_id: id(6),
          direction: "references",
        })
      ).total_count,
    ).toBe(0);
    for (const invalid of [
      { ...request, direction: "cited-by", cursor: first.next_cursor },
      { ...request, literature_id: id(2), cursor: first.next_cursor },
      { ...request, cursor: first.next_cursor! + "=" },
      { ...request, cursor: "x".repeat(65537) },
      { ...request, limit: 0 },
      { ...request, query: {} },
    ])
      await expect(app.library.references(invalid)).rejects.toThrow();
    for (const cursor of [first.next_cursor!, second.next_cursor!]) {
      const raw = Buffer.from(cursor, "base64url").toString("utf8");
      expect(JSON.parse(raw)).toMatchObject({
        kind: "literature-references",
        version: 1,
        payload: {
          literature_id: request.literature_id,
          direction: request.direction,
        },
      });
      expect(Buffer.from(raw).toString("base64url")).toBe(cursor);
    }
    // A valid foreign key alone does not prove that a text belongs to the citing endpoint.
    const raw = new DatabaseSync(join(home, "catalog.sqlite"));
    try {
      raw
        .prepare(
          "UPDATE literature_metadata_observations SET literature_id=? WHERE observation_id=?",
        )
        .run(id(6), id(200));
    } finally {
      raw.close();
    }
    await expect(app.library.references(request)).rejects.toMatchObject({
      code: "sqlite-worker",
    });
    await expect(app.library.referenceDetail(id(303))).rejects.toMatchObject({
      code: "sqlite-worker",
    });
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it("matches detail counts and reference lists across visibility, unsupported edges, deleted papers, and cursor tie-breakers", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-reference-parity-"));
  const app = await createApplication(home);
  try {
    const specs = [
      [1, "Anchor", 2025],
      [2, "Alpha", 2025],
      [3, "  alpha  ", 2025],
      [4, null, 2025],
      [5, null, 2025],
      [6, "Beta", 2020],
      [7, "Gamma", null],
      [8, "  gamma", null],
      [9, null, null],
      [10, null, null],
      [11, "Unsupported Out", 2026],
      [12, "Deleted Out", 2026],
      [13, "Withdrawn Out", 2026],
      [14, "Visible Citing", 2026],
      [15, "Unsupported Citing", 2026],
      [16, "Deleted Citing", 2026],
      [17, "Withdrawn Citing", 2026],
    ] as const;
    for (const [n, title, year] of specs) {
      await app.database.putLiterature(
        parseLiterature({
          ...FIXTURE_LITERATURE,
          literature_id: id(n),
          meta_literature_id: id(n + 100),
          metadata: {
            ...FIXTURE_LITERATURE.metadata,
            title,
            publication_year: year,
            identifiers: [{ namespace: "doi", value: `10.5555/par.${n}` }],
          },
        }),
      );
    }
    const prov = (n: number) => ({
      provenance_id: id(n),
      source_kind: "metadata-provider" as const,
      source_name: "fixture",
      source_record_id: `rec-${n}`,
      observed_at: "2026-09-10T00:00:00Z",
      input_sha256: "a".repeat(64),
      parameters_sha256: null,
    });
    const publishObs = async (
      obsId: number,
      litId: number,
      provId: number,
      refCount: number,
    ) => {
      await app.observations.publish({
        source_type: null,
        source_type_mapping_version: null,
        observation_id: id(obsId),
        literature_id: id(litId),
        provenance: prov(provId),
        version_role: "published",
        reference_count: null,
        cited_by_count: null,
        metadata: FIXTURE_LITERATURE.metadata,
        declared_keywords: [],
        reference_texts: Array.from({ length: refCount }, (_, i) => `ref-${i}`),
      });
    };
    await publishObs(200, 1, 201, 12);
    for (let n = 2; n <= 13; n++) {
      await app.references.publish(
        parseReference({
          reference_id: id(300 + n),
          source_literature_id: id(1),
          target_literature_id: id(n),
        }),
      );
      if (n !== 11)
        await app.references.supportWithMetadataReferenceText(
          id(300 + n),
          id(200),
          n - 2,
        );
    }
    for (const n of [14, 15, 16, 17]) {
      await publishObs(220 + n, n, 240 + n, 1);
      await app.references.publish(
        parseReference({
          reference_id: id(300 + n),
          source_literature_id: id(n),
          target_literature_id: id(1),
        }),
      );
      if (n !== 15)
        await app.references.supportWithMetadataReferenceText(
          id(300 + n),
          id(220 + n),
          0,
        );
    }
    // Move id(12) and id(16) to library_trash, and mark id(13) and id(17) intake-withdrawn.
    const raw = new DatabaseSync(join(home, "catalog.sqlite"));
    try {
      const trash = raw.prepare(
        "INSERT INTO library_trash(literature_id,deleted_at,deleted_by) VALUES(?,?,'local:cli')",
      );
      trash.run(id(12), "2026-09-11T00:00:00.000Z");
      trash.run(id(16), "2026-09-11T00:00:00.000Z");
      raw
        .prepare(
          "INSERT INTO intake_batches(batch_id,kind,default_label,origin,created_at,finished_at,state,result,initiated_by,request_json) VALUES('b-w','import','w','cli','2026-09-10T00:00:00Z','2026-09-10T00:00:00Z','withdrawn','completed','local:cli','{}')",
        )
        .run();
      const withdraw = raw.prepare(
        "INSERT INTO intake_withdrawn_objects(batch_id,object_kind,object_id,withdrawn_at) VALUES('b-w','literature',?,'2026-09-11T00:00:00Z')",
      );
      withdraw.run(id(13));
      withdraw.run(id(17));
    } finally {
      raw.close();
    }

    const detail = await app.library.detail(id(1));
    const expectedOut = [2, 3, 4, 5, 6, 7, 8, 9, 10].map(id);
    expect(detail.reference_count).toBe(expectedOut.length);
    expect(detail.cited_by_count).toBe(1);

    const fullOut = await app.library.references({
      literature_id: id(1),
      direction: "references",
      limit: 50,
    });
    expect(fullOut.total_count).toBe(detail.reference_count);
    expect(fullOut.next_cursor).toBeNull();
    expect(
      fullOut.items.map(
        (item) => item.related_literature.literature.literature_id,
      ),
    ).toEqual(expectedOut);

    // Cursor pagination with limit 1, 2, 3 yields exact same sequence with zero gaps/duplicates.
    for (const limit of [1, 2, 3]) {
      const collected: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await app.library.references({
          literature_id: id(1),
          direction: "references",
          limit,
          ...(cursor ? { cursor } : {}),
        });
        expect(page.total_count).toBe(expectedOut.length);
        expect(page.items.length).toBeLessThanOrEqual(limit);
        for (const item of page.items)
          collected.push(item.related_literature.literature.literature_id);
        cursor = page.next_cursor;
      } while (cursor !== null);
      expect(collected).toEqual(expectedOut);
      expect(new Set(collected).size).toBe(expectedOut.length);
    }

    const fullIn = await app.library.references({
      literature_id: id(1),
      direction: "cited-by",
      limit: 50,
    });
    expect(fullIn.total_count).toBe(detail.cited_by_count);
    expect(
      fullIn.items.map(
        (item) => item.related_literature.literature.literature_id,
      ),
    ).toEqual([id(14)]);

    // Deleting the anchor literature zeroes its detail counts and excludes it from neighbors' counts & lists.
    const rawTrash = new DatabaseSync(join(home, "catalog.sqlite"));
    try {
      rawTrash
        .prepare(
          "INSERT INTO library_trash(literature_id,deleted_at,deleted_by) VALUES(?,?,'local:cli')",
        )
        .run(id(1), "2026-09-12T00:00:00.000Z");
    } finally {
      rawTrash.close();
    }
    const deletedAnchor = await app.library.detail(id(1));
    expect(deletedAnchor.deleted_at).toBe("2026-09-12T00:00:00.000Z");
    expect(deletedAnchor.reference_count).toBe(0);
    expect(deletedAnchor.cited_by_count).toBe(0);
    await expect(
      app.library.references({
        literature_id: id(1),
        direction: "references",
      }),
    ).rejects.toMatchObject({ code: "literature-not-found" });
    expect((await app.library.detail(id(2))).cited_by_count).toBe(0);
    expect(
      (
        await app.library.references({
          literature_id: id(2),
          direction: "cited-by",
        })
      ).total_count,
    ).toBe(0);
    expect((await app.library.detail(id(14))).reference_count).toBe(0);
    expect(
      (
        await app.library.references({
          literature_id: id(14),
          direction: "references",
        })
      ).total_count,
    ).toBe(0);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it("counts via covering index and hydrates only the requested page on a 10,000-edge literature", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-reference-10k-"));
  const app = await createApplication(home);
  try {
    const anchor = id(1);
    const edgeCount = 10_000;
    const unsupportedCount = 5;
    const trashedCount = 3;
    const citedByCount = 25;
    const hash = "a".repeat(64);
    const provId = id(900_001);
    const obsId = id(900_002);
    await app.database.putLiterature(
      parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: anchor,
        meta_literature_id: id(900_003),
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title: "Hub Paper",
          publication_year: 2026,
          identifiers: [{ namespace: "doi", value: "10.5555/hub.1" }],
        },
      }),
    );
    const db = new DatabaseSync(join(home, "catalog.sqlite"));
    try {
      db.exec("BEGIN");
      const meta = db.prepare("INSERT INTO meta_literatures VALUES(?,?)");
      const lit = db.prepare("INSERT INTO literatures VALUES(?,?,'published')");
      const md = db.prepare(
        "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title,publication_year) VALUES(?,1,?,?,?)",
      );
      const ref = db.prepare(
        "INSERT INTO literature_references(reference_id,source_literature_id,target_literature_id) VALUES(?,?,?)",
      );
      const refText = db.prepare(
        "INSERT INTO metadata_observation_reference_texts(observation_id,reference_index,reference_text) VALUES(?,?,?)",
      );
      const refSupport = db.prepare(
        "INSERT INTO metadata_reference_text_supports(reference_id,metadata_observation_id,reference_index) VALUES(?,?,?)",
      );
      const addLit = (
        key: string,
        title: string | null,
        year: number | null,
      ) => {
        meta.run(key, key);
        lit.run(key, key);
        md.run(key, hash, title, year);
      };
      db.prepare(
        "INSERT INTO provenances VALUES(?,'metadata-provider','fixture','rec-10k','2026-09-10T00:00:00Z',?,NULL)",
      ).run(provId, hash);
      db.prepare(
        "INSERT INTO metadata_observations(observation_id,provenance_id,version_role,title,publication_year) VALUES(?,?,'published','Hub Paper',2026)",
      ).run(obsId, provId);
      db.prepare(
        "INSERT INTO literature_metadata_observations(literature_id,observation_id) VALUES(?,?)",
      ).run(anchor, obsId);

      const totalTargets = edgeCount + unsupportedCount + trashedCount;
      for (let n = 1; n <= totalTargets; n++) {
        const target = id(100 + n);
        const year = n <= 50 ? 2026 : n <= 5000 ? 2025 : 2024;
        addLit(target, `Target ${String(n).padStart(5, "0")}`, year);
        const refId = id(100_000 + n);
        ref.run(refId, anchor, target);
        if (n <= edgeCount + trashedCount) {
          refText.run(obsId, n - 1, `ref ${n}`);
          refSupport.run(refId, obsId, n - 1);
        }
        if (n > edgeCount && n <= edgeCount + trashedCount) {
          db.prepare(
            "INSERT INTO library_trash(literature_id,deleted_at,deleted_by) VALUES(?,'2026-09-11T00:00:00.000Z','local:cli')",
          ).run(target);
        }
      }
      for (let n = 1; n <= citedByCount; n++) {
        const citer = id(50_000 + n);
        const inObsId = id(910_000 + n);
        addLit(citer, `Citer ${String(n).padStart(3, "0")}`, 2026);
        db.prepare(
          "INSERT INTO metadata_observations(observation_id,provenance_id,version_role,title,publication_year) VALUES(?,?,'published','Citer',2026)",
        ).run(inObsId, provId);
        db.prepare(
          "INSERT INTO literature_metadata_observations(literature_id,observation_id) VALUES(?,?)",
        ).run(citer, inObsId);
        refText.run(inObsId, 0, "cites hub");
        const refId = id(200_000 + n);
        ref.run(refId, citer, anchor);
        refSupport.run(refId, inObsId, 0);
      }
      db.exec("COMMIT");

      // Verify COUNT(*) query plans use the direction covering indexes without scanning literature_references.
      const outPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT count(*) AS n FROM literature_references r WHERE r.source_literature_id=? AND ${visibleLiteratureSql("r.source_literature_id")} AND ${visibleLiteratureSql("r.target_literature_id")} AND (${hasReferenceSupportSql("r")})`,
        )
        .all(anchor)
        .map((row) => String(row.detail))
        .join("\n");
      const inPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT count(*) AS n FROM literature_references r WHERE r.target_literature_id=? AND ${visibleLiteratureSql("r.source_literature_id")} AND ${visibleLiteratureSql("r.target_literature_id")} AND (${hasReferenceSupportSql("r")})`,
        )
        .all(anchor)
        .map((row) => String(row.detail))
        .join("\n");
      expect(outPlan).toContain("literature_reference_source_lookup");
      expect(outPlan).not.toMatch(/SCAN (?:literature_references|r)\b/u);
      expect(inPlan).toContain("literature_reference_target_lookup");
      expect(inPlan).not.toMatch(/SCAN (?:literature_references|r)\b/u);

      // Verify direct SQL pagination only hydrates the requested 20 items, not all 10,000 edges.
      db.function("sr_normalize", { deterministic: true }, (value) =>
        value === null ? null : normalizeQueryText(String(value)),
      );
      expect(
        countVisibleSupportedReferences(
          db,
          anchor,
          "references",
          visibleLiteratureSql,
        ),
      ).toBe(edgeCount);
      expect(
        countVisibleSupportedReferences(
          db,
          anchor,
          "cited-by",
          visibleLiteratureSql,
        ),
      ).toBe(citedByCount);
      let searchItemCalls = 0;
      let primaryTextIdCount = 0;
      const directPage = readReferencePage(
        db,
        {
          literature_id: anchor,
          direction: "references",
          limit: 20,
          after: null,
        },
        {
          visibleLiteratureSql,
          hasVisibleLiterature: () => true,
          primaryDocumentTexts: (ids) => {
            primaryTextIdCount += ids.length;
            return new Map();
          },
          searchItem: (litId) => {
            searchItemCalls++;
            return { literature: { literature_id: litId } };
          },
          getProviderRelation: () => null,
          archiveReferenceSupports,
          fail: () => {
            throw new Error("unexpected fail");
          },
        },
      );
      expect(directPage?.total_count).toBe(edgeCount);
      expect(directPage?.items).toHaveLength(20);
      expect(directPage?.has_more).toBe(true);
      expect(searchItemCalls).toBe(20);
      expect(primaryTextIdCount).toBe(20);
    } finally {
      db.close();
    }

    // End-to-end detail and paginated references through the SQLite worker.
    const detail = await app.library.detail(anchor);
    expect(detail.reference_count).toBe(edgeCount);
    expect(detail.cited_by_count).toBe(citedByCount);

    const page1 = await app.library.references({
      literature_id: anchor,
      direction: "references",
      limit: 20,
    });
    expect(page1.total_count).toBe(edgeCount);
    expect(page1.items).toHaveLength(20);
    expect(page1.next_cursor).not.toBeNull();
    expect(
      page1.items.map((i) => i.related_literature.literature.literature_id),
    ).toEqual(Array.from({ length: 20 }, (_, i) => id(101 + i)));

    const page2 = await app.library.references({
      literature_id: anchor,
      direction: "references",
      limit: 20,
      cursor: page1.next_cursor,
    });
    expect(page2.total_count).toBe(edgeCount);
    expect(page2.items).toHaveLength(20);
    expect(page2.next_cursor).not.toBeNull();
    expect(
      page2.items.map((i) => i.related_literature.literature.literature_id),
    ).toEqual(Array.from({ length: 20 }, (_, i) => id(121 + i)));
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
