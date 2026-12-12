import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { ARTICLE_KINDS } from "@sciretriever/contracts";
import { DshAgentRuntime } from "../src/agents/dsh/runtime.js";
import type { ModelRequest } from "../src/agents/model-protocol.js";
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
          field: "authors",
          value: [
            {
              kind: "person",
              display_name: "Fixture Author",
              given_name: "Fixture",
              family_name: "Author",
              orcid: null,
              affiliations: [],
            },
          ],
          fragment_ids: [fragment],
        },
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
      code: "invalid-contract",
      output: { usage: { calls: 2, input_tokens: 200, output_tokens: 100 } },
    });
    expect(e.modelCalls - calls).toBe(3);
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

it("prompts all documents to classify article_kind from content with archive-metadata-dsh-v5 and keeps long-document guidance consistent", async () => {
  const captured: {
    system: string;
    payload: { method: string };
    inputSha: string;
    toolChoice: string | undefined;
  }[] = [];
  const runtime = new DshAgentRuntime([
    {
      role: "analysis",
      provider: "fixture",
      model: "fixture",
      capabilities: ["structured_text", "tool_decision"],
      reasoning: "default",
      stream: false,
      context_window_tokens: 100000,
      max_output_tokens: 10000,
      adapter: {
        provider: "fixture",
        model: "fixture",
        execute: async () => {
          throw new Error("unexpected single execute");
        },
        executeModel: async (req, _opts, _signal, lifecycle) => {
          lifecycle?.onDispatched();
          const sys = req.messages.find((m) => m.role === "system")!;
          const usr = req.messages.find((m) => m.role === "user")!;
          captured.push({
            system: (sys.parts[0] as { text: string }).text,
            payload: JSON.parse((usr.parts[0] as { text: string }).text) as {
              method: string;
            },
            inputSha: req.input_sha256,
            toolChoice: req.tool_choice,
          });
          return {
            message: {
              role: "assistant",
              parts: [],
              tool_calls: [
                {
                  id: randomUUID(),
                  name: "submit_result",
                  arguments: { proposals: [] },
                },
              ],
            },
            stop_reason: "tool_calls",
            provenance: {
              provider: "fixture",
              model: "fixture",
              usage: { input_tokens: 10, output_tokens: 5 },
            },
          };
        },
      },
    },
  ]);
  try {
    const proposer = dshMetadataProposer(runtime)!;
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
    expect(normal!.payload.method).toBe("archive-metadata-dsh-v5");
    expect(normal!.payload.method).toBe(ARCHIVE_METADATA_METHOD);
    expect(longDoc!.payload.method).toBe("archive-metadata-dsh-v5");
    expect(normal!.toolChoice).toBe("required");
    for (const kind of ARTICLE_KINDS) {
      expect(normal!.system).toContain(kind);
    }
    expect(normal!.system).toContain(
      "preprint, accepted manuscript, or author manuscript",
    );
    expect(normal!.system).toContain("journal-article");
    expect(normal!.system).toContain("version role");
    expect(normal!.system).toContain("content classification");
    expect(normal!.system).toContain("Do not guess missing factual");
    expect(normal!.system).toContain(
      "Only include an author's orcid or an affiliation's ror when printed verbatim",
    );
    expect(normal!.system).toContain(
      "When uncertain, classify a paper reporting original results as research-article.",
    );
    // Long-document prompt appends only the page-window note, reusing the same article_kind rule.
    expect(longDoc!.system).toBe(
      `${normal!.system} These are only the first 20 and last 5 pages of a long document, not the whole paper.`,
    );
    expect(longDoc!.inputSha).not.toBe(normal!.inputSha);
  } finally {
    await runtime.close();
  }
});

