import { expect, it } from "vitest";
import {
  MetadataService,
  OpenAlexRestAdapter,
  topicSearchQuery,
} from "../src/index.js";
import {
  IntakeRecognitionService,
  metadataRecognitionSources,
} from "../src/literature/intake-recognition.js";

const work = (id: string, title: string) => ({
  id: `https://openalex.org/${id}`,
  doi: `https://doi.org/10.1000/${id}`,
  title,
  publication_year: 2026,
  publication_date: "2026-09-11",
  type: "article",
  language: "en",
  primary_location: { source: { display_name: "OpenAlex Journal" } },
  biblio: { volume: "1", issue: "2", first_page: "1", last_page: "5" },
  authorships: [
    {
      author: {
        display_name: "Ada Lovelace",
        orcid: "https://orcid.org/0000-0002-1825-0097",
      },
    },
  ],
  concepts: [{ display_name: "quantum" }],
  abstract_inverted_index: { dots: [1], Quantum: [0], glow: [2] },
  referenced_works: ["https://openalex.org/W2"],
  cited_by_count: 4,
  best_oa_location: { pdf_url: "https://repository.example/openalex.pdf" },
});

it("maps OpenAlex works pages, cursor tokens and DOI lookup", async () => {
  const calls: string[] = [];
  const adapter = new OpenAlexRestAdapter({
    origin: "https://api.openalex.test",
    pageSize: 1,
    observationId: (() => {
      let i = 0;
      return () => `00000000-0000-4000-8700-${String(++i).padStart(12, "0")}`;
    })(),
    provenanceId: (() => {
      let i = 0;
      return () => `00000000-0000-4000-8800-${String(++i).padStart(12, "0")}`;
    })(),
    clock: () => "2026-09-11T00:00:00Z",
    transport: {
      async request(url) {
        calls.push(url);
        if (new URL(url).pathname !== "/works") return work("W1", "Lookup");
        return calls.length === 1
          ? { results: [work("W1", "First")], meta: { next_cursor: "next" } }
          : { results: [work("W2", "Second")], meta: { next_cursor: null } };
      },
    },
  });
  const result = await new MetadataService({
    topic_search_ports: [adapter],
  }).searchTopicProvider("openalex", topicSearchQuery("quantum"), 10);
  expect(result.outcome).toBe("EXHAUSTED");
  expect(result.observations.map((item) => item.metadata.title)).toEqual([
    "First",
    "Second",
  ]);
  // What is found comes with its abstract, not to be asked for again.
  expect(result.observations[0]?.metadata.abstract).toBe("Quantum dots glow");
  expect(result.observations[0]?.metadata.identifiers[0]).toEqual({
    namespace: "doi",
    value: "10.1000/w1",
  });
  expect(result.observations[0]?.asset_hints[0]?.media_type).toBe(
    "application/pdf",
  );
  expect(new URL(calls[1]!).searchParams.get("cursor")).toBe("next");
  const lookup = await new MetadataService({ lookup_ports: [adapter] }).lookup({
    provider_name: "openalex",
    key: { record_id: "W1", identifiers: [] },
    scan_limit: 1,
  });
  expect(lookup.observations[0]?.metadata.title).toBe("Lookup");
});

