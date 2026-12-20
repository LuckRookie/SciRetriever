import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { LayeredConfigurationOwner } from "../src/configuration/account-layer.js";
import {
  ConfigurationAdminOnlyError,
  ConfigurationProbeSession,
  TypeScriptConfigurationOwner,
  type ConfigurationProbeSeams,
} from "../src/configuration/owner.js";
import {
  closeSourceProbes,
  sourceProbes,
} from "../src/configuration/source-probes.js";
import { sourceConfiguration } from "../src/configuration/sources.js";
import { createMcpServer } from "../src/mcp/server.js";
import { networkRequestDispatched } from "../src/network/request-activity.js";

const SYSTEM_CONFIG = `
[parsing]
connection_mode = "remote"
base_url = "https://sys-mineru.example/api"
model_identity = "vlm-test"
remote_upload_authorized = true
shared = true

[providers.sys]
api = "openai-chat-completions"
base_url = "https://sys-llm.example/v1"

[models."sys/default"]
reasoning = "none"
image = true
stream = true
shared = true

[defaults]
model = "sys/default"

[sources.metadata]
mode = "auto"
providers = []

[sources.acquisition]
mode = "auto"
providers = []
`;

const SYSTEM_CREDENTIALS = `
[elsevier]
api_key = "fake-admin-elsevier-key"

[providers.sys]
api_key = "fake-admin-llm-key"
origin = "https://sys-llm.example"

[mineru]
bearer_token = "fake-admin-mineru-token"
origin = "https://sys-mineru.example"
`;

const MEMBER_CONFIG = `
[providers.own]
api = "openai-chat-completions"
base_url = "https://own-llm.example/v1"

[models."own/chat"]
reasoning = "none"
image = false
stream = false
`;

const MEMBER_CREDENTIALS = `
[providers.own]
api_key = "fake-member-own-key"
origin = "https://own-llm.example"
`;

async function createAccountHomes() {
  const root = await mkdtemp(join(tmpdir(), "sciretriever-member-src-guard-"));
  const sysHome = join(root, "sys");
  const memberHome = join(root, "member");
  await mkdir(join(sysHome, ".sciretriever"), { recursive: true, mode: 0o700 });
  await mkdir(join(memberHome, ".sciretriever"), {
    recursive: true,
    mode: 0o700,
  });
  const sysConfigPath = join(sysHome, ".sciretriever", "config.toml");
  const sysCredsPath = join(sysHome, ".sciretriever", "credentials.toml");
  await writeFile(sysConfigPath, SYSTEM_CONFIG, { mode: 0o600 });
  await writeFile(sysCredsPath, SYSTEM_CREDENTIALS, { mode: 0o600 });
  await writeFile(
    join(memberHome, ".sciretriever", "config.toml"),
    MEMBER_CONFIG,
    {
      mode: 0o600,
    },
  );
  await writeFile(
    join(memberHome, ".sciretriever", "credentials.toml"),
    MEMBER_CREDENTIALS,
    { mode: 0o600 },
  );
  const adminOwner = new TypeScriptConfigurationOwner(sysHome);
  const memberOwner = new LayeredConfigurationOwner(sysHome, memberHome);
  const snapshotSystemBytes = async () => ({
    config: await readFile(sysConfigPath),
    credentials: await readFile(sysCredsPath),
  });
  return {
    sysHome,
    memberHome,
    adminOwner,
    memberOwner,
    snapshotSystemBytes,
    close: async () => {
      await closeSourceProbes(sourceConfiguration(memberOwner));
      await closeSourceProbes(sourceConfiguration(adminOwner));
      await rm(root, { recursive: true, force: true });
    },
  };
}

