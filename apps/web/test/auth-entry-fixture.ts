import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll } from "vitest";

/**
 * The login entry's own build (auth.html, auth.js, its fonts) in a
 * temporary directory, and a Chromium to open it, for the file's tests.
 */
export function authEntry(): {
  browser: () => Browser;
  directory: () => string;
} {
  let browser: Browser | undefined, directory: string | undefined;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "sciretriever-auth-entry-"));
    await promisify(execFile)(process.execPath, [
      "--input-type=module",
      "-e",
      "import { buildAuthAssets } from './scripts/build-react-assets.mjs'; await buildAuthAssets(process.argv[1]);",
      directory,
    ]);
    browser = await chromium.launch({
      ...(process.env.SCIRETRIEVER_BROWSER_EXECUTABLE
        ? { executablePath: process.env.SCIRETRIEVER_BROWSER_EXECUTABLE }
        : {}),
      headless: true,
    });
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  const ready = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error("auth entry is not built yet");
    return value;
  };
  return { browser: () => ready(browser), directory: () => ready(directory) };
}