it("queries OpenAlex outgoing and incoming citation relations", async () => {
  const anchor = work("W1", "Anchor");
  const target = work("W2", "Referenced");
  const calls: string[] = [];
  const adapter = new OpenAlexRestAdapter({
    origin: "https://api.openalex.test",
    pageSize: 2,
    observationId: (() => {
      let i = 0;
      return () => `00000000-0000-4000-8900-${String(++i).padStart(12, "0")}`;
    })(),
    provenanceId: () => "00000000-0000-4000-8a00-000000000001",
    clock: () => "2026-09-11T00:00:00Z",
    transport: {
      async request(url) {
        calls.push(url);
        const parsed = new URL(url);
        if (parsed.pathname === "/works/W1")
          return { ...anchor, referenced_works: ["https://openalex.org/W2"] };
        if (parsed.searchParams.get("filter") === "cites:W1")
          return { results: [target], meta: { next_cursor: null } };
        throw new Error(`unexpected OpenAlex fixture request: ${url}`);
      },
    },
  });
  const service = new MetadataService({
    reference_query_ports: [adapter],
  });
  const result = await service.queryReferencesProvider(
    { direction: "both", providers: [] },
    "openalex",
    [{ record_id: "https://openalex.org/W1", identifiers: [] }],
    10,
  );
  expect(result.outcome).toBe("EXHAUSTED");
  expect(result.relations).toHaveLength(2);
  expect(result.relations[0]?.citing.record_id).toBe("https://openalex.org/W1");
  expect(result.relations[0]?.cited.record_id).toBe("https://openalex.org/W2");
  expect(result.relations[1]?.citing.record_id).toBe("https://openalex.org/W2");
  expect(result.relations[1]?.cited.record_id).toBe("https://openalex.org/W1");
  expect(calls.some((url) => new URL(url).searchParams.has("filter"))).toBe(
    true,
  );
});

it("supports DOI outgoing queries, continues cited-by cursors and removes overlapping self edges", async () => {
  const calls: string[] = [];
  const adapter = new OpenAlexRestAdapter({
    origin: "https://api.openalex.test",
    pageSize: 1,
    observationId: (() => {
      let i = 0;
      return () => `00000000-0000-4000-8d00-${String(++i).padStart(12, "0")}`;
    })(),
    provenanceId: () => "00000000-0000-4000-8e00-000000000001",
    clock: () => "2026-09-11T00:00:00Z",
    transport: {
      async request(url) {
        calls.push(url);
        const parsed = new URL(url);
        if (
          parsed.pathname.includes("doi%3A") ||
          parsed.pathname.includes("doi:")
        )
          return {
            ...work("W1", "DOI anchor"),
            doi: "https://doi.org/10.1000/anchor",
            referenced_works: ["https://openalex.org/W9"],
          };
        const cursor = parsed.searchParams.get("cursor");
        return cursor === "*"
          ? {
              results: [
                {
                  ...work("W2", "Overlapping"),
                  doi: "https://doi.org/10.1000/anchor",
                },
              ],
              meta: { next_cursor: "two" },
            }
          : {
              results: [work("W3", "Citing")],
              meta: { next_cursor: null },
            };
      },
    },
  });
  const service = new MetadataService({ reference_query_ports: [adapter] });
  const outgoing = await service.queryReferencesProvider(
    { direction: "references", providers: [] },
    "openalex",
    [
      {
        record_id: null,
        identifiers: [{ namespace: "doi", value: "10.1000/anchor" }],
      },
    ],
    10,
  );
  expect(outgoing.outcome).toBe("EXHAUSTED");
  expect(outgoing.relations).toHaveLength(1);
  expect(decodeURIComponent(new URL(calls[0]!).pathname)).toBe(
    "/works/doi:10.1000/anchor",
  );

  calls.length = 0;
  const incoming = await service.queryReferencesProvider(
    { direction: "cited-by", providers: [] },
    "openalex",
    [
      {
        record_id: "https://openalex.org/W1",
        identifiers: [{ namespace: "doi", value: "10.1000/anchor" }],
      },
    ],
    10,
  );
  expect(incoming.outcome).toBe("EXHAUSTED");
  expect(incoming.relations).toHaveLength(1);
  expect(incoming.relations[0]?.citing.record_id).toBe(
    "https://openalex.org/W3",
  );
  expect(calls.map((url) => new URL(url).searchParams.get("cursor"))).toEqual([
    "*",
    "two",
  ]);
});

