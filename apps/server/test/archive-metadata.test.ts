import { expect, it } from "vitest";
import { ARTICLE_KINDS } from "@sciretriever/contracts";
import type { DshAgentRuntime } from "../src/agents/dsh/runtime.js";
import { coreProcessingFixture } from "./core-processing-fixture.js";
import { SqliteAnnotationStorage } from "../src/storage/structure-annotations.js";
import { SqliteDocumentStorage } from "../src/document/storage.js";
import { ArchiveMetadataService } from "../src/literature/archive-metadata.js";
import {
  ARCHIVE_METADATA_METHOD,
  dshMetadataProposer,
} from "../src/literature/metadata-agent.js";
import type { MetadataFragment } from "../src/literature/metadata-proposals.js";
it("uses DSH over corrected front matter, keeps authority bibliography, applies abstract evidence and reports usage", async () => {
  const e = await coreProcessingFixture({ analysisModel: true });
  try {
    e.setText(
      "# Abstract\n\nA corrected synthetic abstract.\n\n# Introduction\n\nSynthetic body.\n\n# References\n\n[1] Example doi:10.1234/example\n",
    );
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    const proof = await e.app.proofreading!.build({
      asset_id: e.asset.asset_id,
    });
    // Parsing now forms a default draft. Publish the valid corrected version
    // against that current revision instead of deliberately losing its CAS.
    const current = await e.app.database.documentDefault(
      e.rawParseRequest.literature_id,
      e.asset.asset_id,
      e.asset.sha256,
    );
    const published = await e.app.proofreadDocuments.publish({
      literature_id: e.rawParseRequest.literature_id,
      asset_id: e.asset.asset_id,
      proofread_id: proof.version.proofread_id,
      expected_default_revision: current?.revision ?? null,
    });
    expect(published.default_updated).toBe(true);
    const doc = published.document;
    const annotation = await e.app.structureAnnotations!.build({
      document_version_id: doc.document_version_id,
      max_prefix_characters: 128,
    });
    const store = new SqliteAnnotationStorage(e.app.database, e.app.files);
    const fragment = (await store.byId(
      annotation.annotation_id,
    ))!.segment_roles.find((s) => s.role === "abstract")!.segment_id;
    e.setModel(() => ({
      proposals: [
        {
          field: "abstract",
          value: "A corrected synthetic abstract.",
          fragment_ids: [fragment],
        },
        {
          field: "article_kind",
          value: "research-article",
          fragment_ids: [fragment],
        },
      ],
    }));
    const before = await e.app.metadataFields.read(
      e.rawParseRequest.literature_id,
    );
    const calls = e.modelCalls;
    const result = await e.app.archiveMetadata.build({
      literature_id: e.rawParseRequest.literature_id,
      document_version_id: doc.document_version_id,
      annotation_id: annotation.annotation_id,
      expected_revision: before.metadata_revision,
    });
    expect(e.modelCalls - calls).toBe(1);
    expect(result.usage.calls).toBe(1);
    const after = await e.app.metadataFields.read(
      e.rawParseRequest.literature_id,
    );
    expect(after.literature.metadata.abstract).toBe(
      "A corrected synthetic abstract.",
    );
    expect(after.literature.metadata.title).toBe(
      before.literature.metadata.title,
    );
    expect(
      after.field_states.find((f) => f.field === "abstract")?.evidence,
    ).toMatchObject({
      source: "proofread",
      document_version_id: doc.document_version_id,
      fragment_ids: [fragment],
    });
    // A stale metadata revision is rejected before another model request.
    await expect(
      e.app.archiveMetadata.build({
        literature_id: e.rawParseRequest.literature_id,
        document_version_id: doc.document_version_id,
        annotation_id: annotation.annotation_id,
        expected_revision: before.metadata_revision,
      }),
    ).rejects.toThrow("metadata-revision-stale");
    expect(e.modelCalls - calls).toBe(1);
    e.setModel(() => ({
      proposals: [
        {
          field: "abstract",
          value: "Invalid\u0000abstract",
          fragment_ids: [fragment],
        },
      ],
    }));
    await expect(
      e.app.archiveMetadata.build({
        literature_id: e.rawParseRequest.literature_id,
        document_version_id: doc.document_version_id,
        annotation_id: annotation.annotation_id,
        expected_revision: after.metadata_revision,
      }),
    ).rejects.toMatchObject({
      output: { usage: { calls: 1, input_tokens: 100, output_tokens: 50 } },
    });
    expect(e.modelCalls - calls).toBe(2);
  } finally {
    await e.close();
  }
});
it("detects required metadata omissions without inventing values", async () => {
  const e = await coreProcessingFixture({ analysisModel: false });
  try {
    e.setText("# Abstract\n\nSynthetic text.\n\n# References\n\n[1] Example\n");
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    const proof = await e.app.proofreading!.build({
      asset_id: e.asset.asset_id,
    });
    const current = await e.app.database.documentDefault(
      e.rawParseRequest.literature_id,
      e.asset.asset_id,
      e.asset.sha256,
    );
    const published = await e.app.proofreadDocuments.publish({
      literature_id: e.rawParseRequest.literature_id,
      asset_id: e.asset.asset_id,
      proofread_id: proof.version.proofread_id,
      expected_default_revision: current?.revision ?? null,
    });
    expect(published.default_updated).toBe(true);
    const doc = published.document;
    const annotation = await e.app.structureAnnotations!.build({
      document_version_id: doc.document_version_id,
      max_prefix_characters: 128,
    });
    const before = await e.app.metadataFields.read(
      e.rawParseRequest.literature_id,
    );
    const cleared = await e.app.metadataFields.edit({
      literature_id: e.rawParseRequest.literature_id,
      expected_revision: before.metadata_revision,
      set: [{ field: "article_kind", value: null }],
      unlock: [],
    });
    let supplied: readonly MetadataFragment[] = [];
    const service = new ArchiveMetadataService(
      e.app.database,
      e.app.metadataFields,
      new SqliteDocumentStorage(e.app.database, e.app.files),
      new SqliteAnnotationStorage(e.app.database, e.app.files),
      {
        async propose(fragments) {
          supplied = fragments;
          return {
            value: { proposals: [] },
            usage: { calls: 1, input_tokens: 7, output_tokens: 1 },
            model: { provider: "fake", model: "fake" },
          };
        },
      },
    );
    const result = await service.build({
      literature_id: e.rawParseRequest.literature_id,
      document_version_id: doc.document_version_id,
      annotation_id: annotation.annotation_id,
      expected_revision: cleared.metadata_revision,
    });
    expect(result.status).toBe("failed");
    expect(result.missing).toContain("metadata-missing:article_kind");
    expect(supplied.length).toBeGreaterThan(0);
    expect(
      (await e.app.metadataFields.read(e.rawParseRequest.literature_id))
        .literature.metadata.article_kind,
    ).toBeNull();
  } finally {
    await e.close();
  }
});