it("returns per-item tool rejection in the same session for a bad ORCID and allows exactly one correction", async () => {
  const fragments: MetadataFragment[] = [
    {
      fragment_id: "f1",
      page: 1,
      role: "front-matter",
      text: "Jane Doe, ACS Central Science, catalytic turnover study (UNIQUE-SOURCE-FRAGMENT-MARKER).",
    },
  ];
  const badOrcidProposal = {
    proposals: [
      {
        field: "authors",
        value: [
          {
            kind: "person",
            display_name: "Jane Doe",
            given_name: "Jane",
            family_name: "Doe",
            orcid: "0000-0005-0123-0646",
            affiliations: [],
          },
        ],
        fragment_ids: ["f1"],
      },
      {
        field: "article_kind",
        value: "research-article",
        fragment_ids: ["f1"],
      },
    ],
  };
  const fixedProposal = {
    proposals: [
      {
        field: "authors",
        value: [
          {
            kind: "person",
            display_name: "Jane Doe",
            given_name: "Jane",
            family_name: "Doe",
            orcid: null,
            affiliations: [],
          },
        ],
        fragment_ids: ["f1"],
      },
      {
        field: "article_kind",
        value: "research-article",
        fragment_ids: ["f1"],
      },
    ],
  };

  const makeRuntime = (replies: Record<string, unknown>[]) => {
    const requests: ModelRequest[] = [];
    let turn = 0;
    const runtime = new DshAgentRuntime([
      {
        role: "analysis",
        provider: "fixture",
        model: "fixture-model",
        capabilities: ["structured_text", "tool_decision"],
        reasoning: "default",
        stream: false,
        context_window_tokens: 100000,
        max_output_tokens: 10000,
        adapter: {
          provider: "fixture",
          model: "fixture-model",
          execute: async () => {
            throw new Error("unexpected single execute");
          },
          executeModel: async (req, _opts, _signal, lifecycle) => {
            lifecycle?.onDispatched();
            requests.push(req);
            const args = replies[Math.min(turn++, replies.length - 1)]!;
            return {
              message: {
                role: "assistant",
                parts: [],
                tool_calls: [
                  {
                    id: `call-${turn}`,
                    name: "submit_result",
                    arguments: args,
                  },
                ],
              },
              stop_reason: "tool_calls",
              provenance: {
                provider: "fixture",
                model: "fixture-model",
                usage: { input_tokens: 120, output_tokens: 40 },
              },
            };
          },
        },
      },
    ]);
    return { runtime, requests };
  };

  // 1. Valid on first attempt -> 1 call.
  {
    const { runtime, requests } = makeRuntime([fixedProposal]);
    try {
      const result = await dshMetadataProposer(runtime)!.propose(fragments);
      expect(requests).toHaveLength(1);
      expect(result.usage).toEqual({
        calls: 1,
        input_tokens: 120,
        output_tokens: 40,
      });
      expect(result.value).toEqual(fixedProposal);
    } finally {
      await runtime.close();
    }
  }

  // 2. Bad ORCID on turn 1, fixed on turn 2 -> succeeds in exactly 2 calls in the same session.
  {
    const { runtime, requests } = makeRuntime([
      badOrcidProposal,
      fixedProposal,
    ]);
    try {
      const result = await dshMetadataProposer(runtime)!.propose(fragments);
      expect(requests).toHaveLength(2);
      expect(requests[1]!.cache_key).toBe(requests[0]!.cache_key);
      const toolMsg = requests[1]!.messages.find((m) => m.role === "tool");
      expect(toolMsg).toBeDefined();
      expect(toolMsg!.status).toBe("rejected");
      const receiptText = toolMsg!.parts
        .filter((p) => "text" in p)
        .map((p) => p.text)
        .join("");
      expect(receiptText).not.toContain("UNIQUE-SOURCE-FRAGMENT-MARKER");
      expect(JSON.parse(receiptText)).toMatchObject({
        accepted: false,
        issues: [
          {
            field: "authors",
            path: "authors[0].orcid",
            code: "orcid-checksum",
          },
        ],
      });
      expect(result.usage).toEqual({
        calls: 2,
        input_tokens: 240,
        output_tokens: 80,
      });
      expect(result.value).toEqual(fixedProposal);
    } finally {
      await runtime.close();
    }
  }

  // 3. Invalid on both turn 1 and turn 2 -> stops after 2 calls with original invalid-contract code.
  {
    const { runtime, requests } = makeRuntime([
      badOrcidProposal,
      badOrcidProposal,
      fixedProposal,
    ]);
    try {
      await expect(
        dshMetadataProposer(runtime)!.propose(fragments),
      ).rejects.toMatchObject({
        code: "invalid-contract",
        output: {
          usage: { calls: 2, input_tokens: 240, output_tokens: 80 },
          model: { provider: "fixture", model: "fixture-model" },
        },
      });
      expect(requests).toHaveLength(2);
    } finally {
      await runtime.close();
    }
  }
});

