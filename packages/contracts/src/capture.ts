import {
  ContractValidationError,
  EMPTY_METADATA,
  parseAssetId,
  canonicalJsonBytes,
  type LiteratureMetadata,
} from "./index.js";
import type { AgentKeyTier } from "./accounts.js";
import {
  parseWebPageData,
  intakeSourceUrl,
  parseIntakeFileName,
} from "./intake-page.js";
import {
  importObject,
  parseIntakeData,
  type IntakeFileStatus,
} from "./intake.js";

export const INTAKE_PAGE_MAX_REQUEST_BYTES = 640 * 1024;

export type ExtensionUpdateStatus = "none" | "suggested" | "required";
export interface IntakeExtensionInfo {
  readonly current: string;
  readonly update: ExtensionUpdateStatus;
}
/**
 * The account a key belongs to (`/api/v1/intake/account`, technical 10
 * §§9.4, 9.6): its display name and username, plus bundled extension version
 * status. A single library has no accounts and answers `account: null`.
 */
export interface IntakeAccount {
  readonly display_name: string;
  readonly username: string;
}
export interface IntakeAccountResult {
  readonly account: IntakeAccount | null;
  readonly extension: IntakeExtensionInfo;
  /** What the key may do. */
  readonly tier: AgentKeyTier;
}
/** The answer for one account (or none) plus extension version status. */
export function intakeAccountResult(
  account: IntakeAccount | null,
  extension: IntakeExtensionInfo,
  tier: AgentKeyTier,
): IntakeAccountResult {
  return {
    account: account && {
      display_name: account.display_name,
      username: account.username,
    },
    extension: { current: extension.current, update: extension.update },
    tier,
  };
}
/** The request is `{}`. */
export function parseIntakeAccountRequest(request: unknown): void {
  importObject(request, []);
}
/** Request payload of `POST /api/v1/intake/connect/claim` (technical 10 §9.6). */
export interface ExtensionConnectClaimRequest {
  readonly secret: string;
}
/** Result payload of `POST /api/v1/intake/connect/claim`. */
export interface ExtensionConnectClaimResult {
  readonly key: string;
  readonly account: IntakeAccount | null;
}
export function parseExtensionConnectClaimRequest(
  request: unknown,
): ExtensionConnectClaimRequest {
  const { secret } = importObject(request, ["secret"]);
  if (typeof secret !== "string" || !secret.length || secret.length > 256)
    throw new ContractValidationError(["secret"]);
  return { secret };
}
/**
 * How the library matched a captured page to an existing paper (2-D4, revoking
 * ADR 0079 §3): only strict identity (`"identity"`, identifier or strict
 * fallback key) merges into an existing literature; similarity-only hits create
 * a new literature and report `possible_duplicates`.
 */
export type IntakePageMatchedBy = "identity";
export interface IntakePagePossibleDuplicate {
  readonly literature_id: string;
  readonly title: string | null;
  readonly first_author: string | null;
  readonly publication_year: number | null;
  readonly similarity: number;
}
export class IntakeItemEmptyError extends Error {
  readonly code = "intake-item-empty" as const;
  constructor() {
    super("Intake item empty");
  }
}
/** Only original page data crosses the capture boundary. */
export function parseIntakePagePreview(value: unknown) {
  const r = importObject(value, ["page"]);
  return { page: parseWebPageData(r.page) };
}
export function parseIntakePageSave(value: unknown) {
  const r = importObject(
    value,
    ["request_id", "page"],
    ["folder_ids", "file", "follow_up"],
  );
  if (canonicalJsonBytes(r).byteLength > INTAKE_PAGE_MAX_REQUEST_BYTES)
    throw new ContractValidationError();
  const { page } = parseIntakePagePreview({ page: r.page });
  const folderIds = r.folder_ids ?? [];
  if (!Array.isArray(folderIds) || folderIds.length > 100)
    throw new ContractValidationError();
  let file = null;
  if (r.file !== null && r.file !== undefined) {
    const { source_url, ...f } = importObject(
      r.file,
      ["file_name", "source_url"],
      ["size_bytes", "sha256"],
    );
    if (typeof source_url !== "string") throw new ContractValidationError();
    parseIntakeFileName(f.file_name);
    const parsedFile = parseIntakeData({
      records: [
        {
          external_id: "page",
          metadata: EMPTY_METADATA,
          files: [
            {
              ...f,
              external_id: "pdf",
              media_type: "application/pdf",
              preferred: true,
            },
          ],
        },
      ],
    }).records[0]!.files[0]!;
    file = { ...parsedFile, source_url: intakeSourceUrl(source_url) };
  }
  const follow_up = parseIntakePageFollowUp(r.follow_up);
  return {
    request_id: parseAssetId(r.request_id),
    page,
    folder_ids: [...new Set(folderIds.map(parseAssetId))],
    file,
    ...(follow_up ? { follow_up } : {}),
  };
}
/**
 * What the library does after a capture (literature materials, 网页收藏
 * “收藏之后”): fetch a PDF the paper lacks, then parse its full text.
 * Absent, or both false, is no follow-up at all.
 */
