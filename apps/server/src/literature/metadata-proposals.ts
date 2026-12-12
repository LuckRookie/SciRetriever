import {
  ARTICLE_KINDS,
  ContractValidationError,
  PUBLICATION_FORMS,
  METADATA_FIELDS,
  EMPTY_METADATA,
  parseAuthor,
  parseMetadataField,
  parseLiteratureMetadata,
  parseMetadataFieldCandidate,
  type MetadataFieldCandidate,
  type MetadataField,
  type LiteratureMetadata,
} from "@sciretriever/contracts";
import type { RequiredArchiveMetadataField } from "./metadata-service.js";
export interface MetadataProposalIssue {
  readonly field: string | null;
  readonly path: string;
  readonly code: string;
  readonly reason: string;
}
export interface MetadataFragment {
  readonly evidence?: import("@sciretriever/contracts").ArchiveMetadataFragmentEvidence;
  readonly fragment_id: string;
  readonly page: number;
  readonly role: string;
  readonly text: string;
}
const closed = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const nullable = (type: string) => ({ anyOf: [{ type }, { type: "null" }] });
const affiliation = closed({
  name: { type: "string" },
  ror: nullable("string"),
});
const author = closed({
  kind: { type: "string", enum: ["person", "organization", "unknown"] },
  display_name: { type: "string" },
  given_name: nullable("string"),
  family_name: nullable("string"),
  orcid: nullable("string"),
  affiliations: { type: "array", items: affiliation },
});
const valueSchema = (field: MetadataField): unknown =>
  field === "authors"
    ? { type: "array", items: author }
    : field === "identifiers"
      ? {
          type: "array",
          items: closed({
            namespace: { type: "string", enum: ["doi"] },
            value: { type: "string" },
          }),
        }
      : field === "keywords"
        ? { type: "array", items: { type: "string" } }
        : field === "publication_year"
          ? { anyOf: [{ type: "integer" }, { type: "null" }] }
          : field === "publication_form"
            ? {
                anyOf: [
                  { type: "string", enum: [...PUBLICATION_FORMS] },
                  { type: "null" },
                ],
              }
            : field === "article_kind"
              ? {
                  anyOf: [
                    { type: "string", enum: [...ARTICLE_KINDS] },
                    { type: "null" },
                  ],
                }
              : nullable("string");
