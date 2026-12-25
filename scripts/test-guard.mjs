// Test run gates (HARNESS §6, tests/README.md “测试分级”) that every caller of
// Vitest passes through, whatever its command line: a time budget per run and
// the quarantine list. How often a file runs is not limited (Owner 2026-12-25:
// the tiers keep small changes from large runs, never a fix from its test).
// The pure functions below decide; vitest.config.mjs only wires them in.
import { existsSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

// A file without a measured duration counts as 30 s: measured files average
// 23 s, and new files are mostly server or browser tests, often slower.
const UNMEASURED_SECONDS = 30;
const RUN_MINUTES = 20; // one run, files one after another

/** Estimated seconds of running `files` one after another. */
function estimate(files, measured) {
  const timed = files.map((f) => [f, measured[f] ?? UNMEASURED_SECONDS]);
  const seconds = timed.reduce((sum, [, s]) => sum + s, 0);
  const slowest = timed.sort((a, b) => b[1] - a[1]).slice(0, 5);
  return { seconds, slowest };
}

const min = (seconds) => (seconds / 60).toFixed(1);
const NARROW =
  "缩小范围：`pnpm test:fast`、`pnpm test:related`，或点名文件 `pnpm exec vitest run <文件…>`。";
const CONSENT =
  "确需更大范围时先向 Owner 说明耗时并取得同意，再设 `SCIRETRIEVER_TEST_BUDGET_MINUTES=<分钟>`。";

/**
 * Why a run of `files` may not start, or null when it may (always under CI
 * and for an empty run).
 */
export function refusal({ files, measured, env }) {
  if (env.CI === "true" || files.length === 0) return null;
  const raised = env.SCIRETRIEVER_TEST_BUDGET_MINUTES;
  const budget = raised === undefined ? RUN_MINUTES : Number(raised);
  if (!(budget > 0))
    return `SCIRETRIEVER_TEST_BUDGET_MINUTES=${raised} 不是正数。`;
  const { seconds, slowest } = estimate(files, measured);
  if (seconds <= budget * 60) return null;
  return [
    `测试运行被拒绝：选中 ${files.length} 个文件，挨个跑估计 ${min(seconds)} 分钟，超过单次预算 ${budget} 分钟（未测量的文件按 ${UNMEASURED_SECONDS} 秒计）。`,
    `最慢的：${slowest.map(([f, s]) => `${f}（${s} 秒）`).join("、")}`,
    NARROW,
    CONSENT,
  ].join("\n");
}

/** Quarantined files, checked against the tree; `mode` is SCIRETRIEVER_QUARANTINE. */
export function quarantine(root, mode) {
  const { files } = JSON.parse(
    readFileSync(join(root, "tests/quarantine.json"), "utf8"),
  );
  const bad = files.filter(
    (e) =>
      !e.reason ||
      !e.decided_by ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(e.since) ||
      !existsSync(join(root, e.file)),
  );
  if (bad.length)
    throw new Error(
      `tests/quarantine.json: entries need an existing file, reason, since (YYYY-MM-DD) and decided_by: ${bad.map((e) => e.file).join(", ")}`,
    );
  const held = files.map((e) => e.file);
  if (mode === undefined || mode === "") return { held, exclude: held };
  if (mode === "only") return { held, include: held, exclude: [] };
  if (mode === "include") return { held, exclude: [] };
  throw new Error(
    `SCIRETRIEVER_QUARANTINE must be only or include, not ${mode}`,
  );
}

const readJson = (path, fallback) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
};

/**
 * The Vite plugin. `configureVitest` runs after the command line is merged
 * into the config and before reporters are created, so the gate is appended
 * to whatever reporters the caller chose. `onTestRunStart` receives the
 * files Vitest actually selected, before global setup and before any worker.
 */
export function testGuard(root) {
  const gate = {
    onTestRunStart(specifications) {
      const paths = specifications.map((s) => relative(root, s.moduleId));
      const files = [...new Set(paths.map((p) => p.split(sep).join("/")))];
      const refused = refusal({
        files,
        measured: readJson(join(root, "tests/test-tiers.json"), {}).files ?? {},
        env: process.env,
      });
      // Vitest stops the run here and exits 1; the stack is the message alone.
      if (refused) throw Object.assign(new Error(refused), { stack: refused });
    },
  };
  return {
    name: "sciretriever-test-guard",
    configureVitest({ vitest }) {
      if (!vitest.config.reporters.includes(gate))
        vitest.config.reporters.push(gate);
    },
  };
}