it("fails an OpenAlex cited-by page that replays its cursor", async () => {
  const adapter = new OpenAlexRestAdapter({
    origin: "https://api.openalex.test",
    pageSize: 1,
    transport: {
      async request() {
        return { results: [work("W2", "Replay")], meta: { next_cursor: "*" } };
      },
    },
  });
  const result = await new MetadataService({
    reference_query_ports: [adapter],
  }).queryReferencesProvider(
    { direction: "cited-by", providers: [] },
    "openalex",
    [{ record_id: "https://openalex.org/W1", identifiers: [] }],
    10,
  );
  expect(result.outcome).toBe("FAILED");
});

it("keeps concepts out of author keywords and filters level/score before taking the eight best subject terms", async () => {
  const adapter = new OpenAlexRestAdapter({
    origin: "https://api.openalex.test",
    transport: {
      request: async () => ({
        ...work("W3", "Scoped"),
        concepts: [
          { display_name: "broad", level: 0, score: 1 },
          { display_name: "weak", level: 3, score: 0.29 },
          { display_name: "unknown", level: 1 },
          ...Array.from({ length: 12 }, (_, i) => ({
            display_name: `field ${i}`,
            level: 2,
            score: 0.3 + i / 20,
          })),
        ],
      }),
    },
  });
  const result = await new MetadataService({ lookup_ports: [adapter] }).lookup({
    provider_name: "openalex",
    key: { record_id: "W3", identifiers: [] },
    scan_limit: 1,
  });
  expect(result.observations[0]?.metadata.keywords).toEqual([]);
  expect(result.observations[0]?.declared_keywords).toEqual([]);
  expect(result.observations[0]?.metadata.subject_terms).toEqual(
    Array.from({ length: 8 }, (_, i) => `field ${11 - i}`),
  );
});

it("bounds OpenAlex topic-search per_page by min(pageSize, remaining) without altering cited-by paging", async () => {
  const smallCalls: string[] = [];
  const smallAdapter = new OpenAlexRestAdapter({
    origin: "https://api.openalex.test",
    observationId: (() => {
      let i = 0;
      return () => `00000000-0000-4000-8b00-${String(++i).padStart(12, "0")}`;
    })(),
    provenanceId: () => "00000000-0000-4000-8c00-000000000001",
    clock: () => "2026-09-11T00:00:00Z",
    transport: {
      async request(url) {
        smallCalls.push(url);
        const perPage = Number(new URL(url).searchParams.get("per_page"));
        return {
          results: Array.from({ length: perPage }, (_, idx) =>
            work(`WS${idx + 1}`, `Small ${idx + 1}`),
          ),
          meta: { next_cursor: "next" },
        };
      },
    },
  });
  const smallResult = await new MetadataService({
    topic_search_ports: [smallAdapter],
  }).searchTopicProvider("openalex", topicSearchQuery("catalysis"), 5);
  expect(smallResult.outcome).toBe("SCAN_LIMIT_REACHED");
  expect(smallResult.raw_item_count).toBe(5);
  expect(smallCalls).toHaveLength(1);
  expect(new URL(smallCalls[0]!).searchParams.get("per_page")).toBe("5");

  const pagedCalls: string[] = [];
  const pagedAdapter = new OpenAlexRestAdapter({
    origin: "https://api.openalex.test",
    pageSize: 2,
    observationId: (() => {
      let i = 0;
      return () => `00000000-0000-4000-8f00-${String(++i).padStart(12, "0")}`;
    })(),
    provenanceId: () => "00000000-0000-4000-9000-000000000001",
    clock: () => "2026-09-11T00:00:00Z",
    transport: {
      async request(url) {
        pagedCalls.push(url);
        const pageIndex = pagedCalls.length;
        const perPage = Number(new URL(url).searchParams.get("per_page"));
        return {
          results: Array.from({ length: perPage }, (_, idx) =>
            work(`WP${pageIndex}_${idx + 1}`, `Page ${pageIndex} ${idx + 1}`),
          ),
          meta: { next_cursor: `cursor-${pageIndex + 1}` },
        };
      },
    },
  });
  const pagedResult = await new MetadataService({
    topic_search_ports: [pagedAdapter],
  }).searchTopicProvider("openalex", topicSearchQuery("catalysis"), 5);
  expect(pagedResult.outcome).toBe("SCAN_LIMIT_REACHED");
  expect(pagedResult.raw_item_count).toBe(5);
  expect(
    pagedCalls.map((url) => new URL(url).searchParams.get("per_page")),
  ).toEqual(["2", "2", "1"]);
  expect(
    pagedCalls.map((url) => new URL(url).searchParams.get("cursor")),
  ).toEqual(["*", "cursor-2", "cursor-3"]);

  // Cited-by pagination keeps full pageSize regardless of scan_limit.
  const citeCalls: string[] = [];
  const citeAdapter = new OpenAlexRestAdapter({
    origin: "https://api.openalex.test",
    pageSize: 2,
    observationId: () => "00000000-0000-4000-9100-000000000001",
    provenanceId: () => "00000000-0000-4000-9200-000000000001",
    clock: () => "2026-09-11T00:00:00Z",
    transport: {
      async request(url) {
        citeCalls.push(url);
        return { results: [work("W2", "Citing")], meta: { next_cursor: null } };
      },
    },
  });
  const citeResult = await new MetadataService({
    reference_query_ports: [citeAdapter],
  }).queryReferencesProvider(
    { direction: "cited-by", providers: [] },
    "openalex",
    [{ record_id: "https://openalex.org/W1", identifiers: [] }],
    1,
  );
  expect(citeResult.raw_item_count).toBe(1);
  expect(new URL(citeCalls[0]!).searchParams.get("per_page")).toBe("2");
});

