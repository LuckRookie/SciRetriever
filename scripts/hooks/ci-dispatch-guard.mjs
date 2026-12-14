#!/usr/bin/env node
// Claude Code PreToolUse hook for Bash (.claude/settings.json): an agent may
// not start GitHub Actions runs itself; Full and reruns go through
// scripts/ci/run.mjs, which checks HARNESS §6 first. The script's own gh calls
// are child processes, not agent Bash commands, so this hook never sees them.
//
// Input on stdin: {"tool_name":"Bash","tool_input":{"command":"…"},…}.
// Exit 2 refuses the call and shows stderr to the agent; exit 0 lets it run.
// Unreadable input lets the call run: the hook guards CI, not the shell.
let input = "";
for await (const chunk of process.stdin) input += chunk;

let command = "";
try {
  command = String(JSON.parse(input).tool_input?.command ?? "");
} catch {
  process.exit(0);
}

// gh at a command position (line start, after ; & | ( $( or a shell's -c
// quote), then a subcommand that starts or reruns a workflow; or the same
// through gh api. Other quotes and backticks are not command positions here,
// so prose that names the command (a commit message, a document) passes.
const start =
  /(?:^|[;&|(]|\$\(|-c\s+['"])\s*(?:\w+=\S*\s+)*gh\s+(?:workflow\s+run|run\s+rerun)\b/m;
const api =
  /\bgh\s+api\b[^\n;&|]*\/actions\/(?:workflows\/[^\s/]+\/dispatches|runs\/\d+\/rerun)/;
if (start.test(command) || api.test(command)) {
  process.stderr.write(
    "不要直接触发 GitHub 工作流。全量用 `node scripts/ci/run.mjs full`，" +
      "失败后只重跑失败文件用 `node scripts/ci/run.mjs rerun <run-id>`，" +
      "查看用 `node scripts/ci/run.mjs status`（HARNESS §6）。\n",
  );
  process.exit(2);
}
