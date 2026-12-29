import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { ADD_TOOL, addPapers } from "./add.js";
import { annotate, ANNOTATE_TOOL } from "./annotate/annotate.js";
import type { AgentHost, AgentWork } from "./agent-tool.js";
import { EXPORT_TOOL, exportPapers } from "./export.js";
import { FIND_TOOL } from "./find/arguments.js";
import { findPapers } from "./find/finder.js";
import { FOLDERS_TOOL, manageFolders } from "./folders.js";
import { JOBS_TOOL, manageJobs } from "./jobs/jobs.js";
import { LOOK_TOOL, lookAtPages } from "./look/look.js";
import { SHOW_TOOL, showToPerson } from "./look/show.js";
import { MANUSCRIPT_TOOL, SUGGEST_TOOL } from "./manuscript/arguments.js";
import { readManuscript } from "./manuscript/reader.js";
import { suggestChanges } from "./manuscript/suggest.js";
import { ORGANIZE_TOOL, organizePapers } from "./organize.js";
import { CHECK_QUOTE_TOOL, checkQuote } from "./quote/checker.js";
import { READ_TOOL } from "./read/arguments.js";
import { readPaper } from "./read/reader.js";
import { STATUS_TOOL, tellStatus } from "./status.js";
import { listTags, TAGS_TOOL } from "./tags.js";
import { DISCOVER_TOOL, discoverPapers } from "./work/discover.js";
import { GET_TOOL, getMaterial } from "./work/get.js";
import { PROCESS_TOOL, processPapers } from "./work/process.js";

interface AgentTool {
  readonly tool: Tool;
  readonly work: AgentWork;
  /** What it cannot do without: open Web pages, or manuscripts. */
  readonly needs?: "sharedView" | "writing";
}
/** The tools made for what agents have to get done (ADR 0087), as they are listed. */
const AGENT_TOOLS: readonly AgentTool[] = [
  { tool: STATUS_TOOL, work: tellStatus },
  { tool: FIND_TOOL, work: findPapers },
  { tool: READ_TOOL, work: readPaper },
  { tool: CHECK_QUOTE_TOOL, work: checkQuote },
  { tool: LOOK_TOOL, work: lookAtPages, needs: "sharedView" },
  { tool: SHOW_TOOL, work: showToPerson, needs: "sharedView" },
  { tool: ANNOTATE_TOOL, work: annotate },
  { tool: FOLDERS_TOOL, work: manageFolders },
  { tool: ORGANIZE_TOOL, work: organizePapers },
  { tool: EXPORT_TOOL, work: exportPapers },
  { tool: TAGS_TOOL, work: listTags },
  { tool: ADD_TOOL, work: addPapers },
  { tool: GET_TOOL, work: getMaterial },
  { tool: DISCOVER_TOOL, work: discoverPapers },
  { tool: PROCESS_TOOL, work: processPapers },
  { tool: JOBS_TOOL, work: manageJobs },
  { tool: MANUSCRIPT_TOOL, work: readManuscript, needs: "writing" },
  { tool: SUGGEST_TOOL, work: suggestChanges, needs: "writing" },
];
export const AGENT_TOOL_NAMES = AGENT_TOOLS.map(({ tool }) => tool.name);
/** The tools for a server that has these. */
export const agentTools = (host: Pick<AgentHost, "sharedView" | "writing">) =>
  AGENT_TOOLS.filter(({ needs }) => !needs || host[needs]);
/** One that is not listed for want of manuscripts says so itself when called. */
export const agentToolNamed = (
  name: string,
  host: Pick<AgentHost, "sharedView" | "writing">,
) =>
  AGENT_TOOLS.find(
    ({ tool, needs }) =>
      tool.name === name && (needs !== "sharedView" || !!host.sharedView),
  );
