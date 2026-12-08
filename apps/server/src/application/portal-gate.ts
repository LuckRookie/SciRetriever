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
