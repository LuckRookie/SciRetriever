import { ContractValidationError, parseAssetId } from "./index.js";

export const LIBRARY_BASE_SORTS = [
  "intake-desc",
  "collected-desc",
  "opened-desc",
  "opened-asc",
  "publication-year-desc",
  "publication-year-asc",
  "title-asc",
  "title-desc",
  "added-desc",
  "added-asc",
  "author-asc",
  "author-desc",
  "venue-asc",
  "venue-desc",
  "publisher-asc",
  "publisher-desc",
  "relevance",
] as const;

const INTAKE_ORIGINS = [
  "page",
  "file",
  "import",
  "citation",
  "topic",
  "manual",
  "legacy",
] as const;

export type IntakeOrigin = (typeof INTAKE_ORIGINS)[number];

export interface LiteratureChildCounts {
  readonly notes: number;
  readonly files: number;
  readonly links: number;
}

const INTAKE_ORIGIN_SET = new Set<string>(INTAKE_ORIGINS);
const TABLE_FIELD_KEYS = [
  "has_children",
  "added_at",
  "intake_origin",
  "child_counts",
  "software",
  "document_version_id",
] as const;

export function optionalTableFieldKeys(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return TABLE_FIELD_KEYS.filter((key) => Object.hasOwn(value, key));
}

const DETAIL_OPTIONAL_KEYS = [
  "needs_metadata",
  "bibliography_from_original_text",
  "has_children",
  "software",
  "document_version_id",
  "collected",
  "deleted_at",
  "deleted_folder_paths",
  "lane2_running",
  "draft_facts",
  "text_level",
  "metadata_observations_count",
  "possible_duplicates",
  "possible_duplicates_updating",
] as const;

export function optionalDetailFieldKeys(
  input: Record<string, unknown>,
): string[] {
  return DETAIL_OPTIONAL_KEYS.filter((key) => Object.hasOwn(input, key));
}

function parseNonNegativeCount(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new ContractValidationError(["child_counts", field]);
  return value;
}

function parseChildCounts(value: unknown): LiteratureChildCounts {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ContractValidationError(["child_counts"]);
  const r = value as Record<string, unknown>;
  const keys = Object.keys(r);
  if (
    keys.length !== 3 ||
    !Object.hasOwn(r, "notes") ||
    !Object.hasOwn(r, "files") ||
    !Object.hasOwn(r, "links")
  )
    throw new ContractValidationError(["child_counts"]);
  return Object.freeze({
    notes: parseNonNegativeCount(r.notes, "notes"),
    files: parseNonNegativeCount(r.files, "files"),
    links: parseNonNegativeCount(r.links, "links"),
  });
}

export function parseOptionalTableFields(
  r: Record<string, unknown>,
  parseUtc: (value: unknown) => string,
): {
  readonly has_children?: boolean;
  readonly added_at?: string | null;
  readonly intake_origin?: IntakeOrigin | null;
  readonly child_counts?: LiteratureChildCounts;
  readonly software?: boolean;
  readonly document_version_id?: string | null;
} {
  if (Object.hasOwn(r, "has_children") && typeof r.has_children !== "boolean")
    throw new ContractValidationError(["has_children"]);
  if (Object.hasOwn(r, "software") && typeof r.software !== "boolean")
    throw new ContractValidationError(["software"]);
  if (Object.hasOwn(r, "child_counts") && r.has_children !== true)
    throw new ContractValidationError(["child_counts"]);
  const out: {
    has_children?: boolean;
    added_at?: string | null;
    intake_origin?: IntakeOrigin | null;
    child_counts?: LiteratureChildCounts;
    software?: boolean;
    document_version_id?: string | null;
  } = {};
  if (Object.hasOwn(r, "has_children"))
    out.has_children = r.has_children as boolean;
  if (Object.hasOwn(r, "software")) out.software = r.software as boolean;
  if (Object.hasOwn(r, "added_at"))
    out.added_at = r.added_at === null ? null : parseUtc(r.added_at);
  if (Object.hasOwn(r, "intake_origin")) {
    if (r.intake_origin === null) out.intake_origin = null;
    else if (
      typeof r.intake_origin === "string" &&
      INTAKE_ORIGIN_SET.has(r.intake_origin)
    )
      out.intake_origin = r.intake_origin as IntakeOrigin;
    else throw new ContractValidationError(["intake_origin"]);
  }
  if (Object.hasOwn(r, "child_counts"))
    out.child_counts = parseChildCounts(r.child_counts);
  if (Object.hasOwn(r, "document_version_id"))
    out.document_version_id =
      r.document_version_id === null
        ? null
        : String(parseAssetId(r.document_version_id));
  return out;
}
