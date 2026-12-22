import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { QueryApplication } from "../bootstrap/application.js";
import { FIND_TOOL } from "./find/arguments.js";
import { findPapers } from "./find/finder.js";
import { CHECK_QUOTE_TOOL, checkQuote } from "./quote/checker.js";
import { READ_TOOL } from "./read/arguments.js";
import { readPaper } from "./read/reader.js";

/** The tools made for what agents have to get done (ADR 0087). */
export const AGENT_TOOLS = [FIND_TOOL, READ_TOOL, CHECK_QUOTE_TOOL];
export const AGENT_TOOL_WORK: ReadonlyMap<
  string,
  (
    q: QueryApplication,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<CallToolResult>
> = new Map([
  [FIND_TOOL.name, findPapers],
  [READ_TOOL.name, readPaper],
  [CHECK_QUOTE_TOOL.name, checkQuote],
]);