export interface IntakePageFollowUp {
  readonly acquire_pdf: boolean;
  readonly archive: boolean;
}
function parseIntakePageFollowUp(value: unknown): IntakePageFollowUp | null {
  if (value === undefined || value === null) return null;
  const r = importObject(value, [], ["acquire_pdf", "archive"]);
  const acquire_pdf = r.acquire_pdf ?? false,
    archive = r.archive ?? false;
  if (typeof acquire_pdf !== "boolean" || typeof archive !== "boolean")
    throw new ContractValidationError();
  return acquire_pdf || archive ? { acquire_pdf, archive } : null;
}
/** One follow-up step: not decided yet, queued as a task, or not needed. */
export type IntakePageFollowUpState = "pending" | "started" | "skipped";
export interface IntakePageFollowUpResult {
  /** null when the request did not ask for it. */
  readonly acquire_pdf: IntakePageFollowUpState | null;
  readonly archive: IntakePageFollowUpState | null;
}
export interface IntakePageCompletion {
  readonly status:
    | "completed"
    | "partial"
    | "unavailable"
    | "failed"
    | "pending";
  readonly job_id: string | null;
  readonly code: string | null;
}
export interface IntakePageResult {
  readonly item_id: string;
  readonly batch_id: string;
  readonly literature_id: string | null;
  readonly disposition: "created" | "enriched" | "matched" | "restored" | null;
  readonly matched_by: IntakePageMatchedBy | null;
  readonly library_title: string | null;
  readonly possible_duplicates?: readonly IntakePagePossibleDuplicate[];
  readonly metadata: IntakePageCompletion;
  readonly missing_folder_ids: readonly string[];
  readonly file: IntakeFileStatus | IntakePendingPageFile | null;
  /** null when the request asked for no follow-up (or the library predates it). */
  readonly follow_up?: IntakePageFollowUpResult | null;
}
/** A PDF page has an upload ID before recognition establishes a Literature. */
export interface IntakePendingPageFile
  extends Omit<IntakeFileStatus, "literature_id"> {
  readonly literature_id: null;
}
export interface IntakePagePreview {
  /** The paper is in the catalog: the library's or a candidate (ADR 0067 §2). */
  readonly found: boolean;
  /**
   * Found and in the library; false for a candidate, which a save collects
   * (ADR 0067 §3) and for a page not found.
   */
  readonly collected: boolean;
  /**
   * In the library: the folders it is directly in, not their ancestors;
   * empty for a candidate and a page not found. Optional: a library
   * before extension 0.3.1 does not send it.
   */
  readonly folder_ids?: readonly string[];
  readonly matched_by: IntakePageMatchedBy | null;
  readonly literature_id: string | null;
  readonly library_title: string | null;
  readonly possible_duplicates?: readonly IntakePagePossibleDuplicate[];
  readonly metadata: LiteratureMetadata;
  readonly has_pdf: boolean;
  readonly pdf_url: string | null;
}
