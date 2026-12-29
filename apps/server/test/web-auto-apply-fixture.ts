import { expect, vi } from "vitest";
import type { WebSupervisor } from "../src/cli/web-supervisor.js";
import { client } from "./web-supervisor-fixture.js";

export type Client = Awaited<ReturnType<typeof client>>;
type Configuration = Record<string, Record<string, unknown>>;
type State = {
  state: string;
  reason: string | null;
  can_cancel: boolean;
  blockers: Record<string, number>;
};
export const WORK = { timeout: 30_000, interval: 100 };
/** How long the fixture's workers wait after a save: one second, not five. */
const QUIET_MS = 1_000;
vi.stubEnv("SCIRETRIEVER_TEST_QUIET_MS", String(QUIET_MS));
/** Longer than that, by as much as a look at the library may take. */
export const pause = () =>
  new Promise((done) => setTimeout(done, QUIET_MS + 3_000));
export const applying = async (c: Client) =>
  (await c.config("apply")).body.result as State;
export const read = async (c: Client) =>
  (await c.config("read")).body as {
    snapshot: { revision: string; configuration: Configuration };
    runtime_configuration_current: boolean;
  };
export async function save(c: Client, changes: Configuration) {
  const { snapshot } = await read(c);
  const configuration = { ...snapshot.configuration };
  for (const [section, fields] of Object.entries(changes))
    configuration[section] = { ...configuration[section], ...fields };
  const saved = await c.config("publish-json", {
    configuration,
    baseline: snapshot.revision,
    sections: Object.keys(changes),
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
}
export const generation = (
  server: WebSupervisor,
): ReturnType<typeof expect.poll<number>> =>
  expect.poll(() => server.ready.generation, WORK);
