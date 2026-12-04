import { describe, expect, it } from "vitest";
import {
  EMPTY_METADATA,
  METADATA_FIELDS,
  parseMetadataFieldCandidate,
  type MetadataField,
  type MetadataFieldCandidate,
} from "@sciretriever/contracts";
import { adjudicateMetadataFields } from "../src/literature/metadata-fields.js";
function candidate(
  field: MetadataField,
  value: unknown,
  source: "authority" | "proofread" | "manual" | "original-text" = "authority",
): MetadataFieldCandidate {
  const isOriginalText = source === "original-text";
  return parseMetadataFieldCandidate({
    field,
    value,
    evidence:
      source === "proofread"
        ? {
            source,
            document_version_id: "fixed-document",
            fragment_ids: ["p1"],
          }
        : {
            source: isOriginalText ? "authority" : source,
            observation_id: `${source}-observation`,
            provenance: {
              provenance_id: "00000000-0000-4000-8000-000000000001",
              source_kind:
                source === "manual"
                  ? "user"
                  : isOriginalText
                    ? "analysis"
                    : "metadata-provider",
              source_name:
                source === "manual"
                  ? "bibliographic-import"
                  : isOriginalText
                    ? "original-text"
                    : "crossref",
              source_record_id: source === "manual" ? null : "record",
              observed_at: "2026-10-20T00:00:00Z",
              input_sha256: isOriginalText ? "a".repeat(64) : null,
              parameters_sha256: isOriginalText ? "b".repeat(64) : null,
            },
          },
  });
}
describe("field adjudication", () => {
  it.each([
    ["title", "Authority title", "Proofread title", "Authority title"],
    ["abstract", "Provider abstract", "Article abstract", "Article abstract"],
    ["article_kind", "review", "research-article", "research-article"],
    [
      "publication_form",
      "journal-article",
      "conference-paper",
      "journal-article",
    ],
    ["language", "en", "fr", "fr"],
  ] as const)("uses the accepted priority for %s", (field, a, b, expected) => {
    const result = adjudicateMetadataFields({
      current: EMPTY_METADATA,
      states: [],
      candidates: [candidate(field, b, "proofread"), candidate(field, a)],
    });
    expect(result.metadata[field]).toEqual(expected);
    expect(result.states[0]?.conflict).toBe(true);
    expect(result.states[0]?.conflicts).toHaveLength(1);
  });
  it("preserves a manual empty value across repeated archive and observation arrivals", () => {
    const first = adjudicateMetadataFields({
      current: EMPTY_METADATA,
      states: [],
      candidates: [candidate("title", "provider")],
      manual: [candidate("title", null, "manual")],
    });
    const next = adjudicateMetadataFields({
      current: first.metadata,
      states: first.states,
      candidates: [candidate("title", "replacement")],
    });
    expect(next.metadata.title).toBeNull();
    expect(next.states[0]?.locked).toBe(true);
  });
  it("adds missing fields after READY but preserves adjudicated nonempty fields and records conflicts", () => {
    const first = adjudicateMetadataFields({
      current: EMPTY_METADATA,
      states: [],
      candidates: [candidate("title", "old")],
    });
    const next = adjudicateMetadataFields({
      current: first.metadata,
      states: first.states,
      preserve_nonempty: true,
      candidates: [
        candidate("title", "new"),
        candidate("abstract", "new abstract"),
      ],
    });
    expect(next.metadata.title).toBe("old");
    expect(next.metadata.abstract).toBe("new abstract");
    expect(next.states.find((s) => s.field === "title")?.conflict).toBe(true);
  });
  it("does not fabricate provenance for legacy values", () => {
    const result = adjudicateMetadataFields({
      current: { ...EMPTY_METADATA, title: "legacy" },
      states: [],
      preserve_nonempty: true,
      candidates: [candidate("title", "new")],
    });
    expect(result.metadata.title).toBe("legacy");
    expect(result.states).toEqual([]);
  });
  it("normalizes case and spacing for conflict comparison and preserves the winning text", () => {
    const result = adjudicateMetadataFields({
      current: EMPTY_METADATA,
      states: [],
      candidates: [
        candidate("title", "A   Study"),
        candidate("title", "a study", "proofread"),
      ],
    });
    expect(result.states[0]?.conflict).toBe(false);
  });
  it("rejects stale states instead of overwriting unrelated manual edits", () => {
    const first = adjudicateMetadataFields({
      current: EMPTY_METADATA,
      states: [],
      manual: [candidate("title", "manual", "manual")],
      candidates: [],
    });
    expect(() =>
      adjudicateMetadataFields({
        current: { ...first.metadata, title: "changed" },
        states: first.states,
        candidates: [],
      }),
    ).toThrow("stale");
  });
  it("strictly validates the selected field type and evidence shape", () => {
    expect(METADATA_FIELDS).not.toContain("document_type");
    expect(() => candidate("article_kind", "journal-article")).toThrow();
    expect(() => candidate("publication_form", "preprint")).toThrow();
    expect(() => candidate("authors", ["A"])).toThrow();
    expect(() =>
      parseMetadataFieldCandidate({ ...candidate("title", "x"), extra: true }),
    ).toThrow();
  });
  it("gives analysis/original-text the lowest precedence below metadata-provider, proofread and manual", () => {
    const initial = adjudicateMetadataFields({
      current: EMPTY_METADATA,
      states: [],
      candidates: [
        candidate("title", "Original text title", "original-text"),
        candidate("venue", "Original text journal", "original-text"),
        candidate("abstract", "Original text abstract", "original-text"),
      ],
    });
    expect(initial.metadata.title).toBe("Original text title");
    expect(
      initial.states.find((s) => s.field === "title")?.evidence,
    ).toMatchObject({
      source: "authority",
      provenance: { source_kind: "analysis", source_name: "original-text" },
    });

    // Original-text ranks after metadata-provider even when passed first.
    const sameRoundProvider = adjudicateMetadataFields({
      current: EMPTY_METADATA,
      states: [],
      candidates: [
        candidate("title", "Original text title", "original-text"),
        candidate("title", "Provider title", "authority"),
      ],
    });
    expect(sameRoundProvider.metadata.title).toBe("Provider title");
    expect(
      sameRoundProvider.states.find((s) => s.field === "title")?.evidence,
    ).toMatchObject({
      source: "authority",
      provenance: { source_kind: "metadata-provider", source_name: "crossref" },
    });

    // Original-text yields to proofread even for authority-first fields like title.
    const sameRoundProofread = adjudicateMetadataFields({
      current: EMPTY_METADATA,
      states: [],
      candidates: [
        candidate("title", "Original text title", "original-text"),
        candidate("title", "Proofread title", "proofread"),
      ],
    });
    expect(sameRoundProofread.metadata.title).toBe("Proofread title");
    expect(
      sameRoundProofread.states.find((s) => s.field === "title")?.evidence
        .source,
    ).toBe("proofread");

    // Proofread replaces original-text even after READY (preserve_nonempty: true).
    const afterProofread = adjudicateMetadataFields({
      current: initial.metadata,
      states: initial.states,
      preserve_nonempty: true,
      candidates: [candidate("title", "Proofread title", "proofread")],
    });
    expect(afterProofread.metadata.title).toBe("Proofread title");
    expect(
      afterProofread.states.find((s) => s.field === "title")?.evidence.source,
    ).toBe("proofread");

    // Metadata-provider replaces original-text even after READY (preserve_nonempty: true).
    const afterAuthority = adjudicateMetadataFields({
      current: initial.metadata,
      states: initial.states,
      preserve_nonempty: true,
      candidates: [candidate("venue", "Crossref Journal", "authority")],
    });
    expect(afterAuthority.metadata.venue).toBe("Crossref Journal");
    expect(
      afterAuthority.states.find((s) => s.field === "venue")?.evidence,
    ).toMatchObject({
      source: "authority",
      provenance: { source_kind: "metadata-provider", source_name: "crossref" },
    });

    // Manual lock is never overwritten by original-text.
    const locked = adjudicateMetadataFields({
      current: initial.metadata,
      states: initial.states,
      candidates: [],
      manual: [candidate("title", "User Locked Title", "manual")],
    });
    const afterOriginalText = adjudicateMetadataFields({
      current: locked.metadata,
      states: locked.states,
      candidates: [
        candidate("title", "Another original text title", "original-text"),
      ],
    });
    expect(afterOriginalText.metadata.title).toBe("User Locked Title");
    expect(
      afterOriginalText.states.find((s) => s.field === "title")?.locked,
    ).toBe(true);
  });
});
