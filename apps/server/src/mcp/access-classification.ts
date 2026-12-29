import type { AgentKeyTier } from "@sciretriever/contracts";
import { blank } from "./agent-arguments.js";

/**
 * What tier of key each MCP tool, with its sub-operation, needs (ADR 0085).
 * Intake HTTP routes declare theirs in `workbench/key-tier.ts`.
 *
 * Network, models and parsing need `network-process`. The exception is what an
 * import does for itself: asking the bibliographic sources about the paper, and
 * one model reading of an unrecognized PDF's first pages.
 */

interface McpToolAccessRule {
  /** For whatever no narrower rule names. */
  readonly default: AgentKeyTier;
  /** Argument property that says which operation it is. */
  readonly operationField?: "do";
  readonly byOperation?: Readonly<Record<string, AgentKeyTier>>;
  /** For what depends on more than the operation's name. */
  readonly resolve?: (
    args: Readonly<Record<string, unknown>>,
  ) => AgentKeyTier | undefined;
}

const READ = "read";
const LOCAL = "organize-intake";
const HIGHEST = "network-process";

/** Done when nothing else is said, and only reads. */
const unsaid = ({ do: doing }: Readonly<Record<string, unknown>>) =>
  blank(doing) ? READ : undefined;
/**
 * Without a code these mostly tell what would be done. What they begin at once,
 * a few PDFs or a short search, they check themselves where it begins.
 */
const agreed: McpToolAccessRule = Object.freeze({
  default: HIGHEST,
  resolve: ({ confirm }: Readonly<Record<string, unknown>>) =>
    blank(confirm) ? READ : undefined,
});

const MCP_TOOL_ACCESS_TABLE: Readonly<
  Record<string, AgentKeyTier | McpToolAccessRule>
> = Object.freeze({
  status: READ,
  find: READ,
  read: READ,
  check_quote: READ,
  tags: READ,
  export: READ,
  look: READ,
  // It changes nothing in the library: one line on the person's open page.
  show: READ,
  manuscript: READ,

  annotate: LOCAL,
  organize: LOCAL,
  add: LOCAL,
  suggest: LOCAL,

  folders: Object.freeze({
    default: LOCAL,
    operationField: "do",
    byOperation: Object.freeze({ list: READ }),
    resolve: unsaid,
  }),
  jobs: Object.freeze({
    default: HIGHEST,
    operationField: "do",
    byOperation: Object.freeze({
      show: READ,
      pause: LOCAL,
      cancel: LOCAL,
      withdraw: LOCAL,
      restore: LOCAL,
    }),
    resolve: unsaid,
  }),
  get: agreed,
  discover: agreed,
  process: agreed,
});

/** The tier a call needs, by its tool and arguments; null for a tool not in the table. */
export function classifyMcpToolCall(
  toolName: string,
  args: Readonly<Record<string, unknown>> = {},
): AgentKeyTier | null {
  if (!Object.hasOwn(MCP_TOOL_ACCESS_TABLE, toolName)) return null;
  const rule = MCP_TOOL_ACCESS_TABLE[toolName]!;
  if (typeof rule === "string") return rule;
  const { operationField: field, byOperation = {} } = rule,
    operation = field && args[field];
  return (
    rule.resolve?.(args) ??
    (typeof operation === "string" && Object.hasOwn(byOperation, operation)
      ? byOperation[operation]!
      : rule.default)
  );
}

/** Fail fast at startup if any declared MCP tool is missing from or stale in the access table. */
export function assertMcpAccessTableComplete(
  declaredToolNames: Iterable<string>,
): void {
  const declared = new Set(declaredToolNames);
  for (const name of declared)
    if (!Object.hasOwn(MCP_TOOL_ACCESS_TABLE, name))
      throw new Error(`MCP access table missing declared tool: ${name}`);
  for (const name of Object.keys(MCP_TOOL_ACCESS_TABLE))
    if (!declared.has(name))
      throw new Error(`MCP access table references undeclared tool: ${name}`);
}
