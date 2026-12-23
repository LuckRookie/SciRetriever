import type { ServerResponse } from "node:http";
import {
  agentKeyTierCovers,
  INTAKE_HTTP_ENDPOINTS,
  type AgentKeyTier,
} from "@sciretriever/contracts";

/** The intake operations a key can call; the others are for the Web only. */
type IntakeKeyOperation = Exclude<
  (typeof INTAKE_HTTP_ENDPOINTS)[number][2],
  | "withdrawal-read"
  | "restore-preview"
  | "withdrawal-preview"
  | "withdraw"
  | "restore"
>;
const INTAKE_KEY_TIERS: Readonly<Record<IntakeKeyOperation, AgentKeyTier>> =
  Object.freeze({
    instructions: "read",
    "agent-guide": "read",
    skill: "read",
    extension: "read",
    account: "read",
    folders: "read",
    list: "read",
    status: "read",
    files: "read",
    items: "read",
    "item-status": "read",
    report: "read",
    "page-preview": "read",
    create: "organize-intake",
    data: "organize-intake",
    // Recognizes what was sent and goes on to admit it.
    preview: "organize-intake",
    "preview-cancel": "organize-intake",
    hash: "organize-intake",
    bytes: "organize-intake",
    "file-items": "organize-intake",
    supplement: "organize-intake",
    finish: "organize-intake",
    cancel: "organize-intake",
    // With a follow-up more: see pageSaveTier.
    "page-save": "organize-intake",
  });

/** The tier an intake operation needs; none when no key may call it. */
export const intakeKeyTier = (operation: string) =>
  (INTAKE_KEY_TIERS as Readonly<Record<string, AgentKeyTier | undefined>>)[
    operation
  ];

/** Fetching the PDF or parsing the text after a capture is asked of the library. */
export function pageSaveTier(request: unknown): AgentKeyTier {
  const { follow_up: asked } = (request ?? {}) as { follow_up?: unknown };
  return Object.values(asked ?? {}).some((v) => v !== false && v !== null)
    ? "network-process"
    : INTAKE_KEY_TIERS["page-save"];
}

/** Answers for a key whose tier is too low, and says whether it did. */
export function refusedKeyTier(
  response: ServerResponse,
  tier: AgentKeyTier,
  needs: AgentKeyTier,
): boolean {
  if (agentKeyTierCovers(tier, needs)) return false;
  // What was sent along is not read, but has to be taken off the line.
  response.req.resume();
  response.writeHead(403, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(
    JSON.stringify({
      protocol_version: 1,
      code: "agent-key-tier",
      tier,
      needs,
    }),
  );
  return true;
}
