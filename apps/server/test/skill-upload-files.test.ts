import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";

const execute = promisify(execFile);
const repository = resolve(new URL("../../..", import.meta.url).pathname);
const TESTS = "skills/sciretriever/tests";
const FILES = [
  "test_approve.py",
  "test_connection.py",
  "test_import_files.py",
  "test_mcp_stdio.py",
  "test_update.py",
  "test_upload_files.py",
  "test_zotero_import.py",
];

// Each starts servers and further processes of its own.
vi.setConfig({ maxConcurrency: 3 });

it("runs every Python test file of the skill", async () => {
  const present = await readdir(resolve(repository, TESTS));
  expect(FILES).toEqual(
    present.filter((name) => /^test_.*\.py$/u.test(name)).sort(),
  );
});

it.concurrent.each(FILES)(
  "%s passes offline",
  async (file) => {
    const result = await execute(
      "python3",
      ["-I", "-B", "-m", "unittest", "discover", "-s", TESTS, "-p", file],
      { cwd: repository, timeout: 60_000, maxBuffer: 1024 * 1024 },
    );
    const count = Number(/^Ran (\d+) tests?/mu.exec(result.stderr)?.[1]);
    expect(count).toBeGreaterThan(0);
    expect(result.stderr).toMatch(/^OK\b/mu);
    expect(result.stdout).toBe("");
    console.info(`${file}: ${count} offline Python tests passed.`);
  },
  60_000,
);