export const METADATA_PROPOSAL_SCHEMA = closed({
  proposals: {
    type: "array",
    items: {
      anyOf: METADATA_FIELDS.map((field) =>
        closed({
          field: { type: "string", enum: [field] },
          value: valueSchema(field),
          fragment_ids: { type: "array", items: { type: "string" } },
        }),
      ),
    },
  },
});
function citedDois(text: string): ReadonlySet<string> {
  const tokens = text.toLowerCase().match(/10\.\d{4,9}\/[^\s<>"'`]+/gu) ?? [];
  return new Set(
    tokens.map((token) => {
      let value = token.replace(/[.,;:]+$/u, "");
      for (const [open, close] of [
        ["(", ")"],
        ["[", "]"],
        ["{", "}"],
      ] as const) {
        while (
          value.endsWith(close) &&
          value.split(close).length > value.split(open).length
        )
          value = value.slice(0, -1);
      }
      return value;
    }),
  );
}
/** Model data never supplies provenance. Evidence is bound to the fixed input owned by Document. */
export function validateMetadataProposals(
  value: unknown,
  document: string,
  fragments: readonly MetadataFragment[],
): {
  readonly candidates: readonly MetadataFieldCandidate[];
  readonly discarded: readonly { field: MetadataField; reason: string }[];
} {
  const fail = (): never => {
    throw new Error("metadata-proposal-invalid");
  };
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail();
  const r = value as Record<string, unknown>;
  if (
    Object.keys(r).join() !== "proposals" ||
    !Array.isArray(r.proposals) ||
    r.proposals.length > METADATA_FIELDS.length
  )
    return fail();
  const seen = new Set<MetadataField>(),
    known = new Map(fragments.map((f) => [f.fragment_id, f]));
  if (known.size !== fragments.length) fail();
  const candidates: MetadataFieldCandidate[] = [],
    discarded: { field: MetadataField; reason: string }[] = [];
  for (const item of r.proposals) {
    if (!item || typeof item !== "object" || Array.isArray(item)) fail();
    const p = item as Record<string, unknown>,
      keys = Object.keys(p).sort();
    if (keys.join() !== "field,fragment_ids,value") fail();
    const field = parseMetadataField(p.field);
    if (seen.has(field)) fail();
    seen.add(field);
    if (
      !Array.isArray(p.fragment_ids) ||
      !p.fragment_ids.length ||
      p.fragment_ids.length > 64 ||
      p.fragment_ids.some((id) => typeof id !== "string" || !known.has(id)) ||
      new Set(p.fragment_ids).size !== p.fragment_ids.length
    ) {
      discarded.push({ field, reason: "metadata-evidence-invalid" });
      continue;
    }
    let metadata: LiteratureMetadata;
    try {
      metadata = parseLiteratureMetadata({
        ...EMPTY_METADATA,
        // Catalog scalar text is one line. A copied multi-paragraph abstract
        // has presentation breaks, not different bibliographic content.
        [field]:
          field === "abstract" &&
          typeof p.value === "string" &&
          /[\r\n]/u.test(p.value)
            ? p.value.replace(/[\r\n]+/gu, " ")
            : p.value,
      });
    } catch (error) {
      if (field !== "identifiers") throw error;
      discarded.push({ field, reason: "metadata-doi-invalid" });
      continue;
    }
    if (field === "identifiers") {
      const text = p.fragment_ids
        .map((id) => known.get(String(id))!.text)
        .join("\n")
        .toLowerCase();
      const values = metadata.identifiers;
      if (
        values.some(
          (id) =>
            id.namespace !== "doi" ||
            !/^10\.\d{4,9}\/\S+$/u.test(id.value) ||
            !citedDois(text).has(id.value.toLowerCase()),
        )
      ) {
        discarded.push({ field, reason: "metadata-doi-not-in-evidence" });
        continue;
      }
    }
    candidates.push(
      parseMetadataFieldCandidate({
        field,
        value: metadata[field],
        evidence: (p.fragment_ids as string[]).every(
          (id) => known.get(id)!.evidence,
        )
          ? {
              source: "proofread",
              schema_version: 2,
              document_version_id: document,
              archive_fragments: (p.fragment_ids as string[]).map(
                (id) => known.get(id)!.evidence!,
              ),
            }
          : {
              source: "proofread",
              document_version_id: document,
              fragment_ids: p.fragment_ids,
            },
      }),
    );
  }
  return { candidates, discarded };
}

const MAX_DIAGNOSTIC_ISSUES = 20;
const ORCID_FORMAT_RE = /^\d{4}-\d{4}-\d{4}-[0-9X]{4}$/u;
const ROR_FORMAT_RE = /^0[0-9a-z]{8}$/u;
const CONTROL_CHAR_RE = /\p{Cc}/u;

function formatContractPath(path: readonly string[], fallback: string): string {
  if (!path.length) return fallback;
  let out = "";
  for (const part of path) {
    if (/^\d+$/u.test(part)) out += `[${part}]`;
    else out += out ? `.${part}` : part;
  }
  return out;
}

function validOrcidChecksum(value: string): boolean {
  const upper = value.toUpperCase();
  if (!ORCID_FORMAT_RE.test(upper)) return false;
  const digits = upper.replaceAll("-", "");
  let total = 0;
  for (const digit of digits.slice(0, -1)) total = (total + Number(digit)) * 2;
  const check = (12 - (total % 11)) % 11;
  return digits.at(-1) === (check === 10 ? "X" : String(check));
}

function diagnoseTextValue(
  field: string,
  path: string,
  value: unknown,
  allowNull: boolean,
): MetadataProposalIssue {
  if (typeof value === "string") {
    if (CONTROL_CHAR_RE.test(value))
      return {
        field,
        path,
        code: "control-character",
        reason: "must be single-line plain text without control characters",
      };
    if (!value.trim())
      return {
        field,
        path,
        code: "empty-text",
        reason: allowNull
          ? "must be non-empty text or null"
          : "must be non-empty text",
      };
  }
  return {
    field,
    path,
    code: "invalid-value",
    reason: allowNull
      ? "must be valid single-line text or null"
      : "must be valid single-line text",
  };
}

function diagnoseAuthor(
  index: number,
  author: unknown,
  issues: MetadataProposalIssue[],
): void {
  const basePath = `authors[${index}]`;
  if (!author || typeof author !== "object" || Array.isArray(author)) {
    issues.push({
      field: "authors",
      path: basePath,
      code: "invalid-author",
      reason: "author entry must be an object",
    });
    return;
  }
  const a = author as Record<string, unknown>;
  const before = issues.length;
  if (
    typeof a.kind !== "string" ||
    !["person", "organization", "unknown"].includes(a.kind)
  ) {
    issues.push({
      field: "authors",
      path: `${basePath}.kind`,
      code: "invalid-enum",
      reason: "must be person, organization, or unknown",
    });
  }
  if (
    typeof a.display_name !== "string" ||
    !a.display_name.trim() ||
    CONTROL_CHAR_RE.test(a.display_name)
  ) {
    issues.push(
      diagnoseTextValue(
        "authors",
        `${basePath}.display_name`,
        a.display_name,
        false,
      ),
    );
  }
  for (const key of ["given_name", "family_name"] as const) {
    const val = a[key];
    if (
      val !== null &&
      (typeof val !== "string" || !val.trim() || CONTROL_CHAR_RE.test(val))
    ) {
      issues.push(
        diagnoseTextValue("authors", `${basePath}.${key}`, val, true),
      );
    }
  }
  if (a.orcid !== null) {
    if (typeof a.orcid !== "string") {
      issues.push({
        field: "authors",
        path: `${basePath}.orcid`,
        code: "orcid-format",
        reason:
          "must be a 0000-0000-0000-0000 ORCID copied verbatim from the cited fragment or null",
      });
    } else {
      const trimmed = a.orcid.trim().toUpperCase();
      if (!ORCID_FORMAT_RE.test(trimmed)) {
        issues.push({
          field: "authors",
          path: `${basePath}.orcid`,
          code: "orcid-format",
          reason:
            "invalid ORCID format; copy 0000-0000-0000-0000 verbatim from the cited fragment or set to null",
        });
      } else if (!validOrcidChecksum(trimmed)) {
        issues.push({
          field: "authors",
          path: `${basePath}.orcid`,
          code: "orcid-checksum",
          reason:
            "ORCID check digit failed ISO 7064 mod 11-2; copy verbatim from the cited fragment or set to null",
        });
      }
    }
  }
  if (!Array.isArray(a.affiliations)) {
    issues.push({
      field: "authors",
      path: `${basePath}.affiliations`,
      code: "invalid-value",
      reason: "affiliations must be an array",
    });
  } else {
    for (let j = 0; j < a.affiliations.length; j++) {
      const aff = a.affiliations[j];
      const affPath = `${basePath}.affiliations[${j}]`;
      if (!aff || typeof aff !== "object" || Array.isArray(aff)) {
        issues.push({
          field: "authors",
          path: affPath,
          code: "invalid-value",
          reason: "affiliation entry must be an object",
        });
        continue;
      }
      const r = aff as Record<string, unknown>;
      if (
        typeof r.name !== "string" ||
        !r.name.trim() ||
        CONTROL_CHAR_RE.test(r.name)
      ) {
        issues.push(
          diagnoseTextValue("authors", `${affPath}.name`, r.name, false),
        );
      }
      if (
        r.ror !== null &&
        (typeof r.ror !== "string" ||
          !ROR_FORMAT_RE.test(r.ror.trim().toLowerCase()))
      ) {
        issues.push({
          field: "authors",
          path: `${affPath}.ror`,
          code: "ror-format",
          reason:
            "invalid ROR id; use 9-character 0xxxxxxxx id copied verbatim or set to null",
        });
      }
    }
  }
  if (issues.length === before) {
    try {
      parseAuthor(author, ["authors", String(index)]);
    } catch (error) {
      const path =
        error instanceof ContractValidationError
          ? formatContractPath(error.path, basePath)
          : basePath;
      issues.push({
        field: "authors",
        path,
        code: "invalid-value",
        reason: "author entry violates contract",
      });
    }
  }
}

/**
 * Collect concise per-item validation issues for a rejected proposal payload.
 * Never echoes document source text and never mutates model values.
 */
export function diagnoseMetadataProposalErrors(
  value: unknown,
  fragments: readonly MetadataFragment[],
  fallbackError?: unknown,
): readonly MetadataProposalIssue[] {
  const issues: MetadataProposalIssue[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return [
      {
        field: null,
        path: "proposals",
        code: "invalid-shape",
        reason: "payload must be an object with a proposals array",
      },
    ];
  }
  const r = value as Record<string, unknown>;
  if (
    Object.keys(r).join() !== "proposals" ||
    !Array.isArray(r.proposals) ||
    r.proposals.length > METADATA_FIELDS.length
  ) {
    return [
      {
        field: null,
        path: "proposals",
        code: "invalid-shape",
        reason: `payload must have only proposals (array of at most ${METADATA_FIELDS.length} items)`,
      },
    ];
  }
  const seen = new Set<MetadataField>();
  const known = new Set(fragments.map((f) => f.fragment_id));
  for (
    let i = 0;
    i < r.proposals.length && issues.length < MAX_DIAGNOSTIC_ISSUES;
    i++
  ) {
    const item = r.proposals[i];
    const itemPath = `proposals[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      issues.push({
        field: null,
        path: itemPath,
        code: "invalid-item",
        reason:
          "proposal entry must be an object with field, value, and fragment_ids",
      });
      continue;
    }
    const p = item as Record<string, unknown>;
    if (Object.keys(p).sort().join() !== "field,fragment_ids,value") {
      issues.push({
        field: typeof p.field === "string" ? p.field : null,
        path: itemPath,
        code: "invalid-item",
        reason: "proposal entry must have only field, value, and fragment_ids",
      });
      continue;
    }
    let field: MetadataField;
    try {
      field = parseMetadataField(p.field);
    } catch {
      issues.push({
        field: null,
        path: `${itemPath}.field`,
        code: "invalid-field",
        reason: "unknown metadata field name",
      });
      continue;
    }
    if (seen.has(field)) {
      issues.push({
        field,
        path: `${itemPath}.field`,
        code: "duplicate-field",
        reason: `duplicate proposal for ${field}`,
      });
      continue;
    }
    seen.add(field);
    if (
      !Array.isArray(p.fragment_ids) ||
      !p.fragment_ids.length ||
      p.fragment_ids.length > 64 ||
      p.fragment_ids.some((id) => typeof id !== "string" || !known.has(id)) ||
      new Set(p.fragment_ids).size !== p.fragment_ids.length
    ) {
      // Matches validateMetadataProposals: invalid fragment_ids are discarded, not fatal.
      continue;
    }
    if (field === "identifiers") continue;

    const normalizedValue =
      field === "abstract" &&
      typeof p.value === "string" &&
      /[\r\n]/u.test(p.value)
        ? p.value.replace(/[\r\n]+/gu, " ")
        : p.value;
    try {
      parseLiteratureMetadata({
        ...EMPTY_METADATA,
        [field]: normalizedValue,
      });
    } catch (error) {
      if (field === "authors" && Array.isArray(normalizedValue)) {
        for (
          let idx = 0;
          idx < normalizedValue.length && issues.length < MAX_DIAGNOSTIC_ISSUES;
          idx++
        ) {
          try {
            parseAuthor(normalizedValue[idx], ["authors", String(idx)]);
          } catch {
            diagnoseAuthor(idx, normalizedValue[idx], issues);
          }
        }
      } else if (field === "keywords" && Array.isArray(normalizedValue)) {
        for (
          let idx = 0;
          idx < normalizedValue.length && issues.length < MAX_DIAGNOSTIC_ISSUES;
          idx++
        ) {
          const elem = normalizedValue[idx];
          if (
            typeof elem !== "string" ||
            !elem.trim() ||
            CONTROL_CHAR_RE.test(elem)
          ) {
            issues.push(
              diagnoseTextValue(field, `${field}[${idx}]`, elem, false),
            );
          }
        }
      } else if (field === "publication_year") {
        issues.push({
          field,
          path: field,
          code: "invalid-year",
          reason: "must be an integer publication year or null",
        });
      } else if (field === "publication_form") {
        issues.push({
          field,
          path: field,
          code: "invalid-enum",
          reason: `must be one of ${PUBLICATION_FORMS.join(", ")} or null`,
        });
      } else if (field === "article_kind") {
        issues.push({
          field,
          path: field,
          code: "invalid-enum",
          reason: `must be one of ${ARTICLE_KINDS.join(", ")} or null`,
        });
      } else {
        const path =
          error instanceof ContractValidationError
            ? formatContractPath(error.path, field)
            : field;
        issues.push(diagnoseTextValue(field, path, normalizedValue, true));
      }
    }
  }
  if (!issues.length) {
    const path =
      fallbackError instanceof ContractValidationError
        ? formatContractPath(fallbackError.path, "proposals")
        : "proposals";
    issues.push({
      field:
        fallbackError instanceof ContractValidationError &&
        fallbackError.path.length
          ? fallbackError.path[0]!
          : null,
      path,
      code: "invalid-value",
      reason: "proposal failed contract validation",
    });
  }
  return issues.slice(0, MAX_DIAGNOSTIC_ISSUES);
}

export function diagnoseMissingRequiredMetadataFields(
  missingFields: readonly RequiredArchiveMetadataField[],
): readonly MetadataProposalIssue[] {
  return missingFields.map((field) => ({
    field,
    path: field,
    code: "missing-required",
    reason:
      field === "publication_form"
        ? `required field publication_form is missing; choose one of ${PUBLICATION_FORMS.join(", ")} (for a preprint, accepted manuscript, or author manuscript, choose the kind of manuscript such as journal-article or conference-paper; version role is recorded separately)`
        : field === "article_kind"
          ? `required field article_kind is missing; choose one of ${ARTICLE_KINDS.join(", ")}`
          : field === "authors"
            ? "required field authors is missing; provide a non-empty authors list supported by cited fragments"
            : `required field ${field} is missing; provide a non-null value supported by cited fragments`,
  }));
}
