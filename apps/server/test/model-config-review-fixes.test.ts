import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AnthropicMessagesAdapter } from "../src/agents/anthropic.js";
import {
  OpenAIChatAdapter,
  OpenAIResponsesAdapter,
} from "../src/agents/openai.js";
import {
  createProbeAgentRuntime,
  executeProbeText,
  PROBE_MAX_OUTPUT_TOKENS,
  resolveProbeModelTarget,
} from "../src/agents/probe.js";
import { AgentFailure, type AgentTransport } from "../src/agents/protocol.js";
import { LayeredConfigurationOwner } from "../src/configuration/account-layer.js";
import { parseCredentialText } from "../src/configuration/credentials.js";
import { parseConfiguration } from "../src/configuration/index.js";
import {
  ConfigurationOwnerError,
  TypeScriptConfigurationOwner,
} from "../src/configuration/owner.js";
import {
  listProviderModels,
  ProviderModelListError,
  providerModelListHttpStatus,
} from "../src/configuration/provider-models.js";
import {
  installServerFileLog,
  serverLogFilePath,
} from "../src/logging/file-sink.js";
import { createLogger } from "../src/logging/index.js";
import { NetworkBudgetCoordinator } from "../src/network/budget.js";
import {
  createAgentTransport,
  NetworkHttpError,
  requestFollowingRedirects,
  requestOnce,
} from "../src/network/http.js";
import { resolveDestination } from "../src/network/policy.js";
import {
  sampleStructuredCall,
  startFakeProviderServer as startLocalServer,
} from "./support/fake-provider-server.js";

