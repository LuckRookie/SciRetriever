// Vitest setup file (vitest.config.mjs): vi.waitFor gives up after 1 s by
// default, below the 20 s budget every test wait keeps (HARNESS §6). Calls
// that state their own timeout keep it.
import { vi } from "vitest";

const waitFor = vi.waitFor.bind(vi);
vi.waitFor = (callback, options) =>
  waitFor(
    callback,
    typeof options === "number"
      ? options
      : { timeout: 20_000, interval: 50, ...options },
  );
