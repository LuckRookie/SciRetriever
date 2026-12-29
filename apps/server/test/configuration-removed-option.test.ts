import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { TypeScriptConfigurationOwner } from "../src/configuration/owner.js";
import {
  parseConfiguration,
  configurationDiagnostics,
} from "../src/configuration/index.js";
import { runCli } from "../src/cli/main.js";
it("recognizes the removed field by name without using, validating or echoing its value, and keeps other keys strict", () => {
  for (const value of [
    "-99",
    '"synthetic-canary-removed-value"',
    '{ ignored = "synthetic-canary-removed-value" }',
  ]) {
    const config = parseConfiguration(
      `[proofread]\nmax_calls_per_document=${value}\n`,
    );
    expect(config.proofread).toEqual({ model: null, max_concurrent_pages: 4 });
    expect(configurationDiagnostics(config)).toMatchObject([
      {
        code: "configuration-option-removed",
        path: "proofread.max_calls_per_document",
      },
    ]);
    expect(
      JSON.stringify([config, configurationDiagnostics(config)]),
    ).not.toContain("synthetic-canary-removed-value");
  }
  expect(() => parseConfiguration("[proofread]\nunknown_option=1\n")).toThrow();
});
it("exposes the fixed warning through config status without starting a catalog or service", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-removed-option-"));
  try {
    await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
    await writeFile(
      join(home, ".sciretriever", "config.toml"),
      '[proofread]\nmax_calls_per_document="synthetic-canary-removed-value"\n',
      { mode: 0o600 },
    );
    const owner = new TypeScriptConfigurationOwner(home),
      status = await owner.status();
    expect(status.diagnostics).toMatchObject([
      {
        code: "configuration-option-removed",
        path: "proofread.max_calls_per_document",
      },
    ]);
    let out = "";
    expect(
      (
        await runCli(["config", "status"], {
          home,
          stdout: (t) => {
            out += t;
          },
        })
      ).code,
    ).toBe(0);
    expect(out).toContain("configuration-option-removed");
    expect(out).not.toContain("synthetic-canary-removed-value");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