describe("Task 161 review fixes", () => {
  it("1. admits 600s non-streaming agent requests through real network/http.ts while keeping 120s cap for non-agent callers", async () => {
    const srv = await startLocalServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "gpt-5",
          status: "completed",
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: '{"ok":true}' }],
            },
          ],
          usage: { input_tokens: 4, output_tokens: 2 },
        }),
      );
    });
    const coordinator = new NetworkBudgetCoordinator();
    try {
      const policy = {
        allowed_schemes: ["http" as const],
        allowed_classes: ["loopback" as const],
        allowed_addresses: ["127.0.0.1"],
        allowed_ports: [{ scheme: "http" as const, port: srv.port }],
      };
      const transport = createAgentTransport({
        resolver: async () => ["127.0.0.1"],
        policy,
        coordinator,
        scope: "agent-model",
        limits: {
          maxConcurrency: 2,
          maxHostConcurrency: 2,
          maxResponseBytes: 1_048_576,
          maxRedirects: 0,
          maxRetries: 0,
        },
        maxRedirects: 0,
        maxRetries: 0,
      });
      const adapter = new OpenAIResponsesAdapter({
        provider: "local",
        model: "gpt-5",
        endpoint: `${srv.origin}/v1/responses`,
        credential: null,
        transport,
      });
      // Non-streaming sends timeout_ms: 600_000 through real network/http.ts + connectVerified.
      const result = await adapter.execute(
        sampleStructuredCall("analysis", 64),
        { reasoning: "default", stream: false },
      );
      expect(result.kind).toBe("structured");
      expect(srv.requests).toHaveLength(1);

      // Non-agent callers are still capped at 120s.
      const dest = await resolveDestination(
        `${srv.origin}/v1/responses`,
        async () => ["127.0.0.1"],
        policy,
      );
      await expect(
        requestOnce(dest, "127.0.0.1", { timeoutMs: 600_000 }),
      ).rejects.toMatchObject({ reason: "invalid-request" });
      await expect(
        requestFollowingRedirects(
          `${srv.origin}/v1/responses`,
          async () => ["127.0.0.1"],
          policy,
          { timeoutMs: 600_000 },
        ),
      ).rejects.toBeInstanceOf(NetworkHttpError);
    } finally {
      coordinator.close();
      await srv.close();
    }
  });

  it("2 & 3. guards Anthropic thinking behind adaptive_thinking (default false) and raises max_tokens >= 16384 for probe & browser calls", async () => {
    const bodies: Record<string, unknown>[] = [];
    const okTransport: AgentTransport = async (req) => {
      const sent = JSON.parse(Buffer.from(req.body).toString("utf8")) as Record<
        string,
        unknown
      >;
      bodies.push(sent);
      return {
        status: 200,
        headers: [["content-type", "application/json"]],
        body: Buffer.from(
          JSON.stringify({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: sent.model,
            content: [{ type: "text", text: '{"ok":true}' }],
            stop_reason: "end_turn",
            usage: { input_tokens: 5, output_tokens: 3 },
          }),
        ),
      };
    };

    const browserCall = sampleStructuredCall("browser", 256);

    // adaptive_thinking omitted/false -> no thinking, effort only, max_tokens stays 256.
    const nonAdaptive = new AnthropicMessagesAdapter({
      provider: "claude",
      model: "claude-opus-4-5",
      endpoint: "https://api.anthropic.example/v1/messages",
      credential: "fake-key",
      transport: okTransport,
    });
    await nonAdaptive.execute(browserCall, {
      reasoning: "high",
      stream: false,
    });
    expect(bodies[0]).not.toHaveProperty("thinking");
    expect(bodies[0]).toMatchObject({
      max_tokens: 256,
      output_config: { effort: "high" },
    });

    // adaptive_thinking: true -> sends thinking + effort and raises browser 256 -> 16384.
    const adaptive = new AnthropicMessagesAdapter({
      provider: "claude",
      model: "claude-opus-4-7",
      endpoint: "https://api.anthropic.example/v1/messages",
      credential: "fake-key",
      adaptive_thinking: true,
      transport: okTransport,
    });
    await adaptive.execute(browserCall, { reasoning: "high", stream: false });
    expect(bodies[1]).toMatchObject({
      max_tokens: 16_384,
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
    });

    // Probe call (PROBE_MAX_OUTPUT_TOKENS = 64) via resolveProbeModelTarget + createProbeAgentRuntime.
    const cfg = parseConfiguration(`
[providers.claude]
api = "anthropic-messages"
base_url = "http://127.0.0.1:9999/v1"

[models."claude/opus-4-7"]
reasoning = "high"
adaptive_thinking = true
image = false
stream = false

[models."claude/opus-4-5"]
reasoning = "high"
image = false
stream = false
`);
    const emptyCreds = parseCredentialText("");
    const target47 = resolveProbeModelTarget(
      cfg,
      emptyCreds,
      "claude/opus-4-7",
    );
    const target45 = resolveProbeModelTarget(
      cfg,
      emptyCreds,
      "claude/opus-4-5",
    );
    expect(target47.adaptive_thinking).toBe(true);
    expect(target45.adaptive_thinking).toBe(false);

    const coordinator = new NetworkBudgetCoordinator();
    try {
      const rt47 = createProbeAgentRuntime(target47, {
        coordinator,
        role: "analysis",
        capabilities: ["structured_text"],
        transport: okTransport,
      });
      await executeProbeText(rt47, "analysis");
      expect(PROBE_MAX_OUTPUT_TOKENS).toBe(64);
      expect(bodies[2]).toMatchObject({
        max_tokens: 16_384,
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
      });

      const rt45 = createProbeAgentRuntime(target45, {
        coordinator,
        role: "analysis",
        capabilities: ["structured_text"],
        transport: okTransport,
      });
      await executeProbeText(rt45, "analysis");
      expect(bodies[3]).not.toHaveProperty("thinking");
      expect(bodies[3]).toMatchObject({
        max_tokens: 64,
        output_config: { effort: "high" },
      });
    } finally {
      coordinator.close();
    }
  });

  it("4. checks strict reasoning only on added/modified models (member checks own layer only) and names the bad ref", async () => {
    const root = await mkdtemp(join(tmpdir(), "sciretriever-t161-scope-"));
    const sysHome = join(root, "sys");
    const memberHome = join(root, "member");
    await mkdir(join(sysHome, ".sciretriever"), {
      recursive: true,
      mode: 0o700,
    });
    await mkdir(join(memberHome, ".sciretriever"), {
      recursive: true,
      mode: 0o700,
    });
    const legacySystemToml = `
[providers.claude]
api = "anthropic-messages"
base_url = "https://api.anthropic.example/v1"

[models."claude/legacy-none"]
reasoning = "none"
image = false
stream = true
shared = true
`;
    await writeFile(
      join(sysHome, ".sciretriever", "config.toml"),
      legacySystemToml,
      { mode: 0o600 },
    );

    const adminOwner = new TypeScriptConfigurationOwner(sysHome);
    const memberOwner = new LayeredConfigurationOwner(sysHome, memberHome);
    try {
      // Admin can add another valid model while untouched legacy shared model stays intact.
      const adminBase = await adminOwner.read();
      const adminSaved = await adminOwner.publish(
        `${legacySystemToml}
[models."claude/opus-4-7"]
reasoning = "high"
adaptive_thinking = true
image = true
stream = true
`,
        adminBase.revision,
        ["models"],
      );
      expect(
        adminSaved.configuration.models["claude/opus-4-7"]?.adaptive_thinking,
      ).toBe(true);
      expect(
        adminSaved.configuration.models["claude/legacy-none"]?.reasoning,
      ).toBe("none");

      // Admin saving a NEW invalid model fails and reports the offending model reference.
      await expect(
        adminOwner.publish(
          `${legacySystemToml}
[models."claude/bad-new"]
reasoning = "low"
reasoning_levels = []
image = false
stream = true
`,
          adminSaved.revision,
          ["models"],
        ),
      ).rejects.toSatisfy((error: unknown) => {
        return (
          error instanceof ConfigurationOwnerError &&
          error.code === "configuration-invalid" &&
          error.message.includes("claude/bad-new") &&
          Boolean(error.reason?.includes("claude/bad-new"))
        );
      });

      // Member can save own valid model even though admin's shared model has legacy reasoning = "none".
      const memberBase = await memberOwner.readPublicSnapshot();
      const memberSaved = await memberOwner.publishConfiguration(
        {
          ...memberBase.configuration,
          providers: {
            myoa: {
              api: "openai-responses",
              base_url: "https://api.openai.example/v1",
            },
          },
          models: {
            "myoa/gpt-5": {
              reasoning: "high",
              image: false,
              stream: true,
            },
          },
        },
        memberBase.revision,
        ["providers", "models"],
      );
      expect(memberSaved.configuration.models["myoa/gpt-5"]?.reasoning).toBe(
        "high",
      );

      // Member saving an invalid own model fails and names the offending ref.
      const memberPublic = await memberOwner.readPublicSnapshot();
      await expect(
        memberOwner.publishConfiguration(
          {
            ...memberPublic.configuration,
            providers: {
              ...memberPublic.configuration.providers,
              myclaude: {
                api: "anthropic-messages",
                base_url: "https://api.anthropic.example/v1",
              },
            },
            models: {
              ...memberPublic.configuration.models,
              "myclaude/bad-member": {
                reasoning: "none",
                image: false,
                stream: true,
              },
            },
          },
          memberPublic.revision,
          ["providers", "models"],
        ),
      ).rejects.toSatisfy((error: unknown) => {
        return (
          error instanceof ConfigurationOwnerError &&
          error.code === "configuration-invalid" &&
          error.message.includes("myclaude/bad-member")
        );
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("5. writes separate supervisor (server.log) and library (library.log) rotating logs with process role tags and intact generations", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-t161-splitlog-"));
    const sup = installServerFileLog(home, {
      role: "supervisor",
      maxBytes: 280,
      maxFiles: 5,
    });
    const lib = installServerFileLog(home, {
      role: "library",
      maxBytes: 280,
      maxFiles: 5,
    });
    try {
      expect(sup.path).toBe(serverLogFilePath(home, "supervisor"));
      expect(lib.path).toBe(serverLogFilePath(home, "library"));
      expect(sup.path).not.toBe(lib.path);

      const log = createLogger("test.split");
      for (let i = 0; i < 30; i += 1) {
        log.info(`entry-${i} payload=${"z".repeat(45)}`, { attempt: i });
      }

      const dir = join(home, ".sciretriever", "logs");
      const files = await readdir(dir);
      const supFiles = files.filter((n) => n.startsWith("server.log")).sort();
      const libFiles = files.filter((n) => n.startsWith("library.log")).sort();
      expect(supFiles).toEqual([
        "server.log",
        "server.log.1",
        "server.log.2",
        "server.log.3",
        "server.log.4",
      ]);
      expect(libFiles).toEqual([
        "library.log",
        "library.log.1",
        "library.log.2",
        "library.log.3",
        "library.log.4",
      ]);

      const supText = await readFile(sup.path, "utf8");
      const libText = await readFile(lib.path, "utf8");
      expect(supText).toContain("process=supervisor");
      expect(supText).not.toContain("process=library");
      expect(libText).toContain("process=library");
      expect(libText).not.toContain("process=supervisor");

      if (process.platform !== "win32") {
        expect((await stat(sup.path)).mode & 0o777).toBe(0o600);
        expect((await stat(lib.path)).mode & 0o777).toBe(0o600);
      }
    } finally {
      sup.close();
      lib.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("6 & 7. enforces shared budget + owner.admit + total timeout, classifies >1 MiB as provider-response-too-large, truncates oversized cursor, and extracts adaptive_thinking", async () => {
    let mode: "opus45" | "too-large" | "long-cursor" | "slow-pages" = "opus45";
    const srv = await startLocalServer(async (_req, res) => {
      if (mode === "too-large") {
        res.writeHead(200, { "content-type": "application/json" });
        // Exceed 1 MiB (1_048_576 bytes).
        res.end(`{"data":[{"id":"x","pad":"${"a".repeat(1_050_000)}"}]}`);
        return;
      }
      if (mode === "long-cursor") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "claude-opus-4-7" }],
            has_more: true,
            last_id: "c".repeat(300),
          }),
        );
        return;
      }
      if (mode === "slow-pages") {
        await new Promise((r) => setTimeout(r, 45));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: `m-${srv.requests.length}` }],
            has_more: true,
            last_id: `cursor-${srv.requests.length}`,
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "claude-opus-4-5",
              display_name: "Claude Opus 4.5",
              capabilities: {
                image_input: { supported: true },
                thinking: {
                  supported: true,
                  types: { adaptive: { supported: false } },
                },
                effort: {
                  supported: true,
                  low: { supported: true },
                  medium: { supported: true },
                  high: { supported: true },
                },
              },
            },
          ],
          has_more: false,
        }),
      );
    });

    const home = await mkdtemp(join(tmpdir(), "sciretriever-t161-pm-"));
    const sharedBudget = new NetworkBudgetCoordinator();
    await mkdir(join(home, ".sciretriever"), { recursive: true, mode: 0o700 });
    await writeFile(
      join(home, ".sciretriever", "config.toml"),
      `
[providers.claude]
api = "anthropic-messages"
base_url = "https://provider.example/v1"
`,
      { mode: 0o600 },
    );
    await writeFile(
      join(home, ".sciretriever", "credentials.toml"),
      `
[providers.claude]
api_key = "fake-secret"
origin = "https://provider.example"
`,
      { mode: 0o600 },
    );
    const owner = new TypeScriptConfigurationOwner(home);
    const admitSpy = vi.spyOn(owner, "admit");
    const acquireSpy = vi.spyOn(sharedBudget, "acquire");
    const seams = {
      ...srv.httpsSeams("provider.example"),
      network: sharedBudget,
    };

    try {
      // Opus 4.5: adaptive_thinking=false while preserving effort reasoning_levels.
      const res = await listProviderModels(owner, "claude", { seams });
      expect(admitSpy).toHaveBeenCalledTimes(1);
      expect(acquireSpy).toHaveBeenCalled();
      expect(res.models).toEqual([
        {
          id: "claude-opus-4-5",
          display_name: "Claude Opus 4.5",
          image: true,
          adaptive_thinking: false,
          reasoning_levels: ["low", "medium", "high"],
        },
      ]);

      // Oversized response -> provider-response-too-large (HTTP 502).
      mode = "too-large";
      await expect(
        listProviderModels(owner, "claude", { seams }),
      ).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof ProviderModelListError &&
          e.code === "provider-response-too-large",
      );
      expect(providerModelListHttpStatus("provider-response-too-large")).toBe(
        502,
      );

      // Oversized pagination cursor -> stops cleanly and marks truncated=true (not 400).
      mode = "long-cursor";
      const cur = await listProviderModels(owner, "claude", { seams });
      expect(cur.truncated).toBe(true);
      expect(cur.models).toEqual([{ id: "claude-opus-4-7" }]);

      // Total operation timeout across pages -> provider-timeout.
      mode = "slow-pages";
      await expect(
        listProviderModels(owner, "claude", {
          seams,
          timeoutMs: 500,
          totalTimeoutMs: 70,
        }),
      ).rejects.toMatchObject({ code: "provider-timeout" });
    } finally {
      sharedBudget.close();
      await srv.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("8. bounds idle-mode streaming queue wait and reports agent-timeout", async () => {
    const coordinator = new NetworkBudgetCoordinator();
    const limits = {
      maxConcurrency: 1,
      maxHostConcurrency: 1,
      maxResponseBytes: 1_048_576,
      maxRedirects: 0,
      maxRetries: 0,
    };
    const heldPermit = await coordinator.acquire(
      "agent-model",
      "127.0.0.1",
      limits,
    );
    try {
      const transport = createAgentTransport({
        resolver: async () => ["127.0.0.1"],
        policy: {
          allowed_schemes: ["http"],
          allowed_classes: ["loopback"],
          allowed_addresses: ["127.0.0.1"],
          allowed_ports: [{ scheme: "http", port: 9999 }],
        },
        coordinator,
        scope: "agent-model",
        limits,
        queueTimeoutMs: 60,
        maxRedirects: 0,
        maxRetries: 0,
      });
      const adapter = new OpenAIChatAdapter({
        provider: "local",
        model: "gpt-5",
        endpoint: "http://127.0.0.1:9999/v1/chat/completions",
        credential: null,
        transport,
      });
      await expect(
        adapter.execute(sampleStructuredCall("analysis", 64), {
          reasoning: "default",
          stream: true,
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof AgentFailure &&
          error.code === "agent-timeout" &&
          error.retryable === true,
      );
    } finally {
      heldPermit.release();
      coordinator.close();
    }
  });
});
