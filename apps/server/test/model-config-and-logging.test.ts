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
import { describe, expect, it } from "vitest";
import {
  defaultReasoningLevelsForApi,
  effectiveReasoningLevels,
} from "@sciretriever/contracts";
import { AnthropicMessagesAdapter } from "../src/agents/anthropic.js";
import {
  OpenAIChatAdapter,
  OpenAIResponsesAdapter,
} from "../src/agents/openai.js";
import {
  AgentFailure,
  type AgentRole,
  type AgentTransport,
} from "../src/agents/protocol.js";
import { LayeredConfigurationOwner } from "../src/configuration/account-layer.js";
import { parseConfiguration } from "../src/configuration/index.js";
import {
  ConfigurationAdminOnlyError,
  ConfigurationOwnerError,
  TypeScriptConfigurationOwner,
} from "../src/configuration/owner.js";
import {
  listProviderModels,
  ProviderModelListError,
} from "../src/configuration/provider-models.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { WorkbenchSession } from "../src/workbench/session.js";
import {
  workbenchLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";
import { createLogger } from "../src/logging/index.js";
import {
  installServerFileLog,
  serverLogFilePath,
} from "../src/logging/file-sink.js";
import {
  sampleStructuredCall as sampleCall,
  startFakeProviderServer,
} from "./support/fake-provider-server.js";

describe("Task 161: model reasoning levels, Anthropic thinking, model list, timeouts, and file logging", () => {
  it("sends Anthropic thinking adaptive + effort when reasoning != default, omits both on default, and rejects none", async () => {
    const sentBodies: Record<string, unknown>[] = [];
    const transport: AgentTransport = async (request) => {
      sentBodies.push(
        JSON.parse(Buffer.from(request.body).toString("utf8")) as Record<
          string,
          unknown
        >,
      );
      return {
        status: 200,
        headers: [["content-type", "application/json"]],
        body: Buffer.from(
          JSON.stringify({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "claude-opus-4-7",
            content: [{ type: "text", text: '{"ok":true}' }],
            stop_reason: "end_turn",
            usage: { input_tokens: 5, output_tokens: 3 },
          }),
        ),
      };
    };
    const adapter = new AnthropicMessagesAdapter({
      provider: "claude",
      model: "claude-opus-4-7",
      endpoint: "https://api.anthropic.example/v1/messages",
      credential: "fake-anthropic-key",
      adaptive_thinking: true,
      transport,
    });

    await adapter.execute(sampleCall(), { reasoning: "high", stream: false });
    expect(sentBodies[0]).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
    });

    await adapter.execute(sampleCall(), {
      reasoning: "default",
      stream: false,
    });
    expect(sentBodies[1]).not.toHaveProperty("thinking");
    expect(
      (sentBodies[1]?.output_config as Record<string, unknown> | undefined)
        ?.effort,
    ).toBeUndefined();

    await expect(
      adapter.execute(sampleCall(), { reasoning: "none", stream: false }),
    ).rejects.toBeInstanceOf(AgentFailure);
  });

  it("validates reasoning against reasoning_levels and API defaults on write while keeping legacy configs readable", async () => {
    expect(defaultReasoningLevelsForApi("anthropic-messages")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(defaultReasoningLevelsForApi("openai-responses")).toEqual([
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(defaultReasoningLevelsForApi("openai-chat-completions")).toEqual([
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(defaultReasoningLevelsForApi("unknown-protocol")).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(effectiveReasoningLevels("anthropic-messages", [])).toEqual([]);
    expect(
      effectiveReasoningLevels("anthropic-messages", ["low", "high"]),
    ).toEqual(["low", "high"]);

    const legacyAnthropicNone = `
[providers.claude]
api = "anthropic-messages"
base_url = "https://api.anthropic.example/v1"

[models."claude/opus"]
reasoning = "none"
image = true
stream = true
`;
    // Existing legacy config remains readable.
    const readLegacy = parseConfiguration(legacyAnthropicNone);
    expect(readLegacy.models["claude/opus"]?.reasoning).toBe("none");

    // Writing/strict validation rejects Anthropic reasoning = "none", out-of-range reasoning, and non-default when reasoning_levels = [].
    const home = await mkdtemp(join(tmpdir(), "sciretriever-t161-cfg-"));
    try {
      const owner = new TypeScriptConfigurationOwner(home);
      const base = await owner.read();

      await expect(
        owner.publish(legacyAnthropicNone, base.revision, [
          "providers",
          "models",
        ]),
      ).rejects.toBeInstanceOf(ConfigurationOwnerError);

      const outOfRange = `
[providers.oa]
api = "openai-responses"
base_url = "https://api.openai.example/v1"

[models."oa/m1"]
reasoning = "high"
reasoning_levels = ["low", "medium"]
image = false
stream = true
`;
      await expect(
        owner.publish(outOfRange, base.revision, ["providers", "models"]),
      ).rejects.toBeInstanceOf(ConfigurationOwnerError);

      const emptyLevelsWithLow = `
[providers.claude]
api = "anthropic-messages"
base_url = "https://api.anthropic.example/v1"

[models."claude/haiku"]
reasoning = "low"
reasoning_levels = []
image = true
stream = true
`;
      await expect(
        owner.publish(emptyLevelsWithLow, base.revision, [
          "providers",
          "models",
        ]),
      ).rejects.toBeInstanceOf(ConfigurationOwnerError);

      const emptyLevelsWithDefault = `
[providers.claude]
api = "anthropic-messages"
base_url = "https://api.anthropic.example/v1"

[models."claude/haiku"]
reasoning = "default"
reasoning_levels = []
image = true
stream = true
`;
      const saved = await owner.publish(emptyLevelsWithDefault, base.revision, [
        "providers",
        "models",
      ]);
      expect(
        saved.configuration.models["claude/haiku"]?.reasoning_levels,
      ).toEqual([]);
      const reread = await owner.read();
      expect(
        reread.configuration.models["claude/haiku"]?.reasoning_levels,
      ).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("fetches paginated Anthropic and single-page OpenAI model lists, handles errors/truncation, and enforces member admin-only", async () => {
    let mode: "ok" | "auth-fail" | "forbidden" | "timeout" | "many" = "ok";
    const srv = await startFakeProviderServer((req, res) => {
      if (mode === "auth-fail") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unauthorized" } }));
        return;
      }
      if (mode === "forbidden") {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "permission_error",
              message: "Request not allowed",
            },
          }),
        );
        return;
      }
      if (mode === "timeout") {
        // Delay past test timeoutMs.
        const t = setTimeout(() => {
          res.writeHead(200);
          res.end("{}");
        }, 1_000);
        t.unref();
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname.startsWith("/anthropic/")) {
        const after = url.searchParams.get("after_id");
        res.writeHead(200, { "content-type": "application/json" });
        if (!after) {
          res.end(
            JSON.stringify({
              data: [
                {
                  id: "claude-opus-4-7",
                  display_name: "Claude Opus 4.7",
                  max_input_tokens: 200000,
                  max_tokens: 32000,
                  capabilities: {
                    image_input: { supported: true },
                    thinking: {
                      supported: true,
                      types: { adaptive: { supported: true } },
                    },
                    effort: {
                      supported: true,
                      low: { supported: true },
                      medium: { supported: true },
                      high: { supported: true },
                      xhigh: { supported: true },
                      max: { supported: true },
                    },
                  },
                },
              ],
              has_more: true,
              last_id: "claude-opus-4-7",
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            data: [
              {
                id: "claude-haiku-4-5",
                display_name: "Claude Haiku 4.5",
                max_input_tokens: 200000,
                max_tokens: 8192,
                capabilities: {
                  image_input: { supported: true },
                  thinking: { supported: false },
                  effort: { supported: false },
                },
              },
            ],
            has_more: false,
            last_id: "claude-haiku-4-5",
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      const items =
        mode === "many"
          ? Array.from({ length: 5 }, (_, i) => ({ id: `gpt-model-${i}` }))
          : [{ id: "gpt-5" }, { id: "gpt-5-mini" }];
      res.end(JSON.stringify({ object: "list", data: items }));
    });

    const root = await mkdtemp(join(tmpdir(), "sciretriever-t161-models-"));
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
    await writeFile(
      join(sysHome, ".sciretriever", "config.toml"),
      `
[providers.claude]
api = "anthropic-messages"
base_url = "https://provider.example/anthropic/v1"

[providers.oa]
api = "openai-responses"
base_url = "https://provider.example/openai/v1"
`,
      { mode: 0o600 },
    );
    await writeFile(
      join(sysHome, ".sciretriever", "credentials.toml"),
      `
[providers.claude]
api_key = "fake-claude-secret"
origin = "https://provider.example"

[providers.oa]
api_key = "fake-oa-secret"
origin = "https://provider.example"
`,
      { mode: 0o600 },
    );
    const adminOwner = new TypeScriptConfigurationOwner(sysHome);
    const memberOwner = new LayeredConfigurationOwner(sysHome, memberHome);
    const seams = srv.httpsSeams("provider.example");

    try {
      // 1. Anthropic paginated list
      const anthropicList = await listProviderModels(adminOwner, "claude", {
        seams,
      });
      expect(anthropicList.truncated).toBe(false);
      expect(anthropicList.models).toEqual([
        {
          id: "claude-opus-4-7",
          display_name: "Claude Opus 4.7",
          image: true,
          adaptive_thinking: true,
          reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
          context_window: 200000,
          max_output_tokens: 32000,
        },
        {
          id: "claude-haiku-4-5",
          display_name: "Claude Haiku 4.5",
          image: true,
          adaptive_thinking: false,
          reasoning_levels: [],
          context_window: 200000,
          max_output_tokens: 8192,
        },
      ]);
      expect(srv.requests[0]?.headers["x-api-key"]).toBe("fake-claude-secret");
      expect(srv.requests[0]?.headers["anthropic-version"]).toBe("2023-06-01");
      expect(srv.requests[1]?.url).toContain("after_id=claude-opus-4-7");

      // 2. OpenAI single-page list
      srv.requests.length = 0;
      const openaiList = await listProviderModels(adminOwner, "oa", { seams });
      expect(openaiList.truncated).toBe(false);
      expect(openaiList.models).toEqual([
        { id: "gpt-5" },
        { id: "gpt-5-mini" },
      ]);
      expect(srv.requests[0]?.headers.authorization).toBe(
        "Bearer fake-oa-secret",
      );

      // 3. Truncation at maxModels
      mode = "many";
      const truncated = await listProviderModels(adminOwner, "oa", {
        seams,
        maxModels: 3,
      });
      expect(truncated.truncated).toBe(true);
      expect(truncated.models).toHaveLength(3);

      // 4. Credential rejected (401)
      mode = "auth-fail";
      await expect(
        listProviderModels(adminOwner, "oa", { seams }),
      ).rejects.toMatchObject({ code: "provider-credential-rejected" });

      // 4b. Permission denied (403) stays distinct from 401 and exposes provider message
      mode = "forbidden";
      await expect(
        listProviderModels(adminOwner, "oa", { seams }),
      ).rejects.toMatchObject({
        code: "provider-permission-denied",
        details: {
          http_status: 403,
          remote_error_type: "permission_error",
          remote_error_message: "Request not allowed",
        },
      });

      // 5. Timeout
      mode = "timeout";
      await expect(
        listProviderModels(adminOwner, "oa", { seams, timeoutMs: 80 }),
      ).rejects.toBeInstanceOf(ProviderModelListError);
      await expect(
        listProviderModels(adminOwner, "oa", { seams, timeoutMs: 80 }),
      ).rejects.toMatchObject({ code: "provider-timeout" });

      // 6. Member cannot list system provider (admin-only)
      mode = "ok";
      srv.requests.length = 0;
      await expect(
        listProviderModels(memberOwner, "claude", { seams }),
      ).rejects.toBeInstanceOf(ConfigurationAdminOnlyError);
      expect(srv.requests).toHaveLength(0);
    } finally {
      await srv.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("applies 120s idle timeout to all streaming roles and 600s total timeout to all non-streaming roles", async () => {
    const observed: {
      role: AgentRole;
      stream: boolean;
      timeout_ms: number | undefined;
      timeout_mode: string | undefined;
    }[] = [];
    const roles: readonly AgentRole[] = [
      "analysis",
      "proofreading",
      "translation",
      "tagging",
      "browser",
    ];
    for (const role of roles) {
      for (const stream of [true, false]) {
        const transport: AgentTransport = async (req) => {
          observed.push({
            role,
            stream,
            timeout_ms: req.timeout_ms,
            timeout_mode: req.timeout_mode,
          });
          if (stream) {
            return {
              status: 200,
              headers: [["content-type", "text/event-stream"]],
              body: Buffer.from(
                'data: {"model":"m1","choices":[{"index":0,"delta":{"content":"{\\"ok\\":true}"},"finish_reason":"stop"}]}\n\ndata: {"model":"m1","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
              ),
            };
          }
          return {
            status: 200,
            headers: [["content-type", "application/json"]],
            body: Buffer.from(
              JSON.stringify({
                model: "m1",
                choices: [
                  {
                    finish_reason: "stop",
                    message: { content: '{"ok":true}' },
                  },
                ],
                usage: { prompt_tokens: 1, completion_tokens: 1 },
              }),
            ),
          };
        };
        const adapter = new OpenAIChatAdapter({
          provider: "oa",
          model: "m1",
          endpoint: "https://oa.example/v1/chat/completions",
          credential: "fake-key",
          transport,
        });
        await adapter.execute(sampleCall(role), {
          reasoning: "default",
          stream,
        });
      }
    }
    const streaming = observed.filter((item) => item.stream);
    const nonStreaming = observed.filter((item) => !item.stream);
    expect(streaming).toHaveLength(roles.length);
    expect(nonStreaming).toHaveLength(roles.length);
    for (const item of streaming) {
      expect(item.timeout_ms).toBe(120_000);
      expect(item.timeout_mode).toBe("idle");
    }
    for (const item of nonStreaming) {
      expect(item.timeout_ms).toBe(600_000);
      expect(item.timeout_mode).toBeUndefined();
    }
    // Also verify OpenAIResponsesAdapter non-streaming timeout matches 600s.
    let responsesTimeout: number | undefined;
    const responses = new OpenAIResponsesAdapter({
      provider: "oa",
      model: "m1",
      endpoint: "https://oa.example/v1/responses",
      credential: "fake-key",
      transport: async (req) => {
        responsesTimeout = req.timeout_ms;
        return {
          status: 200,
          headers: [["content-type", "application/json"]],
          body: Buffer.from(
            JSON.stringify({
              model: "m1",
              status: "completed",
              output: [
                {
                  type: "message",
                  content: [{ type: "output_text", text: '{"ok":true}' }],
                },
              ],
              usage: { input_tokens: 1, output_tokens: 1 },
            }),
          ),
        };
      },
    });
    await responses.execute(sampleCall("browser"), {
      reasoning: "default",
      stream: false,
    });
    expect(responsesTimeout).toBe(600_000);
  });

  it("writes redacted 0600 rotating server logs while preserving stderr output", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-t161-logs-"));
    const handle = installServerFileLog(home, { maxBytes: 400, maxFiles: 5 });
    const fakeSecret = `srd1_${"A".repeat(43)}`;
    const fakeBearer = "Bearer top-secret-token-xyz";
    try {
      const log = createLogger("test.rotation");
      log.info(`auth=${fakeBearer} key=${fakeSecret}`, {
        code: "rotation-check",
        api_key: "must-not-appear",
      });
      for (let i = 0; i < 40; i += 1) {
        log.info(`log-line-${i} padding=${"x".repeat(40)}`, {
          code: "rotation-fill",
          attempt: i,
        });
      }

      const logPath = serverLogFilePath(home);
      expect(handle.path).toBe(logPath);
      const fileStat = await stat(logPath);
      const dirStat = await stat(join(home, ".sciretriever", "logs"));
      if (process.platform !== "win32") {
        expect(fileStat.mode & 0o777).toBe(0o600);
        expect(dirStat.mode & 0o777).toBe(0o700);
      }
      const files = (await readdir(join(home, ".sciretriever", "logs"))).filter(
        (name) => name.startsWith("server.log"),
      );
      expect(files.length).toBeGreaterThan(1);
      expect(files.length).toBeLessThanOrEqual(5);

      let allContents = "";
      for (const name of files) {
        allContents += await readFile(
          join(home, ".sciretriever", "logs", name),
          "utf8",
        );
      }
      expect(allContents).not.toContain(fakeSecret);
      expect(allContents).not.toContain("top-secret-token-xyz");
      expect(allContents).not.toContain("must-not-appear");
    } finally {
      handle.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("exposes POST /api/configuration/provider-models with 200, 403 admin-only, 401 credential error, and 400 invalid input", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-t161-http-"));
    const session = new WorkbenchSession(
      "provider-models-fixture",
      {
        id: "pm-page",
        title: async () => "Test",
        url: () => "https://example.test",
        navigate: async () => undefined,
        close: async () => undefined,
        snapshot: async () => ({
          url: "https://example.test",
          title: "Test",
          document_generation: 1,
          viewport: { width: 800, height: 600, device_scale_factor: 1 },
          screenshot: null,
        }),
        apply: async () => undefined,
      },
      {
        max_actions: 2,
        max_model_calls: 1,
        max_retries: 1,
        max_bytes: 1024,
        deadline_ms: 10_000,
      },
    );
    const server = await startWorkbenchHttp({
      access: { home, ...workbenchTestAccess },
      assets: new Map([
        ["/", { contentType: "text/html", body: "<html></html>" }],
      ]),
      session,
      configuration: {
        status: async () => {
          throw new Error("unused");
        },
        listProviderModels: async (provider) => {
          if (provider === "shared-sys")
            throw new ConfigurationAdminOnlyError();
          if (provider === "bad-key")
            throw new ProviderModelListError("provider-credential-rejected");
          if (provider === "no-perm")
            throw new ProviderModelListError("provider-permission-denied", {
              http_status: 403,
              remote_error_type: "permission_error",
              remote_error_message: "Request not allowed",
            });
          return {
            provider,
            api: "anthropic-messages",
            endpoint: "https://provider.example/v1/models",
            models: [
              {
                id: "claude-opus-4-7",
                display_name: "Claude Opus 4.7",
                image: true,
                reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
              },
            ],
            truncated: false,
            total_returned: 1,
          };
        },
      },
    });
    try {
      const auth = await workbenchLogin(server.origin);
      const root = await fetch(`${server.origin}/`, {
        headers: { Cookie: auth },
      });
      const wbCookie = (root.headers.get("set-cookie") ?? "").split(";")[0]!;
      const cookie = `${auth}; ${wbCookie}`;
      const init = await fetch(`${server.origin}/api/clients`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: server.origin,
          "Content-Type": "application/json",
          "X-Workbench-Init": "1",
        },
        body: "{}",
      });
      const { client_id, csrf } = (await init.json()) as {
        client_id: string;
        csrf: string;
      };
      const post = (body: unknown) =>
        fetch(
          `${server.origin}/api/configuration/provider-models?client_id=${encodeURIComponent(client_id)}`,
          {
            method: "POST",
            headers: {
              Cookie: cookie,
              Origin: server.origin,
              "Content-Type": "application/json",
              "X-Workbench-Csrf": csrf,
            },
            body: JSON.stringify(body),
          },
        );

      const okRes = await post({ provider: "claude" });
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as {
        result: { provider: string; models: { id: string }[] };
      };
      expect(okJson.result.provider).toBe("claude");
      expect(okJson.result.models[0]?.id).toBe("claude-opus-4-7");

      const forbiddenRes = await post({ provider: "shared-sys" });
      expect(forbiddenRes.status).toBe(403);
      expect(await forbiddenRes.json()).toEqual({ code: "admin-only" });

      const unauthRes = await post({ provider: "bad-key" });
      expect(unauthRes.status).toBe(401);
      expect(await unauthRes.json()).toEqual({
        code: "provider-credential-rejected",
      });

      const deniedRes = await post({ provider: "no-perm" });
      expect(deniedRes.status).toBe(403);
      expect(await deniedRes.json()).toEqual({
        code: "provider-permission-denied",
        http_status: 403,
        remote_error_type: "permission_error",
        remote_error_message: "Request not allowed",
      });

      const badRes = await post({ provider: "  " });
      expect(badRes.status).toBe(400);
    } finally {
      await server.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});