function offlineProbeSeams(hits: string[]) {
  const metadata_assembly = {
    transportFactory: () => ({
      request: async () => {
        hits.push("metadata");
        networkRequestDispatched();
        return [];
      },
    }),
  };
  const acquisition_assembly = {
    resolver: async () => {
      hits.push("acquisition");
      return [];
    },
    transportFactory: () => ({
      request: async () => {
        hits.push("acquisition-public");
        return {};
      },
    }),
    authorizedTransportFactory: () => ({
      request: async () => {
        hits.push("acquisition-authorized");
        return {
          status: 404,
          headers: [],
          body: new Uint8Array(),
        };
      },
    }),
    doiLandingSource: {
      source_name: "doi-landing",
      ready: true,
      discover: async () => [],
    },
  };
  const configurationSeams: ConfigurationProbeSeams = {
    metadata_assembly,
    acquisition_assembly,
    parser_health: {
      endpoint: "https://sys-mineru.example/api",
      origin: "https://sys-mineru.example",
      health: async () => {
        hits.push("parse");
        return {
          protocol_version: 2,
          status: "healthy",
          version: "3.4.4",
          profile: null,
        };
      },
    },
    agent_transport: (target) => async () => {
      hits.push(`agent:${target.model_reference}`);
      return {
        status: 200,
        headers: [["content-type", "application/json"]],
        body: new TextEncoder().encode(
          JSON.stringify({
            id: "probe-1",
            model: target.model_name,
            choices: [
              {
                message: { role: "assistant", content: '{"ok":true}' },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
        ),
      };
    },
    browser_site: null,
  };
  const sourceSeams = {
    metadata: metadata_assembly,
    acquisition: acquisition_assembly,
    browser: async () => {
      hits.push("browser");
    },
  };
  return { configurationSeams, sourceSeams };
}

async function connectMcp(
  owner: TypeScriptConfigurationOwner,
  home: string,
  systemHome: string,
  probeSeams: ConfigurationProbeSeams,
) {
  const host = createMcpServer({
    home,
    systemHome,
    configurationOwner: owner,
    maintenance: true,
    probeSeams,
  });
  const client = new Client({
    name: "member-source-guard-test",
    version: "1",
  });
  const [serverTransport, clientTransport] =
    InMemoryTransport.createLinkedPair();
  await host.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await host.close();
    },
  };
}

describe("member configuration-layer guards for system sources and probes", () => {
  it("blocks member source save, selection, test, and test-all with admin-only while keeping system files byte-identical", async () => {
    const env = await createAccountHomes();
    const hits: string[] = [];
    const seams = offlineProbeSeams(hits);
    try {
      const before = await env.snapshotSystemBytes();
      const memberSources = sourceConfiguration(env.memberOwner);
      const directory = await memberSources.directory();
      const probes = sourceProbes(memberSources, undefined, seams.sourceSeams);
      const ocRow = directory.rows.find((r) => r.source === "opencitations")!;

      await expect(
        memberSources.save({
          source: "elsevier",
          baseline: directory.catalog_revision,
          parameters: { action: "keep" },
          credentials: [
            {
              field: "api_key",
              action: "replace",
              value: "member-overwritten-key",
            },
          ],
          test_after_save: false,
        }),
      ).rejects.toMatchObject({ code: "admin-only" });

      await expect(
        memberSources.select({
          domain: "metadata",
          baseline: directory.catalog_revision,
          selection: { mode: "custom", providers: ["openalex"] },
        }),
      ).rejects.toMatchObject({ code: "admin-only" });

      await expect(
        probes.test({
          source: "opencitations",
          source_revision: ocRow.source_revision,
          request_id: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "admin-only" });

      await expect(
        probes.all({
          catalog_revision: directory.catalog_revision,
          request_id: randomUUID(),
          scope: "configured",
        }),
      ).rejects.toMatchObject({ code: "admin-only" });

      const after = await env.snapshotSystemBytes();
      expect(after.config.equals(before.config)).toBe(true);
      expect(after.credentials.equals(before.credentials)).toBe(true);
      expect(hits).toEqual([]);
    } finally {
      await env.close();
    }
  });

  it("blocks member ConfigurationProbeSession on system targets while allowing member own provider/model probes", async () => {
    const env = await createAccountHomes();
    const hits: string[] = [];
    const session = await ConfigurationProbeSession.create(
      env.memberOwner,
      offlineProbeSeams(hits).configurationSeams,
    );
    try {
      const forbidden = [
        { owner: "proxy" as const, target: null, image: false },
        { owner: "search" as const, target: null, image: false },
        { owner: "download" as const, target: null, image: false },
        { owner: "browser-model" as const, target: null, image: true },
        { owner: "browser-site" as const, target: "elsevier", image: false },
        { owner: "all" as const, target: null, image: false },
        { owner: "parse" as const, target: null, image: false },
        { owner: "analyze" as const, target: null, image: false },
        { owner: "provider" as const, target: "sys", image: false },
        { owner: "model" as const, target: "shared:sys/default", image: false },
      ];
      for (const req of forbidden) {
        await expect(
          session.run(req, { authorized: true }),
          `${req.owner}:${req.target ?? ""}`,
        ).rejects.toBeInstanceOf(ConfigurationAdminOnlyError);
      }
      expect(hits).toEqual([]);

      const ownModel = await session.run(
        { owner: "model", target: "own/chat", image: false },
        { authorized: true },
      );
      expect(ownModel.outcome).toBe("passed");
      expect(hits).toEqual(["agent:own/chat"]);
    } finally {
      session.close();
      await env.close();
    }
  });

  it("returns explicit admin-only tool errors via MCP for member source mutations, source tests, and system probes", async () => {
    const env = await createAccountHomes();
    const hits: string[] = [];
    const seams = offlineProbeSeams(hits);
    const mcp = await connectMcp(
      env.memberOwner,
      env.memberHome,
      env.sysHome,
      seams.configurationSeams,
    );
    try {
      const before = await env.snapshotSystemBytes();
      const directory = await sourceConfiguration(env.memberOwner).directory();
      const ocRow = directory.rows.find((r) => r.source === "opencitations")!;

      const calls: readonly [string, Record<string, unknown>][] = [
        [
          "configuration_source_save",
          {
            source: "elsevier",
            baseline: directory.catalog_revision,
            parameters: { action: "keep" },
            credentials: [
              { field: "api_key", action: "replace", value: "member-key" },
            ],
            test_after_save: false,
          },
        ],
        [
          "configuration_source_selection",
          {
            domain: "metadata",
            baseline: directory.catalog_revision,
            selection: { mode: "custom", providers: ["openalex"] },
          },
        ],
        [
          "configuration_source_test",
          {
            source: "opencitations",
            source_revision: ocRow.source_revision,
            request_id: randomUUID(),
          },
        ],
        [
          "configuration_source_test_all",
          {
            catalog_revision: directory.catalog_revision,
            request_id: randomUUID(),
            scope: "configured",
          },
        ],
        [
          "configuration_probe",
          { owner: "search", target: null, image: false },
        ],
        ["configuration_probe", { owner: "proxy", target: null, image: false }],
      ];

      for (const [name, args] of calls) {
        const res = await mcp.client.callTool({ name, arguments: args });
        expect(res.isError, name).toBe(true);
        expect(res.structuredContent, name).toMatchObject({
          result: { failure: { code: "unknown-tool" } },
        });
      }

      const after = await env.snapshotSystemBytes();
      expect(after.config.equals(before.config)).toBe(true);
      expect(after.credentials.equals(before.credentials)).toBe(true);
      expect(hits).toEqual([]);
    } finally {
      await mcp.close();
      await env.close();
    }
  });

  it("keeps admin source save, selection, test, test-all, and MCP source save working", async () => {
    const env = await createAccountHomes();
    const hits: string[] = [];
    const seams = offlineProbeSeams(hits);
    const mcp = await connectMcp(
      env.adminOwner,
      env.sysHome,
      env.sysHome,
      seams.configurationSeams,
    );
    try {
      const adminSources = sourceConfiguration(env.adminOwner);
      const probes = sourceProbes(adminSources, undefined, seams.sourceSeams);

      const d0 = await adminSources.directory();
      const saved = await adminSources.save({
        source: "elsevier",
        baseline: d0.catalog_revision,
        parameters: { action: "keep" },
        credentials: [
          {
            field: "api_key",
            action: "replace",
            value: "admin-updated-elsevier-key",
          },
        ],
        test_after_save: false,
      });
      expect(saved.status).toBe("saved");

      const selected = await adminSources.select({
        domain: "metadata",
        baseline: saved.catalog_revision,
        selection: { mode: "custom", providers: ["openalex"] },
      });
      expect(selected.saved.metadata.mode).toBe("custom");
      expect(selected.saved.metadata.providers).toEqual(["openalex"]);

      const ocRow = selected.rows.find((r) => r.source === "opencitations")!;
      const ticket = await probes.test({
        source: "opencitations",
        source_revision: ocRow.source_revision,
        request_id: randomUUID(),
      });
      expect(ticket.source).toBe("opencitations");
      await probes.settle();

      const allTickets = await probes.all({
        catalog_revision: selected.catalog_revision,
        request_id: randomUUID(),
        scope: "configured",
      });
      expect(allTickets.tickets.length).toBeGreaterThan(0);
      await probes.settle();

      const dAfter = await adminSources.directory();
      const mcpSaved = await mcp.client.callTool({
        name: "configuration_source_save",
        arguments: {
          source: "elsevier",
          baseline: dAfter.catalog_revision,
          parameters: { action: "keep" },
          credentials: [
            {
              field: "api_key",
              action: "replace",
              value: "admin-mcp-elsevier-key",
            },
          ],
          test_after_save: false,
        },
      });
      expect(mcpSaved.isError).toBe(true);
      expect(mcpSaved.structuredContent).toMatchObject({
        result: { failure: { code: "unknown-tool" } },
      });
    } finally {
      await mcp.close();
      await env.close();
    }
  });
});
