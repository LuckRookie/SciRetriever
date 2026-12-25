import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

// The test run gates (scripts/test-guard.mjs) over synthetic durations and a
// throwaway checkout: no real test file is selected or started.
type Env = Record<string, string | undefined>;
type Gate = { onTestRunStart(specs: { moduleId: string }[]): void };
type Config = { reporters: unknown[] };
interface Guard {
  refusal(input: object): string | null;
  quarantine(root: string, mode?: string): object;
  testGuard(root: string): {
    configureVitest(context: { vitest: { config: Config } }): void;
  };
}
const guard = (await import(
  new URL("../../../scripts/test-guard.mjs", import.meta.url).href
)) as Guard;

const measured = { "a.test.ts": 600, "b.test.ts": 1 };
const refused = (files: string[], env: Env = {}) =>
  guard.refusal({ files, measured, env });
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
  expect(refused(files, budget("25"))).toBeNull();
  expect(refused(files, budget("abc"))).toContain("不是正数");
  expect(refused(files, { CI: "true" })).toBeNull();
  expect(refused([])).toBeNull();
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

test("the plugin joins any reporters once, refuses before tests, and lets a file run as often as it is started", () => {
  const root = checkout([]);
  const config: Config = { reporters: [["json", {}]] };
  const plugin = guard.testGuard(root);
  plugin.configureVitest({ vitest: { config } }); // once per project
  plugin.configureVitest({ vitest: { config } });
  expect(config.reporters).toHaveLength(2);
  const gate = config.reporters[1] as Gate;
  const specs = [{ moduleId: join(root, "kept.test.ts") }];
  vi.stubEnv("CI", "false");
  vi.stubEnv("SCIRETRIEVER_TEST_BUDGET_MINUTES", undefined);
  expect(() => gate.onTestRunStart(specs)).toThrow("估计 25.0 分钟");
  vi.stubEnv("SCIRETRIEVER_TEST_BUDGET_MINUTES", "30");
  for (let start = 0; start < 10; start++) gate.onTestRunStart(specs);
});
