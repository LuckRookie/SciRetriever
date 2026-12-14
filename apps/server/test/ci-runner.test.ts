import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";

// scripts/ci (HARNESS §6): reading Vitest reports and job logs, deciding when
// a Full may start, and the hook that keeps agents from dispatching CI
// themselves. gh and git are fakes; nothing here touches the network.
interface Run {
  databaseId: number;
  event: string;
  status: string;
  conclusion: string;
  headBranch: string;
  headSha: string;
  createdAt: string;
  displayTitle: string;
  url: string;
}
interface Result {
  file: string;
  failed: boolean;
  seconds: number;
}
interface Core {
  repoPath(name: string): string | null;
  fileResults(reports: unknown[]): Result[];
  failedFiles(results: Result[]): string[];
  failedFilesFromLog(text: string): string[];
  summarize(
    results: Result[],
    tiers: { files: Record<string, number> },
  ): { failed: string[]; slowest: Result[]; newSlow: string[] };
  fullDecision(
    runs: Run[],
    sha: string,
    options?: { again?: boolean },
  ): { action: string; reason: string };
}
interface Io {
  sh(command: string, args: string[]): string;
  say(line: string): void;
  sleep(ms: number): Promise<void>;
}
const scripts = new URL("../../../scripts/", import.meta.url);
const core = (await import(new URL("ci/ci-core.mjs", scripts).href)) as Core;
const { main } = (await import(new URL("ci/run.mjs", scripts).href)) as {
  main(argv: string[], io: Io): Promise<number>;
};

