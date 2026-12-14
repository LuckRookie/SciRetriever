// Test run gates (HARNESS §6, tests/README.md “测试分级”) that every caller of
// Vitest passes through, whatever its command line: a time budget per run, a
// cap on repeated and accumulated runs per checkout, and the quarantine list.
// The pure functions below decide; vitest.config.mjs only wires them in.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

// A file without a measured duration counts as 30 s: measured files average
// 23 s, and new files are mostly server or browser tests, often slower.
const UNMEASURED_SECONDS = 30;
const RUN_MINUTES = 20; // one run, files one after another
const WINDOW_MINUTES = 60; // the window for repeats and the total
const WINDOW_TOTAL_MINUTES = 60; // estimated minutes within the window
const MAX_STARTS = 3; // starts of one file within the window
const recent = (ledger, now) =>
  ledger.filter((run) => run.at > now - WINDOW_MINUTES * 60e3);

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
 * Whether a run of `files` may start. Returns `{ refusal }` with the message,
 * or `{ entry }` to append to the ledger (none under CI or for an empty run).
 */
export function judge({ files, measured, ledger, now, env }) {
  if (env.CI === "true" || files.length === 0) return {};
  const raised = env.SCIRETRIEVER_TEST_BUDGET_MINUTES;
  const budget = raised === undefined ? RUN_MINUTES : Number(raised);
  if (!(budget > 0))
    return { refusal: `SCIRETRIEVER_TEST_BUDGET_MINUTES=${raised} 不是正数。` };
  const { seconds, slowest } = estimate(files, measured);
  if (seconds > budget * 60)
    return {
      refusal: [
        `测试运行被拒绝：选中 ${files.length} 个文件，挨个跑估计 ${min(seconds)} 分钟，超过单次预算 ${budget} 分钟（未测量的文件按 ${UNMEASURED_SECONDS} 秒计）。`,
        `最慢的：${slowest.map(([f, s]) => `${f}（${s} 秒）`).join("、")}`,
        NARROW,
        CONSENT,
      ].join("\n"),
    };
  const window = recent(ledger, now);
  if (env.SCIRETRIEVER_TEST_REPEAT !== "1") {
    const repeated = files.filter(
      (file) =>
        window.filter((run) => run.files.includes(file)).length >= MAX_STARTS,
    );
    if (repeated.length)
      return {
        refusal: [
          `测试运行被拒绝：${repeated.length} 个文件在最近 ${WINDOW_MINUTES} 分钟内已启动 ${MAX_STARTS} 次，例如 ${repeated.slice(0, 3).join("、")}。`,
          "不要连跑；先读上次的结果。追一个不稳定的测试时设 `SCIRETRIEVER_TEST_REPEAT=1`，只连跑那一个文件。",
        ].join("\n"),
      };
  }
  const total = Math.max(WINDOW_TOTAL_MINUTES, budget);
  const spent = window.reduce((sum, run) => sum + run.seconds, 0);
  if (spent + seconds > total * 60)
    return {
      refusal: [
        `测试运行被拒绝：最近 ${WINDOW_MINUTES} 分钟内本检出已估计跑了 ${min(spent)} 分钟，加上这次 ${min(seconds)} 分钟超过累计预算 ${total} 分钟。先读已有的结果，等早先的运行移出窗口再跑。`,
        NARROW,
        CONSENT,
      ].join("\n"),
    };
  return { entry: { at: now, files, seconds } };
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
  const ledgerPath = join(
    root,
    "node_modules/.cache/sciretriever-tests/runs.json",
  );
  const gate = {
    onTestRunStart(specifications) {
      const paths = specifications.map((s) => relative(root, s.moduleId));
      const files = [...new Set(paths.map((p) => p.split(sep).join("/")))];
      const now = Date.now();
      const ledger = readJson(ledgerPath, []);
      const { refusal, entry } = judge({
        files,
        measured: readJson(join(root, "tests/test-tiers.json"), {}).files ?? {},
        ledger,
        now,
        env: process.env,
      });
      // Vitest stops the run here and exits 1; the stack is the message alone.
      if (refusal) throw Object.assign(new Error(refusal), { stack: refusal });
      if (!entry) return;
      mkdirSync(dirname(ledgerPath), { recursive: true });
      writeFileSync(
        ledgerPath,
        JSON.stringify([...recent(ledger, now), entry]),
      );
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