it("recovers end-to-end in ArchiveMetadataService when a bad ORCID is corrected on the retry turn", async () => {
  const e = await coreProcessingFixture({ analysisModel: true });
  try {
    e.setText(
      "# Abstract\n\nA corrected synthetic abstract.\n\n# Introduction\n\nSynthetic body.\n\n# References\n\n[1] Example doi:10.1234/example\n",
    );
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
    const doc = published.document;
    const annotation = await e.app.structureAnnotations!.build({
      document_version_id: doc.document_version_id,
      max_prefix_characters: 128,
    });
    const store = new SqliteAnnotationStorage(e.app.database, e.app.files);
    const fragment = (await store.byId(
      annotation.annotation_id,
    ))!.segment_roles.find((s) => s.role === "abstract")!.segment_id;

    let attempt = 0;
    e.setModel(() => {
      attempt++;
      return {
        proposals: [
          {
            field: "authors",
            value: [
              {
                kind: "person",
                display_name: "Jane Doe",
                given_name: "Jane",
                family_name: "Doe",
                orcid: attempt === 1 ? "0000-0005-0123-0646" : null,
                affiliations: [],
              },
            ],
            fragment_ids: [fragment],
          },
          {
            field: "article_kind",
            value: "research-article",
            fragment_ids: [fragment],
          },
        ],
      };
    });
    const before = await e.app.metadataFields.read(
      e.rawParseRequest.literature_id,
    );
    const callsBefore = e.modelCalls;
    const result = await e.app.archiveMetadata.build({
      literature_id: e.rawParseRequest.literature_id,
      document_version_id: doc.document_version_id,
      annotation_id: annotation.annotation_id,
      expected_revision: before.metadata_revision,
    });
    expect(result.status).toBe("completed");
    expect(result.usage.calls).toBe(2);
    expect(e.modelCalls - callsBefore).toBe(2);
  } finally {
    await e.close();
  }
}, 40000);

