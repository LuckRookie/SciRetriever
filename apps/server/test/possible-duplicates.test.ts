import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  EMPTY_METADATA,
  parseLiteratureId,
  parseLiterature,
  parseMetadataObservation,
  type LiteratureMetadata,
} from "@sciretriever/contracts";
import {
  buildPossibleDuplicateTitleQuery,
  findPossibleDuplicates,
  POSSIBLE_DUPLICATE_EXACT_FTS_SCAN_LIMIT,
  PossibleDuplicateService,
  type PossibleDuplicateCandidateQueryResult,
  type PossibleDuplicatePaper,
} from "../src/literature/possible-duplicates.js";
import { queryPossibleDuplicateCandidates } from "../src/storage/sqlite/intake-items.js";
import { SQLITE_READ_LANES } from "../src/storage/sqlite/read-lanes.js";
import {
  SCHEMA_FINGERPRINT_V16,
  SCHEMA_MANIFEST_V16,
} from "../src/storage/sqlite/schema.js";
import { createApplication } from "../src/bootstrap/application.js";

const id = (n: number) =>
  parseLiteratureId(`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
const author = (name = "Jane Doe", family: string | null = "Doe") => ({
  kind: "person" as const,
  display_name: name,
  given_name: null,
  family_name: family,
  orcid: null,
  affiliations: [],
});
const metadata = (
  change: Partial<LiteratureMetadata> = {},
): LiteratureMetadata => ({
  ...EMPTY_METADATA,
  title: "Solid electrolytes and their molecular structure",
  authors: [author()],
  publication_year: 2020,
  ...change,
});
const paper = (
  n = 1,
  change: Partial<LiteratureMetadata> = {},
): PossibleDuplicatePaper => ({
  literature_id: id(n),
  title: metadata(change).title,
  authors: metadata(change).authors,
  publication_year: metadata(change).publication_year,
  publication_form: metadata(change).publication_form,
});
const observation = (m: LiteratureMetadata) =>
  parseMetadataObservation({
    observation_id: randomUUID(),
    metadata: m,
    provenance: {
      provenance_id: randomUUID(),
      source_kind: "user",
      source_name: "bibliographic-import",
      source_record_id: null,
      observed_at: "2026-11-16T00:00:00Z",
      input_sha256: null,
      parameters_sha256: null,
    },
    source_type: null,
    source_type_mapping_version: null,
    version_role: null,
    version_links: [],
    declared_keywords: [],
    reference_texts: [],
    reference_count: null,
    cited_by_count: null,
    asset_hints: [],
  });

it("finds the possible-duplicate decisions, audit and retention fields in frozen schema 16", () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const sql of SCHEMA_MANIFEST_V16) db.exec(sql);
    expect(SCHEMA_FINGERPRINT_V16).toBe(
      "8545637a22c2341066427f71195eec5465e4c906f3dabd2c2cbad2a4c512f0f8",
    );
    expect(
      db
        .prepare("PRAGMA table_info(intake_items)")
        .all()
        .map((row) => row.name),
    ).toEqual(
      expect.arrayContaining([
        "item_id",
        "batch_id",
        "sequence",
        "record_index",
        "recognition_json",
        "possible_duplicates_json",
        "needs_decision",
        "decision_json",
        "decided_by",
        "decided_at",
        "disposition",
        "literature_id",
        "retain_until",
      ]),
    );
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name IN ('intake_items_batch','intake_items_retention')",
        )
        .all(),
    ).toHaveLength(2);
    expect(db.prepare("PRAGMA foreign_key_list(intake_items)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: "intake_batches",
          from: "batch_id",
          on_delete: "CASCADE",
        }),
        expect.objectContaining({
          table: "literatures",
          from: "literature_id",
          on_delete: "SET NULL",
        }),
        expect.objectContaining({
          table: "execution_candidates",
          from: "candidate_transfer_id",
          on_delete: "RESTRICT",
        }),
      ]),
    );
    for (const table of ["intake_items", "import_record_results"])
      expect(
        db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
          )
          .get(table)!.sql,
      ).toContain("'pending-decision'");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
  }
});

it("normalizes title case, punctuation and author name ordering, and accepts a one-year difference", () => {
  const matches = findPossibleDuplicates(
    metadata({ authors: [author("Doe, Jane", null)] }),
    [
      paper(2, {
        title: "ＳＯＬＩＤ electrolytes, and their molecular structure!",
        authors: [author("Jane Doe", null)],
        publication_year: 2021,
      }),
    ],
  );
  expect(matches).toMatchObject([{ literature_id: id(2), similarity: 1 }]);
  expect(
    findPossibleDuplicates(metadata({ publication_year: null, authors: [] }), [
      paper(),
    ]),
  ).toHaveLength(1);
});

it("keeps different Introduction papers separate and excludes identified inputs and strict fallback matches", () => {
  expect(
    findPossibleDuplicates(
      metadata({
        title: "Introduction",
        authors: [author("A Alpha", "Alpha")],
        publication_year: 2001,
      }),
      [
        paper(2, {
          title: "Introduction",
          authors: [author("B Beta", "Beta")],
          publication_year: 2019,
        }),
      ],
    ),
  ).toEqual([]);
  expect(
    findPossibleDuplicates(
      metadata({
        identifiers: [{ namespace: "doi", value: "10.5555/identified" }],
      }),
      [paper()],
    ),
  ).toEqual([]);
  const strict = metadata({ publication_form: "journal-article" });
  expect(findPossibleDuplicates(strict, [paper(1, strict)])).toEqual([]);
  expect(
    findPossibleDuplicates(metadata(), [paper(1, { publication_year: 2022 })]),
  ).toEqual([]);
});

it("returns at most three candidates ordered by similarity and then literature ID", () => {
  const matches = findPossibleDuplicates(metadata(), [
    paper(4),
    paper(2),
    paper(3),
    paper(1),
  ]);
  expect(matches.map((p) => p.literature_id)).toEqual([id(1), id(2), id(3)]);
});

it("uses only identity preview and a read-only snapshot, excluding withdrawn literature", async () => {
  const home = await mkdtemp(
    join(tmpdir(), "sciretriever-possible-duplicates-"),
  );
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  try {
    for (const n of [1, 2])
      await app.database.putLiterature(
        parseLiterature({
          literature_id: id(n),
          meta_literature_id: id(n + 100),
          version_role: "other",
          status: "UNREVIEWED",
          metadata: metadata({
            title: `Solid electrolytes and their molecular structures`,
            publication_form: "journal-article",
            publication_year: n === 1 ? 2020 : 2021,
          }),
        }),
      );
    const batch = await app.importSessions.create(
      { format: "records", source: null, scope: "Synthetic" },
      { kind: "local", origin: "cli" },
    );
    const db = new DatabaseSync(join(home, "catalog.sqlite"));
    try {
      db.prepare(
        "INSERT INTO intake_withdrawn_objects VALUES('literature',?,?,?)",
      ).run(id(2), batch.batch_id, "2026-11-16T00:00:00Z");
    } finally {
      db.close();
    }
    const preview = vi.spyOn(app.identity, "preview");
    const publish = vi.spyOn(app.identity, "observe");
    const read = vi.fn((title: string) =>
      app.importSessions.fileItems.read<PossibleDuplicateCandidateQueryResult>({
        kind: "possible-duplicate-candidates",
        title,
      }),
    );
    const service = new PossibleDuplicateService(read, app.identity);
    const snapshot = () => {
      const db = new DatabaseSync(join(home, "catalog.sqlite"), {
        readOnly: true,
      });
      try {
        return [
          "literatures",
          "metadata_observations",
          "literature_metadata",
          "library_state_revision",
        ].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
      } finally {
        db.close();
      }
    };
    const before = snapshot();
    expect(
      (await service.find(observation(metadata()), false)).map(
        (p) => p.literature_id,
      ),
    ).toEqual([id(1)]);
    expect(preview).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
    expect(await service.find(observation(metadata()), true)).toEqual([]);
    expect(
      await service.find(
        observation(
          metadata({
            identifiers: [{ namespace: "doi", value: "10.5555/known" }],
          }),
        ),
        false,
      ),
    ).toEqual([]);
    expect(preview).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
    expect(
      await service.find(
        observation(
          metadata({
            title: "Solid electrolytes and their molecular structures",
            publication_form: "journal-article",
          }),
        ),
        false,
      ),
    ).toEqual([]);
    expect(preview).toHaveBeenCalledTimes(2);
    expect(await preview.mock.results.at(-1)!.value).toMatchObject({
      disposition: "matched",
      literature_id: id(1),
    });
    expect(read).toHaveBeenCalledOnce();
    expect(snapshot()).toEqual(before);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it("reports false positives and false negatives against a labelled synthetic catalog without tuning the specified rules", async () => {
  const samples: {
    expected: boolean;
    incoming: LiteratureMetadata;
    existing: PossibleDuplicatePaper;
  }[] = [];
  for (let n = 0; n < 20; n++) {
    const title = `Synthetic molecular transport study number ${n}`;
    const duplicateAuthor = author(
      `Jane DuplicateFamily${n}`,
      `DuplicateFamily${n}`,
    );
    samples.push({
      expected: true,
      incoming: metadata({ title: title + "s", authors: [duplicateAuthor] }),
      existing: paper(n + 1, {
        title,
        authors: [duplicateAuthor],
        publication_year: n % 2 ? 2019 : 2021,
      }),
    });
    samples.push({
      expected: false,
      incoming: metadata({
        title,
        authors: [author(`Jane NegativeFamily${n}`, `NegativeFamily${n}`)],
      }),
      existing: paper(n + 101, {
        title,
        authors: [author(`Jane OtherFamily${n}`, `OtherFamily${n}`)],
      }),
    });
  }
  samples.push({
    expected: false,
    incoming: metadata({
      title: "Introduction",
      publication_form: "journal-article",
      authors: [author("Jane Doe")],
    }),
    existing: paper(300, {
      title: "Introduction",
      publication_form: "book-or-chapter",
      authors: [author("John Doe")],
    }),
  });
  samples.push({
    expected: true,
    incoming: metadata({ authors: [author("Jane Chang", "Chang")] }),
    existing: paper(301, { authors: [author("Jane Zhang", "Zhang")] }),
  });
  const home = await mkdtemp(join(tmpdir(), "sciretriever-duplicate-corpus-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  try {
    for (const sample of samples) {
      const { literature_id, ...fields } = sample.existing;
      await app.database.putLiterature(
        parseLiterature({
          literature_id,
          meta_literature_id: randomUUID(),
          version_role: "other",
          status: "UNREVIEWED",
          metadata: { ...EMPTY_METADATA, ...fields },
        }),
      );
    }
    const service = new PossibleDuplicateService(
      (title) =>
        app.importSessions.fileItems.read<PossibleDuplicateCandidateQueryResult>(
          {
            kind: "possible-duplicate-candidates",
            title,
          },
        ),
      app.identity,
    );
    const started = performance.now();
    const counts = { tp: 0, tn: 0, fp: 0, fn: 0 };
    for (const sample of samples) {
      const found =
        (await service.find(observation(sample.incoming), false)).length > 0;
      counts[sample.expected ? (found ? "tp" : "fn") : found ? "fp" : "tn"]++;
    }
    expect(counts).toEqual({ tp: 20, tn: 20, fp: 1, fn: 1 });
    console.log(
      "possible-duplicate-corpus",
      JSON.stringify({
        catalog_literatures: samples.length,
        samples: samples.length,
        ...counts,
        elapsed_ms: performance.now() - started,
      }),
    );
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it("builds safe FTS5 title queries with stopword filtering, escaping, CJK bigrams and removes duplicate-candidates", () => {
  expect(
    buildPossibleDuplicateTitleQuery(
      "Solid electrolytes and their molecular structure",
    ),
  ).toBe('title : ("solid" OR "electrolytes" OR "molecular" OR "structure")');
  expect(
    buildPossibleDuplicateTitleQuery(
      'What is "quantum" (a-b): c*d ^e +f AND OR NOT NEAR?',
    ),
  ).toBe('title : ("quantum" OR "quant"*)');
  expect(buildPossibleDuplicateTitleQuery("--- ??? ***")).toBeNull();
  expect(buildPossibleDuplicateTitleQuery("On the")).toBe(
    'title : ("on" OR "the")',
  );
  expect(buildPossibleDuplicateTitleQuery("Electrolytes")).toBe(
    'title : ("electrolytes" OR "electrolyt"*)',
  );
  const cjk = buildPossibleDuplicateTitleQuery("固态电解质分子结构");
  expect(cjk).toContain('"固 态"');
  expect(cjk).toContain('"结 构"');
  expect(cjk).toContain('"固态电解质分子结构"');

  expect(SQLITE_READ_LANES.short.requests).toContain(
    "import_read.items-read.possible-duplicate-candidates",
  );
  expect(SQLITE_READ_LANES.short.requests).toContain(
    "import_read.items-read.possible-duplicate-revision",
  );
  expect(SQLITE_READ_LANES.short.requests).not.toContain(
    "import_read.items-read.duplicate-candidates",
  );
  expect(SQLITE_READ_LANES.long.requests).not.toContain(
    "import_read.items-read.duplicate-candidates",
  );
});

it("matches full-catalog duplicate results across similar, dissimilar, CJK, special-char, unindexed and same-batch papers, and supports out-of-lock prefetch", async () => {
  const home = await mkdtemp(
    join(tmpdir(), "sciretriever-possible-duplicates-fts-"),
  );
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  try {
    // 1. Old full-table read kind `duplicate-candidates` no longer exists.
    await expect(
      app.importSessions.fileItems.read({
        kind: "duplicate-candidates",
      } as never),
    ).rejects.toThrow();

    // Seed diverse catalog papers: English, CJK, punctuation-heavy, unindexed (lag & caught-up), unrelated.
    const catalogPapers: PossibleDuplicatePaper[] = [
      paper(1, {
        title: "Solid electrolytes and their molecular structures",
        authors: [author("Jane Doe", "Doe")],
        publication_year: 2020,
      }),
      paper(2, {
        title: "固态电解质及其分子结构研究",
        authors: [author("Wei Zhang", "Zhang")],
        publication_year: 2023,
      }),
      paper(3, {
        title: 'Quantum (non-local): "spin-orbit" coupling* in oxides',
        authors: [author("Ada Lovelace", "Lovelace")],
        publication_year: 2022,
      }),
      paper(4, {
        title: "Unindexed thermal barrier coatings in turbines",
        authors: [author("Lin Chen", "Chen")],
        publication_year: 2021,
      }),
      paper(5, {
        title: "Unindexed post-refresh lattice vibrations in alloys",
        authors: [author("Ming Liu", "Liu")],
        publication_year: 2024,
      }),
      paper(6, {
        title: "Completely unrelated botanical taxonomy catalog",
        authors: [author("Jane Doe", "Doe")],
        publication_year: 2020,
      }),
    ];

    for (const entry of catalogPapers) {
      await app.database.putLiterature(
        parseLiterature({
          literature_id: entry.literature_id,
          meta_literature_id: randomUUID(),
          version_role: "other",
          status: "UNREVIEWED",
          metadata: {
            ...EMPTY_METADATA,
            title: entry.title,
            authors: entry.authors,
            publication_year: entry.publication_year,
            publication_form: entry.publication_form,
          },
        }),
      );
    }

    // Simulate unindexed papers:
    // - paper 4: missing from literature_search_fts while still in retrieval_changes lag
    // - paper 5: missing from literature_search_fts AFTER retrieval_change_state caught up
    const db = new DatabaseSync(join(home, "catalog.sqlite"));
    try {
      // Advance processed_position past paper 5, then re-insert a lag entry only for paper 4.
      db.prepare(
        "DELETE FROM literature_search_fts WHERE rowid IN (SELECT id FROM literature_search_fts_content WHERE c0 IN (?,?))",
      ).run(id(4), id(5));
      db.prepare(
        "UPDATE retrieval_change_state SET processed_position=(SELECT coalesce(max(position),0) FROM retrieval_changes) WHERE singleton=1",
      ).run();
      db.prepare("INSERT INTO retrieval_changes(literature_id) VALUES(?)").run(
        id(4),
      );
    } finally {
      db.close();
    }

    const probes: LiteratureMetadata[] = [
      metadata({
        title: "Solid electrolytes and their molecular structure",
        authors: [author("Jane Doe", "Doe")],
        publication_year: 2021,
      }),
      metadata({
        title: "固态电解质及其分子结构研",
        authors: [author("Wei Zhang", "Zhang")],
        publication_year: 2023,
      }),
      metadata({
        title: 'Quantum (non-local): "spin-orbit" coupling in oxides',
        authors: [author("Ada Lovelace", "Lovelace")],
        publication_year: 2022,
      }),
      metadata({
        title: "Unindexed thermal barrier coating in turbines",
        authors: [author("Lin Chen", "Chen")],
        publication_year: 2021,
      }),
      metadata({
        title: "Unindexed post-refresh lattice vibration in alloys",
        authors: [author("Ming Liu", "Liu")],
        publication_year: 2024,
      }),
      metadata({
        title: "Non-matching astrophysics dark matter halo survey",
        authors: [author("Jane Doe", "Doe")],
        publication_year: 2020,
      }),
    ];

    for (const probe of probes) {
      const expected = findPossibleDuplicates(probe, catalogPapers);
      const actual = await app.importSessions.possibleDuplicates.find(
        observation(probe),
        false,
      );
      expect(actual).toEqual(expected);
    }

    // 2. Prefetch outside write lock: skips re-query when revision unchanged,
    // and invalidates + re-queries when a concurrent literature write happens.
    const spyRead = vi.fn((title: string) =>
      app.importSessions.fileItems.read<PossibleDuplicateCandidateQueryResult>({
        kind: "possible-duplicate-candidates",
        title,
      }),
    );
    const spyRevision = vi.fn(() =>
      app.importSessions.fileItems.read<number>({
        kind: "possible-duplicate-revision",
      }),
    );
    const prefetchedService = new PossibleDuplicateService(
      spyRead,
      app.identity,
      spyRevision,
    );
    const probeMeta = metadata({
      title: "Solid electrolytes and their molecular structure",
      authors: [author("Jane Doe", "Doe")],
      publication_year: 2020,
    });
    const prefetched = await prefetchedService.prefetch(probeMeta, false);
    expect(prefetched).not.toBeNull();
    expect(spyRead).toHaveBeenCalledTimes(1);
    const reused = await prefetchedService.find(observation(probeMeta), false, {
      prefetched,
    });
    expect(reused.map((p) => p.literature_id)).toEqual([id(1)]);
    expect(spyRead).toHaveBeenCalledTimes(1);
    expect(spyRevision).toHaveBeenCalledTimes(1);

    // Concurrent write bumps revision -> prefetch is invalidated and re-queried.
    const concurrentMeta = metadata({
      title: "Concurrent acoustic metamaterial wave propagation study",
      authors: [author("Sam Park", "Park")],
      publication_year: 2025,
    });
    const stalePrefetch = await prefetchedService.prefetch(
      concurrentMeta,
      false,
    );
    expect(stalePrefetch).not.toBeNull();
    await app.database.putLiterature(
      parseLiterature({
        literature_id: id(7),
        meta_literature_id: randomUUID(),
        version_role: "other",
        status: "UNREVIEWED",
        metadata: {
          ...EMPTY_METADATA,
          title: "Concurrent acoustic metamaterial wave propagation studies",
          authors: [author("Sam Park", "Park")],
          publication_year: 2025,
        },
      }),
    );
    const refreshed = await prefetchedService.find(
      observation(concurrentMeta),
      false,
      { prefetched: stalePrefetch },
    );
    expect(refreshed.map((p) => p.literature_id)).toEqual([id(7)]);

    // 3. Same-batch two papers with nearly identical titles and no identifiers:
    // paper 2 must detect paper 1 admitted earlier in the same batch.
    const batch = await app.importSessions.create(
      { format: "records", source: null, scope: "Same-batch duplicates" },
      { kind: "local", origin: "cli" },
    );
    const records = [
      {
        external_id: "rec-1",
        metadata: {
          ...EMPTY_METADATA,
          title: "Batch amorphous silicon thin film photovoltaic efficiency",
          authors: [author("Nora Wu", "Wu")],
          publication_year: 2025,
        },
        source_type: null,
        groups: [],
        user_tags: [],
        files: [],
        annotations: [],
      },
      {
        external_id: "rec-2",
        metadata: {
          ...EMPTY_METADATA,
          title: "Batch amorphous silicon thin film photovoltaic efficiencys",
          authors: [author("Nora Wu", "Wu")],
          publication_year: 2025,
        },
        source_type: null,
        groups: [],
        user_tags: [],
        files: [],
        annotations: [],
      },
    ];
    await app.importSessions.putData(batch.batch_id, 0, {
      records,
      groups: [],
    });
    await app.importSessions.confirm(batch.batch_id);
    const items = await app.importSessions.items(batch.batch_id);
    expect(items.items).toHaveLength(2);
    const second = items.items.find(
      (i) => i.title === records[1]!.metadata.title,
    );
    const first = items.items.find(
      (i) => i.title === records[0]!.metadata.title,
    );
    expect(first?.possible_duplicates).toEqual([]);
    expect(second?.possible_duplicates).toHaveLength(1);
    expect(second?.possible_duplicates[0]?.title).toBe(
      records[0]!.metadata.title,
    );
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it("decodes HTML entities in titles, unifies hyphen/punctuation variants in surnames, and excludes Part siblings and asymmetric notice prefixes", () => {
  // 1. HTML entities (&lt;i&gt;, &lt;sub&gt;, &amp;, &#39;) decode before tag stripping.
  expect(
    findPossibleDuplicates(
      metadata({
        title:
          "&lt;i&gt;In situ&lt;/i&gt; synthesis &amp; stability of H&lt;sub&gt;2&lt;/sub&gt;O&#39;s dimer",
        authors: [author("Jane Doe", "Doe")],
        publication_year: 2024,
      }),
      [
        paper(10, {
          title:
            "<i>In situ</i> synthesis & stability of H<sub>2</sub>O's dimer",
          authors: [author("Jane Doe", "Doe")],
          publication_year: 2024,
        }),
      ],
    ),
  ).toMatchObject([{ literature_id: id(10), similarity: 1 }]);

  // Mathematical inequalities with &lt; / &gt; do not swallow inner words.
  expect(
    findPossibleDuplicates(
      metadata({
        title: "Phase transitions at T &lt; 300 K and p &gt; 1 GPa",
        authors: [author("Jane Doe", "Doe")],
        publication_year: 2024,
      }),
      [
        paper(11, {
          title: "Phase transitions at T < 300 K and p > 1 GPa",
          authors: [author("Jane Doe", "Doe")],
          publication_year: 2024,
        }),
      ],
    ),
  ).toMatchObject([{ literature_id: id(11), similarity: 1 }]);

  // 2. First-author surnames unify U+2010 hyphen, en-dash, ASCII hyphen, apostrophe, and spaces.
  expect(
    findPossibleDuplicates(
      metadata({
        title: "Nitration kinetics of energetic azoles in sulfuric acid",
        authors: [author("Maria García\u2010López", "García\u2010López")],
        publication_year: 2023,
      }),
      [
        paper(12, {
          title: "Nitration kinetics of energetic azoles in sulfuric acid",
          authors: [author("Maria García-López", "García-López")],
          publication_year: 2023,
        }),
        paper(13, {
          title: "Nitration kinetics of energetic azoles in sulfuric acid",
          authors: [author("Maria García López", "García López")],
          publication_year: 2023,
        }),
      ],
    ).map((p) => p.literature_id),
  ).toEqual([id(12), id(13)]);

  // 3. Part I vs Part II (Roman & Arabic, and Chinese 第1部分 vs 第2部分) are NOT duplicates.
  expect(
    findPossibleDuplicates(
      metadata({
        title: "Molecular Rearrangements in Energetic Heterocycles: Part II",
        authors: [author("Jane Doe", "Doe")],
        publication_year: 2023,
      }),
      [
        paper(14, {
          title: "Molecular Rearrangements in Energetic Heterocycles: Part I",
          authors: [author("Jane Doe", "Doe")],
          publication_year: 2023,
        }),
        paper(15, {
          title: "Molecular Rearrangements in Energetic Heterocycles: Part 1",
          authors: [author("Jane Doe", "Doe")],
          publication_year: 2023,
        }),
      ],
    ),
  ).toEqual([]);
  expect(
    findPossibleDuplicates(
      metadata({
        title: "高能含氮杂环化合物的热分解机理研究：第2部分",
        authors: [author("张伟", "张伟")],
        publication_year: 2023,
      }),
      [
        paper(16, {
          title: "高能含氮杂环化合物的热分解机理研究：第1部分",
          authors: [author("张伟", "张伟")],
          publication_year: 2023,
        }),
      ],
    ),
  ).toEqual([]);
  // Same ordinal in Roman vs Arabic ("Part II" vs "Part 2") IS still matched.
  expect(
    findPossibleDuplicates(
      metadata({
        title: "Molecular Rearrangements in Energetic Heterocycles: Part II",
        authors: [author("Jane Doe", "Doe")],
        publication_year: 2023,
      }),
      [
        paper(17, {
          title: "Molecular Rearrangements in Energetic Heterocycles: Part 2",
          authors: [author("Jane Doe", "Doe")],
          publication_year: 2023,
        }),
      ],
    ),
  ).toHaveLength(1);

  // 4. Asymmetric Correction / Erratum / Corrigendum / Addendum / Retraction prefixes
  // are NOT duplicates in either direction, while two copies of the notice still match.
  const originalTitle =
    "Palladium nanoparticles supported on graphene as catalysts for the dehydrogenative coupling of hydrosilanes and amines";
  for (const prefix of [
    "Correction: ",
    "Correction to: ",
    "Author Correction: ",
    "Erratum: ",
    "Corrigendum to ",
    "Addendum: ",
    "Retraction Note: ",
  ]) {
    expect(
      findPossibleDuplicates(
        metadata({
          title: `${prefix}${originalTitle}`,
          authors: [author("Jane Doe", "Doe")],
          publication_year: 2023,
        }),
        [
          paper(18, {
            title: originalTitle,
            authors: [author("Jane Doe", "Doe")],
            publication_year: 2023,
          }),
        ],
      ),
    ).toEqual([]);
    expect(
      findPossibleDuplicates(
        metadata({
          title: originalTitle,
          authors: [author("Jane Doe", "Doe")],
          publication_year: 2023,
        }),
        [
          paper(19, {
            title: `${prefix}${originalTitle}`,
            authors: [author("Jane Doe", "Doe")],
            publication_year: 2023,
          }),
        ],
      ),
    ).toEqual([]);
  }
  expect(
    findPossibleDuplicates(
      metadata({
        title: `Correction: ${originalTitle}`,
        authors: [author("Jane Doe", "Doe")],
        publication_year: 2023,
      }),
      [
        paper(20, {
          title: `Correction to: ${originalTitle}`,
          authors: [author("Jane Doe", "Doe")],
          publication_year: 2023,
        }),
      ],
    ),
  ).toHaveLength(1);
});

it("retrieves exact-title candidates even when BM25 OR ranks them past top 50 due to long full text", async () => {
  const home = await mkdtemp(
    join(tmpdir(), "sciretriever-possible-dup-exact-"),
  );
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  try {
    const targetId = id(999);
    const shortTitle = "Hydrogen peroxide";
    await app.database.putLiterature(
      parseLiterature({
        literature_id: targetId,
        meta_literature_id: id(1999),
        version_role: "published",
        status: "UNREVIEWED",
        metadata: {
          ...EMPTY_METADATA,
          title: shortTitle,
          authors: [author("Alice Chen", "Chen")],
          publication_year: 2021,
          publication_form: "journal-article",
          identifiers: [{ namespace: "doi", value: "10.5555/exact-target" }],
        },
      }),
    );
    // Insert 70 distracting papers with short titles containing the same words
    // and give the exact-title target a huge content_body so BM25 OR buries it
    // well below rank 50.
    for (let i = 1; i <= 70; i++) {
      await app.database.putLiterature(
        parseLiterature({
          literature_id: id(i),
          meta_literature_id: id(1000 + i),
          version_role: "published",
          status: "UNREVIEWED",
          metadata: {
            ...EMPTY_METADATA,
            title: `Hydrogen peroxide catalyst variant ${i}`,
            authors: [author(`Other Author ${i}`, `Author${i}`)],
            publication_year: 2021,
          },
        }),
      );
    }
    const raw = new DatabaseSync(join(home, "catalog.sqlite"));
    try {
      raw
        .prepare(
          "UPDATE literature_search_fts SET content_body=? WHERE literature_id=?",
        )
        .run("filler ".repeat(4000), targetId);
      // Verify the old BM25 OR top-50 query actually misses the target.
      const orQuery = buildPossibleDuplicateTitleQuery(shortTitle)!;
      const orTop50 = raw
        .prepare(
          "SELECT literature_id FROM literature_search_fts WHERE literature_search_fts MATCH ? ORDER BY bm25(literature_search_fts), literature_id LIMIT 50",
        )
        .all(orQuery)
        .map((r) => String(r.literature_id));
      expect(orTop50).not.toContain(targetId);
    } finally {
      raw.close();
    }

    const result = (await app.importSessions.fileItems.read({
      kind: "possible-duplicate-candidates",
      title: shortTitle,
    })) as PossibleDuplicateCandidateQueryResult;
    expect(result.candidates.map((c) => c.literature_id)).toContain(targetId);

    // Bounded FTS scan cap: when the exact-title target sits after a small
    // injected scan limit (and is also buried past BM25 top 50), the exact
    // subquery stops at the cap and still returns bounded candidates cleanly.
    const lateTargetId = id(998);
    await app.database.putLiterature(
      parseLiterature({
        literature_id: lateTargetId,
        meta_literature_id: id(1998),
        version_role: "published",
        status: "UNREVIEWED",
        metadata: {
          ...EMPTY_METADATA,
          title: shortTitle,
          authors: [author("Late Author", "Author")],
          publication_year: 2021,
          publication_form: "journal-article",
        },
      }),
    );
    const rawBound = new DatabaseSync(join(home, "catalog.sqlite"));
    try {
      rawBound
        .prepare(
          "UPDATE literature_search_fts SET content_body=? WHERE literature_id=?",
        )
        .run("filler ".repeat(4000), lateTargetId);
      // Mark retrieval_changes as processed so the lag fallback does not mask
      // the exact-title FTS scan cap.
      rawBound.exec(
        "UPDATE retrieval_change_state SET processed_position=coalesce((SELECT max(position) FROM retrieval_changes),0) WHERE singleton=1",
      );
      const capped = queryPossibleDuplicateCandidates(rawBound, shortTitle, 5);
      expect(capped.candidates.length).toBeGreaterThan(0);
      expect(capped.candidates.map((c) => c.literature_id)).not.toContain(
        lateTargetId,
      );
      const uncapped = queryPossibleDuplicateCandidates(
        rawBound,
        shortTitle,
        POSSIBLE_DUPLICATE_EXACT_FTS_SCAN_LIMIT,
      );
      expect(uncapped.candidates.map((c) => c.literature_id)).toContain(
        lateTargetId,
      );
    } finally {
      rawBound.close();
    }
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
