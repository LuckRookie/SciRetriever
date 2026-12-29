import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  parseConfigurationReadiness,
  type RawParseProfile,
} from "@sciretriever/contracts";
import { loadCredentialBundle } from "../src/configuration/credentials.js";
import { NetworkBudgetCoordinator } from "../src/network/budget.js";
import { ParsingFailure, type RawParserBackend } from "../src/parsing/ports.js";
import {
  createParserReachability,
  latestReachability,
  ParserUnreachableError,
  tellUnreachable,
} from "../src/parsing/reachability.js";
import { archiveFixture } from "./archive-fixture.js";

const profile: RawParseProfile = "vlm-engine";
const failing = (code: "parser-unavailable" | "parser-structure") =>
  ({
    identity: async () => ({}),
    parseRaw: async () => {
      throw new ParsingFailure(code);
    },
  }) as unknown as RawParserBackend;

it("tells a parse service that is away from a paper it could not parse", async () => {
  const at = (code: Parameters<typeof failing>[0], up: boolean) =>
    tellUnreachable(failing(code), { reachable: async () => up }).parseRaw(
      {} as never,
      profile,
    );
  await expect(at("parser-unavailable", false)).rejects.toBeInstanceOf(
    ParserUnreachableError,
  );
  for (const [code, up] of [
    ["parser-unavailable", true],
    ["parser-structure", false],
  ] as const) {
    const error = await at(code, up).catch((e: unknown) => e);
    expect(error).toMatchObject({ code });
    expect(error).not.toBeInstanceOf(ParserUnreachableError);
  }
});

it("takes a service that refuses or answers wrongly for one that is there", async () => {
  let status = 200,
    body = "{}";
  const server = createServer((_request, response) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number },
    service = createParserReachability({
      base_url: `http://127.0.0.1:${port}`,
      connection_mode: "loopback",
      credentials: await loadCredentialBundle(join(tmpdir(), "no-such-home")),
      coordinator: new NetworkBudgetCoordinator(),
    })!;
  try {
    for (const [answer, text, there] of [
      [200, "{}", true],
      [401, "{}", true],
      [503, "{}", false],
      [
        200,
        '{"status":"starting","version":"3.4.4","protocol_version":2}',
        false,
      ],
    ] as const) {
      [status, body] = [answer, text];
      expect(await service.reachable(), `${answer} ${text}`).toBe(there);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<unknown>((done) => server.close(done));
  }
  expect(await service.reachable()).toBe(false);
});

it("keeps an answer for ten seconds and never waits long for one", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    let up = true;
    const reachable = vi.fn(async () => up),
      ask = latestReachability({ reachable });
    expect(await ask()).toBe(true);
    up = false;
    vi.advanceTimersByTime(9_000);
    expect(await ask()).toBe(true);
    expect(reachable).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000);
    expect(await ask()).toBe(false);
    const slow = latestReachability({
        reachable: () => new Promise(() => undefined),
      })(),
      waited = vi.fn();
    void slow.then(waited);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(waited).toHaveBeenCalledWith(null);
  } finally {
    vi.useRealTimers();
  }
});

it("writes whether the parse service answers apart from its being configured", async () => {
  const e = await archiveFixture({
    offline: true,
    parserReachability: { reachable: async () => false },
  });
  try {
    const status = parseConfigurationReadiness(
      await e.app.configurationStatus(),
    );
    expect(status.parser).toEqual({ reachable: false });
    expect(status.items.some((item) => item.target === "mineru")).toBe(true);
  } finally {
    await e.close();
  }
}, 0);
