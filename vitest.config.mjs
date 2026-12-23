import process from "node:process";
import { URL, fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import { quarantine, testGuard } from "./scripts/test-guard.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
// tests/quarantine.json: left out by default; SCIRETRIEVER_QUARANTINE=only
// runs just them, =include runs them with the rest.
const held = quarantine(root, process.env.SCIRETRIEVER_QUARANTINE);

export default defineConfig({
  // Time budget, repeat and total caps for every run (scripts/test-guard.mjs).
  plugins: [testGuard(root)],
  test: {
    ...(held.include && { include: held.include }),
    // Session worktrees under .claude/ are other checkouts, not this one.
    exclude: [
      ...configDefaults.exclude,
      "sandbox/**",
      ".claude/**",
      ...held.exclude,
    ],
    // Many files start Chromium or servers; on a shared machine every core busy
    // turns the default 5 s limits into timeouts, so leave half the cores free.
    maxWorkers: "50%",
    // One budget for every test and hook (Playwright pages in tests use the same
    // 20 s); tests that state a longer limit keep it.
    testTimeout: 20_000,
    globalSetup: ["./scripts/test-network-guard.mjs"],
    // vi.waitFor defaults to the same 20 s (scripts/test-wait-defaults.mjs).
    setupFiles: ["./scripts/test-wait-defaults.mjs"],
    hookTimeout: 20_000,
    // So does expect.poll: its own default of 1 s failed a busy machine again and again.
    expect: { poll: { timeout: 20_000 } },
    // Reset worker lazy modules after each command so missing registrations
    // fail in tests instead of only on a cold worker in production.
    env: { SCIRETRIEVER_WORKER_COLD_COMMANDS: "1" },
  },
});
