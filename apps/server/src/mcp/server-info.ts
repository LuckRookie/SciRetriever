import { createRequire } from "node:module";

/** What the MCP server reports to clients; the version is set only in package.json. */
export const serverInfo = {
  name: "sciretriever",
  version: (
    createRequire(import.meta.url)("../../package.json") as { version: string }
  ).version,
};
