import { annotate, ANNOTATE_TOOL } from "./annotate/annotate.js";
import { FIND_TOOL } from "./find/arguments.js";
import { findPapers } from "./find/finder.js";
import type { AgentWork } from "./agent-tool.js";
import { EXPORT_TOOL, exportPapers } from "./export.js";
import { FOLDERS_TOOL, manageFolders } from "./folders.js";
import { LOOK_TOOL, lookAtPages } from "./look/look.js";
import { SHOW_TOOL, showToPerson } from "./look/show.js";
import { ORGANIZE_TOOL, organizePapers } from "./organize.js";
import { CHECK_QUOTE_TOOL, checkQuote } from "./quote/checker.js";
import { READ_TOOL } from "./read/arguments.js";
import { readPaper } from "./read/reader.js";

/** The tools made for what agents have to get done (ADR 0087). */
export const AGENT_TOOLS = [
  FIND_TOOL,
  READ_TOOL,
  CHECK_QUOTE_TOOL,
  ANNOTATE_TOOL,
  FOLDERS_TOOL,
  ORGANIZE_TOOL,
  EXPORT_TOOL,
];
/** Those about the open Web pages, which only HTTP has. */
export const PAGE_TOOLS = [LOOK_TOOL, SHOW_TOOL];
export const AGENT_TOOL_WORK: ReadonlyMap<string, AgentWork> = new Map<
  string,
  AgentWork
>([
  [FIND_TOOL.name, findPapers],
  [READ_TOOL.name, readPaper],
  [CHECK_QUOTE_TOOL.name, checkQuote],
  [ANNOTATE_TOOL.name, annotate],
  [FOLDERS_TOOL.name, manageFolders],
  [ORGANIZE_TOOL.name, organizePapers],
  [EXPORT_TOOL.name, exportPapers],
  [LOOK_TOOL.name, lookAtPages],
  [SHOW_TOOL.name, showToPerson],
]);