it("translates arXiv identifiers (new, old, and versioned) into DataCite DOI lookups, marks arXiv-DOI records as preprints, and puts published ids.arxiv into version_links", async () => {
  const calls: string[] = [];
  const adapter = new OpenAlexRestAdapter({
    origin: "https://api.openalex.test",
    observationId: (() => {
      let i = 0;
      return () => `00000000-0000-4000-9300-${String(++i).padStart(12, "0")}`;
    })(),
    provenanceId: () => "00000000-0000-4000-9400-000000000001",
    clock: () => "2026-09-11T00:00:00Z",
    transport: {
      async request(url) {
        calls.push(url);
        const decodedPath = decodeURIComponent(new URL(url).pathname);
        if (decodedPath === "/works/doi:10.48550/arxiv.2009.06819")
          return {
            ...work("W2009", "MatScIE synthetic title"),
            doi: "https://doi.org/10.48550/arXiv.2009.06819",
            ids: {
              openalex: "https://openalex.org/W2009",
              doi: "https://doi.org/10.48550/arXiv.2009.06819",
              arxiv: "https://arxiv.org/abs/2009.06819",
            },
          };
        if (decodedPath === "/works/doi:10.48550/arxiv.hep-th/9901001")
          return {
            ...work("W9901", "Legacy arXiv synthetic title"),
            doi: "https://doi.org/10.48550/arxiv.hep-th/9901001",
          };
        if (decodedPath === "/works/doi:10.48550/arxiv.2107.14449")
          return {
            ...work("W2107", "Published arXiv synthetic title"),
            doi: "https://doi.org/10.1007/978-3-030-87592-3_5",
            ids: {
              openalex: "https://openalex.org/W2107",
              doi: "https://doi.org/10.1007/978-3-030-87592-3_5",
              arxiv: "https://arxiv.org/abs/2107.14449",
            },
          };
        if (decodedPath === "/works/pmid:12345678")
          return {
            ...work("WPM", "PubMed synthetic title"),
            doi: "https://doi.org/10.1000/pubmed-paper",
          };
        throw new Error(`unexpected OpenAlex lookup: ${url}`);
      },
    },
  });
  const service = new MetadataService({
    lookup_ports: [adapter],
    topic_search_ports: [adapter],
  });

  for (const raw of ["2009.06819", "2009.06819v2"]) {
    const res = await service.lookup({
      provider_name: "openalex",
      key: {
        record_id: null,
        identifiers: [{ namespace: "arxiv", value: raw }],
      },
      scan_limit: 1,
    });
    expect(res.outcome).toBe("SCAN_LIMIT_REACHED");
    const obs = res.observations[0]!;
    expect(obs.version_role).toBe("preprint");
    expect(obs.asset_hints[0]?.version_role).toBe("preprint");
    expect(obs.metadata.identifiers).toEqual([
      { namespace: "doi", value: "10.48550/arxiv.2009.06819" },
      { namespace: "arxiv", value: "2009.06819" },
    ]);
    expect(obs.version_links).toEqual([]);
  }

  for (const raw of ["hep-th/9901001", "hep-th/9901001v1"]) {
    const res = await service.lookup({
      provider_name: "openalex",
      key: {
        record_id: null,
        identifiers: [{ namespace: "arxiv", value: raw }],
      },
      scan_limit: 1,
    });
    expect(res.outcome).toBe("SCAN_LIMIT_REACHED");
    const obs = res.observations[0]!;
    expect(obs.version_role).toBe("preprint");
    expect(obs.metadata.identifiers).toEqual([
      { namespace: "doi", value: "10.48550/arxiv.hep-th/9901001" },
      { namespace: "arxiv", value: "hep-th/9901001" },
    ]);
    expect(obs.version_links).toEqual([]);
  }

  const publishedLookup = await service.lookup({
    provider_name: "openalex",
    key: {
      record_id: null,
      identifiers: [{ namespace: "arxiv", value: "2107.14449" }],
    },
    scan_limit: 1,
  });
  const pubObs = publishedLookup.observations[0]!;
  expect(pubObs.version_role).toBe("published");
  expect(pubObs.asset_hints[0]?.version_role).toBe("published");
  expect(pubObs.metadata.identifiers).toEqual([
    { namespace: "doi", value: "10.1007/978-3-030-87592-3_5" },
  ]);
  expect(pubObs.version_links).toEqual([
    {
      record_id: null,
      identifiers: [{ namespace: "arxiv", value: "2107.14449" }],
    },
  ]);

  const pmidRes = await service.lookup({
    provider_name: "openalex",
    key: {
      record_id: null,
      identifiers: [{ namespace: "pmid", value: "12345678" }],
    },
    scan_limit: 1,
  });
  expect(pmidRes.observations[0]?.metadata.identifiers).toEqual([
    { namespace: "doi", value: "10.1000/pubmed-paper" },
  ]);

  expect(calls.map((u) => new URL(u).pathname)).toEqual([
    "/works/doi%3A10.48550%2Farxiv.2009.06819",
    "/works/doi%3A10.48550%2Farxiv.2009.06819",
    "/works/doi%3A10.48550%2Farxiv.hep-th%2F9901001",
    "/works/doi%3A10.48550%2Farxiv.hep-th%2F9901001",
    "/works/doi%3A10.48550%2Farxiv.2107.14449",
    "/works/pmid%3A12345678",
  ]);

  // Step 2 intake recognition succeeds via OpenAlex arXiv lookup without falling through to step 3 search.
  calls.length = 0;
  const recognition = new IntakeRecognitionService(
    metadataRecognitionSources({
      service,
      lookup_selection: ["openalex"],
      topic_selection: ["openalex"],
      reference_selection: [],
    } as never),
  );
  const matched = await recognition.recognize(
    {
      identifiers: [{ namespace: "arxiv", value: "2009.06819" }],
      titles: ["MatScIE synthetic title"],
      text: "MatScIE synthetic title\nAda Lovelace 2026",
      corroboration: "MatScIE synthetic title\nAda Lovelace 2026",
      fallback: "MatScIE synthetic title",
    },
    new AbortController().signal,
  );
  expect(matched.recognition).toMatchObject({ state: "recognized", step: 2 });
  expect(matched.observation?.version_role).toBe("preprint");
  expect(matched.metadata.identifiers).toEqual([
    { namespace: "doi", value: "10.48550/arxiv.2009.06819" },
    { namespace: "arxiv", value: "2009.06819" },
  ]);
  expect(calls).toHaveLength(1);
  expect(new URL(calls[0]!).pathname).toBe(
    "/works/doi%3A10.48550%2Farxiv.2009.06819",
  );

  // Published work with publisher DOI + version_links arXiv passes all step 2 paths
  // (file recognize, named lookup 6.4.12, and recognizeByIdentifier).
  calls.length = 0;
  const publishedMatched = await recognition.recognize(
    {
      identifiers: [{ namespace: "arxiv", value: "2107.14449" }],
      titles: ["Published arXiv synthetic title"],
      text: "Published arXiv synthetic title\nAda Lovelace 2026",
      corroboration: "Published arXiv synthetic title\nAda Lovelace 2026",
      fallback: "Published arXiv synthetic title",
    },
    new AbortController().signal,
  );
  expect(publishedMatched.recognition).toMatchObject({
    state: "recognized",
    step: 2,
  });
  expect(publishedMatched.metadata.identifiers).toEqual([
    { namespace: "doi", value: "10.1007/978-3-030-87592-3_5" },
  ]);
  expect(publishedMatched.observation?.version_links).toEqual([
    {
      record_id: null,
      identifiers: [{ namespace: "arxiv", value: "2107.14449" }],
    },
  ]);
  expect(calls).toHaveLength(1);

  const namedMatched = await recognition.recognizeNamed(
    { identifier: { namespace: "arxiv", value: "2107.14449" } },
    publishedMatched.metadata,
    new AbortController().signal,
  );
  expect(namedMatched.recognition).toMatchObject({
    state: "recognized",
    step: 2,
  });
  expect(namedMatched.metadata.identifiers).toEqual([
    { namespace: "doi", value: "10.1007/978-3-030-87592-3_5" },
  ]);

  const byIdMatched = await recognition.recognizeByIdentifier(
    { namespace: "arxiv", value: "2107.14449" },
    "Published arXiv synthetic title\nAda Lovelace 2026",
    new AbortController().signal,
    ["Published arXiv synthetic title"],
  );
  expect(byIdMatched.recognition).toMatchObject({
    state: "recognized",
    step: 2,
  });
  expect(byIdMatched.metadata.identifiers).toEqual([
    { namespace: "doi", value: "10.1007/978-3-030-87592-3_5" },
  ]);
});