const scratch = mkdtempSync(join(tmpdir(), "sciretriever-ci-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const ci = "/home/runner/work/SciRetriever/SciRetriever";
const report = (...files: [string, string, number][]) => ({
  success: files.every(([, status]) => status !== "failed"),
  testResults: files.map(([file, status, seconds]) => ({
    name: `${ci}/${file}`,
    status,
    startTime: 1000,
    endTime: 1000 + seconds * 1000,
  })),
});

describe("reports and logs", () => {
  test("files are named relative to the repository, failures and durations kept", () => {
    const results = core.fileResults([
      report(["apps/web/test/a.test.ts", "failed", 3]),
      report(
        ["apps/server/test/b.test.ts", "passed", 130],
        ["packages/p/test/c.test.tsx", "failed", 1],
      ),
    ]);
    expect(core.failedFiles(results)).toEqual([
      "apps/web/test/a.test.ts",
      "packages/p/test/c.test.tsx",
    ]);
    const summary = core.summarize(results, {
      files: { "apps/web/test/a.test.ts": 2 },
    });
    expect(summary.slowest[0]).toEqual({
      file: "apps/server/test/b.test.ts",
      failed: false,
      seconds: 130,
    });
    expect(summary.newSlow).toEqual(["apps/server/test/b.test.ts"]);
  });

  test("a raw job log yields the files on its coloured FAIL lines, once each", () => {
    const esc = "\u001b";
    const log = [
      `2026-12-14T01:13:16.0430539Z ${esc}[41m${esc}[1m FAIL ${esc}[22m${esc}[49m apps/web/test/next-command-palette.test.ts${esc}[2m > ${esc}[22mfinds papers`,
      "2026-12-14T01:13:16.0503475Z [41m[1m FAIL [22m[49m apps/server/test/write-admission.test.ts[2m > [22mreserves time",
      " FAIL  apps/web/test/next-command-palette.test.ts > another test",
      "✓ apps/server/test/passed.test.ts (3 tests)",
      "Error: FAIL is not a file",
    ].join("\n");
    expect(core.failedFilesFromLog(log)).toEqual([
      "apps/server/test/write-admission.test.ts",
      "apps/web/test/next-command-palette.test.ts",
    ]);
  });
});

let clock = 0;
const run = (over: Partial<Run>): Run => ({
  databaseId: ++clock,
  event: "workflow_dispatch",
  status: "completed",
  conclusion: "success",
  headBranch: "master",
  headSha: "old",
  createdAt: `2026-12-14T00:00:${String(clock).padStart(2, "0")}Z`,
  displayTitle: "ci full",
  url: `https://ci/${clock}`,
  ...over,
});
const pushed = (over: Partial<Run> = {}) =>
  run({ event: "push", headSha: "sha", displayTitle: "fix: x", ...over });

describe("when a Full may start", () => {
  const decide = (runs: Run[], again = false) =>
    core.fullDecision(runs, "sha", { again }).action;

  test("waits for the commit's push CI and refuses after it failed", () => {
    expect(decide([])).toBe("wait");
    expect(decide([pushed({ status: "in_progress", conclusion: "" })])).toBe(
      "wait",
    );
    expect(decide([pushed({ conclusion: "failure" })])).toBe("refuse");
    expect(decide([run({}), pushed()])).toBe("start");
  });

  test("refuses a second Full of the same commit, running or passed", () => {
    expect(
      decide([
        pushed(),
        run({ headSha: "sha", status: "in_progress", conclusion: "" }),
      ]),
    ).toBe("refuse");
    expect(decide([pushed(), run({ headSha: "sha" })])).toBe("refuse");
    expect(
      decide([pushed(), run({ headSha: "sha", conclusion: "cancelled" })]),
    ).toBe("start");
  });

  test("after a failed Full only a rerun, unless --again; a passing rerun settles it", () => {
    const failed = run({ displayTitle: "ci", conclusion: "failure" }); // a run from before run-name
    const refused = core.fullDecision([failed, pushed()], "sha");
    expect(refused.action).toBe("refuse");
    expect(refused.reason).toContain(`rerun ${failed.databaseId}`);
    expect(refused.reason).toContain("Owner");
    expect(decide([failed, pushed()], true)).toBe("start");
    expect(
      decide([
        failed,
        run({ displayTitle: "ci files: a.test.ts", conclusion: "failure" }),
        pushed(),
      ]),
    ).toBe("refuse");
    expect(
      decide([failed, run({ displayTitle: "ci files: a.test.ts" }), pushed()]),
    ).toBe("start");
    expect(decide([failed, run({ conclusion: "cancelled" }), pushed()])).toBe(
      "refuse",
    );
  });
});

/** git and gh answers by command prefix; every call is recorded. */
function fakeIo(answers: [string, string | ((args: string[]) => string)][]) {
  const calls: string[] = [];
  const said: string[] = [];
  const io: Io = {
    sh(command, args) {
      const line = [command, ...args].join(" ");
      calls.push(line);
      const hit = answers.find(([prefix]) => line.startsWith(prefix));
      if (!hit) throw new Error(`unexpected: ${line}`);
      return typeof hit[1] === "string" ? hit[1] : hit[1](args);
    },
    say: (line) => said.push(line),
    sleep: async () => {},
  };
  return { io, calls, said };
}
const git: [string, string][] = [
  ["git status", ""],
  ["git rev-parse --abbrev-ref", "master\n"],
  ["git rev-parse HEAD", "sha\n"],
  ["git ls-remote", "sha\trefs/heads/master\n"],
];
const json = (value: unknown) => JSON.stringify(value);

describe("scripts/ci/run.mjs", () => {
  test("full dispatches the workflow once the checks pass and prints the new run", async () => {
    let listed = 0;
    const { io, calls, said } = fakeIo([
      ...git,
      [
        "gh run list --workflow ci.yml --limit 60 --json",
        (args) =>
          json(
            args.includes("--commit")
              ? [pushed()]
              : listed++ < 2
                ? []
                : [run({ headSha: "sha", status: "queued" })],
          ),
      ],
      ["gh workflow run ci.yml --ref master", ""],
    ]);
    expect(await main(["full"], io)).toBe(0);
    expect(calls).toContain("gh workflow run ci.yml --ref master");
    expect(said.at(-1)).toMatch(/^已触发：https:\/\/ci\/\d+$/);
  });

  test("full refuses with a dirty tree before asking GitHub anything", async () => {
    const { io, calls } = fakeIo([["git status", " M x.ts\n"]]);
    expect(await main(["full"], io)).toBe(1);
    expect(calls).toEqual(["git status --porcelain"]);
  });

  test("rerun takes failed files from the reports and adds the given ones", async () => {
    const { io, calls } = fakeIo([
      ...git,
      [
        "gh run view 42",
        json({
          ...run({ conclusion: "failure" }),
          jobs: [
            {
              databaseId: 7,
              name: "TypeScript full (1/4)",
              conclusion: "failure",
            },
          ],
        }),
      ],
      [
        "gh run download 42",
        (args) => {
          const dir = join(String(args.at(-1)), "vitest-report-1");
          mkdirSync(dir, { recursive: true });
          writeFileSync(
            join(dir, "vitest-1.json"),
            json(
              report(
                ["apps/web/test/a.test.ts", "failed", 1],
                ["apps/web/test/b.test.ts", "passed", 1],
              ),
            ),
          );
          return "";
        },
      ],
      ["gh run list", json([])],
      ["gh workflow run", ""],
    ]);
    expect(
      await main(["rerun", "42", "apps/server/test/extra.test.ts"], io),
    ).toBe(0);
    expect(calls).toContain(
      "gh workflow run ci.yml --ref master -f files=apps/server/test/extra.test.ts apps/web/test/a.test.ts",
    );
    expect(calls.some((call) => call.startsWith("gh api"))).toBe(false);
  });

  test("rerun of a run without reports reads the failed jobs' logs", async () => {
    const { io, calls } = fakeIo([
      ...git,
      [
        "gh run view 9",
        json({
          ...run({ conclusion: "failure" }),
          jobs: [
            {
              databaseId: 1,
              name: "TypeScript full (1/4)",
              conclusion: "failure",
            },
            {
              databaseId: 2,
              name: "TypeScript full (2/4)",
              conclusion: "success",
            },
          ],
        }),
      ],
      [
        "gh run download 9",
        () => {
          throw new Error("no valid artifacts found to download");
        },
      ],
      [
        "gh api repos/{owner}/{repo}/actions/jobs/1/logs",
        " FAIL  apps/web/test/a.test.ts > x\n",
      ],
      ["gh run list", json([])],
      ["gh workflow run", ""],
    ]);
    expect(await main(["rerun", "9"], io)).toBe(0);
    expect(calls).toContain(
      "gh workflow run ci.yml --ref master -f files=apps/web/test/a.test.ts",
    );
    expect(calls.filter((call) => call.startsWith("gh api"))).toHaveLength(1);
  });

  test("rerun refuses paths that are not test files", async () => {
    const { io, said } = fakeIo([
      ["gh run view 9", json({ ...run({}), jobs: [] })],
    ]);
    expect(await main(["rerun", "9", "--reporter=x"], io)).toBe(1);
    expect(said.at(-1)).toContain("不是测试文件路径");
  });
});

const node = (
  script: string,
  input: string,
  args: string[] = [],
  env: Record<string, string> = {},
) =>
  spawnSync(process.execPath, [new URL(script, scripts).pathname, ...args], {
    input,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", ...env },
  });

test("the hook refuses agents' own workflow dispatches and lets other commands through", () => {
  const hook = (command: string) =>
    node(
      "hooks/ci-dispatch-guard.mjs",
      json({ tool_name: "Bash", tool_input: { command } }),
    ).status;
  for (const command of [
    "gh workflow run ci.yml --ref master",
    "cd repo && gh run rerun 49185970286 --failed",
    "GH_REPO=x/y gh workflow run ci.yml",
    "bash -c 'gh workflow run ci.yml'",
    "gh api -X POST repos/o/r/actions/workflows/ci.yml/dispatches -f ref=master",
    "gh api -X POST repos/o/r/actions/runs/1/rerun-failed-jobs",
  ])
    expect(hook(command), command).toBe(2);
  for (const command of [
    "gh run list --workflow ci.yml",
    "node scripts/ci/run.mjs full",
    "gh run view 1 --log-failed",
    "git log",
    "git commit -m 'a hook now refuses `gh workflow run` typed directly'",
  ])
    expect(hook(command), command).toBe(0);
  expect(node("hooks/ci-dispatch-guard.mjs", "not json").status).toBe(0);
});

test("the summary lists failures and fails on a new file of 120 s or more", () => {
  const dir = join(scratch, "reports");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "vitest-1.json"),
    json(report(["apps/web/test/a.test.ts", "failed", 1])),
  );
  writeFileSync(
    join(dir, "vitest-2.json"),
    json(report(["apps/web/test/brand-new.test.ts", "passed", 125])),
  );
  const result = node("ci/summary.mjs", "", [dir, "3"], {
    GITHUB_RUN_ID: "77",
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain("缺少报告：vitest-3");
  expect(result.stdout).toContain("node scripts/ci/run.mjs rerun 77");
  expect(result.stdout).toContain(
    "pnpm exec vitest run apps/web/test/a.test.ts",
  );
  expect(result.stdout).toMatch(/新慢测试（1）[\s\S]*brand-new\.test\.ts/);
});
