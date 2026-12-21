import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  canonicalJsonBytes,
  ContractValidationError,
  DATABASE_COMPLETION_REPORT_PARTITIONS,
  parseAsset,
  parseCompletionTarget,
  parseDatabaseCompletionReport,
  parseIdentifier,
  parseLiterature,
  parseLiteratureId,
  parseLiteratureMetadata,
  parseMetaLiterature,
  parseProvenance,
  parseReportEnd,
  parseReference,
  parseStableFailure,
  parseStrictJsonObject,
  parseLibraryQuery,
  parseLiteratureSearchItem,
  parseLiteratureDetail,
  encodeCursor,
  decodeCursor,
  notesMarkdown,
  parseArtifactRef,
  parseArticleIdentityRequest,
  parseRawBlocksV1,
  parseRetrievalGenerationReceipt,
  validateAttachmentUrl,
} from "../src/index.js";
import { exactRecord } from "../src/exact-keys.js";

const fixture = JSON.parse(
  readFileSync(
    new URL("../../../tests/fixtures/compat-v1/records.json", import.meta.url),
    "utf8",
  ),
) as Record<string, unknown>;

// Adapt the test input explicitly; the historical encoding oracle stays immutable.
const { document_type: _legacyType, ...oldMetadata } =
  fixture.metadata as Record<string, unknown>;
const { document_types: _legacyTypes, ...oldQuery } = fixture.query as Record<
  string,
  unknown
>;
void _legacyType;
void _legacyTypes;
const metadata = {
  ...oldMetadata,
  publication_form: "journal-article",
  article_kind: null,
};
const query = {
  ...oldQuery,
  publication_forms: ["journal-article"],
  article_kinds: [],
};

function rejects(value: unknown, parser: (input: unknown) => unknown): void {
  expect(() => parser(value)).toThrow(ContractValidationError);
}