it("clears needs_metadata when the archive metadata step accepts a title from proofread full text", async () => {
  const e = await coreProcessingFixture({ analysisModel: true });
  try {
    // Admit an unrecognized PDF-only paper marked needs_metadata (placeholder title).
    const batch = await e.app.importSessions.create(
      { format: "file", source: null, scope: "Scanned" },
      { kind: "local", origin: "cli" },
    );
    const { recognitionPdf } = await import("./intake-recognition-fixture.js");
    const pdfBytes = recognitionPdf({ pages: [[]] });
    async function* stream(data: Uint8Array) {
      yield data;
    }
    await e.app.importSessions.receiveFileItem(
      batch.batch_id,
      "scan-placeholder.pdf",
      null,
      stream(pdfBytes),
    );
    let ready = false;
    for (let i = 0; i < 100; i++) {
      const p = await e.app.importSessions.preview(batch.batch_id);
      if (p.recognition.state === "done") {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(ready).toBe(true);
    await e.app.importSessions.confirm(batch.batch_id);
    const marked = await e.app.library.search({
      query: { needs_metadata: true },
    });
    expect(marked.items).toHaveLength(1);
    const literatureId = marked.items[0]!.literature.literature_id;
    const detail = await e.app.library.detail(literatureId);
    const asset = detail.primary_pdf!.asset;

    e.setText(
      "# Full Text Extracted Title\n\n# Abstract\n\nA corrected synthetic abstract.\n",
    );
    await e.app.documentProcessing.parseDocuments({
      literature_id: literatureId,
      asset_id: asset.asset_id,
      asset_sha256: asset.sha256,
      profiles: e.rawParseRequest.profiles,
      force: false,
    });
    const proof = await e.app.proofreading!.build({
      asset_id: asset.asset_id,
    });
    const currentDefault = await e.app.database.documentDefault(
      literatureId,
      asset.asset_id,
      asset.sha256,
    );
    const published = await e.app.proofreadDocuments.publish({
      literature_id: literatureId,
      asset_id: asset.asset_id,
      proofread_id: proof.version.proofread_id,
      expected_default_revision: currentDefault?.revision ?? null,
    });
    const doc = published.document;
    const annotation = await e.app.structureAnnotations!.build({
      document_version_id: doc.document_version_id,
      max_prefix_characters: 128,
    });
    const store = new SqliteAnnotationStorage(e.app.database, e.app.files);
    const storedAnn = (await store.byId(annotation.annotation_id))!;
    const titleSeg = storedAnn.segment_roles[0]!.segment_id;

    // 1) Proposing only abstract (no title) leaves needs_metadata set.
    e.setModel(() => ({
      proposals: [
        {
          field: "abstract",
          value: "A corrected synthetic abstract.",
          fragment_ids: [titleSeg],
        },
      ],
    }));
    const rev1 = (await e.app.metadataFields.read(literatureId))
      .metadata_revision;
    await e.app.archiveMetadata.build({
      literature_id: literatureId,
      document_version_id: doc.document_version_id,
      annotation_id: annotation.annotation_id,
      expected_revision: rev1,
    });
    expect((await e.app.library.detail(literatureId)).needs_metadata).toBe(
      true,
    );

    // 2) Proposing and accepting title from proofread full text clears needs_metadata.
    e.setModel(() => ({
      proposals: [
        {
          field: "title",
          value: "Full Text Extracted Title",
          fragment_ids: [titleSeg],
        },
      ],
    }));
    const rev2 = (await e.app.metadataFields.read(literatureId))
      .metadata_revision;
    await e.app.archiveMetadata.build({
      literature_id: literatureId,
      document_version_id: doc.document_version_id,
      annotation_id: annotation.annotation_id,
      expected_revision: rev2,
    });
    const finalDetail = await e.app.library.detail(literatureId);
    expect(finalDetail.literature.metadata.title).toBe(
      "Full Text Extracted Title",
    );
    expect(finalDetail.needs_metadata).toBe(false);
  } finally {
    await e.close();
  }
}, 40000);

it("lets proofread archive metadata replace analysis/original-text title while keeping manual locks", async () => {
  const e = await coreProcessingFixture({ analysisModel: true });
  try {
    const batch = await e.app.importSessions.create(
      { format: "file", source: null, scope: "OriginalTextProofread" },
      { kind: "local", origin: "cli" },
    );
    const { recognitionPdf } = await import("./intake-recognition-fixture.js");
    const pdfBytes = recognitionPdf({ pages: [[]] });
    async function* stream(data: Uint8Array) {
      yield data;
    }
    await e.app.importSessions.receiveFileItem(
      batch.batch_id,
      "original-text-paper.pdf",
      null,
      stream(pdfBytes),
    );
    let ready = false;
    for (let i = 0; i < 100; i++) {
      const p = await e.app.importSessions.preview(batch.batch_id);
      if (p.recognition.state === "done") {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(ready).toBe(true);
    await e.app.importSessions.confirm(batch.batch_id);
    const marked = await e.app.library.search({
      query: { needs_metadata: true },
    });
    const literatureId = marked.items[0]!.literature.literature_id;
    const detail = await e.app.library.detail(literatureId);
    const asset = detail.primary_pdf!.asset;

    // Seed an analysis/original-text observation on this paper (authority source, lowest precedence).
    const { randomUUID } = await import("node:crypto");
    const { EMPTY_METADATA, parseMetadataObservation } = await import(
      "@sciretriever/contracts"
    );
    const otObs = parseMetadataObservation({
      observation_id: randomUUID(),
      source_type: "journal-article",
      source_type_mapping_version: null,
      provenance: {
        provenance_id: randomUUID(),
        source_kind: "analysis",
        source_name: "original-text",
        source_record_id: asset.asset_id,
        observed_at: "2026-12-04T00:00:00Z",
        input_sha256: asset.sha256,
        parameters_sha256: "b".repeat(64),
      },
      metadata: {
        ...EMPTY_METADATA,
        title: "Rough Original Text Title",
        venue: "Acta Materials",
        publication_year: 2024,
      },
      version_role: "published",
      version_links: [],
      declared_keywords: [],
      reference_texts: [],
      reference_count: null,
      cited_by_count: null,
      asset_hints: [],
    });
    const accepted = await e.app.identity.observe(otObs, {
      target_literature_id: literatureId,
    });
    expect(accepted.disposition).toBe("accepted");
    const beforeArchive = await e.app.metadataFields.read(literatureId);
    expect(beforeArchive.literature.metadata.title).toBe(
      "Rough Original Text Title",
    );
    expect(
      beforeArchive.field_states.find((s) => s.field === "title")?.evidence,
    ).toMatchObject({
      source: "authority",
      provenance: { source_kind: "analysis", source_name: "original-text" },
    });

    // Lock venue manually; archive proofread should replace title but preserve locked venue.
    await e.app.metadataFields.edit({
      literature_id: literatureId,
      expected_revision: beforeArchive.metadata_revision,
      set: [{ field: "venue", value: "User Locked Venue" }],
      unlock: [],
    });

    e.setText(
      "# Proofread Corrected Title\n\n# Abstract\n\nA corrected synthetic abstract.\n",
    );
    await e.app.documentProcessing.parseDocuments({
      literature_id: literatureId,
      asset_id: asset.asset_id,
      asset_sha256: asset.sha256,
      profiles: e.rawParseRequest.profiles,
      force: false,
    });
    const proof = await e.app.proofreading!.build({ asset_id: asset.asset_id });
    const currentDefault = await e.app.database.documentDefault(
      literatureId,
      asset.asset_id,
      asset.sha256,
    );
    const published = await e.app.proofreadDocuments.publish({
      literature_id: literatureId,
      asset_id: asset.asset_id,
      proofread_id: proof.version.proofread_id,
      expected_default_revision: currentDefault?.revision ?? null,
    });
    const doc = published.document;
    const annotation = await e.app.structureAnnotations!.build({
      document_version_id: doc.document_version_id,
      max_prefix_characters: 128,
    });
    const store = new SqliteAnnotationStorage(e.app.database, e.app.files);
    const titleSeg = (await store.byId(annotation.annotation_id))!
      .segment_roles[0]!.segment_id;

    e.setModel(() => ({
      proposals: [
        {
          field: "title",
          value: "Proofread Corrected Title",
          fragment_ids: [titleSeg],
        },
        {
          field: "venue",
          value: "Proofread Venue Should Not Override Lock",
          fragment_ids: [titleSeg],
        },
      ],
    }));
    const rev = (await e.app.metadataFields.read(literatureId))
      .metadata_revision;
    await e.app.archiveMetadata.build({
      literature_id: literatureId,
      document_version_id: doc.document_version_id,
      annotation_id: annotation.annotation_id,
      expected_revision: rev,
    });
    const afterArchive = await e.app.metadataFields.read(literatureId);
    expect(afterArchive.literature.metadata.title).toBe(
      "Proofread Corrected Title",
    );
    expect(
      afterArchive.field_states.find((s) => s.field === "title")?.evidence
        .source,
    ).toBe("proofread");
    expect(afterArchive.literature.metadata.venue).toBe("User Locked Venue");
    expect(
      afterArchive.field_states.find((s) => s.field === "venue")?.locked,
    ).toBe(true);
  } finally {
    await e.close();
  }
}, 40000);

it("prompts all documents to classify article_kind from content with archive-metadata-dsh-v3 and keeps long-document guidance consistent", async () => {
  const captured: {
    system: string;
    payload: { method: string };
    inputSha: string;
  }[] = [];
  const fakeRuntime = {
    readiness: () => ({ configured: true, missing: [] }),
    async execute(req: {
      messages: readonly {
        role: string;
        parts: readonly { text?: string }[];
      }[];
      input_sha256: string;
    }) {
      captured.push({
        system: req.messages[0]!.parts[0]!.text!,
        payload: JSON.parse(req.messages[1]!.parts[0]!.text!) as {
          method: string;
        },
        inputSha: req.input_sha256,
      });
      return {
        kind: "structured" as const,
        value: { proposals: [] },
        provenance: {
          provider: "fixture",
          model: "fixture",
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      };
    },
  } as unknown as DshAgentRuntime;
  const proposer = dshMetadataProposer(fakeRuntime)!;
  const fragments: MetadataFragment[] = [
    {
      fragment_id: "f1",
      page: 1,
      role: "abstract",
      text: "We measure catalytic turnover across five temperatures.",
    },
  ];

  await proposer.propose(fragments);
  await proposer.propose(fragments, undefined, { long_document: true });

  expect(captured).toHaveLength(2);
  const [normal, longDoc] = captured;
  expect(normal!.payload.method).toBe("archive-metadata-dsh-v3");
  expect(normal!.payload.method).toBe(ARCHIVE_METADATA_METHOD);
  expect(longDoc!.payload.method).toBe("archive-metadata-dsh-v3");
  for (const kind of ARTICLE_KINDS) {
    expect(normal!.system).toContain(kind);
  }
  expect(normal!.system).toContain("content classification");
  expect(normal!.system).toContain("Do not guess missing factual");
  expect(normal!.system).toContain(
    "When uncertain, classify a paper reporting original results as research-article.",
  );
  // Long-document prompt appends only the page-window note, reusing the same article_kind rule.
  expect(longDoc!.system).toBe(
    `${normal!.system} These are only the first 20 and last 5 pages of a long document, not the whole paper.`,
  );
  expect(longDoc!.inputSha).not.toBe(normal!.inputSha);
});
