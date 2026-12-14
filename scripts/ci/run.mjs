#!/usr/bin/env node
// The only way to start CI's long runs (HARNESS §6: a Full runs once when a
// batch of work is done; after a failure only the failed files run again).
//
//   node scripts/ci/run.mjs full [--again]           start a Full for the pushed HEAD, after the checks below
//   node scripts/ci/run.mjs rerun <run-id> [files…]  run only the failed files of that run, plus the given ones
//   node scripts/ci/run.mjs status                   the latest Full and selected-files runs
//
// Exit codes: 0 started or listed, 1 refused or failed, 2 usage, 3 wait and try again.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import {
  failedFiles,
  failedFilesFromLog,
  fileResults,
  fullDecision,
  isTestPath,
  runKind,
} from "./ci-core.mjs";

const WORKFLOW = "ci.yml";
const RUN_FIELDS =
  "databaseId,event,status,conclusion,headBranch,headSha,createdAt,displayTitle,url";

// The jobs that run tests and upload a vitest-report-* artifact (.github/workflows/ci.yml).
const TEST_JOB = /^(TypeScript full \(|Selected test files)/;

const USAGE =
  "用法：node scripts/ci/run.mjs full [--again] | rerun <run-id> [测试文件…] | status";
/** A refusal or a wait, reported to the caller with exit code `code`. */
const stop = (message, code = 1) =>
  Object.assign(new Error(message), { code, refusal: true });

/** `words` is split on spaces; `rest` goes through as it is. */
const gh = (io, words, ...rest) => io.sh("gh", [...words.split(" "), ...rest]);
const git = (io, words, ...rest) =>
  io.sh("git", [...words.split(" "), ...rest]).trim();

const defaultIo = {
  sh: (command, args) =>
    execFileSync(command, args, {
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  say: (line) => process.stdout.write(`${line}\n`),
  sleep: (ms) => sleep(ms),
};

/** Clean worktree, HEAD pushed to the remote branch of the same name: { branch, sha }. */
function pushedHead(io) {
  if (git(io, "status --porcelain"))
    throw stop("工作树有未提交的改动：先提交并推送，CI 只测推送过的提交。");
  const branch = git(io, "rev-parse --abbrev-ref HEAD");
  const sha = git(io, "rev-parse HEAD");
  if (branch === "HEAD") throw stop("HEAD 不在分支上。");
  const [remote] = git(io, "ls-remote origin", `refs/heads/${branch}`).split(
    /\s/,
  );
  if (remote !== sha)
    throw stop(`HEAD ${sha.slice(0, 8)} 还没推送到 origin/${branch}。`);
  return { branch, sha };
}

const listRuns = (io, ...extra) =>
  JSON.parse(
    gh(
      io,
      `run list --workflow ${WORKFLOW} --limit 60 --json`,
      RUN_FIELDS,
      ...extra,
    ),
  );

/** Dispatches the workflow, then finds the new run's link (gh only prints it in newer versions). */
async function dispatch(io, branch, sha, fields) {
  const dispatched = () =>
    listRuns(io, "--branch", branch, "--event", "workflow_dispatch");
  const before = new Set(dispatched().map((r) => r.databaseId));
  gh(
    io,
    `workflow run ${WORKFLOW} --ref`,
    branch,
    ...fields.flatMap((f) => ["-f", f]),
  );
  for (let attempt = 0; attempt < 10; attempt++) {
    await io.sleep(3000);
    const run = dispatched().find(
      (r) => !before.has(r.databaseId) && r.headSha === sha,
    );
    if (run) return io.say(`已触发：${run.url}`);
  }
  io.say(
    "已触发；还没查到新运行的链接，稍后用 node scripts/ci/run.mjs status 查看。",
  );
}

async function full(io, args) {
  const { branch, sha } = pushedHead(io);
  // This commit's push run, and the branch's dispatched runs (rare, so 60 reach far back).
  const runs = [
    ...listRuns(io, "--commit", sha),
    ...listRuns(io, "--branch", branch, "--event", "workflow_dispatch"),
  ];
  const decision = fullDecision(runs, sha, { again: args.includes("--again") });
  if (decision.action !== "start")
    throw stop(decision.reason, decision.action === "wait" ? 3 : 1);
  io.say(decision.reason);
  await dispatch(io, branch, sha, []);
}

/** Reports from the run's artifacts; the logs of failed test jobs when a report is missing. */
function failuresOf(io, runId, run) {
  const dir = mkdtempSync(join(tmpdir(), "sciretriever-ci-"));
  try {
    try {
      gh(io, `run download ${runId} --pattern vitest-report-* --dir`, dir);
    } catch {
      // Runs from before the reports were added have no artifacts.
    }
    const reports = readdirSync(dir, { recursive: true })
      .filter((name) => String(name).endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(dir, String(name)), "utf8")));
    const files = new Set(failedFiles(fileResults(reports)));
    const testJobs = run.jobs.filter((job) => TEST_JOB.test(job.name));
    if (reports.length < testJobs.length)
      for (const job of testJobs.filter((j) => j.conclusion === "failure"))
        failedFilesFromLog(
          gh(
            io,
            `api repos/{owner}/{repo}/actions/jobs/${job.databaseId}/logs`,
          ),
        ).forEach((file) => files.add(file));
    io.say(
      `从 ${reports.length} 份报告${reports.length < testJobs.length ? "与失败作业日志" : ""}找到 ${files.size} 个失败文件。`,
    );
    return [...files];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function rerun(io, [runId, ...extra]) {
  if (!/^\d+$/.test(runId ?? "")) throw stop(USAGE, 2);
  const run = JSON.parse(
    gh(io, `run view ${runId} --json`, `${RUN_FIELDS},jobs`),
  );
  if (run.status !== "completed")
    throw stop(`运行 ${runId} 还没结束：${run.url}`, 3);
  const bad = extra.filter((file) => !isTestPath(file));
  if (bad.length) throw stop(`不是测试文件路径：${bad.join(" ")}`);
  const { branch, sha } = pushedHead(io);
  const files = [...new Set([...failuresOf(io, runId, run), ...extra])].sort();
  if (!files.length)
    throw stop(
      `运行 ${runId} 没有失败的测试文件（失败在 Quick 或构建等步骤？看 ${run.url}）。`,
    );
  if (branch !== run.headBranch)
    io.say(`注意：运行 ${runId} 在 ${run.headBranch}，这次在 ${branch} 重跑。`);
  io.say(`重跑 ${files.length} 个文件：\n  ${files.join("\n  ")}`);
  await dispatch(io, branch, sha, [`files=${files.join(" ")}`]);
}

function status(io) {
  const runs = listRuns(io, "--event", "workflow_dispatch").slice(0, 10);
  if (!runs.length) return io.say("没有 Full 或指定文件运行。");
  for (const r of runs) {
    const result = r.status === "completed" ? r.conclusion : r.status;
    const what =
      runKind(r) === "files"
        ? r.displayTitle.replace(/^ci files:\s*/, "files ")
        : "full";
    io.say(
      `${r.createdAt}  ${r.databaseId}  ${result.padEnd(11)} ${r.headBranch}@${r.headSha.slice(0, 8)}  ${what}\n    ${r.url}`,
    );
  }
}

export async function main(argv, io = defaultIo) {
  const [command, ...args] = argv;
  try {
    if (command === "full") await full(io, args);
    else if (command === "rerun") await rerun(io, args);
    else if (command === "status") status(io);
    else throw stop(USAGE, 2);
    return 0;
  } catch (error) {
    if (!error.refusal) throw error;
    io.say(error.message);
    return error.code;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  process.exitCode = await main(process.argv.slice(2));
