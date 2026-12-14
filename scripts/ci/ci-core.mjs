// The pure part of scripts/ci/run.mjs and scripts/ci/summary.mjs: reading
// Vitest JSON reports and job logs, and deciding whether a Full may start.

const TEST_FILE = /^(?:.*\/)?((?:apps|packages)\/[^/]+\/test\/.+\.test\.tsx?)$/;
/** A test file path relative to the repository, from an absolute CI path or a relative one. */
export const repoPath = (name) => TEST_FILE.exec(name)?.[1] ?? null;

/** Plain test file paths only: they travel through a workflow input and a shell word split. */
export const isTestPath = (file) =>
  /^[\w./-]+\.test\.tsx?$/.test(file) && !file.includes("..");

/** Every file in the given Vitest JSON reports: whether it failed and how long it took. */
export function fileResults(reports) {
  return reports
    .flatMap((report) => report.testResults ?? [])
    .map((result) => ({
      file: repoPath(result.name) ?? result.name,
      failed: result.status === "failed",
      seconds: Math.max(0, (result.endTime - result.startTime) / 1000) || 0,
    }));
}

const unique = (files) => [...new Set(files)].sort();

export const failedFiles = (results) =>
  unique(results.filter((r) => r.failed).map((r) => r.file));

/** Test files named on Vitest's “FAIL <file>” lines in a raw job log. */
export function failedFilesFromLog(text) {
  const plain = text.replace(/\x1b?\[[0-9;]*m/g, ""); // eslint-disable-line no-control-regex
  const files = [...plain.matchAll(/\bFAIL\s+(\S+\.test\.tsx?)(?=\s|$)/gm)]
    .map((match) => repoPath(match[1]))
    .filter(Boolean);
  return unique(files);
}

/**
 * What the Full summary reports: failed files, the slowest files, and new
 * files (not in tests/test-tiers.json) that took at least `slowSeconds`.
 */
export function summarize(
  results,
  tiers,
  { slowSeconds = 120, top = 15 } = {},
) {
  const known = tiers.files ?? {};
  return {
    failed: failedFiles(results),
    slowest: [...results].sort((a, b) => b.seconds - a.seconds).slice(0, top),
    newSlow: results
      .filter((r) => !(r.file in known) && r.seconds >= slowSeconds)
      .map((r) => r.file),
  };
}

/** “push” for push and pull-request runs, “files” for a selected-files run, “full” otherwise. */
export function runKind(run) {
  if (run.event !== "workflow_dispatch") return "push";
  return /^ci files\b/.test(run.displayTitle ?? "") ? "files" : "full";
}

const SETTLES = new Set(["success", "failure", "timed_out"]);

/**
 * Whether a Full may start for commit `sha`, from the workflow's runs on its
 * branch: { action: "start" | "wait" | "refuse", reason }. A failed Full is
 * settled by a later Full that passed, or by a later selected-files run that
 * passed (the failed files rerun after the fix).
 */
export function fullDecision(runs, sha, { again = false } = {}) {
  const newest = [...runs].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  const push = newest.find((r) => runKind(r) === "push" && r.headSha === sha);
  if (!push)
    return {
      action: "wait",
      reason: "这个提交还没有 push CI（Quick + 快测）运行；推送后稍等再试。",
    };
  if (push.status !== "completed")
    return {
      action: "wait",
      reason: `这个提交的 push CI 还在运行，等它结束再试：${push.url}`,
    };
  if (push.conclusion !== "success")
    return {
      action: "refuse",
      reason: `这个提交的 push CI 结论是 ${push.conclusion}，先修好 Quick 与快测：${push.url}`,
    };
  const fulls = newest.filter((r) => runKind(r) === "full");
  const same = fulls.find(
    (r) =>
      r.headSha === sha &&
      (r.status !== "completed" || r.conclusion === "success"),
  );
  if (same)
    return {
      action: "refuse",
      reason: `这个提交已有${same.status === "completed" ? "通过" : "进行中"}的 Full：${same.url}`,
    };
  const last = fulls.find(
    (r) => r.status === "completed" && SETTLES.has(r.conclusion),
  );
  const settled = (failed) =>
    newest.some(
      (r) =>
        runKind(r) !== "push" &&
        r.createdAt > failed.createdAt &&
        r.conclusion === "success",
    );
  if (last && last.conclusion !== "success" && !settled(last)) {
    if (!again)
      return {
        action: "refuse",
        reason:
          `最近一次 Full 失败（${last.url}），之后没有通过的 Full 或失败文件的重跑。` +
          `改用 node scripts/ci/run.mjs rerun ${last.databaseId} 只重跑失败的文件。` +
          "确需再跑全量（例如修复触及共享部分）须先经 Owner 同意，再加 --again。",
      };
    return {
      action: "start",
      reason: `带 --again 再跑全量（上次失败：${last.url}）；这需要 Owner 同意。`,
    };
  }
  return { action: "start", reason: "前置检查通过。" };
}
