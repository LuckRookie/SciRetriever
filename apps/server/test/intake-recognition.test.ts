import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  EMPTY_METADATA,
  parseMetadataObservation,
  type MetadataObservation,
} from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import {
  fileRecognitionClues,
  IntakeRecognitionService,
  isJunkTemporaryTitle,
  isPlaceholderTitle,
  metadataRecognitionSources,
  recognitionSimilarity,
  usableFileTitles,
} from "../src/literature/intake-recognition.js";
import { buildMetadataRegistry } from "../src/metadata/registry.js";
import { metadataRequestSignal } from "../src/metadata/service.js";
import { NetworkBudgetCoordinator } from "../src/network/budget.js";
import { createAgentTransport } from "../src/network/http.js";
import { ArxivRestAdapter } from "../src/providers/arxiv/metadata.js";
import { SemanticScholarRestAdapter } from "../src/providers/semantic-scholar/metadata.js";
import {
  METADATA_HTTP_TIMEOUT_MS,
  requestMetadataResponse,
} from "../src/providers/shared/metadata-transport.js";
import { recognitionPdf } from "./intake-recognition-fixture.js";
import { runCli } from "../src/cli/main.js";

function observation(
  source = "crossref",
  title = "Synthetic identity article",
  doi = "10.5555/recognition",
) {
  return parseMetadataObservation({
    observation_id: crypto.randomUUID(),
    metadata: {
      ...EMPTY_METADATA,
      title,
      publication_year: 2026,
      identifiers: [{ namespace: "doi", value: doi }],
    },
    provenance: {
      provenance_id: crypto.randomUUID(),
      source_kind: "metadata-provider",
      source_name: source,
      source_record_id: doi,
      observed_at: "2026-11-15T00:00:00Z",
      input_sha256: "a".repeat(64),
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
}
const settled = (
  app: Awaited<ReturnType<typeof createApplication>>,
  id: string,
) =>
  vi.waitFor(
    async () => {
      const batch = await app.importSessions.status(id);
      expect(batch.state).toBe("finished");
      return batch;
    },
    { timeout: 20000, interval: 30 },
  );
it("recognizes a checked identifier, rejects a cited title and falls back to exact title with year evidence", async () => {
  const search = vi.fn(async () => [observation()]);
  const service = new IntakeRecognitionService({
    lookup: async () => [observation()],
    search,
  });
  const clues = {
    identifiers: [{ namespace: "doi", value: "10.5555/recognition" }],
    titles: ["Synthetic identity article"],
    text: "Synthetic identity article by Tester in 2026",
    corroboration: "Tester 2026",
    fallback: "Unknown",
  };
  expect(
    (await service.recognize(clues, new AbortController().signal)).recognition,
  ).toMatchObject({ state: "recognized", step: 2 });
  expect(search).not.toHaveBeenCalled();
  const mismatch = new IntakeRecognitionService({
    lookup: async () => [observation("crossref", "An unrelated cited work")],
    search,
  });
  expect(
    (await mismatch.recognize(clues, new AbortController().signal)).recognition,
  ).toMatchObject({ state: "recognized", step: 3 });
  expect(search).toHaveBeenCalledOnce();
  expect(recognitionSimilarity("Ａ: Test!", "a test")).toBe(1);
  expect(recognitionSimilarity("", "")).toBe(0);
});
it("finds a paper already in the library by identifier first, only when its title is in the file", async () => {
  const lookup = vi.fn(async () => [observation()]);
  const service = new IntakeRecognitionService({
    lookup,
    search: async () => [],
    configured: () => ({ lookup: false, search: false }),
  });
  const clues = {
    identifiers: [{ namespace: "doi", value: "10.5555/recognition" }],
    titles: ["Synthetic identity article"],
    text: "Synthetic identity article by Tester",
    corroboration: "",
    fallback: "Synthetic identity article",
  } as const;
  const id = "00000000-0000-4000-8000-000000000042";
  const known = (title: string) => async () => ({
    literature_id: id,
    metadata: {
      ...EMPTY_METADATA,
      title,
      identifiers: [
        { namespace: "doi" as const, value: "10.5555/recognition" },
      ],
    },
  });
  // In the library and the title is in the file: that paper, even with no source.
  const found = await service.recognize(
    clues,
    new AbortController().signal,
    false,
    known("Synthetic identity article"),
  );
  expect(found.recognition).toEqual({
    state: "recognized",
    step: 2,
    literature_id: id,
    candidates: [],
  });
  expect(found.metadata.title).toBe("Synthetic identity article");
  expect(lookup).not.toHaveBeenCalled();
  // The DOI belongs to a cited paper: treated as not in the library, and the
  // unchecked DOI is not written into the fallback bibliography.
  const cited = await service.recognize(
    clues,
    new AbortController().signal,
    false,
    known("A cited synthetic reference"),
  );
  expect(cited.recognition).toMatchObject({
    state: "unrecognized",
    literature_id: null,
    reason: "no-metadata-source",
  });
  expect(cited.metadata.identifiers).toEqual([]);
});
it("says no-metadata-source when nothing could be asked, and only then", async () => {
  const lookup = vi.fn(async () => []),
    search = vi.fn(async () => []);
  const clues = {
    identifiers: [{ namespace: "doi", value: "10.5555/recognition" }],
    titles: ["Synthetic identity article"],
    text: "",
    corroboration: "",
    fallback: "Synthetic identity article",
  } as const;
  const none = new IntakeRecognitionService({
    lookup,
    search,
    configured: () => ({ lookup: false, search: false }),
  });
  const unasked = await none.recognize(clues, new AbortController().signal);
  expect(unasked.recognition).toEqual({
    state: "unrecognized",
    step: 4,
    literature_id: null,
    candidates: [],
    reason: "no-metadata-source",
  });
  expect(
    (
      await none.recognizeNamed(
        { title: "Synthetic identity article" },
        EMPTY_METADATA,
        new AbortController().signal,
      )
    ).recognition.reason,
  ).toBe("no-metadata-source");
  expect(lookup).not.toHaveBeenCalled();
  expect(search).not.toHaveBeenCalled();
  // A configured source that found nothing is an ordinary unrecognized.
  const some = new IntakeRecognitionService({
    lookup,
    search,
    configured: () => ({ lookup: true, search: false }),
  });
  expect(
    (await some.recognize(clues, new AbortController().signal)).recognition,
  ).not.toHaveProperty("reason");
  expect(lookup).toHaveBeenCalled();
});
it("lists conflicting or merely similar candidates without adopting either source automatically", async () => {
  const service = new IntakeRecognitionService({
    lookup: async () => [],
    search: async () => [
      observation(),
      observation("openalex", "Synthetic identity article", "10.5555/other"),
    ],
  });
  const result = await service.recognize(
    {
      identifiers: [],
      titles: ["Synthetic identity article"],
      text: "",
      corroboration: "2026",
      fallback: "Fallback",
    },
    new AbortController().signal,
  );
  expect(result.recognition.state).toBe("candidates");
  expect(result.metadata.title).toBe("Fallback");
  expect(result.candidates).toHaveLength(2);
  expect(result.recognition.candidates[0]!.source_name).toBe("crossref");
});
it.each(["source-failed", "source-rate-limited"])(
  "continues from %s to title lookup and keeps a fallback when no source succeeds",
  async (code) => {
    const search = vi.fn(async () => []);
    const service = new IntakeRecognitionService({
      lookup: async () => {
        throw Object.assign(new Error("Synthetic source failure"), { code });
      },
      search,
    });
    const result = await service.recognize(
      {
        identifiers: [{ namespace: "doi", value: "10.5555/failure" }],
        titles: ["Fallback title"],
        text: "",
        corroboration: "2026",
        fallback: "Fallback title",
      },
      new AbortController().signal,
    );
    expect(search).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      metadata: { title: "Fallback title", identifiers: [] },
      recognition: { state: "unrecognized", step: 4 },
    });
  },
);
async function* bytes(value: Uint8Array) {
  yield value;
}
it("does not merge different file hashes just because their temporary titles are identical", async () => {
  const root = await mkdtemp(join(tmpdir(), "sciretriever-file-identity-"));
  const app = await createApplication(root, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  try {
    for (const text of ["First distinct body", "Second distinct body"]) {
      const batch = await app.importSessions.create(
        { format: "file", source: null, scope: "Synthetic" },
        { kind: "local", origin: "cli" },
      );
      const item = await app.importSessions.receiveFileItem(
        batch.batch_id,
        "same.pdf",
        null,
        bytes(
          recognitionPdf({
            info: { title: "Same incomplete title" },
            pages: [[{ text }]],
          }),
        ),
      );
      await vi.waitFor(
        async () =>
          expect(
            (await app.importSessions.preview(batch.batch_id)).recognition
              .state,
          ).toBe("done"),
        { timeout: 20000, interval: 30 },
      );
      // Recognition admits the batch (ADR 0079); a suspected duplicate with
      // an identical incomplete title is still kept as a separate paper.
      await settled(app, batch.batch_id);
      expect(item.origin).toBe("file");
    }
    expect((await app.library.search({ query: {} })).total_count).toBe(2);
    expect(
      (await app.library.search({ query: { needs_metadata: true } }))
        .total_count,
    ).toBe(2);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
}, 40000);
it("matches a file to the library paper its DOI and title name, not to the paper a cited DOI names", async () => {
  const root = await mkdtemp(join(tmpdir(), "sciretriever-intake-library-"));
  const app = await createApplication(root, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  const file = async (name: string, text: string) => {
    const batch = await app.importSessions.create(
      { format: "file", source: null, scope: "Synthetic" },
      { kind: "local", origin: "cli" },
    );
    await app.importSessions.receiveFileItem(
      batch.batch_id,
      name,
      null,
      bytes(recognitionPdf({ pages: [[{ text }]] })),
    );
    await vi.waitFor(
      async () =>
        expect(
          (await app.importSessions.preview(batch.batch_id)).recognition.state,
        ).toBe("done"),
      { timeout: 20000, interval: 30 },
    );
    await settled(app, batch.batch_id);
    const [item] = (await app.importSessions.items(batch.batch_id)).items;
    const report = await app.importSessions.report(batch.batch_id);
    return { item: item!, records: report.summary.records };
  };
  try {
    const known = await app.importSessions.importBibliography(
      Buffer.from(
        "TY  - JOUR\nTI  - Synthetic tetrazole salt library paper\nDO  - 10.5555/synth.library\nPY  - 2024\nER  - \n",
      ),
      "ris",
      null,
      "cli",
    );
    const id = known.items[0]!.literature_id;
    // Same DOI, title on the first page: already in the library, no source asked.
    const same = await file(
      "same.pdf",
      "Synthetic tetrazole salt library paper doi:10.5555/synth.library",
    );
    expect(same.item.recognition).toMatchObject({
      state: "recognized",
      step: 2,
      literature_id: id,
    });
    expect(same.records).toMatchObject({ matched: 1, created: 0 });
    // Same DOI from a reference, another title: not that paper.
    const cited = await file(
      "other.pdf",
      "A different synthetic furazan study cites doi:10.5555/synth.library",
    );
    expect(cited.item.recognition).toMatchObject({
      state: "unrecognized",
      literature_id: null,
    });
    expect(cited.records).toMatchObject({ matched: 0 });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
it("stages one synthetic PDF, keeps preview read-only, admits it and deduplicates identical bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "sciretriever-intake-file-"));
  const app = await createApplication(root, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  try {
    const pdf = recognitionPdf({ info: { title: "Synthetic file identity" } });
    for (let index = 0; index < 2; index++) {
      const batch = await app.importSessions.create(
        { format: "file", source: null, scope: "Synthetic" },
        { kind: "local", origin: "cli" },
      );
      const item = await app.importSessions.receiveFileItem(
        batch.batch_id,
        "Synthetic.pdf",
        null,
        bytes(pdf),
      );
      expect(item.origin).toBe("file");
      if (!index)
        expect((await app.library.search({ query: {} })).total_count).toBe(0);
      await vi.waitFor(
        async () =>
          expect(
            (await app.importSessions.preview(batch.batch_id)).recognition
              .state,
          ).toBe("done"),
        { timeout: 20000, interval: 30 },
      );
      if (!index) {
        // No bibliographic source is configured: said, not left blank.
        expect(
          (await app.importSessions.preview(batch.batch_id)).recognition,
        ).toMatchObject({ state: "done", reason: "no-metadata-source" });
        const [listed] = (await app.importSessions.items(batch.batch_id)).items;
        expect(listed!.recognition).toMatchObject({
          state: "unrecognized",
          step: 4,
          reason: "no-metadata-source",
        });
      }
      const done = await settled(app, batch.batch_id);
      expect(done).toMatchObject({ state: "finished", result: "completed" });
      expect(
        (await app.importSessions.report(batch.batch_id)).summary.records[
          index ? "matched" : "created"
        ],
      ).toBe(1);
    }
    const found = await app.library.search({ query: { needs_metadata: true } });
    expect(found.total_count).toBe(1);
    expect(found.items[0]!.needs_metadata).toBe(true);
    expect(
      (await app.library.detail(found.items[0]!.literature.literature_id))
        .primary_pdf,
    ).not.toBeNull();
    const printed: string[] = [];
    const queried = await runCli(
      ["literature", "search", "--needs-metadata", "--json"],
      { home: root, stdout: (value) => printed.push(value), stderr: () => {} },
    );
    expect(queried.code).toBe(0);
    expect(JSON.parse(printed.join("")).items).toHaveLength(1);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
}, 40000);

it("ignores Crossref component supplements and merges duplicate-work candidates across sources", async () => {
  const signal = new AbortController().signal;
  const makeObs = (
    source_name: string,
    title: string,
    doi: string,
    source_type: string | null = "journal-article",
    year = 2024,
  ): MetadataObservation =>
    parseMetadataObservation({
      observation_id: randomUUID(),
      source_type,
      source_type_mapping_version: null,
      provenance: {
        provenance_id: randomUUID(),
        source_kind: "metadata-provider",
        source_name,
        source_record_id: doi,
        observed_at: "2026-12-04T00:00:00Z",
        input_sha256: "a".repeat(64),
        parameters_sha256: null,
      },
      metadata: {
        ...EMPTY_METADATA,
        title,
        publication_year: year,
        identifiers: [{ namespace: "doi", value: doi }],
      },
      version_role: "published",
      version_links: [],
      declared_keywords: [],
      reference_texts: [],
      reference_count: null,
      cited_by_count: null,
      asset_hints: [],
    });

  const mainWork = makeObs(
    "crossref",
    "Argyrodite solid electrolytes for lithium metal batteries",
    "10.1021/acs.jcim.6c01013",
    "journal-article",
  );
  const componentSupplement = makeObs(
    "crossref",
    "Argyrodite solid electrolytes for lithium metal batteries",
    "10.1021/acs.jcim.6c01013.s001",
    "component",
  );
  const service = new IntakeRecognitionService({
    lookup: async () => [componentSupplement, mainWork],
    search: async () => [componentSupplement, mainWork],
  });

  // 1) Component supplement must not block title-based adoption of the real work.
  const adopted = await service.recognize(
    {
      identifiers: [],
      titles: ["Argyrodite solid electrolytes for lithium metal batteries"],
      text: "Argyrodite solid electrolytes for lithium metal batteries 2024",
      corroboration:
        "Argyrodite solid electrolytes for lithium metal batteries 2024",
      fallback: "Argyrodite solid electrolytes for lithium metal batteries",
    },
    signal,
  );
  expect(adopted.recognition.state).toBe("recognized");
  expect(adopted.metadata.identifiers).toEqual([
    { namespace: "doi", value: "10.1021/acs.jcim.6c01013" },
  ]);

  // 2) Component-only result must never appear as a candidate or be adopted.
  const componentOnly = new IntakeRecognitionService({
    lookup: async () => [componentSupplement],
    search: async () => [componentSupplement],
  });
  const noComponent = await componentOnly.recognize(
    {
      identifiers: [
        { namespace: "doi", value: "10.1021/acs.jcim.6c01013.s001" },
      ],
      titles: ["Argyrodite solid electrolytes for lithium metal batteries"],
      text: "Argyrodite solid electrolytes for lithium metal batteries 2024",
      corroboration:
        "Argyrodite solid electrolytes for lithium metal batteries 2024",
      fallback: "paper",
    },
    signal,
  );
  expect(noComponent.recognition.state).toBe("unrecognized");
  expect(noComponent.candidates).toHaveLength(0);

  // 3) Crossref and OpenAlex returning the same DOI merge into 1 candidate (Crossref preferred).
  const crossrefCand = makeObs(
    "crossref",
    "Sulfide solid electrolytes for batteries",
    "10.5555/same-work",
    "journal-article",
  );
  const openalexCand = makeObs(
    "openalex",
    "Sulfide solid electrolytes for batteries",
    "10.5555/same-work",
    "article",
  );
  const otherCand = makeObs(
    "openalex",
    "Sulfide solid electrolytes for battery cells",
    "10.5555/other-work",
    "article",
  );
  const dedupService = new IntakeRecognitionService({
    lookup: async () => [],
    search: async () => [openalexCand, crossrefCand, otherCand],
  });
  const candidateResult = await dedupService.recognize(
    {
      identifiers: [],
      titles: ["Sulfide solid electrolytes for battery"],
      text: "Sulfide solid electrolytes for battery",
      corroboration: "Sulfide solid electrolytes for battery",
      fallback: "paper",
    },
    signal,
  );
  expect(candidateResult.recognition.state).toBe("candidates");
  expect(candidateResult.recognition.candidates).toHaveLength(2);
  expect(
    candidateResult.recognition.candidates.map((c) => [
      c.identifiers[0]?.value,
      c.source_name,
    ]),
  ).toEqual([
    ["10.5555/same-work", "crossref"],
    ["10.5555/other-work", "openalex"],
  ]);
});

it("filters junk temporary titles (PII, article number, filename, replacement chars, digits/punctuation) while keeping real titles", () => {
  expect(isJunkTemporaryTitle("PII: S0025-5408(80)90012-4")).toBe(true);
  expect(isJunkTemporaryTitle("S0025-5408(80)90012-4")).toBe(true);
  expect(isJunkTemporaryTitle("s41560-019-0405-3")).toBe(true);
  expect(isJunkTemporaryTitle("1-s2.0-S0378775320301234-main")).toBe(true);
  expect(isJunkTemporaryTitle("paper.pdf")).toBe(true);
  expect(isJunkTemporaryTitle("manuscript.doc")).toBe(true);
  expect(isJunkTemporaryTitle("draft.docx")).toBe(true);
  expect(isJunkTemporaryTitle("稿件.wps")).toBe(true);
  expect(isJunkTemporaryTitle("2024-01-15")).toBe(true);
  expect(isJunkTemporaryTitle("123456 / ---")).toBe(true);
  expect(
    isJunkTemporaryTitle("固态电解质?研究进展", {
      firstPageText: "固态电解质⁃研究进展\n作者：张三",
    }),
  ).toBe(true);
  expect(
    isJunkTemporaryTitle("Li6PS5Cl?Electrolyte", {
      firstPageText: "Li6PS5Cl ∙ Electrolyte",
    }),
  ).toBe(true);
  expect(
    isJunkTemporaryTitle("Study of \uFFFD-Li3PS4", {
      firstPageText: "Study of β-Li3PS4",
    }),
  ).toBe(true);
  // Real question title present on page 1 must NOT be treated as junk.
  expect(
    isJunkTemporaryTitle("Can Solid Electrolytes Beat Liquids?", {
      firstPageText: "Can Solid Electrolytes Beat Liquids? A 2024 Review",
    }),
  ).toBe(false);
  expect(isJunkTemporaryTitle("COVID-19 Vaccine Kinetics")).toBe(false);

  const clues = fileRecognitionClues({
    file_name: "downloaded_01",
    status: "read",
    reason: null,
    unread: null,
    info: { title: "s41560-019-0405-3", subject: null, keywords: null },
    xmp: { title: "PII: S0025-5408(80)90012-4", identifier: null, dois: [] },
    pages: [
      {
        page_index: 0,
        text: "固态电解质⁃研究进展\n张三 李四 2024",
      },
    ],
    prominent_titles: ["固态电解质⁃研究进展"],
    identifiers: [],
  });
  expect(clues.fallback).toBe("固态电解质⁃研究进展");
  expect(clues.titles).toEqual(["固态电解质⁃研究进展"]);

  // Falls back to file_name only when all metadata & prominent titles are junk.
  const onlyJunk = fileRecognitionClues({
    file_name: "my-fallback-name",
    status: "image-only",
    reason: null,
    unread: "image-only",
    info: { title: "draft.wps", subject: null, keywords: null },
    xmp: { title: "PII: S0167-2738(94)00239-8", identifier: null, dois: [] },
    pages: [],
    prominent_titles: [],
    identifiers: [],
  });
  expect(onlyJunk.fallback).toBe("my-fallback-name");
  expect(onlyJunk.titles).toEqual([]);
});

it("filters placeholder titles across info/xmp/prominent/filename and falls through to the next source or needs_metadata", async () => {
  for (const sample of [
    "标题",
    "  标题  ",
    "（标题）",
    "无标题",
    "无标题文档",
    "未命名",
    "未命名 (2)",
    "Untitled",
    "UNTITLED",
    "  untitled 1  ",
    "Title",
    "Ｔｉｔｌｅ",
    "Document",
    "Document1",
    "Microsoft Word - 论文初稿.docx",
    "microsoft word - draft",
    "新建 Microsoft Word 文档",
    "新建 Microsoft Word 文档 (2)",
    "",
    "   ",
    "123456",
    "--- / 《》",
  ]) {
    expect(isPlaceholderTitle(sample), sample).toBe(true);
    expect(isJunkTemporaryTitle(sample), sample).toBe(true);
  }
  for (const real of [
    "Synthetic information title",
    "合成 & 标题",
    "Title of a Real Study on Battery Electrolytes",
    "COVID-19 Vaccine Kinetics",
    "13a05e8e-1234-4567-89ab-cdef01234567",
  ]) {
    expect(isPlaceholderTitle(real), real).toBe(false);
  }

  // Placeholder info title falls through to prominent title.
  const nextSource = fileRecognitionClues({
    file_name: "13a05e8e-paper",
    status: "read",
    reason: null,
    unread: null,
    info: { title: "标题", subject: null, keywords: null },
    xmp: { title: "Microsoft Word - draft", identifier: null, dois: [] },
    pages: [
      {
        page_index: 0,
        text: "Energetic Crystal Stability Study\nAuthor 2026",
      },
    ],
    prominent_titles: ["Energetic Crystal Stability Study"],
    identifiers: [],
  });
  expect(nextSource.titles).toEqual(["Energetic Crystal Stability Study"]);
  expect(nextSource.fallback).toBe("Energetic Crystal Stability Study");

  // Placeholder info title + no prominent title falls through to non-placeholder filename.
  const toFilename = fileRecognitionClues({
    file_name: "13a05e8e-paper",
    status: "image-only",
    reason: null,
    unread: "image-only",
    info: { title: "标题", subject: null, keywords: null },
    xmp: { title: null, identifier: null, dois: [] },
    pages: [],
    prominent_titles: [],
    identifiers: [],
  });
  expect(toFilename.titles).toEqual([]);
  expect(toFilename.fallback).toBe("13a05e8e-paper");

  // All sources placeholder (including filename) leaves fallback empty so fallback() uses needs_metadata sentinel.
  const allPlaceholder = fileRecognitionClues({
    file_name: "未命名",
    status: "image-only",
    reason: null,
    unread: "image-only",
    info: { title: "标题", subject: null, keywords: null },
    xmp: { title: "Untitled", identifier: null, dois: [] },
    pages: [],
    prominent_titles: [],
    identifiers: [],
  });
  expect(allPlaceholder.titles).toEqual([]);
  expect(allPlaceholder.fallback).toBe("");

  // End-to-end offline standalone PDF admission: never adopts "标题" or "未命名" and enters needs_metadata.
  const root = await mkdtemp(join(tmpdir(), "sciretriever-placeholder-title-"));
  const app = await createApplication(root, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  const stream = async function* (bytes: Uint8Array) {
    yield bytes;
  };
  try {
    const batch = await app.importSessions.create(
      { format: "file", source: null, scope: "Placeholder title test" },
      { kind: "local", origin: "cli" },
    );
    await app.importSessions.receiveFileItem(
      batch.batch_id,
      "13a05e8e-paper.pdf",
      null,
      stream(
        recognitionPdf({
          xmp: '<dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">标题</dc:title>',
          pages: [
            [{ text: "Energetic Crystal Stability Study", size: 24, y: 750 }],
          ],
        }),
      ),
    );
    await app.importSessions.receiveFileItem(
      batch.batch_id,
      "未命名.pdf",
      null,
      stream(
        recognitionPdf({
          info: { title: "Untitled" },
          pages: [[{ text: "short" }]],
        }),
      ),
    );
    await vi.waitFor(
      async () =>
        expect(
          (await app.importSessions.preview(batch.batch_id)).recognition.state,
        ).toBe("done"),
      { timeout: 20000, interval: 30 },
    );
    await settled(app, batch.batch_id);
    const listed = await app.library.search({
      query: { needs_metadata: true },
    });
    expect(listed.total_count).toBe(2);
    const titles = listed.items
      .map((item) => item.literature.metadata.title)
      .sort();
    expect(titles).toEqual(["Energetic Crystal Stability Study", "document"]);
    expect(titles).not.toContain("标题");
    expect(titles).not.toContain("未命名");
    expect(titles).not.toContain("Untitled");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
}, 40000);

it("short-circuits step-2 lookup on the first verified provider, skips failed providers, and queries step-3 sources in parallel without duplicate titles", async () => {
  const delay = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  const lookupCalls: string[] = [];
  const searchCalls: { provider: string; query: string }[] = [];
  let inFlightSearches = 0;
  let maxConcurrentSearches = 0;

  const doi = "10.1016/j.apsusc.2022.154646";
  const doiTitle =
    "Semiconductive vertical graphene nanoribbons self-assembled on diamond (1 0 0) surface by oxidation: A DFT study";

  const makeLookup = (
    name: string,
    ms: number,
    hit: MetadataObservation | null,
    fail = false,
  ) => ({
    provider_name: name,
    open_lookup() {
      let pulled = false;
      return {
        async pull_raw_item() {
          if (pulled) return null;
          pulled = true;
          lookupCalls.push(name);
          if (ms > 0) await delay(ms);
          if (fail) throw new Error(`${name} failed`);
          return hit ? { raw_item: hit, source_exhausted_after: true } : null;
        },
        convert_raw_item(raw: unknown) {
          return {
            observations: [raw as MetadataObservation],
            relations: [],
          };
        },
      };
    },
  });

  const makeSearch = (name: string, ms: number, matchTitle: string | null) => ({
    provider_name: name,
    open_topic_search(query: { query: string }) {
      let pulled = false;
      return {
        async pull_raw_item() {
          if (pulled) return null;
          pulled = true;
          searchCalls.push({ provider: name, query: query.query });
          inFlightSearches++;
          maxConcurrentSearches = Math.max(
            maxConcurrentSearches,
            inFlightSearches,
          );
          try {
            await delay(ms);
          } finally {
            inFlightSearches--;
          }
          if (matchTitle && query.query === matchTitle) {
            return {
              raw_item: observation(name, matchTitle, "10.5555/title-match"),
              source_exhausted_after: true,
            };
          }
          return null;
        },
        convert_raw_item(raw: unknown) {
          return {
            observations: [raw as MetadataObservation],
            relations: [],
          };
        },
      };
    },
  });

  // 1) Step 2 short-circuit: crossref answers in 10ms; slow semantic-scholar /
  //    openalex / core (300ms each) must NOT be called at all.
  const registry = buildMetadataRegistry({
    lookup_ports: [
      makeLookup("crossref", 10, observation("crossref", doiTitle, doi)),
      makeLookup("semantic-scholar", 300, null),
      makeLookup("openalex", 300, observation("openalex", doiTitle, doi)),
      makeLookup("core", 300, null),
    ],
    topic_search_ports: [
      makeSearch("crossref", 60, "Deduplicated synthetic title"),
      makeSearch("openalex", 60, "Deduplicated synthetic title"),
    ],
  });
  const service = new IntakeRecognitionService(
    metadataRecognitionSources(registry),
  );
  const start = performance.now();
  const hit = await service.recognize(
    {
      identifiers: [{ namespace: "doi", value: doi }],
      titles: [doiTitle],
      text: doiTitle,
      corroboration: `${doiTitle} 2022`,
      fallback: doiTitle,
    },
    new AbortController().signal,
  );
  const elapsed = performance.now() - start;
  expect(hit.recognition).toMatchObject({ state: "recognized", step: 2 });
  expect(lookupCalls).toEqual(["crossref"]);
  expect(elapsed).toBeLessThan(200);

  // 2) Step 2 continues past a failing/empty provider and stops at the next hit.
  lookupCalls.length = 0;
  const fallbackRegistry = buildMetadataRegistry({
    lookup_ports: [
      makeLookup("crossref", 5, null, true),
      makeLookup("semantic-scholar", 5, null),
      makeLookup("openalex", 10, observation("openalex", doiTitle, doi)),
      makeLookup("core", 300, null),
    ],
    topic_search_ports: [],
  });
  const fallbackHit = await new IntakeRecognitionService(
    metadataRecognitionSources(fallbackRegistry),
  ).recognize(
    {
      identifiers: [{ namespace: "doi", value: doi }],
      titles: [doiTitle],
      text: doiTitle,
      corroboration: `${doiTitle} 2022`,
      fallback: doiTitle,
    },
    new AbortController().signal,
  );
  expect(fallbackHit.recognition).toMatchObject({
    state: "recognized",
    step: 2,
  });
  expect(lookupCalls).toEqual(["crossref", "semantic-scholar", "openalex"]);

  // 3) Step 3 deduplicates identical titles, queries crossref + openalex in
  //    parallel, and stops once the first title yields a unique accepted work.
  const deduped = usableFileTitles({
    file_name: "paper",
    status: "read",
    reason: null,
    unread: null,
    info: {
      title: "Deduplicated synthetic title",
      subject: null,
      keywords: null,
    },
    xmp: {
      title: "Deduplicated synthetic title",
      identifier: null,
      dois: [],
    },
    pages: [{ page_index: 0, text: "Deduplicated synthetic title 2026" }],
    prominent_titles: [
      "Deduplicated synthetic title",
      "Secondary lower-priority heading",
    ],
    identifiers: [],
  });
  expect(deduped).toEqual([
    "Deduplicated synthetic title",
    "Secondary lower-priority heading",
  ]);
  const titleResult = await service.recognize(
    {
      identifiers: [],
      titles: deduped,
      text: "Deduplicated synthetic title 2026",
      corroboration: "Deduplicated synthetic title 2026",
      fallback: deduped[0]!,
    },
    new AbortController().signal,
  );
  expect(titleResult.recognition).toMatchObject({
    state: "recognized",
    step: 3,
  });
  expect(searchCalls).toEqual([
    { provider: "crossref", query: "Deduplicated synthetic title" },
    { provider: "openalex", query: "Deduplicated synthetic title" },
  ]);
  expect(maxConcurrentSearches).toBe(2);

  // 4) AbortSignal propagates into lookup provider sessions via metadataRequestSignal().
  let seenSignal: AbortSignal | undefined;
  const controller = new AbortController();
  const abortRegistry = buildMetadataRegistry({
    lookup_ports: [
      {
        provider_name: "crossref",
        open_lookup() {
          return {
            pull_raw_item() {
              seenSignal = metadataRequestSignal();
              return new Promise((_resolve, reject) => {
                seenSignal?.addEventListener(
                  "abort",
                  () => reject(new Error("aborted")),
                  { once: true },
                );
                setTimeout(() => controller.abort(), 15);
              });
            },
            convert_raw_item() {
              return { observations: [], relations: [] };
            },
          };
        },
      },
    ],
    topic_search_ports: [],
  });
  await expect(
    new IntakeRecognitionService(
      metadataRecognitionSources(abortRegistry),
    ).recognize(
      {
        identifiers: [{ namespace: "doi", value: doi }],
        titles: [doiTitle],
        text: doiTitle,
        corroboration: doiTitle,
        fallback: doiTitle,
      },
      controller.signal,
    ),
  ).rejects.toThrow();
  expect(seenSignal).toBe(controller.signal);
});

it("does not write duplicates or reject preview() once admission has moved the batch past previewable states", async () => {
  const root = await mkdtemp(join(tmpdir(), "sciretriever-preview-race-"));
  const app = await createApplication(root, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  try {
    const batch = await app.importSessions.create(
      { format: "file", source: null, scope: "Synthetic" },
      { kind: "local", origin: "cli" },
    );
    await app.importSessions.receiveFileItem(
      batch.batch_id,
      "race.pdf",
      null,
      bytes(
        recognitionPdf({
          info: { title: "Preview Race Paper" },
          pages: [[{ text: "Preview race synthetic body" }]],
        }),
      ),
    );
    // Wait until recognition finishes with autoAdmit disabled so the batch stays in collecting.
    await vi.waitFor(
      async () =>
        expect(
          (
            await app.importSessions.preview(batch.batch_id, {
              autoAdmit: false,
            })
          ).recognition.state,
        ).toBe("done"),
      { timeout: 20000, interval: 30 },
    );
    // Deterministically advance the batch while preview() is mid-flight right before
    // its duplicates write, reproducing the race with run-through admission.
    const findReal = app.importSessions.possibleDuplicates.find.bind(
      app.importSessions.possibleDuplicates,
    );
    const findSpy = vi
      .spyOn(app.importSessions.possibleDuplicates, "find")
      .mockImplementationOnce(async (...args) => {
        const result = await findReal(...args);
        await app.importSessions.confirm(batch.batch_id);
        return result;
      });
    const writeSpy = vi.spyOn(app.importSessions.fileItems, "write");
    try {
      const raced = await app.importSessions.preview(batch.batch_id, {
        autoAdmit: false,
      });
      expect(raced.batch.state).toBe("finished");
      expect(raced.recognition.state).toBe("done");
      expect(
        writeSpy.mock.calls.filter(
          ([action]) =>
            action.kind === "duplicates" && action.batch_id === batch.batch_id,
        ),
      ).toHaveLength(1); // only confirm()'s own admission write, none from preview()
    } finally {
      findSpy.mockRestore();
      writeSpy.mockRestore();
    }
    // Calling preview() again after the batch finished performs zero writes and returns current state.
    const postWriteSpy = vi.spyOn(app.importSessions.fileItems, "write");
    try {
      const after = await app.importSessions.preview(batch.batch_id);
      expect(after.batch.state).toBe("finished");
      expect(after.recognition.state).toBe("done");
      expect(postWriteSpy).not.toHaveBeenCalled();
    } finally {
      postWriteSpy.mockRestore();
    }
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
}, 40000);

it("skips non-title lines in step-3 search and blocks sample-02 misidentification via institutional author and OpenAlex-only checks", async () => {
  const searched: string[] = [];
  const openAlexVolRecord = parseMetadataObservation({
    observation_id: randomUUID(),
    metadata: {
      ...EMPTY_METADATA,
      title: "Vol. 29, No. 2",
      publication_year: 1984,
      authors: [
        {
          kind: "person",
          display_name: "American Geological Institute",
          given_name: null,
          family_name: "Institute",
          orcid: null,
          affiliations: [],
        },
      ],
      identifiers: [
        { namespace: "openalex", value: "https://openalex.org/W4235000000" },
      ],
    },
    provenance: {
      provenance_id: randomUUID(),
      source_kind: "metadata-provider",
      source_name: "openalex",
      source_record_id: "https://openalex.org/W4235000000",
      observed_at: "2026-12-11T00:00:00Z",
      input_sha256: "a".repeat(64),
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

  const service = new IntakeRecognitionService({
    lookup: async () => [],
    search: async (query) => {
      searched.push(query);
      return [openAlexVolRecord];
    },
  });

  // Item 1: non-title lines are never searched.
  const nonTitleRes = await service.recognize(
    {
      identifiers: [],
      titles: [
        "Vol.29,No.2",
        "CHINESEJOURNAL OF HIGH PRESSURE PHYSICS",
        "COMPUTER SOFTWARE REVIEWS",
        "ALL RIGHTS RESERVED",
        "1. INTRODUCTION",
      ],
      text: "Vol.29,No.2 © 2015 Institute of Fluid Physics",
      corroboration: "Vol.29,No.2 © 2015 Institute of Fluid Physics",
      fallback: "sample-02",
    },
    new AbortController().signal,
  );
  expect(searched).toEqual([]);
  expect(nonTitleRes.recognition.state).toBe("unrecognized");

  // Item 2: institutional author ("American Geological Institute") must not match
  // "© 2015 Institute of Fluid Physics" by its last word "Institute", even with a DOI.
  const instWithDoi = parseMetadataObservation({
    ...openAlexVolRecord,
    observation_id: randomUUID(),
    metadata: {
      ...openAlexVolRecord.metadata,
      title: "High Pressure Mineralogy Survey",
      identifiers: [{ namespace: "doi", value: "10.5555/inst-check" }],
    },
  });
  const instOrgWithDoi = parseMetadataObservation({
    ...instWithDoi,
    observation_id: randomUUID(),
    metadata: {
      ...instWithDoi.metadata,
      authors: [
        {
          kind: "organization",
          display_name: "American Geological Institute",
          given_name: null,
          family_name: null,
          orcid: null,
          affiliations: [],
        },
      ],
    },
  });
  for (const obs of [instWithDoi, instOrgWithDoi]) {
    const instSvc = new IntakeRecognitionService({
      lookup: async () => [],
      search: async () => [obs],
    });
    const blocked = await instSvc.recognize(
      {
        identifiers: [],
        titles: ["High Pressure Mineralogy Survey"],
        text: "High Pressure Mineralogy Survey © 2015 Institute of Fluid Physics",
        corroboration:
          "High Pressure Mineralogy Survey © 2015 Institute of Fluid Physics",
        fallback: "High Pressure Mineralogy Survey",
      },
      new AbortController().signal,
    );
    expect(blocked.recognition.state).toBe("candidates");

    const fullMatch = await instSvc.recognize(
      {
        identifiers: [],
        titles: ["High Pressure Mineralogy Survey"],
        text: "High Pressure Mineralogy Survey by American Geological Institute",
        corroboration:
          "High Pressure Mineralogy Survey by American Geological Institute",
        fallback: "High Pressure Mineralogy Survey",
      },
      new AbortController().signal,
    );
    expect(fullMatch.recognition).toMatchObject({
      state: "recognized",
      step: 3,
    });
  }

  // Item 3: OpenAlex-only record (no DOI/arXiv/PMID/PMCID) does not count as
  // having a stable identifier: never auto-adopted alone, and never conflicts
  // with a verified Crossref DOI record for the same work.
  const openAlexOnly = parseMetadataObservation({
    ...openAlexVolRecord,
    observation_id: randomUUID(),
    metadata: {
      ...EMPTY_METADATA,
      title:
        "Plasticity Induced by Shock Waves in Nonequilibrium Molecular-Dynamics Simulations",
      publication_year: 1998,
      authors: [
        {
          kind: "person",
          display_name: "Brad Lee Holian",
          given_name: "Brad Lee",
          family_name: "Holian",
          orcid: null,
          affiliations: [],
        },
      ],
      identifiers: [
        { namespace: "openalex", value: "https://openalex.org/W2999999999" },
      ],
    },
  });
  const onlyOaSvc = new IntakeRecognitionService({
    lookup: async () => [],
    search: async () => [openAlexOnly],
  });
  const oaAlone = await onlyOaSvc.recognize(
    {
      identifiers: [],
      titles: [
        "Plasticity Induced by Shock Waves in Nonequilibrium Molecular-Dynamics Simulations",
      ],
      text: "Plasticity Induced by Shock Waves in Nonequilibrium Molecular-Dynamics Simulations Holian 1998",
      corroboration: "Holian 1998",
      fallback: "Plasticity",
    },
    new AbortController().signal,
  );
  expect(oaAlone.recognition.state).toBe("candidates");

  const oaNamed = await onlyOaSvc.recognizeNamed(
    {
      title:
        "Plasticity Induced by Shock Waves in Nonequilibrium Molecular-Dynamics Simulations",
    },
    EMPTY_METADATA,
    new AbortController().signal,
  );
  expect(oaNamed.recognition.state).toBe("candidates");

  const crossrefDoi = parseMetadataObservation({
    ...openAlexOnly,
    observation_id: randomUUID(),
    provenance: {
      ...openAlexOnly.provenance,
      provenance_id: randomUUID(),
      source_name: "crossref",
      source_record_id: "10.1126/science.280.5372.2085",
    },
    metadata: {
      ...openAlexOnly.metadata,
      identifiers: [
        { namespace: "doi", value: "10.1126/science.280.5372.2085" },
      ],
    },
  });
  const mixedSvc = new IntakeRecognitionService({
    lookup: async () => [],
    search: async () => [crossrefDoi, openAlexOnly],
  });
  const mixedRes = await mixedSvc.recognize(
    {
      identifiers: [],
      titles: [
        "Plasticity Induced by Shock Waves in Nonequilibrium Molecular-Dynamics Simulations",
      ],
      text: "Plasticity Induced by Shock Waves in Nonequilibrium Molecular-Dynamics Simulations Holian 1998",
      corroboration: "Holian 1998",
      fallback: "Plasticity",
    },
    new AbortController().signal,
  );
  expect(mixedRes.recognition).toMatchObject({ state: "recognized", step: 3 });
  expect(mixedRes.metadata.identifiers).toEqual([
    { namespace: "doi", value: "10.1126/science.280.5372.2085" },
  ]);
});

it("verifies a step-2 own DOI when page-1 text matches the title within >=0.95 similarity (e.g. COMPUTER SOFTWARE REVIEWS Reaxys)", async () => {
  const reviewObs = observation(
    "crossref",
    "Computer Software Review: Reaxys",
    "10.1021/ci900437n",
  );
  const service = new IntakeRecognitionService({
    lookup: async () => [reviewObs],
    search: async () => [],
  });
  const result = await service.recognize(
    {
      identifiers: [{ namespace: "doi", value: "10.1021/ci900437n" }],
      titles: [
        "Reaxys. . Elsevier Properties SA, 360 Park Avenue South, New York, NY 10010-1710.",
      ],
      text: "COMPUTER SOFTWARE REVIEWS Reaxys. . Elsevier Properties SA, 360 Park Avenue South, New York, NY 10010-1710. Chemical knowledge is hard to extract...",
      corroboration: "J. Chem. Inf. Model. 2009, 49, 2897-2898",
      fallback: "Reaxys",
    },
    new AbortController().signal,
  );
  expect(result.recognition).toMatchObject({ state: "recognized", step: 2 });
  expect(result.metadata.title).toBe("Computer Software Review: Reaxys");

  // Unrelated cited DOI title must still be rejected at step 2.
  const unrelatedSvc = new IntakeRecognitionService({
    lookup: async () => [
      observation(
        "crossref",
        "Quantum Teleportation Between Distant Matter Qubits",
        "10.1126/science.1167209",
      ),
    ],
    search: async () => [],
  });
  const rejected = await unrelatedSvc.recognize(
    {
      identifiers: [{ namespace: "doi", value: "10.1126/science.1167209" }],
      titles: ["Femtosecond XANES Study of an Iron(II) Complex"],
      text: "Femtosecond XANES Study of an Iron(II) Complex 10.1126/science.1167209",
      corroboration: "2009",
      fallback: "Femtosecond XANES Study of an Iron(II) Complex",
    },
    new AbortController().signal,
  );
  expect(rejected.recognition.state).toBe("unrecognized");
});

it("verifies a bare arXiv filename clue against first-page title and rejects it when titles mismatch", async () => {
  const arxivObs = (title: string) =>
    parseMetadataObservation({
      observation_id: randomUUID(),
      metadata: {
        ...EMPTY_METADATA,
        title,
        publication_year: 2026,
        identifiers: [{ namespace: "arxiv", value: "2612.15312" }],
      },
      provenance: {
        provenance_id: randomUUID(),
        source_kind: "metadata-provider",
        source_name: "arxiv",
        source_record_id: "2612.15312",
        observed_at: "2026-12-11T00:00:00Z",
        input_sha256: "b".repeat(64),
        parameters_sha256: null,
      },
      source_type: null,
      source_type_mapping_version: null,
      version_role: "preprint",
      version_links: [],
      asset_hints: [],
      declared_keywords: [],
      reference_texts: [],
      reference_count: null,
      cited_by_count: null,
    });
  const clues = fileRecognitionClues({
    file_name: "2612.15312v1",
    status: "read",
    reason: null,
    unread: null,
    info: { title: null, subject: null, keywords: null },
    xmp: { title: null, identifier: null, dois: [] },
    pages: [
      {
        page_index: 0,
        text: "Thermodynamic Stability of Synthetic Tetrazine Salts Jane Doe 2026",
      },
    ],
    prominent_titles: ["Thermodynamic Stability of Synthetic Tetrazine Salts"],
    identifiers: [{ namespace: "arxiv", value: "2612.15312" }],
  });

  const matchingService = new IntakeRecognitionService({
    lookup: async () => [
      arxivObs("Thermodynamic Stability of Synthetic Tetrazine Salts"),
    ],
    search: async () => [],
  });
  const accepted = await matchingService.recognize(
    clues,
    new AbortController().signal,
  );
  expect(accepted.recognition).toMatchObject({ state: "recognized", step: 2 });
  expect(accepted.metadata.identifiers).toEqual([
    { namespace: "arxiv", value: "2612.15312" },
  ]);

  const mismatchService = new IntakeRecognitionService({
    lookup: async () => [
      arxivObs("Completely Different Paper Whose ArXiv Number Was Misnamed"),
    ],
    search: async () => [],
  });
  const rejected = await mismatchService.recognize(
    clues,
    new AbortController().signal,
  );
  expect(rejected.recognition).toMatchObject({
    state: "unrecognized",
    step: 4,
  });
  expect(rejected.metadata.identifiers).toEqual([]);
});

it("immediately falls back remaining batch items to the next provider after a 429 triggers long backoff", async () => {
  const papers = [
    { id: "2612.14894", title: "Batch Paper One On Fast Backoff" },
    { id: "2612.13968", title: "Batch Paper Two On Fast Backoff" },
    { id: "2612.15154", title: "Batch Paper Three On Fast Backoff" },
    { id: "2612.15071", title: "Batch Paper Four On Fast Backoff" },
  ] as const;
  let primaryRequests = 0;
  let fallbackRequests = 0;
  const server = createHttpServer((request, response) => {
    const reqUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname.startsWith("/graph/v1/")) {
      primaryRequests += 1;
      response.writeHead(429, { "Content-Length": 0 });
      response.end();
      return;
    }
    if (reqUrl.pathname === "/api/query") {
      fallbackRequests += 1;
      const id = reqUrl.searchParams.get("id_list") ?? "";
      const match = papers.find((p) => p.id === id);
      const xml = match
        ? `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/${match.id}v1</id>
    <published>2026-12-01T00:00:00Z</published>
    <title>${match.title}</title>
    <author><name>Ada Lovelace</name></author>
  </entry>
</feed>`
        : `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"></feed>`;
      response.writeHead(200, {
        "Content-Type": "application/atom+xml",
        "Content-Length": Buffer.byteLength(xml),
      });
      response.end(xml);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const coordinator = new NetworkBudgetCoordinator();
  const policy = {
    allowed_schemes: ["http"] as const,
    allowed_classes: ["loopback"] as const,
    allowed_addresses: ["127.0.0.1"] as const,
    allowed_ports: [{ scheme: "http" as const, port }],
  };
  try {
    const primaryTransport = createAgentTransport({
      resolver: () => ["127.0.0.1"],
      policy,
      coordinator,
      scope: "semantic-scholar/api/graph",
      limits: {
        retryAfterScope: "group",
        maxConcurrency: 1,
        maxHostConcurrency: 2,
        minimumIntervalMs: 1_000,
        rateLimitBackoffMs: 60_000,
        serverErrorBackoffMs: 30_000,
        maxResponseBytes: 4_194_304,
        maxRedirects: 0,
        maxRetries: 1,
      },
    });
    const fallbackTransport = createAgentTransport({
      resolver: () => ["127.0.0.1"],
      policy,
      coordinator,
      scope: "arxiv/api/query",
      limits: {
        retryAfterScope: "group",
        maxConcurrency: 1,
        maxHostConcurrency: 2,
        minimumIntervalMs: 10,
        rateLimitBackoffMs: 60_000,
        serverErrorBackoffMs: 30_000,
        maxResponseBytes: 4_194_304,
        maxRedirects: 0,
        maxRetries: 1,
      },
    });
    const toLocal = (url: string) => {
      const parsed = new URL(url);
      return `http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`;
    };
    const s2 = new SemanticScholarRestAdapter({
      origin: "https://api.semanticscholar.org/graph/v1",
      transport: {
        request: (url, opts) =>
          requestMetadataResponse(
            primaryTransport,
            {
              endpoint: toLocal(url),
              method: "GET",
              timeout_ms: METADATA_HTTP_TIMEOUT_MS,
              headers: [["accept", "application/json"]],
              body: new Uint8Array(),
              ...(opts?.signal ? { signal: opts.signal } : {}),
            },
            "json",
          ),
      },
    });
    const arxiv = new ArxivRestAdapter({
      origin: "https://export.arxiv.org/api/query",
      transport: {
        request: (url, opts) =>
          requestMetadataResponse(
            fallbackTransport,
            {
              endpoint: toLocal(url),
              method: "GET",
              timeout_ms: METADATA_HTTP_TIMEOUT_MS,
              headers: [["accept", "application/atom+xml"]],
              body: new Uint8Array(),
              ...(opts?.signal ? { signal: opts.signal } : {}),
            },
            "atom",
          ),
      },
    });
    const registry = {
      ...buildMetadataRegistry({
        topic_search_ports: [s2, arxiv],
        lookup_ports: [s2, arxiv],
        reference_query_ports: [s2],
        readiness: {},
        endpoints: {
          "semantic-scholar": `http://127.0.0.1:${port}/graph/v1`,
          arxiv: `http://127.0.0.1:${port}/api/query`,
        },
        capabilities: {
          "semantic-scholar": ["topic-search", "lookup", "reference-query"],
          arxiv: ["topic-search", "lookup"],
        },
      }),
      lookup_selection: ["semantic-scholar", "arxiv"],
      topic_selection: ["semantic-scholar", "arxiv"],
      reference_selection: ["semantic-scholar"],
    };
    const service = new IntakeRecognitionService(
      metadataRecognitionSources(registry),
    );
    const started = Date.now();
    const results = await Promise.all(
      papers.map((paper) =>
        service.recognize(
          {
            identifiers: [{ namespace: "arxiv", value: paper.id }],
            titles: [paper.title],
            text: `${paper.title} arXiv:${paper.id} Ada Lovelace 2026`,
            corroboration: `${paper.title} Ada Lovelace 2026`,
            fallback: paper.title,
          },
          new AbortController().signal,
        ),
      ),
    );
    const elapsedMs = Date.now() - started;
    expect(elapsedMs).toBeLessThan(5_000);
    expect(primaryRequests).toBe(1);
    expect(fallbackRequests).toBe(papers.length);
    for (let i = 0; i < papers.length; i++) {
      expect(results[i]!.recognition).toMatchObject({
        state: "recognized",
        step: 2,
      });
      expect(results[i]!.metadata.title).toBe(papers[i]!.title);
      expect(results[i]!.observation?.provenance.source_name).toBe("arxiv");
    }
  } finally {
    coordinator.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const cancelObs = observation("crossref", "Cancel case", "10.5555/c");
const cancelDoi = { namespace: "doi" as const, value: "10.5555/c" };
const cancelMeta = { ...EMPTY_METADATA, title: "Cancel case" };
const defer = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
};

it.each([
  ["pre", "abort", false, false],
  ["sync-abort", "abort", false, false],
  ["same-resolve", "abort", true, false],
  ["same-reject", "abort", true, false],
  ["late-reject", "abort", true, true],
  ["iter-abort", "abort", true, true],
  ["normal", "recognized", true, true],
  ["error", "unrecognized", true, true],
] as const)("cancellation rule: %s", async (kind, outcome, listener, byId) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  const ctrl = new AbortController();
  const reason = new Error("aborted");
  const addSpy = vi.spyOn(ctrl.signal, "addEventListener");
  const rmSpy = vi.spyOn(ctrl.signal, "removeEventListener");
  const d = defer<readonly MetadataObservation[]>();
  const late: Array<() => void> = [];
  const fail = async () => Promise.reject(new Error("fail"));
  const search = vi.fn(async () => []);
  let returned = false;
  const iter = () => {
    const n = defer<IteratorResult<readonly MetadataObservation[]>>();
    const r = defer<IteratorResult<readonly MetadataObservation[]>>();
    late.push(() => (n.reject(new Error("n")), r.reject(new Error("r"))));
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => n.promise,
        return: () => ((returned = true), r.promise),
      }),
    };
  };
  const svc = new IntakeRecognitionService({
    lookup:
      kind === "normal"
        ? async () => [cancelObs]
        : kind === "error"
          ? fail
          : kind === "late-reject"
            ? () => d.promise
            : async () => [],
    search:
      kind === "sync-abort"
        ? () => (ctrl.abort(reason), d.promise)
        : kind === "same-resolve" || kind === "same-reject"
          ? () => d.promise
          : search,
    ...(kind === "iter-abort" ? { lookupBatches: iter } : {}),
  });
  try {
    if (kind === "pre") ctrl.abort(reason);
    const key = byId ? { identifier: cancelDoi } : { title: "Cancel case" };
    const work = svc.recognizeNamed(key, cancelMeta, ctrl.signal);
    if (kind === "same-resolve") d.resolve([cancelObs]);
    if (kind === "same-reject") d.reject(new Error("boom"));
    if (kind === "sync-abort" || kind === "late-reject")
      late.push(() => d.reject(new Error("late")));
    if (kind !== "pre" && kind !== "sync-abort" && outcome === "abort")
      ctrl.abort(reason);
    if (outcome === "abort") await expect(work).rejects.toBe(reason);
    else expect((await work).recognition.state).toBe(outcome);
    if (kind === "pre") expect(search).not.toHaveBeenCalled();
    if (kind === "iter-abort") expect(returned).toBe(true);
    for (const fire of late) fire();
    await new Promise((r) => setTimeout(r, 20));
    expect(unhandled).toEqual([]);
    const fns = (s: typeof addSpy | typeof rmSpy) =>
      s.mock.calls.filter(([t]) => t === "abort").map(([, fn]) => fn);
    const added = fns(addSpy);
    if (listener) expect(added.length).toBeGreaterThan(0);
    expect(fns(rmSpy)).toEqual(expect.arrayContaining(added));
    expect(fns(rmSpy).length).toBe(added.length);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
