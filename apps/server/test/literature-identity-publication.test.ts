import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  canonicalJsonBytes,
  parseLiterature,
  parseMetadataObservation,
  sha256,
  type LiteratureMetadata,
} from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import {
  fallbackIdentityKey,
  fallbackIdentitySha256,
} from "../src/literature/identity-rules.js";
import { buildPossibleDuplicateExactTitleQueries } from "../src/literature/possible-duplicate-query.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import { id, lit, setup } from "./content-fixture.js";

const metadata = (
  title: string,
  identifiers: readonly { namespace: string; value: string }[] = [],
  overrides: Partial<LiteratureMetadata> = {},
): LiteratureMetadata => ({
  title,
  authors: [
    {
      kind: "person",
      display_name: "Ada Lovelace",
      given_name: "Ada",
      family_name: "Lovelace",
      orcid: null,
      affiliations: [],
    },
  ],
  abstract: null,
  publication_date: null,
  publication_year: 2026,
  publication_form: "journal-article" as const,
  article_kind: null,
  language: "en",
  venue: null,
  publisher: null,
  volume: null,
  issue: null,
  pages: null,
  identifiers,
  keywords: [],
  subject_terms: [],
  ...overrides,
});

function observation(
  n: number,
  options: {
    kind?: "metadata-provider" | "user";
    provider?: string;
    record?: string | null;
    title?: string;
    identifiers?: readonly { namespace: string; value: string }[];
    role?: "published" | "accepted-manuscript" | "preprint" | "other";
    links?: readonly {
      record_id: string | null;
      identifiers: readonly { namespace: string; value: string }[];
    }[];
    metadata?: LiteratureMetadata;
  } = {},
) {
  const kind = options.kind ?? "metadata-provider";
  return parseMetadataObservation({
    source_type: null,
    source_type_mapping_version: null,
    observation_id: id(1_000 + n),
    provenance: {
      provenance_id: id(2_000 + n),
      source_kind: kind,
      source_name:
        options.provider ?? (kind === "user" ? "bibliographic-import" : "p"),
      source_record_id:
        options.record === undefined
          ? kind === "user"
            ? null
            : `record-${n}`
          : options.record,
      observed_at: `2026-09-11T00:${String(n).padStart(2, "0")}:00Z`,
      input_sha256: kind === "user" ? null : String(n).padStart(64, "0"),
      parameters_sha256: null,
    },
    metadata:
      options.metadata ??
      metadata(options.title ?? `Title ${n}`, options.identifiers ?? []),
    version_role: options.role ?? "published",
    version_links: options.links ?? [],
    declared_keywords: [],
    reference_texts: [],
    reference_count: null,
    cited_by_count: null,
    asset_hints: [],
  });
}

