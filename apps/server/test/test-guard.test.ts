import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

// The test run gates (scripts/test-guard.mjs) over synthetic durations and a
// throwaway checkout: no real test file is selected or started.
type Run = { at: number; files: string[]; seconds: number };
type Env = Record<string, string | undefined>;
type Gate = { onTestRunStart(specs: { moduleId: string }[]): void };
type Config = { reporters: unknown[] };
interface Guard {
  judge(input: object): { refusal?: string; entry?: Run };
  quarantine(root: string, mode?: string): object;
  testGuard(root: string): {
    configureVitest(context: { vitest: { config: Config } }): void;
  };
}
const guard = (await import(
  new URL("../../../scripts/test-guard.mjs", import.meta.url).href
)) as Guard;

const now = 10_000_000;
const ago = (minutes: number) => now - minutes * 60_000;
const measured = { "a.test.ts": 600, "b.test.ts": 1 };
const judge = (files: string[], ledger: Run[] = [], env: Env = {}) =>
  guard.judge({ files, measured, ledger, now, env });
const refused = (...args: Parameters<typeof judge>) => judge(...args).refusal;
const allowed = (...args: Parameters<typeof judge>) => !!judge(...args).entry;
const budget = (minutes: string) => ({
  SCIRETRIEVER_TEST_BUDGET_MINUTES: minutes,
});
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

test("a run over 20 minutes is refused unless the budget is raised; CI is not gated", () => {
  // 600 s measured plus 21 unmeasured files at 30 s: 20.5 minutes.
  const files = ["a.test.ts", ...Array.from({ length: 21 }, (_, i) => `${i}`)];
  const message = refused(files);
  expect(message).toContain("选中 22 个文件，挨个跑估计 20.5 分钟");
  expect(message).toContain("最慢的：a.test.ts（600 秒）、0（30 秒）");
  expect(message).toContain("pnpm test:related");
  expect(message).toContain("先向 Owner 说明耗时并取得同意");
  expect(judge(files, [], budget("25")).entry).toEqual({
    at: now,
    files,
    seconds: 1230,
  });
  expect(refused(files, [], budget("abc"))).toContain("不是正数");
  expect(judge(files, [], { CI: "true" })).toEqual({});
  expect(judge([])).toEqual({});
});

test("the fourth start of a file within an hour is refused", () => {
  const run = (m: number) => ({ at: ago(m), files: ["b.test.ts"], seconds: 1 });
  expect(allowed(["b.test.ts"], [run(70), run(50), run(5)])).toBe(true);
  const three = [run(50), run(20), run(5)];
  expect(refused(["b.test.ts"], three)).toContain("SCIRETRIEVER_TEST_REPEAT=1");
  expect(allowed(["a.test.ts"], three)).toBe(true);
  const repeat = { SCIRETRIEVER_TEST_REPEAT: "1" };
  expect(allowed(["b.test.ts"], three, repeat)).toBe(true);
});

test("more than 60 estimated minutes within an hour is refused", () => {
  const spent = [
    { at: ago(90), files: ["x"], seconds: 3000 },
    { at: ago(40), files: ["x"], seconds: 1800 },
    { at: ago(10), files: ["y"], seconds: 1500 },
  ];
  expect(allowed(["b.test.ts"], spent)).toBe(true); // 55 min + 1 s
  expect(refused(["a.test.ts"], spent)).toContain("累计预算 60 分钟");
  expect(allowed(["a.test.ts"], spent, budget("70"))).toBe(true);
});

function checkout(entries: object[]) {
  const root = mkdtempSync(join(tmpdir(), "sciretriever-test-guard-"));
  roots.push(root);
  mkdirSync(join(root, "tests"));
  for (const [file, content] of Object.entries({
    "kept.test.ts": "",
    "tests/quarantine.json": { files: entries },
    "tests/test-tiers.json": { files: { "kept.test.ts": 1500 } },
  }))
    writeFileSync(join(root, file), JSON.stringify(content));
  return root;
}
const held = {
  file: "kept.test.ts",
  reason: "flaky",
  since: "2026-12-14",
  decided_by: "Owner",
};

test("quarantined files are left out, run alone, or run with the rest; each must exist", () => {
  const root = checkout([held]);
  const kept = ["kept.test.ts"];
  expect(guard.quarantine(root)).toEqual({ held: kept, exclude: kept });
  expect(guard.quarantine(root, "only")).toMatchObject({ include: kept });
  expect(guard.quarantine(root, "include")).toEqual({
    held: kept,
    exclude: [],
  });
  expect(() => guard.quarantine(root, "all")).toThrow("only or include");
  const gone = checkout([{ ...held, file: "gone.test.ts" }]);
  expect(() => guard.quarantine(gone)).toThrow("gone.test.ts");
  const undated = checkout([{ ...held, since: "today" }]);
  expect(() => guard.quarantine(undated)).toThrow("kept.test.ts");
});

test("the plugin joins any reporters once, refuses before tests and records what it lets run", () => {
  const root = checkout([]);
  const config: Config = { reporters: [["json", {}]] };
  const plugin = guard.testGuard(root);
  plugin.configureVitest({ vitest: { config } }); // once per project
  plugin.configureVitest({ vitest: { config } });
  expect(config.reporters).toHaveLength(2);
  const gate = config.reporters[1] as Gate;
  const specs = [{ moduleId: join(root, "kept.test.ts") }];
  const ledger = join(root, "node_modules/.cache/sciretriever-tests/runs.json");
  vi.stubEnv("CI", "false");
  vi.stubEnv("SCIRETRIEVER_TEST_BUDGET_MINUTES", undefined);
  expect(() => gate.onTestRunStart(specs)).toThrow("估计 25.0 分钟");
  expect(() => readFileSync(ledger)).toThrow();
  vi.stubEnv("SCIRETRIEVER_TEST_BUDGET_MINUTES", "30");
  gate.onTestRunStart(specs);
  expect(JSON.parse(readFileSync(ledger, "utf8"))).toMatchObject([
    { files: ["kept.test.ts"], seconds: 1500 },
  ]);
});
