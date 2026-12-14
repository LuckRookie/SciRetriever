#!/usr/bin/env node
// Claude Code PreToolUse hook (.claude/settings.json) for Bash, Read and Grep:
// an agent never reads the Web key, sign-in sessions, account store,
// configuration or credentials (HARNESS §3.3), wherever the .sciretriever
// home lives, nor another process's environment. Listing a directory and
// `stat` (modification times) stay allowed; the service and its own helper
// scripts read these files as child processes, which this hook never sees.
//
// Input on stdin: {"tool_name":…,"tool_input":{…}}. Exit 2 refuses and shows
// stderr to the agent; exit 0 lets the call run.
let input = "";
for await (const chunk of process.stdin) input += chunk;
let tool;
try {
  tool = JSON.parse(input);
} catch {
  process.exit(0);
}
const secret =
  /\.sciretriever\/(?:web-key|web-sessions\.json|accounts\.sqlite[^\s/'"]*|config\.toml|credentials\.toml)\b|\/proc\/[^\s/]+\/environ\b/;
const args = tool.tool_input ?? {};
const text =
  tool.tool_name === "Bash"
    ? String(args.command ?? "")
    : [args.file_path, args.path, args.glob].filter(Boolean).join(" ");
const onlyMetadata = /^\s*(?:stat|ls)\b[^|;&<>`$]*$/.test(text);
if (secret.test(text) && !onlyMetadata) {
  process.stderr.write(
    "不要读取密钥、登录会话、账号库、config.toml、credentials.toml 或进程环境（HARNESS §3.3）。" +
      "需要确认文件没被改动时只看修改时间：stat -c '%Y %n' <文件>。\n",
  );
  process.exit(2);
}