async function emptyApplication() {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-identity-complete-"));
  const app = await createApplication(home);
  return {
    home,
    app,
    close: async () => {
      await app.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

it("uses strict fallback identity and semantically deduplicates user imports", async () => {
  const env = await emptyApplication();
  try {
    const first = observation(1, {
      kind: "user",
      metadata: metadata("  Unicode   Identity  "),
    });
    const created = await env.app.identity.observe(first);
    expect(created).toMatchObject({ disposition: "accepted", created: true });
    if (created.disposition !== "accepted")
      throw new Error("unexpected result");
    const replay = parseMetadataObservation({
      ...first,
      observation_id: id(1_099),
      provenance: {
        ...first.provenance,
        provenance_id: id(2_099),
        observed_at: "2026-09-11T02:00:00Z",
      },
    });
    await expect(env.app.identity.observe(replay)).resolves.toEqual({
      disposition: "accepted",
      literature_id: created.literature_id,
      meta_literature_id: created.meta_literature_id,
      outcome: "matched",
      created: false,
    });
    expect(await env.app.observations.get(replay.observation_id)).toBeNull();
    const provider = observation(2, {
      title: "unicode identity",
      metadata: metadata("unicode identity"),
    });
    await expect(env.app.identity.observe(provider)).resolves.toEqual({
      disposition: "accepted",
      literature_id: created.literature_id,
      meta_literature_id: created.meta_literature_id,
      outcome: "matched",
      created: false,
    });
  } finally {
    await env.close();
  }
});

it("keeps provider record ownership scoped by provider", async () => {
  const env = await emptyApplication();
  try {
    const first = observation(10, {
      provider: "alpha",
      record: "shared",
      identifiers: [{ namespace: "doi", value: "10.1000/provider-owner" }],
    });
    const created = await env.app.identity.observe(first);
    if (created.disposition !== "accepted")
      throw new Error("unexpected result");
    const snapshot = observation(11, {
      provider: "alpha",
      record: "shared",
      metadata: metadata("Sparse provider snapshot", [], {
        authors: [],
        publication_year: null,
        publication_form: null,
        article_kind: null,
      }),
    });
    await expect(env.app.identity.observe(snapshot)).resolves.toEqual({
      disposition: "accepted",
      literature_id: created.literature_id,
      meta_literature_id: created.meta_literature_id,
      outcome: "matched",
      created: false,
    });
    const otherProvider = observation(12, {
      provider: "beta",
      record: "shared",
      metadata: metadata("Independent provider snapshot", [], {
        authors: [],
        publication_year: null,
        publication_form: null,
        article_kind: null,
      }),
    });
    const independent = await env.app.identity.observe(otherProvider);
    expect(independent).toMatchObject({
      disposition: "accepted",
      created: true,
    });
    if (independent.disposition !== "accepted")
      throw new Error("unexpected result");
    expect(independent.literature_id).not.toBe(created.literature_id);
  } finally {
    await env.close();
  }
});

it("fails closed on stable identity ambiguity without retaining a partial observation", async () => {
  const env = await emptyApplication();
  try {
    const doi = { namespace: "doi", value: "10.1000/ambiguous" };
    for (const n of [20, 21])
      await env.app.database.putLiterature(
        parseLiterature({
          ...FIXTURE_LITERATURE,
          literature_id: id(3_000 + n),
          meta_literature_id: id(4_000 + n),
          metadata: metadata(`Ambiguous ${n}`, [doi]),
        }),
      );
    const incoming = observation(22, { identifiers: [doi] });
    await expect(env.app.identity.observe(incoming)).resolves.toEqual({
      disposition: "rejected",
      reason: "stable-identifier-ambiguity",
    });
    expect(await env.app.observations.get(incoming.observation_id)).toBeNull();
  } finally {
    await env.close();
  }
});

it("atomically merges two existing MetaLiteratures through one explicit provider link", async () => {
  const env = await emptyApplication();
  try {
    const a = observation(30, {
      record: "a",
      role: "preprint",
      identifiers: [{ namespace: "doi", value: "10.1000/version-a" }],
    });
    const b = observation(31, {
      record: "b",
      role: "published",
      identifiers: [{ namespace: "doi", value: "10.1000/version-b" }],
    });
    const acceptedA = await env.app.identity.observe(a);
    const acceptedB = await env.app.identity.observe(b);
    if (
      acceptedA.disposition !== "accepted" ||
      acceptedB.disposition !== "accepted"
    )
      throw new Error("unexpected result");
    const oldMeta = (await env.app.database.getLiterature(
      acceptedA.literature_id,
    ))!.meta_literature_id;
    const targetMeta = (await env.app.database.getLiterature(
      acceptedB.literature_id,
    ))!.meta_literature_id;
    const linking = observation(32, {
      record: "a-next",
      role: "preprint",
      identifiers: [{ namespace: "doi", value: "10.1000/version-a" }],
      links: [
        {
          record_id: "b",
          identifiers: [{ namespace: "doi", value: "10.1000/version-b" }],
        },
      ],
    });
    await expect(env.app.identity.observe(linking)).resolves.toEqual({
      disposition: "accepted",
      literature_id: acceptedA.literature_id,
      meta_literature_id: targetMeta,
      outcome: "matched",
      created: false,
    });
    expect(
      (await env.app.database.getLiterature(acceptedA.literature_id))!
        .meta_literature_id,
    ).toBe(targetMeta);
    const detail = await env.app.library.detail(acceptedB.literature_id);
    expect(detail.meta_literature.representative_literature_id).toBe(
      acceptedB.literature_id,
    );
    expect(
      detail.other_versions.map((item) => item.literature.literature_id),
    ).toEqual([acceptedA.literature_id]);
    const raw = new DatabaseSync(join(env.home, "catalog.sqlite"));
    try {
      expect(
        raw
          .prepare("SELECT 1 FROM meta_literatures WHERE meta_literature_id=?")
          .get(oldMeta),
      ).toBeUndefined();
    } finally {
      raw.close();
    }
  } finally {
    await env.close();
  }
});

it("validates changed observation fields again within a segment", async () => {
  const env = await emptyApplication();
  try {
    const first = observation(41);
    const input = { ...first, metadata: { ...first.metadata } };
    await expect(
      env.app.database.writeMetadataSegment(async () => {
        expect(await env.app.identity.observe(input)).toMatchObject({
          outcome: "created",
        });
        input.metadata.title = "changed\u0000title";
        await env.app.identity.observe(input);
      }),
    ).rejects.toThrow("contract validation failed");
    expect(
      await env.app.database.getObservation(first.observation_id),
    ).toBeNull();
    input.metadata.title = first.metadata.title;
    const retry = await env.app.database.writeMetadataSegment(() =>
      env.app.identity.observe(input),
    );
    expect(retry).toMatchObject({ outcome: "created" });
  } finally {
    await env.close();
  }
});

it("rolls back the observation and projection when the identity CAS is stale", async () => {
  const env = await emptyApplication();
  try {
    await env.app.database.putLiterature(FIXTURE_LITERATURE);
    const incoming = observation(40, {
      identifiers: [
        { namespace: "doi", value: "10.5555/sciretriever.fixture" },
      ],
    });
    const before = await env.app.database.getLiterature(
      FIXTURE_LITERATURE.literature_id,
    );
    const changed = parseLiterature({
      ...before!,
      metadata: { ...before!.metadata, title: "Must roll back" },
    });
    const metadataSha256 = await sha256(canonicalJsonBytes(changed.metadata));
    await expect(
      env.app.database.publishIdentityObservation({
        literatures: [
          {
            literature: changed,
            metadata_revision: 2,
            metadata_sha256: metadataSha256,
            fallback_identity_sha256: null,
            field_states: [],
          },
        ],
        meta_literatures: [],
        observation: {
          literature_id: changed.literature_id,
          observation: incoming,
          user_semantic_sha256: null,
        },
        expected_literatures: [
          {
            literature_id: changed.literature_id,
            meta_literature_id: changed.meta_literature_id,
            metadata_revision: 2,
            metadata_sha256: metadataSha256,
          },
        ],
        expected_meta_literatures: [],
        retired_meta_literature_ids: [],
        clear_automatic_pdf_exhaustion_for: [],
      }),
    ).rejects.toThrow();
    expect(await env.app.database.getLiterature(changed.literature_id)).toEqual(
      before,
    );
    expect(await env.app.observations.get(incoming.observation_id)).toBeNull();
  } finally {
    await env.close();
  }
});

it("projects provider metadata independently of stored PDF material", async () => {
  const env = await setup();
  try {
    const before = await env.app.library.detail(lit);
    const incoming = observation(50, {
      title: "Provider replacement",
      identifiers: [
        { namespace: "doi", value: "10.5555/sciretriever.fixture" },
      ],
    });
    await expect(env.app.identity.observe(incoming)).resolves.toEqual({
      disposition: "accepted",
      literature_id: lit,
      meta_literature_id: FIXTURE_LITERATURE.meta_literature_id,
      outcome: "enriched",
      created: false,
    });
    const after = await env.app.library.detail(lit);
    expect(after.literature.metadata.title).toBe("Provider replacement");
    expect(after.primary_pdf).toEqual(before.primary_pdf);
    expect(after.metadata_revision).toBe(before.metadata_revision + 1);
    expect(after).not.toHaveProperty("content");
    expect(after.literature.status).toBe("ASSET_READY");
    expect(
      (await env.app.observations.get(incoming.observation_id))!.literature_id,
    ).toBe(lit);
  } finally {
    await env.close();
  }
});

it("matches an identifier-less observation against a DOI-bearing literature via strict fallback key, including pre-existing unindexed DOI rows", async () => {
  const env = await emptyApplication();
  try {
    const title =
      "Thermal decomposition of energetic tetrazine salts under confinement";
    const withDoi = observation(31, {
      provider: "crossref",
      record: "doi-1",
      metadata: metadata(title, [
        { namespace: "doi", value: "10.5555/fallback-hole" },
      ]),
    });
    const created = await env.app.identity.observe(withDoi);
    expect(created).toMatchObject({ disposition: "accepted", created: true });
    if (created.disposition !== "accepted")
      throw new Error("unexpected result");

    // 1. Newly written DOI literature is indexed in literature_fallback_identity_indexes.
    const withoutDoi = observation(32, {
      kind: "user",
      metadata: metadata(title.toUpperCase(), [], {
        venue: "Journal of Energetic Materials",
      }),
    });
    await expect(env.app.identity.preview(withoutDoi)).resolves.toEqual({
      disposition: "matched",
      literature_id: created.literature_id,
      reason: null,
    });
    const matched = await env.app.identity.observe(withoutDoi);
    expect(matched).toEqual({
      disposition: "accepted",
      literature_id: created.literature_id,
      meta_literature_id: created.meta_literature_id,
      outcome: "enriched",
      created: false,
    });
    const updated = await env.app.database.getLiterature(created.literature_id);
    expect(updated?.metadata.identifiers).toEqual([
      { namespace: "doi", value: "10.5555/fallback-hole" },
    ]);
    expect(updated?.metadata.venue).toBe("Journal of Energetic Materials");

    // 2. Simulate a pre-existing catalog row with a DOI that had no row in
    // literature_fallback_identity_indexes (written before this fix).
    const raw = new DatabaseSync(join(env.home, "catalog.sqlite"));
    try {
      raw
        .prepare(
          "DELETE FROM literature_fallback_identity_indexes WHERE literature_id=?",
        )
        .run(created.literature_id);
    } finally {
      raw.close();
    }
    const legacyIncoming = observation(33, {
      kind: "user",
      metadata: metadata(title, [], { publisher: "Synthetic Press" }),
    });
    await expect(env.app.identity.preview(legacyIncoming)).resolves.toEqual({
      disposition: "matched",
      literature_id: created.literature_id,
      reason: null,
    });
    await expect(env.app.identity.observe(legacyIncoming)).resolves.toEqual({
      disposition: "accepted",
      literature_id: created.literature_id,
      meta_literature_id: created.meta_literature_id,
      outcome: "enriched",
      created: false,
    });
  } finally {
    await env.close();
  }
});

it("bounds fallback_title_match on FTS hits before outer year/form filtering", async () => {
  const env = await emptyApplication();
  try {
    // Insert 12 earlier FTS rows matching "synthesis" with a different year
    // (2020) so an inner FTS LIMIT 5 stops before reaching the 13th row even
    // though none of the first 5 pass the outer publication_year=2026 filter.
    for (let i = 1; i <= 12; i++) {
      await env.app.database.putLiterature(
        parseLiterature({
          literature_id: id(800 + i),
          meta_literature_id: id(900 + i),
          version_role: "published",
          status: "UNREVIEWED",
          metadata: metadata(
            `Synthesis of energetic compound variant ${i}`,
            [{ namespace: "doi", value: `10.5555/synth-other-${i}` }],
            { publication_year: 2020 },
          ),
        }),
      );
    }
    const targetId = id(899);
    const targetMeta = metadata(
      "Synthesis",
      [{ namespace: "doi", value: "10.5555/synth-target" }],
      { publication_year: 2026 },
    );
    await env.app.database.putLiterature(
      parseLiterature({
        literature_id: targetId,
        meta_literature_id: id(999),
        version_role: "published",
        status: "UNREVIEWED",
        metadata: targetMeta,
      }),
    );
    const raw = new DatabaseSync(join(env.home, "catalog.sqlite"));
    try {
      raw
        .prepare(
          "DELETE FROM literature_fallback_identity_indexes WHERE literature_id=?",
        )
        .run(targetId);
    } finally {
      raw.close();
    }

    const fallbackHash = await fallbackIdentitySha256(
      fallbackIdentityKey(targetMeta)!,
    );
    const queries = buildPossibleDuplicateExactTitleQueries("Synthesis").map(
      (q) => ({ fts_query: q.ftsQuery, fts_exact: q.ftsExact }),
    );
    const capped = await env.app.database.readIdentity({
      observation_id: id(950),
      provider_record_key: null,
      stable_identifier_keys: [],
      fallback_identity_sha256: fallbackHash,
      fallback_title_match: {
        queries,
        publication_year: 2026,
        publication_form: "journal-article",
        scan_limit: 5,
      },
      user_observation_semantic_sha256: null,
      version_link_keys: [],
    });
    expect(capped.literatures).toEqual([]);

    const defaultBounded = await env.app.database.readIdentity({
      observation_id: id(951),
      provider_record_key: null,
      stable_identifier_keys: [],
      fallback_identity_sha256: fallbackHash,
      fallback_title_match: {
        queries,
        publication_year: 2026,
        publication_form: "journal-article",
      },
      user_observation_semantic_sha256: null,
      version_link_keys: [],
    });
    expect(defaultBounded.literatures.map((l) => l.literature_id)).toEqual([
      targetId,
    ]);
  } finally {
    await env.close();
  }
});