it("sanitizes OpenAlex search metacharacters like '*' before querying /works?search=", async () => {
  const calls: string[] = [];
  const adapter = new OpenAlexRestAdapter({
    origin: "https://api.openalex.test",
    pageSize: 5,
    transport: {
      async request(url) {
        calls.push(url);
        return {
          results: [work("W9", "氢终端金刚石薄膜生长及其表面结构")],
          meta: { next_cursor: null },
        };
      },
    },
  });
  const service = new MetadataService({ topic_search_ports: [adapter] });

  const starred = await service.searchTopicProvider(
    "openalex",
    topicSearchQuery("氢终端金刚石薄膜生长及其表面结构*"),
    5,
  );
  expect(starred.outcome).toBe("EXHAUSTED");
  expect(new URL(calls[0]!).searchParams.get("search")).toBe(
    "氢终端金刚石薄膜生长及其表面结构",
  );

  calls.length = 0;
  await service.searchTopicProvider(
    "openalex",
    topicSearchQuery("Spin Crossover Dynamics in an Iron( [Review]? ~2^3 | *"),
    5,
  );
  expect(new URL(calls[0]!).searchParams.get("search")).toBe(
    "Spin Crossover Dynamics in an Iron Review 2 3",
  );

  calls.length = 0;
  const emptyAfterSanitize = await service.searchTopicProvider(
    "openalex",
    topicSearchQuery("*** ???"),
    5,
  );
  expect(emptyAfterSanitize.observations).toEqual([]);
  expect(calls).toEqual([]);
});
