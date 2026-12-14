#!/usr/bin/env node
// The Full's summary job (.github/workflows/ci.yml): merges the shards' Vitest
// JSON reports and writes the failed files, the commands to rerun them and the
// slowest files to $GITHUB_STEP_SUMMARY (stdout without it). Fails when a
// file missing from tests/test-tiers.json took 120 s or more on CI.
//
//   node scripts/ci/summary.mjs <reports-dir> <expected-shards>
// Node built-ins only: the job installs no dependencies.
import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fileResults, summarize } from "./ci-core.mjs";

const [dir = "reports", expected = "4"] = process.argv.slice(2);
const root = new URL("../..", import.meta.url).pathname;
const names = existsSync(dir)
  ? readdirSync(dir, { recursive: true })
      .map(String)
      .filter((name) => name.endsWith(".json"))
  : [];
const reports = names.map((name) =>
  JSON.parse(readFileSync(join(dir, name), "utf8")),
);
const tiers = JSON.parse(
  readFileSync(join(root, "tests/test-tiers.json"), "utf8"),
);
const { failed, slowest, newSlow } = summarize(fileResults(reports), tiers);
const runId = process.env.GITHUB_RUN_ID ?? "<run-id>";

const lines = ["## 测试报告汇总", ""];
const present = new Set(names.map((name) => basename(name, ".json")));
const missing = Array.from(
  { length: Number(expected) },
  (_, i) => `vitest-${i + 1}`,
).filter((name) => !present.has(name));
if (missing.length)
  lines.push(
    `缺少报告：${missing.join("、")}（该分片在测试前失败或被取消；\`rerun\` 会改读它的日志）。`,
    "",
  );
const unexplained = reports.some((r) => r.success === false) && !failed.length;
if (unexplained)
  lines.push(
    "有分片失败但没有失败的测试文件（未处理错误或钩子超时？看作业日志）。",
    "",
  );

lines.push(`### 失败的文件（${failed.length}）`, "");
if (failed.length) {
  lines.push(...failed.map((file) => `- \`${file}\``), "");
  lines.push(
    "修复并推送后，只重跑这些文件（HARNESS §6，不重跑 Full）：",
    "",
    "```sh",
    `node scripts/ci/run.mjs rerun ${runId}`,
    "```",
    "",
    "本机逐个复跑：",
    "",
    "```sh",
    `pnpm exec vitest run ${failed.join(" ")}`,
    "```",
    "",
  );
} else lines.push("无。", "");

lines.push(
  `### 最慢的 ${slowest.length} 个文件`,
  "",
  "| 秒 | 文件 |",
  "| --: | --- |",
);
lines.push(
  ...slowest.map(
    (r) =>
      `| ${r.seconds.toFixed(1)} | \`${r.file}\`${r.file in tiers.files ? "" : "（新）"} |`,
  ),
  "",
);

if (newSlow.length)
  lines.push(
    `### 新慢测试（${newSlow.length}）`,
    "",
    "以下文件不在 tests/test-tiers.json 里，在 CI 上单文件耗时 ≥ 120 秒。新慢测试须提速或先经 Owner 同意登记：",
    "",
    ...newSlow.map((file) => `- \`${file}\``),
    "",
  );

const text = `${lines.join("\n")}\n`;
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
process.stdout.write(text);
if (newSlow.length) process.exitCode = 1;