it("rejects missing required fields once for correction and fails with metadata-missing when still missing on retry", async () => {
  const e = await coreProcessingFixture({ analysisModel: true });
  try {
    const original = (await e.app.database.getLiterature(
      e.rawParseRequest.literature_id,
    ))!;
    await e.app.database.putLiterature({
      ...original,
      version_role: "preprint",
      metadata: {
        ...original.metadata,
        publication_form: null,
        article_kind: null,
      },
    });
    e.setText(
      "# Abstract\n\nA preprint manuscript submitted to a journal.\n\n# Introduction\n\nSynthetic body.\n\n# References\n\n[1] Example doi:10.1234/example\n",
    );
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    const proof = await e.app.proofreading!.build({
      asset_id: e.asset.asset_id,
    });
    const currentDefault = await e.app.database.documentDefault(
      e.rawParseRequest.literature_id,
      e.asset.asset_id,
      e.asset.sha256,
    );
    const published = await e.app.proofreadDocuments.publish({
      literature_id: e.rawParseRequest.literature_id,
      asset_id: e.asset.asset_id,
      proofread_id: proof.version.proofread_id,
      expected_default_revision: currentDefault?.revision ?? null,
    });
    const doc = published.document;
    const annotation = await e.app.structureAnnotations!.build({
      document_version_id: doc.document_version_id,
      max_prefix_characters: 128,
    });
    const store = new SqliteAnnotationStorage(e.app.database, e.app.files);
    const fragment = (await store.byId(
      annotation.annotation_id,
    ))!.segment_roles.find((s) => s.role === "abstract")!.segment_id;

    const baseProposals = [
      {
        field: "title",
        value: "Synthetic preprint paper",
        fragment_ids: [fragment],
      },
      {
        field: "authors",
        value: [
          {
            kind: "person",
            display_name: "Jane Doe",
            given_name: "Jane",
            family_name: "Doe",
            orcid: null,
            affiliations: [],
          },
        ],
        fragment_ids: [fragment],
      },
      { field: "publication_year", value: 2026, fragment_ids: [fragment] },
      {
        field: "article_kind",
        value: "research-article",
        fragment_ids: [fragment],
      },
    ];
    const completeProposals = [
      ...baseProposals,
      {
        field: "publication_form",
        value: "journal-article",
        fragment_ids: [fragment],
      },
    ];

    const makeRuntime = (replies: readonly Record<string, unknown>[]) => {
      const requests: ModelRequest[] = [];
      let index = 0;
      const runtime = new DshAgentRuntime([
        {
          role: "analysis",
          provider: "fixture",
          model: "fixture-model",
          capabilities: ["structured_text", "tool_decision"],
          reasoning: "default",
          stream: false,
          context_window_tokens: 100000,
          max_output_tokens: 10000,
          adapter: {
            provider: "fixture",
            model: "fixture-model",
            execute: async () => {
              throw new Error("unexpected single execute");
            },
            executeModel: async (req, _opts, _signal, lifecycle) => {
              lifecycle?.onDispatched();
              requests.push(req);
              const payload = replies[Math.min(index++, replies.length - 1)]!;
              return {
                message: {
                  role: "assistant",
                  parts: [],
                  tool_calls: [
                    {
                      id: randomUUID(),
                      name: "submit_result",
                      arguments: payload,
                    },
                  ],
                },
                stop_reason: "tool_calls",
                provenance: {
                  provider: "fixture",
                  model: "fixture-model",
                  usage: { input_tokens: 100, output_tokens: 30 },
                },
              };
            },
          },
        },
      ]);
      return { runtime, requests };
    };

    // 1. Both attempts omit publication_form -> rejected once with missing-required issue,
    //    then stops after 2 calls, publishes valid fields, and fails with metadata-missing:publication_form.
    {
      const { runtime, requests } = makeRuntime([
        { proposals: baseProposals },
        { proposals: baseProposals },
        { proposals: completeProposals },
      ]);
      try {
        const service = new ArchiveMetadataService(
          e.app.database,
          e.app.metadataFields,
          new SqliteDocumentStorage(e.app.database, e.app.files),
          store,
          dshMetadataProposer(runtime),
        );
        const before = await e.app.metadataFields.read(
          e.rawParseRequest.literature_id,
        );
        const result = await service.build({
          literature_id: e.rawParseRequest.literature_id,
          document_version_id: doc.document_version_id,
          annotation_id: annotation.annotation_id,
          expected_revision: before.metadata_revision,
        });
        expect(result.status).toBe("failed");
        expect(result.missing).toEqual(["metadata-missing:publication_form"]);
        expect(result.usage).toEqual({
          calls: 2,
          input_tokens: 200,
          output_tokens: 60,
        });
        expect(requests).toHaveLength(2);
        const toolMsg = requests[1]!.messages.find((m) => m.role === "tool")!;
        const feedback = JSON.parse(
          (toolMsg.parts[0] as { text: string }).text,
        ) as {
          accepted: boolean;
          issues: { field: string | null; path: string; code: string }[];
        };
        expect(feedback).toMatchObject({
          accepted: false,
          issues: [
            {
              field: "publication_form",
              path: "publication_form",
              code: "missing-required",
            },
          ],
        });
        const after = await e.app.metadataFields.read(
          e.rawParseRequest.literature_id,
        );
        expect(after.literature.metadata.article_kind).toBe("research-article");
        expect(after.literature.metadata.publication_form).toBeNull();
      } finally {
        await runtime.close();
      }
    }

    // 2. First attempt omits publication_form, second attempt supplies it -> completes in 2 calls.
    {
      const { runtime, requests } = makeRuntime([
        { proposals: baseProposals },
        { proposals: completeProposals },
      ]);
      try {
        const service = new ArchiveMetadataService(
          e.app.database,
          e.app.metadataFields,
          new SqliteDocumentStorage(e.app.database, e.app.files),
          store,
          dshMetadataProposer(runtime),
        );
        const before = await e.app.metadataFields.read(
          e.rawParseRequest.literature_id,
        );
        const result = await service.build({
          literature_id: e.rawParseRequest.literature_id,
          document_version_id: doc.document_version_id,
          annotation_id: annotation.annotation_id,
          expected_revision: before.metadata_revision,
        });
        expect(result.status).toBe("completed");
        expect(result.missing).toEqual([]);
        expect(result.usage).toEqual({
          calls: 2,
          input_tokens: 200,
          output_tokens: 60,
        });
        expect(requests).toHaveLength(2);
        const toolMsg = requests[1]!.messages.find((m) => m.role === "tool")!;
        const feedback = JSON.parse(
          (toolMsg.parts[0] as { text: string }).text,
        ) as {
          accepted: boolean;
          issues: { field: string | null; path: string; code: string }[];
        };
        expect(feedback).toMatchObject({
          accepted: false,
          issues: [
            {
              field: "publication_form",
              path: "publication_form",
              code: "missing-required",
            },
          ],
        });
        const after = await e.app.metadataFields.read(
          e.rawParseRequest.literature_id,
        );
        expect(after.literature.metadata.publication_form).toBe(
          "journal-article",
        );
      } finally {
        await runtime.close();
      }
    }
  } finally {
    await e.close();
  }
}, 40000);