describe("closed provider-neutral contracts", () => {
  it("accepts optional text grades on list/detail projections without injecting absent fields", async () => {
    const item = {
      literature: {
        literature_id: "00000000-0000-0000-0000-000000000004",
        meta_literature_id: "00000000-0000-0000-0000-000000000006",
        version_role: "published",
        metadata,
        status: "UNREVIEWED",
      },
      metadata_revision: 1,
      metadata_sha256: "a".repeat(64),
      missing_step: "primary-pdf",
      material_level: "none",
      needs_manual_pdf: false,
    };
    const detail = {
      ...item,
      meta_literature: fixture.literature,
      metadata_observations: [],
      primary_pdf: null,
      additional_assets: [],
      other_versions: [],
      reference_count: 0,
      cited_by_count: 0,
    };
    expect(parseLiteratureSearchItem(item).material_level).toBe("none");
    expect((await parseLiteratureDetail(detail)).material_level).toBe("none");
    for (const material_level of ["none", "original", "text", "proofread"]) {
      expect(
        parseLiteratureSearchItem({ ...item, material_level }).material_level,
      ).toBe(material_level);
      expect(
        (await parseLiteratureDetail({ ...detail, material_level }))
          .material_level,
      ).toBe(material_level);
    }
    const { material_level: _omitted, ...missingLevelItem } = item;
    const { material_level: _omittedDetail, ...missingLevelDetail } = detail;
    void _omitted;
    void _omittedDetail;
    expect(() => parseLiteratureSearchItem(missingLevelItem)).toThrow();
    await expect(parseLiteratureDetail(missingLevelDetail)).rejects.toThrow();
    for (const material_level of ["draft", "full", null, undefined, 1]) {
      expect(() =>
        parseLiteratureSearchItem({ ...item, material_level }),
      ).toThrow();
      await expect(
        parseLiteratureDetail({ ...detail, material_level }),
      ).rejects.toThrow();
    }
    expect(parseLiteratureSearchItem(item)).not.toHaveProperty("text_level");
    expect(await parseLiteratureDetail(detail)).not.toHaveProperty(
      "text_level",
    );
    for (const text_level of ["draft", "proofread", null]) {
      expect(
        parseLiteratureSearchItem({ ...item, text_level }).text_level,
      ).toBe(text_level);
      expect(
        (await parseLiteratureDetail({ ...detail, text_level })).text_level,
      ).toBe(text_level);
    }
    for (const text_level of ["raw", undefined, 1]) {
      expect(() =>
        parseLiteratureSearchItem({ ...item, text_level }),
      ).toThrow();
      await expect(
        parseLiteratureDetail({ ...detail, text_level }),
      ).rejects.toThrow();
    }
    expect(() => parseLiteratureSearchItem({ ...item, extra: true })).toThrow();
  });
  it("parses current contracts while preserving the historical encoding fixture", () => {
    expect(parseProvenance(fixture.provenance).source_name).toBe(
      "fixture-provider",
    );
    expect(parseLiteratureMetadata(metadata).authors[0]?.display_name).toBe(
      "Ada Lovelace",
    );
    expect(parseLibraryQuery(query).publication_year_from).toBe(2020);
    expect(parseAsset(fixture.asset).path).toBe("objects/aa/synthetic.pdf");
    expect(parseReference(fixture.relation).source_literature_id).toBe(
      fixture.relation &&
        (fixture.relation as Record<string, unknown>).source_literature_id,
    );
    expect(
      parseMetaLiterature(fixture.literature).representative_literature_id,
    ).toBe("00000000-0000-0000-0000-000000000004");
    expect(
      parseLiterature({
        literature_id: "00000000-0000-0000-0000-000000000004",
        meta_literature_id: "00000000-0000-0000-0000-000000000006",
        version_role: "published",
        metadata,
        status: "UNREVIEWED",
      }).status,
    ).toBe("UNREVIEWED");
  });

  it("rejects unknown fields, null where text is required, and cross-field violations", () => {
    rejects(
      { ...(fixture.provenance as object), secret: "discarded" },
      parseProvenance,
    );
    rejects({ ...(fixture.asset as object), media_type: null }, parseAsset);
    rejects(
      {
        ...(fixture.relation as object),
        target_literature_id: (fixture.relation as Record<string, unknown>)
          .source_literature_id,
      },
      parseReference,
    );
    rejects(
      {
        ...query,
        publication_year_from: 2030,
        publication_year_to: 2020,
      },
      parseLibraryQuery,
    );
    rejects(
      {
        ...metadata,
        authors: [
          {
            display_name: "Ada Lovelace",
            kind: "unknown",
          },
        ],
      },
      parseLiteratureMetadata,
    );
  });

  it("normalizes boundary text and keeps returned collections immutable", () => {
    const identifier = parseIdentifier({
      namespace: " DOI ",
      value: "DOI:10.1234/Fixture.1",
    });
    expect(identifier).toEqual({
      namespace: "doi",
      value: "10.1234/fixture.1",
    });
    const parsed = parseLiteratureMetadata(metadata);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.authors)).toBe(true);
  });

  it("rejects unpaired surrogates anywhere in text, including at the end", () => {
    for (const title of ["a\ud800", "\ud800a", "a\udc00", "a\ud800\ud800b"]) {
      expect(() => parseLiteratureMetadata({ ...metadata, title })).toThrow(
        ContractValidationError,
      );
      expect(() => canonicalJsonBytes({ title })).toThrow(
        ContractValidationError,
      );
    }
    expect(
      parseLiteratureMetadata({ ...metadata, title: "a\ud83d\ude00" }).title,
    ).toBe("a\ud83d\ude00");
  });

  it("does not expose rejected input in the stable failure shape", () => {
    const error = (() => {
      try {
        parseStableFailure({
          code: "secret",
          reason: "token=abc",
          action: "retry",
          retryable: true,
        });
      } catch (caught) {
        return caught as ContractValidationError;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(ContractValidationError);
    expect(error?.message).toBe("contract validation failed");
    expect(JSON.stringify(error)).not.toContain("token=abc");
  });

  it("requires the exact report end shape and a failure only for failed reports", () => {
    expect(parseReportEnd({ kind: "finished" })).toEqual({ kind: "finished" });
    expect(
      parseReportEnd({
        kind: "failed",
        failure: {
          code: "timeout",
          reason: "retry later",
          action: "retry",
          retryable: true,
        },
      }).kind,
    ).toBe("failed");
    rejects(
      {
        kind: "finished",
        failure: { code: "x", reason: "y", action: "z", retryable: false },
      },
      parseReportEnd,
    );
    rejects({ kind: "failed" }, parseReportEnd);
  });
});

const completionIds = {
  completed: "00000000-0000-0000-0000-00000000000a",
  parserFailed: "00000000-0000-0000-0000-00000000000b",
  skipped: "00000000-0000-0000-0000-00000000000c",
  notStarted: "00000000-0000-0000-0000-00000000000d",
  interrupted: "00000000-0000-0000-0000-00000000000e",
  meta: "00000000-0000-0000-0000-00000000000f",
} as const;

const completionFailure = {
  code: "parser-unavailable",
  reason: "parser service did not answer",
  action: "retry the target later",
  retryable: true,
};

function completionReport(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: "database-completion",
    end: { kind: "interrupted" },
    goal: "PARSER_RESULT_READY",
    completed: [
      {
        target: { kind: "literature", literature_id: completionIds.completed },
        literature_id: completionIds.completed,
      },
    ],
    failed: [
      {
        target: {
          kind: "meta-literature",
          meta_literature_id: completionIds.meta,
        },
        literature_id: completionIds.parserFailed,
        stage: "parsing",
        failure: { ...completionFailure },
      },
    ],
    skipped: [
      {
        target: { kind: "literature", literature_id: completionIds.skipped },
        reason: "manual-pdf-required",
        literature_ids: [completionIds.skipped],
      },
    ],
    notStarted: [
      {
        target: {
          kind: "literature",
          literature_id: completionIds.notStarted,
        },
      },
    ],
    interrupted: [
      {
        target: {
          kind: "literature",
          literature_id: completionIds.interrupted,
        },
        literature_id: null,
      },
    ],
    ...overrides,
  };
}

