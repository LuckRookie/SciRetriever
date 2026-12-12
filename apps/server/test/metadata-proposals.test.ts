import { expect, it } from "vitest";
import {
  diagnoseMissingRequiredMetadataFields,
  validateMetadataProposals,
} from "../src/literature/metadata-proposals.js";
import { REQUIRED_ARCHIVE_METADATA_FIELDS } from "../src/literature/metadata-service.js";
const fragments = [
  {
    fragment_id: "p1",
    page: 1,
    role: "front-matter",
    text: "Synthetic paper DOI: 10.1234/example",
  },
  {
    fragment_id: "p2",
    page: 1,
    role: "abstract",
    text: "A synthetic experiment.",
  },
];
it("binds legal proposals to the supplied fixed fragments and rejects unsupported DOI claims", () => {
  const result = validateMetadataProposals(
    {
      proposals: [
        { field: "title", value: "Synthetic paper", fragment_ids: ["p1"] },
        {
          field: "identifiers",
          value: [{ namespace: "doi", value: "10.1234/imaginary" }],
          fragment_ids: ["p1"],
        },
        {
          field: "abstract",
          value: "A synthetic experiment.",
          fragment_ids: ["missing"],
        },
      ],
    },
    "fixed-document",
    fragments,
  );
  expect(result.candidates).toHaveLength(1);
  expect(result.candidates[0]?.evidence).toEqual({
    source: "proofread",
    document_version_id: "fixed-document",
    fragment_ids: ["p1"],
  });
  expect(result.discarded).toEqual([
    { field: "identifiers", reason: "metadata-doi-not-in-evidence" },
    { field: "abstract", reason: "metadata-evidence-invalid" },
  ]);
  expect(
    validateMetadataProposals(
      {
        proposals: [
          {
            field: "identifiers",
            value: [{ namespace: "doi", value: "10.1234/example" }],
            fragment_ids: ["p1"],
          },
        ],
      },
      "fixed-document",
      fragments,
    ).candidates,
  ).toHaveLength(1);
});
it("rejects invented enums, duplicate fields, unknown fields and malformed DOI", () => {
  expect(() =>
    validateMetadataProposals(
      {
        proposals: [
          { field: "article_kind", value: "dataset", fragment_ids: ["p1"] },
        ],
      },
      "d",
      fragments,
    ),
  ).toThrow();
  expect(() =>
    validateMetadataProposals(
      {
        proposals: [
          { field: "document_type", value: "article", fragment_ids: ["p1"] },
        ],
      },
      "d",
      fragments,
    ),
  ).toThrow();
  const proposal = { field: "title", value: "x", fragment_ids: ["p1"] };
  expect(() =>
    validateMetadataProposals(
      { proposals: [proposal, proposal] },
      "d",
      fragments,
    ),
  ).toThrow();
  expect(
    validateMetadataProposals(
      {
        proposals: [
          {
            field: "identifiers",
            value: [{ namespace: "doi", value: "invented" }],
            fragment_ids: ["p1"],
          },
        ],
      },
      "d",
      fragments,
    ).discarded,
  ).toEqual([{ field: "identifiers", reason: "metadata-doi-invalid" }]);
});

it("does not accept a DOI that is only a prefix of the cited identifier", () => {
  const value = {
    proposals: [
      {
        field: "identifiers",
        value: [{ namespace: "doi", value: "10.1234/example" }],
        fragment_ids: ["p1"],
      },
    ],
  };
  expect(
    validateMetadataProposals(value, "fixed", [
      {
        fragment_id: "p1",
        page: 1,
        role: "front-matter",
        text: "DOI: 10.1234/example-longer.",
      },
    ]).discarded,
  ).toHaveLength(1);
  expect(
    validateMetadataProposals(value, "fixed", [
      {
        fragment_id: "p1",
        page: 1,
        role: "front-matter",
        text: "(https://doi.org/10.1234/example).",
      },
    ]).candidates,
  ).toHaveLength(1);
});

it("accepts copied paragraph breaks in an abstract as one catalog scalar without relaxing other text validation", () => {
  const value = {
    proposals: [
      {
        field: "abstract",
        value:
          "First α paragraph.\n\nSecond paragraph with 42 units.\r\nThird.",
        fragment_ids: ["p2"],
      },
    ],
  };
  const result = validateMetadataProposals(value, "fixed", fragments);
  expect(result.candidates[0]!.value).toBe(
    "First α paragraph. Second paragraph with 42 units. Third.",
  );
  expect(() =>
    validateMetadataProposals(
      { proposals: [{ ...value.proposals[0], value: "Invalid\u0000text" }] },
      "fixed",
      fragments,
    ),
  ).toThrow();
});

it("diagnoses missing required archive metadata fields with field names and actionable reasons", () => {
  const issues = diagnoseMissingRequiredMetadataFields(
    REQUIRED_ARCHIVE_METADATA_FIELDS,
  );
  expect(issues.map((issue) => issue.field)).toEqual([
    ...REQUIRED_ARCHIVE_METADATA_FIELDS,
  ]);
  for (const issue of issues) {
    expect(issue.code).toBe("missing-required");
    expect(issue.path).toBe(issue.field);
    expect(issue.reason).toContain(issue.field!);
  }
  const pubFormIssue = issues.find(
    (issue) => issue.field === "publication_form",
  )!;
  expect(pubFormIssue.reason).toContain("journal-article");
  expect(pubFormIssue.reason).toContain("preprint");
});
