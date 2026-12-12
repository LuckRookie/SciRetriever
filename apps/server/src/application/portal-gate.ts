/**
 * Neutral worker-side resource gate contract for portal-coordinated pools
 * (spec 10-accounts.md §11.2).
 *
 * Single-library mode omits this gate and keeps process-local scheduling unchanged.
 */
export const PORTAL_RESOURCE_POOLS = [
  "model",
  "parsing",
  "browser",
  "lane1",
  "lane2",
] as const;

export type PortalResourcePool = (typeof PORTAL_RESOURCE_POOLS)[number];

export function isPortalResourcePool(
  value: unknown,
): value is PortalResourcePool {
  return (
    typeof value === "string" &&
    (PORTAL_RESOURCE_POOLS as readonly string[]).includes(value)
  );
}

export class PortalResourceGateError extends Error {
  constructor(
    readonly code: "portal-resource-cancelled" | "portal-resource-unavailable",
    message?: string,
  ) {
    super(message ?? `portal resource gate failed: ${code}`);
    this.name = "PortalResourceGateError";
  }
}

export interface PortalResourceLease {
  readonly pool: PortalResourcePool;
  readonly lease_id: string;
  release(): void;
}

export interface PortalResourceGate {
  acquire(
    pool: PortalResourcePool,
    signal?: AbortSignal,
  ): Promise<PortalResourceLease>;
}

/**
 * Neutral worker-side quota & usage contract for portal-enforced monthly limits
 * (spec 10-accounts.md §11.3).
 *
 * Single-library mode omits this client and imposes no quota checks or usage reports.
 */
export const QUOTA_CATEGORIES = ["agents", "parsing"] as const;

export type QuotaCategory = (typeof QUOTA_CATEGORIES)[number];

export function isQuotaCategory(value: unknown): value is QuotaCategory {
  return value === "agents" || value === "parsing";
}

export class QuotaExhaustedError extends Error {
  readonly code = "quota-exhausted" as const;
  constructor(
    readonly category: QuotaCategory,
    readonly used?: number,
    readonly limit?: number | null,
    readonly reason?: string,
  ) {
    super(
      reason
        ? `monthly ${category} quota denied (${reason})`
        : `monthly ${category} quota exhausted`,
    );
    this.name = "QuotaExhaustedError";
  }
}

export function isQuotaExhaustedError(
  error: unknown,
): error is QuotaExhaustedError {
  return error instanceof QuotaExhaustedError;
}

export interface PortalQuotaCheckResult {
  readonly allowed: boolean;
  readonly used: number;
  readonly limit: number | null;
  readonly reason?: string;
}

export type PortalUsageReport =
  | {
      readonly category: "agents";
      readonly model_ref: string;
      readonly input_tokens: number;
      readonly output_tokens: number;
      readonly job_id?: string | null;
      readonly literature_id?: string | null;
      readonly step?: string | null;
    }
  | {
      readonly category: "parsing";
      readonly pages: number;
      readonly job_id?: string | null;
      readonly literature_id?: string | null;
      readonly step?: string | null;
    };

export interface PortalQuotaClient {
  checkQuota(
    category: QuotaCategory,
    signal?: AbortSignal,
  ): Promise<PortalQuotaCheckResult>;
  reportUsage(entry: PortalUsageReport): void;
  onQuotaAvailable(listener: (category: QuotaCategory) => void): () => void;
}