describe("database completion report contract", () => {
  it("keeps optional complete parse receipts, validates their binding and accepts older completed entries", () => {
    const receipt = {
      literature_id: completionIds.completed,
      asset_id: completionIds.meta,
      asset_sha256: "a".repeat(64),
      profiles: [
        {
          profile: "vlm-engine",
          status: "published",
          raw_parse_id: completionIds.parserFailed,
          result_sha256: "b".repeat(64),
          failure_code: null,
          failure_source_type: null,
        },
      ],
      draft: {
        status: "formed",
        raw_parse_id: completionIds.parserFailed,
        document_version_id: completionIds.skipped,
        representation_sha256: "c".repeat(64),
        default_changed: true,
        default_text_level: "draft",
      },
    };
    const entry = {
      target: {
        kind: "meta-literature",
        meta_literature_id: "00000000-0000-0000-0000-000000000111",
      },
      literature_id: completionIds.completed,
      receipt,
    };
    const parsed = parseDatabaseCompletionReport(
      completionReport({ completed: [entry] }),
    );
    expect(parsed.completed[0]!.receipt).toEqual(receipt);
    expect(Object.isFrozen(parsed.completed[0]!.receipt!.draft)).toBe(true);
    expect(
      parseDatabaseCompletionReport(completionReport()).completed[0],
    ).not.toHaveProperty("receipt");
    for (const invalid of [
      null,
      undefined,
      {},
      { ...receipt, literature_id: completionIds.skipped },
      { ...receipt, draft: { ...receipt.draft, status: "unknown" } },
      { ...receipt, extra: true },
    ])
      rejects(
        completionReport({ completed: [{ ...entry, receipt: invalid }] }),
        parseDatabaseCompletionReport,
      );
    rejects(
      completionReport({ completed: [{ ...entry, receipt, extra: true }] }),
      parseDatabaseCompletionReport,
    );
  });
  it("parses the five mutually exclusive partitions in contract order", () => {
    const report = parseDatabaseCompletionReport(completionReport());
    expect(DATABASE_COMPLETION_REPORT_PARTITIONS).toEqual([
      "completed",
      "failed",
      "skipped",
      "notStarted",
      "interrupted",
    ]);
    expect(Object.keys(report)).toEqual([
      "kind",
      "end",
      "goal",
      "completed",
      "failed",
      "skipped",
      "notStarted",
      "interrupted",
    ]);
    expect(report.completed[0]?.literature_id).toBe(completionIds.completed);
    expect(report.failed[0]?.stage).toBe("parsing");
    expect(report.failed[0]?.literature_id).toBe(completionIds.parserFailed);
    expect(report.failed[0]?.failure).toEqual(completionFailure);
    expect(report.skipped[0]?.reason).toBe("manual-pdf-required");
    expect(report.notStarted[0]?.target.kind).toBe("literature");
    expect(report.interrupted[0]?.literature_id).toBeNull();
    expect(Object.isFrozen(report)).toBe(true);
    expect(Object.isFrozen(report.completed)).toBe(true);
    expect(Object.isFrozen(report.skipped)).toBe(true);
    expect(Object.isFrozen(report.skipped[0])).toBe(true);
    expect(Object.isFrozen(report.skipped[0]?.literature_ids)).toBe(true);
  });

  it("rejects the retired content goal and cleanup feedback", () => {
    rejects(
      completionReport({ goal: "CONTENT_READY" }),
      parseDatabaseCompletionReport,
    );
    rejects(
      completionReport({ no_usable_content_literature_ids: [] }),
      parseDatabaseCompletionReport,
    );
  });

  it("accepts empty partitions and all three report endings", () => {
    expect(
      parseDatabaseCompletionReport({
        kind: "database-completion",
        end: { kind: "finished" },
        goal: "ASSET_READY",
        completed: [],
        failed: [],
        skipped: [],
        notStarted: [],
        interrupted: [],
      }).end,
    ).toEqual({ kind: "finished" });
    expect(parseDatabaseCompletionReport(completionReport()).end).toEqual({
      kind: "interrupted",
    });
    expect(
      parseDatabaseCompletionReport(
        completionReport({
          end: { kind: "failed", failure: completionFailure },
        }),
      ).end,
    ).toEqual({ kind: "failed", failure: completionFailure });
  });

  it("rejects a frozen target that appears twice in one report", () => {
    const error = (() => {
      try {
        parseDatabaseCompletionReport(
          completionReport({
            skipped: [
              {
                target: {
                  kind: "literature",
                  literature_id: completionIds.completed,
                },
                reason: "already-satisfied",
                literature_ids: [],
              },
            ],
          }),
        );
      } catch (caught) {
        return caught as ContractValidationError;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(ContractValidationError);
    expect(error?.path).toEqual(["skipped", "0", "target"]);
    rejects(
      completionReport({
        notStarted: [
          {
            target: {
              kind: "meta-literature",
              meta_literature_id: completionIds.meta,
            },
          },
        ],
      }),
      parseDatabaseCompletionReport,
    );
    rejects(
      completionReport({
        completed: [
          {
            target: {
              kind: "literature",
              literature_id: completionIds.completed,
            },
            literature_id: completionIds.completed,
          },
          {
            target: {
              kind: "literature",
              literature_id: completionIds.completed,
            },
            literature_id: completionIds.completed,
          },
        ],
      }),
      parseDatabaseCompletionReport,
    );
  });

  it("rejects unknown partitions, missing partitions and unknown item fields", () => {
    rejects(
      { ...completionReport(), aborted: [] },
      parseDatabaseCompletionReport,
    );
    const missingPartition = completionReport();
    delete missingPartition.notStarted;
    rejects(missingPartition, parseDatabaseCompletionReport);
    rejects(
      completionReport({
        completed: [
          {
            target: {
              kind: "literature",
              literature_id: completionIds.completed,
            },
            literature_id: completionIds.completed,
            details: "free-form",
          },
        ],
      }),
      parseDatabaseCompletionReport,
    );
    rejects(
      completionReport({
        interrupted: [
          {
            target: {
              kind: "literature",
              literature_id: completionIds.interrupted,
            },
            literature_id: null,
            reason: "user",
          },
        ],
      }),
      parseDatabaseCompletionReport,
    );
  });

  it("rejects an invalid end status and a finished report with interrupted targets", () => {
    rejects(
      completionReport({ end: { kind: "cancelled" } }),
      parseDatabaseCompletionReport,
    );
    rejects(
      completionReport({ end: { kind: "failed" } }),
      parseDatabaseCompletionReport,
    );
    rejects(
      completionReport({
        end: { kind: "finished", failure: completionFailure },
      }),
      parseDatabaseCompletionReport,
    );
    rejects(
      completionReport({ end: { kind: "finished" } }),
      parseDatabaseCompletionReport,
    );
  });

  it("validates item stages, skipped reasons and stable failures", () => {
    rejects(
      completionReport({
        failed: [
          {
            target: {
              kind: "meta-literature",
              meta_literature_id: completionIds.meta,
            },
            literature_id: null,
            stage: "discovery",
            failure: completionFailure,
          },
        ],
      }),
      parseDatabaseCompletionReport,
    );
    rejects(
      completionReport({
        skipped: [
          {
            target: {
              kind: "literature",
              literature_id: completionIds.skipped,
            },
            reason: "failed",
            literature_ids: [],
          },
        ],
      }),
      parseDatabaseCompletionReport,
    );
    rejects(
      completionReport({
        skipped: [
          {
            target: {
              kind: "literature",
              literature_id: completionIds.skipped,
            },
            reason: "not-eligible",
            literature_ids: [completionIds.skipped, completionIds.skipped],
          },
        ],
      }),
      parseDatabaseCompletionReport,
    );
    rejects(
      completionReport({
        no_usable_content_literature_ids: [
          completionIds.completed,
          completionIds.completed,
        ],
      }),
      parseDatabaseCompletionReport,
    );
    rejects(
      completionReport({
        completed: [
          {
            target: {
              kind: "literature",
              literature_id: completionIds.completed,
            },
            literature_id: null,
          },
        ],
      }),
      parseDatabaseCompletionReport,
    );
    rejects(
      completionReport({
        failed: [
          {
            target: { kind: "literature", literature_id: completionIds.meta },
            literature_id: null,
            stage: "analysis",
            failure: {
              ...completionFailure,
              reason: "see https://example.test/run/42",
            },
          },
        ],
      }),
      parseDatabaseCompletionReport,
    );
    rejects(
      completionReport({
        failed: [
          {
            target: {
              kind: "meta-literature",
              meta_literature_id: completionIds.meta,
            },
            literature_id: null,
            stage: "literature",
            failure: {
              ...completionFailure,
              action: "inspect /var/tmp/run.log",
            },
          },
        ],
      }),
      parseDatabaseCompletionReport,
    );
    rejects(
      completionReport({
        failed: [
          {
            target: {
              kind: "meta-literature",
              meta_literature_id: completionIds.meta,
            },
            literature_id: null,
            stage: "acquisition",
            failure: { ...completionFailure, reason: "token=abc123" },
          },
        ],
      }),
      parseDatabaseCompletionReport,
    );
  });

  it("parses both completion target kinds and rejects an unknown kind", () => {
    expect(
      parseCompletionTarget({
        kind: "meta-literature",
        meta_literature_id: completionIds.meta,
      }),
    ).toEqual({
      kind: "meta-literature",
      meta_literature_id: completionIds.meta,
    });
    expect(
      parseCompletionTarget({
        kind: "literature",
        literature_id: completionIds.completed,
      }),
    ).toEqual({
      kind: "literature",
      literature_id: completionIds.completed,
    });
    rejects(
      { kind: "discovery-run", discovery_run_id: completionIds.meta },
      parseCompletionTarget,
    );
    rejects(
      { kind: "meta-literature", literature_id: completionIds.meta },
      parseCompletionTarget,
    );
  });

  it("round-trips through canonical JSON and rejects duplicate JSON keys", () => {
    const report = parseDatabaseCompletionReport(completionReport());
    const bytes = canonicalJsonBytes(report);
    expect(parseDatabaseCompletionReport(parseStrictJsonObject(bytes))).toEqual(
      report,
    );
    expect(() =>
      parseStrictJsonObject('{"completed":[],"completed":[]}'),
    ).toThrow(ContractValidationError);
    rejects(
      parseStrictJsonObject(
        JSON.stringify({ ...completionReport(), goal: "ARCHIVED" }),
      ),
      parseDatabaseCompletionReport,
    );
  });
});

/** Minimal CommonMark §6.3 inline link parser for `- [label](dest)` lines. */
function parseCommonMarkBulletLink(line: string): {
  label: string;
  url: string;
} {
  expect(line.startsWith("- [")).toBe(true);
  let i = 3;
  let label = "";
  let brackets = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (
      ch === "\\" &&
      i + 1 < line.length &&
      /[\\[\]()`*_~!]/.test(line[i + 1]!)
    ) {
      label += line[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "[") {
      brackets++;
      label += ch;
      i++;
      continue;
    }
    if (ch === "]") {
      if (brackets === 0) break;
      brackets--;
      label += ch;
      i++;
      continue;
    }
    label += ch;
    i++;
  }
  expect(line.slice(i, i + 2)).toBe("](");
  i += 2;
  let url = "";
  let parens = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\" && i + 1 < line.length && /[\\()]/.test(line[i + 1]!)) {
      url += line[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "(") {
      parens++;
      url += ch;
      i++;
      continue;
    }
    if (ch === ")") {
      if (parens === 0) break;
      parens--;
      url += ch;
      i++;
      continue;
    }
    url += ch;
    i++;
  }
  expect(i).toBe(line.length - 1);
  expect(line[i]).toBe(")");
  return { label, url };
}

describe("notesMarkdown attachment link escaping", () => {
  it("escapes link destinations and labels so CommonMark re-parsing recovers exact values while leaving note bodies verbatim", () => {
    const links = [
      { label: "Unmatched paren", url: "https://example.invalid/a)b" },
      { label: "Balanced (parens)", url: "https://example.invalid/x(1)y" },
      { label: "[PDF] 补充材料", url: "https://example.invalid/补充(1)" },
      {
        label: "Backslash \\ and [unclosed",
        url: "https://example.invalid/p\\q)r(s",
      },
    ];
    for (const link of links) {
      expect(validateAttachmentUrl(link.url)).toBe(link.url);
    }
    const rawBody =
      "Note body keeps [raw](https://example.invalid/a)b) intact.";
    const md = notesMarkdown(
      { title: "Test Paper", byline: "Author · 2026" },
      [
        {
          note_id: "00000000-0000-4000-8000-000000000010",
          literature_id: parseLiteratureId(
            "00000000-0000-4000-8000-000000000011",
          ),
          title: "Note 1",
          display_title: "Note 1",
          body: rawBody,
          created_at: "2026-12-12T00:00:00.000Z",
          updated_at: "2026-12-12T00:00:00.000Z",
          created_by_kind: "human",
          updated_by_kind: "human",
          revision: 1,
          source_ref: null,
          source_sha256: null,
          removed_at: null,
        },
      ],
      { files: [], links },
    );
    expect(md).toContain(rawBody);
    const attachmentLines = md
      .split("\n")
      .slice(md.split("\n").indexOf("## 附件") + 2)
      .filter((line) => line.startsWith("- "));
    expect(attachmentLines).toHaveLength(links.length);
    expect(attachmentLines.map(parseCommonMarkBulletLink)).toEqual(links);
  });

  it("round-trips encodeCursor and decodeCursor across all base64url padding remainders", async () => {
    for (const s of ["a", "ab", "abc", "abcd"]) {
      const encoded = await encodeCursor("notes-export", { after: s });
      expect(await decodeCursor(encoded, "notes-export")).toEqual({ after: s });
    }
  });
});

describe("exact-key object checks across contract modules (comma-joined group)", () => {
  const assertInvalidContract = (run: () => unknown): void => {
    try {
      run();
      expect.unreachable("expected ContractValidationError");
    } catch (error) {
      expect(error).toBeInstanceOf(ContractValidationError);
      expect(error).toMatchObject({
        name: "ContractValidationError",
        code: "invalid-contract",
        message: "contract validation failed",
        path: [],
        fields: [],
      });
    }
  };

  it("enforces exact keys, rejects empty arrays and separator keys, preserves error shape, and freezes results", () => {
    const digest = "a".repeat(64);
    const id = "00000000-0000-0000-0000-000000000901";

    const artifact = {
      sha256: digest,
      media_type: "application/pdf",
      byte_size: 42,
    };
    const parsedArtifact = parseArtifactRef(artifact);
    expect(Object.isFrozen(parsedArtifact)).toBe(true);
    for (const bad of [
      [],
      { sha256: digest, media_type: "application/pdf" },
      { ...artifact, extra: 1 },
      { ...artifact, "a,b": 1 },
      { ...artifact, "a\u0000b": 1 },
      { sha256: digest, "byte_size,media_type": 42 },
    ])
      assertInvalidContract(() => parseArtifactRef(bad));

    const identityReq = {
      schema_version: 1,
      literature_id: id,
      document_version_id: id,
      representation_sha256: digest,
      metadata_revision: 1,
      metadata_sha256: digest,
      budget: { max_input_bytes: 1024, max_output_tokens: 256 },
    };
    const parsedIdentity = parseArticleIdentityRequest(identityReq);
    expect(Object.isFrozen(parsedIdentity)).toBe(true);
    for (const bad of [
      [],
      { ...identityReq, budget: undefined },
      { ...identityReq, extra: true },
      { ...identityReq, budget: [] },
      {
        ...identityReq,
        budget: { max_input_bytes: 1024, "max_output_tokens,x": 256 },
      },
      {
        ...identityReq,
        budget: { max_input_bytes: 1024, "max_output_tokens\u0000": 256 },
      },
    ])
      assertInvalidContract(() => parseArticleIdentityRequest(bad));

    const rawBlocks = { schema_version: 1, page_count: 1, blocks: [] };
    const parsedRaw = parseRawBlocksV1(rawBlocks, []);
    expect(Object.isFrozen(parsedRaw)).toBe(true);
    expect(Object.isFrozen(parsedRaw.blocks)).toBe(true);
    for (const bad of [
      [],
      { schema_version: 1, page_count: 1 },
      { ...rawBlocks, extra: 1 },
      { ...rawBlocks, "blocks,extra": [] },
      { ...rawBlocks, "blocks\u0000": [] },
    ])
      assertInvalidContract(() => parseRawBlocksV1(bad, []));

    const receipt = {
      generation_id: id,
      source_revision: 1,
      entry_count: 2,
      source_count: 1,
    };
    const parsedReceipt = parseRetrievalGenerationReceipt(receipt);
    expect(Object.isFrozen(parsedReceipt)).toBe(true);
    for (const [bad, expectedPath, expectedReason] of [
      [[], "$", "must be an object"],
      [
        { generation_id: id, source_revision: 1, entry_count: 2 },
        "source_count",
        "missing required field",
      ],
      [{ ...receipt, extra: 1 }, "extra", "unexpected field"],
      [
        { ...receipt, "entry_count,source_count": 2 },
        "entry_count,source_count",
        "unexpected field",
      ],
      [
        { ...receipt, "entry_count\u0000": 2 },
        "entry_count\u0000",
        "unexpected field",
      ],
    ] as const) {
      try {
        parseRetrievalGenerationReceipt(bad);
        expect.unreachable("expected ContractValidationError");
      } catch (error) {
        expect(error).toBeInstanceOf(ContractValidationError);
        expect(error).toMatchObject({
          name: "ContractValidationError",
          code: "invalid-contract",
          message: "contract validation failed",
          path: [expectedPath],
          fields: [{ path: expectedPath, reason: expectedReason }],
        });
      }
    }
  });

  it("preserves both exact-key separator strategies and caller-supplied error constructors directly", () => {
    const customError = () => {
      throw new Error("custom-exact-key-failure");
    };
    expect(exactRecord({ a: 1, b: 2 }, ["b", "a"], customError)).toEqual({
      a: 1,
      b: 2,
    });
    expect(exactRecord({ a: 1, b: 2 }, ["b", "a"], customError)).toEqual({
      a: 1,
      b: 2,
    });
    expect(exactRecord({}, [], customError)).toEqual({});
    expect(exactRecord({}, [], customError)).toEqual({});
    expect(() => exactRecord([], [], customError)).toThrow(
      "custom-exact-key-failure",
    );
    expect(() => exactRecord([], [], customError)).toThrow(
      "custom-exact-key-failure",
    );
    // Keys are compared as sets, so a key holding a separator or an empty
    // key never passes for other keys.
    for (const [bad, keys] of [
      [{ "a,b": 1 }, ["a", "b"]],
      [{ "a\u0000b": 1 }, ["a", "b"]],
      [{ "": 1 }, []],
      [{ a: 1, "": 2 }, ["a"]],
    ] as const)
      expect(() => exactRecord(bad, keys, customError)).toThrow(
        "custom-exact-key-failure",
      );
  });

  it("accepts optional software flag on search items/details and software-item skip reason on completion reports", async () => {
    const litId = "00000000-0000-0000-0000-000000000004";
    const metaId = "00000000-0000-0000-0000-000000000006";
    const baseItem = {
      literature: {
        literature_id: litId,
        meta_literature_id: metaId,
        version_role: "other",
        metadata: {
          ...metadata,
          publication_form: null,
          identifiers: [],
        },
        status: "UNREVIEWED",
      },
      metadata_revision: 1,
      metadata_sha256: "a".repeat(64),
      missing_step: "primary-pdf",
      material_level: "none",
      needs_manual_pdf: false,
      software: true,
    };
    expect(parseLiteratureSearchItem(baseItem).software).toBe(true);
    rejects({ ...baseItem, software: "yes" }, parseLiteratureSearchItem);
    const detail = await parseLiteratureDetail({
      ...baseItem,
      meta_literature: fixture.literature,
      metadata_observations: [],
      primary_pdf: null,
      additional_assets: [],
      other_versions: [],
      reference_count: 0,
      cited_by_count: 0,
    });
    expect(detail.software).toBe(true);
    const report = parseDatabaseCompletionReport({
      kind: "database-completion",
      end: { kind: "finished" },
      goal: "ASSET_READY",
      completed: [],
      failed: [],
      skipped: [
        {
          target: { kind: "literature", literature_id: litId },
          reason: "software-item",
          literature_ids: [litId],
        },
      ],
      notStarted: [],
      interrupted: [],
    });
    expect(report.skipped[0]?.reason).toBe("software-item");
  });
});
