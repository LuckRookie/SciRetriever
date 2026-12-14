import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const hook = fileURLToPath(
  new URL("../../../scripts/hooks/secret-read-guard.mjs", import.meta.url),
);
const run = (tool_name: string, tool_input: Record<string, string>) =>
  spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ tool_name, tool_input }),
  }).status;

test("the hook refuses reading secrets wherever the home is, and allows listing and stat", () => {
  for (const [tool, input] of [
    ["Bash", { command: "cat ~/.sciretriever/web-key" }],
    ["Bash", { command: "head -c 40 $H/.sciretriever/config.toml" }],
    [
      "Bash",
      { command: "sqlite3 /tmp/x/.sciretriever/accounts.sqlite .tables" },
    ],
    [
      "Bash",
      {
        command:
          "python3 -c 'open(\"/home/u/.sciretriever/credentials.toml\")'",
      },
    ],
    ["Bash", { command: "tr '\\0' '\\n' < /proc/123/environ" }],
    [
      "Bash",
      { command: "stat ~/.sciretriever/web-key; cat ~/.sciretriever/web-key" },
    ],
    ["Read", { file_path: "/home/u/.sciretriever/web-sessions.json" }],
    ["Grep", { path: "/home/u/.sciretriever/config.toml", pattern: "key" }],
  ] as const)
    expect(run(tool, input), JSON.stringify(input)).toBe(2);
  for (const [tool, input] of [
    ["Bash", { command: "stat -c '%Y %n' ~/.sciretriever/web-key" }],
    ["Bash", { command: "ls -la ~/.sciretriever/" }],
    ["Bash", { command: "grep -rn webKeyPath apps/server/src" }],
    ["Read", { file_path: "/repo/apps/server/src/workbench/web-key.ts" }],
  ] as const)
    expect(run(tool, input), JSON.stringify(input)).toBe(0);
});
