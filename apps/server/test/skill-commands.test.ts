import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  cp,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, vi } from "vitest";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { SdkTransportAdapter } from "../src/mcp/transport.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import { workbenchPdf } from "../src/workbench/synthetic-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

const execute = promisify(execFile);
const repository = resolve(new URL("../../..", import.meta.url).pathname);
const skill = join(repository, "skills/sciretriever");

async function bashBlocks(filePath: string): Promise<string[]> {
  return Array.from(
    (await readFile(filePath, "utf8")).matchAll(/```bash\n([\s\S]*?)```/gu),
    (match) => match[1]!,
  );
}

const { buildAgentAccess } = (await import(
  new URL("../../../scripts/build-agent-access.mjs", import.meta.url).href
)) as {
  buildAgentAccess(source: string, target: string): Promise<string>;
};

async function startSyntheticLibrary() {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-skill-commands-"));
  const artifact = join(home, "artifacts-download");
  await buildAgentAccess(skill, artifact);
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: true },
    metadata: {
      topic_search_ports: [],
      lookup_ports: [],
      reference_query_ports: [],
    },
  });
  const query = await createQueryApplication(home);
  const session = new ProductionWorkbenchSession(null, undefined);
  const artifactUrl = pathToFileURL(artifact + "/");
  const server = await startWorkbenchHttp({
    session,
    access: workbenchTestAccess,
    artifactDirectory: artifactUrl,
    assets: new Map([["/", { contentType: "text/html", body: "fixture" }]]),
    machine: {
      routes: machineBusinessRoutes(app, query, artifactUrl),
    },
  });
  return {
    home,
    artifact,
    app,
    query,
    session,
    server,
    async close() {
      await server.close();
      await session.close();
      await query.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

it("completes the ADR 0077 install.md flow via /agent/connection.py setup and claude-code without curl.conf", async () => {
  const env = await startSyntheticLibrary();
  try {
    const secret = WORKBENCH_TEST_PASSWORD;
    // Unauthenticated install docs and standalone connection helper.
    const installReply = await fetch(`${env.server.origin}/agent/install.md`);
    expect(installReply.status).toBe(200);
    const installDoc = await installReply.text();
    expect(installDoc).toContain("/agent/connection.py");
    expect(installDoc).not.toMatch(/python3?\s+~\//u);
    const installBlocks = await bashBlocks(
      join(repository, "docs/agent/install.md"),
    );
    expect(installBlocks.some((b) => b.includes("/agent/connection.py"))).toBe(
      true,
    );
    expect(installBlocks.some((b) => b.includes(" setup "))).toBe(true);
    expect(installBlocks.some((b) => b.includes(" claude-code"))).toBe(true);
    expect(installBlocks.some((b) => /python3?\s+~\//u.test(b))).toBe(false);

    // Built agent-guide.md has a TOC, rewritten internal anchors, and no stale "请求头同上".
    const guideReply = await fetch(
      `${env.server.origin}/api/v1/intake/agent-guide`,
      { headers: { Authorization: `Bearer ${secret}` } },
    );
    expect(guideReply.status).toBe(200);
    const guideText = await guideReply.text();
    expect(guideText).toBe(
      await readFile(join(env.artifact, "agent-guide.md"), "utf8"),
    );
    expect(guideText).toContain("## 目录");
    expect(guideText).not.toContain("请求头同上");
    expect(guideText).not.toMatch(
      /\]\((?:import|use|organize|tasks|recovery|source-zotero|SKILL)\.md/u,
    );
    const usePos = guideText.indexOf("（`use.md`）");
    const orgPos = guideText.indexOf("（`organize.md`）");
    const tasksPos = guideText.indexOf("（`tasks.md`）");
    const recPos = guideText.indexOf("（`recovery.md`）");
    expect(usePos).toBeGreaterThan(-1);
    expect(orgPos).toBeGreaterThan(usePos);
    expect(tasksPos).toBeGreaterThan(orgPos);
    expect(recPos).toBeGreaterThan(tasksPos);

    // Step 1: download standalone connection.py without authentication.
    const connReply = await fetch(`${env.server.origin}/agent/connection.py`);
    expect(connReply.status).toBe(200);
    const tmpScript = join(env.home, "sciretriever-connection.py");
    await writeFile(tmpScript, Buffer.from(await connReply.arrayBuffer()));

    // Fake isolated HOME with service ~/.sciretriever/web-key (same-machine setup).
    const fakeHome = join(env.home, "agent-home");
    const serviceKeyDir = join(fakeHome, ".sciretriever");
    const serviceKey = join(serviceKeyDir, "web-key");
    const configDir = join(fakeHome, ".config/sciretriever");
    const skillDir = join(fakeHome, ".claude/skills/sciretriever");
    await mkdir(serviceKeyDir, { recursive: true, mode: 0o700 });
    await writeFile(serviceKey, `${secret}\n`, { mode: 0o600 });

    const isolatedEnv = {
      HOME: fakeHome,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    };

    // Step 2: `connection.py setup` configures connection, verifies key, installs skill.
    const setupRes = await execute(
      "python3",
      [
        "-I",
        tmpScript,
        "setup",
        "--address",
        env.server.origin,
        "--skill-dir",
        skillDir,
      ],
      { env: isolatedEnv, timeout: 30_000 },
    );
    expect(setupRes.stdout.includes(secret)).toBe(false);
    expect(setupRes.stderr.includes(secret)).toBe(false);
    const setupInfo = JSON.parse(setupRes.stdout.trim()) as {
      config_dir: string;
      key_file: string;
      skill_dir: string;
      mcp_url: string;
      headers_helper: string;
    };
    expect(setupInfo.mcp_url).toBe(`${env.server.origin}/mcp`);
    expect(setupInfo.key_file).toBe(serviceKey);
    expect((await stat(configDir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(configDir, "connection.json"))).mode & 0o777).toBe(
      0o600,
    );
    // No curl.conf and no copied web-key on same-machine setup.
    await expect(stat(join(configDir, "curl.conf"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(stat(join(configDir, "web-key"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readFile(join(skillDir, "scripts/upload_files.py"))).toEqual(
      await readFile(join(skill, "scripts/upload_files.py")),
    );
    expect(await readFile(join(skillDir, "scripts/import_files.py"))).toEqual(
      await readFile(join(skill, "scripts/import_files.py")),
    );
    await expect(
      stat(join(skillDir, "scripts/import_pdfs.py")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(skillDir, "tests"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    // Step 3: `python3 <tmp> claude-code` registers MCP and updates NO_PROXY under proxy.
    const fakeBin = join(env.home, "bin");
    const claudeArgsFile = join(env.home, "claude-args");
    await mkdir(fakeBin);
    await writeFile(
      join(fakeBin, "claude"),
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${claudeArgsFile}"\n`,
      { mode: 0o755 },
    );
    const settingsFile = join(fakeHome, ".claude/settings.json");
    await writeFile(
      settingsFile,
      JSON.stringify({
        model: "kept",
        env: { NO_PROXY: "localhost", KEEP: "1" },
      }),
    );

    const claudeEnv = {
      ...isolatedEnv,
      PATH: `${fakeBin}:${isolatedEnv.PATH}`,
      HTTPS_PROXY: "http://proxy.invalid:1",
    };
    for (let i = 0; i < 2; i++) {
      const regRes = await execute(
        "python3",
        ["-I", tmpScript, "claude-code"],
        { env: claudeEnv, timeout: 30_000 },
      );
      expect(regRes.stdout.includes(secret)).toBe(false);
      expect(regRes.stderr.includes(secret)).toBe(false);
    }

    const added = (await readFile(claudeArgsFile, "utf8")).trim().split("\n");
    expect(added.slice(0, 5)).toEqual([
      "mcp",
      "add-json",
      "--scope",
      "user",
      "sciretriever",
    ]);
    expect(added[5]!.includes(secret)).toBe(false);
    const entry = JSON.parse(added[5]!) as {
      type: string;
      url: string;
      headersHelper: string;
    };
    expect(entry.type).toBe("http");
    expect(entry.url).toBe(`${env.server.origin}/mcp`);

    const helped = await execute("bash", ["-c", entry.headersHelper], {
      env: isolatedEnv,
      timeout: 15_000,
    });
    expect(JSON.parse(helped.stdout)).toEqual({
      Authorization: `Bearer ${secret}`,
    });

    const host = new URL(env.server.origin).hostname;
    expect(JSON.parse(await readFile(settingsFile, "utf8"))).toEqual({
      model: "kept",
      env: { NO_PROXY: `localhost,${host}`, KEEP: "1" },
    });

    // Without proxy env vars, settings.json is left untouched.
    await rm(settingsFile);
    const noProxyRes = await execute(
      "python3",
      ["-I", tmpScript, "claude-code"],
      {
        env: { ...isolatedEnv, PATH: `${fakeBin}:${isolatedEnv.PATH}` },
        timeout: 30_000,
      },
    );
    expect(JSON.parse(noProxyRes.stdout.trim())).toMatchObject({
      no_proxy_updated: false,
    });
    await expect(stat(settingsFile)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await env.close();
  }
}, 60_000);

it("executes every import.md skill command against a synthetic production HTTP library", async () => {
  const env = await startSyntheticLibrary();
  const client = new Client({ name: "synthetic-skill-check", version: "1" });
  try {
    const secret = WORKBENCH_TEST_PASSWORD;
    // import.md commands rely on default ~/.config/sciretriever under HOME.
    const CONFIG_DIR = join(env.home, ".config/sciretriever");
    const WORK_DIR = join(env.home, "work");
    const FILES_DIR = join(env.home, "export");
    const SKILL_DIR = join(env.home, "skills/sciretriever");
    const serviceKey = join(env.home, "service-web-key");
    await mkdir(WORK_DIR, { recursive: true });
    await mkdir(join(FILES_DIR, "files"), { recursive: true });
    await writeFile(serviceKey, `${secret}\n`, { mode: 0o600 });

    // Prepare connection and installed skill independently of install.md block structure.
    await execute(
      "python3",
      [
        "-I",
        join(skill, "scripts/connection.py"),
        "--config-dir",
        CONFIG_DIR,
        "setup",
        "--address",
        env.server.origin,
        "--key-file",
        serviceKey,
        "--skill-dir",
        SKILL_DIR,
      ],
      {
        env: { HOME: env.home, PATH: process.env.PATH ?? "/usr/bin:/bin" },
        timeout: 30_000,
      },
    );

    const variables = {
      HOME: env.home,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      LIBRARY_ADDRESS: env.server.origin,
      CONFIG_DIR,
      WORK_DIR,
      FILES_DIR,
      SKILL_DIR,
    };
    let output = "";
    const shell = async (source: string, code = 0) => {
      const result = await execute("bash", ["-eu", "-c", source], {
        cwd: repository,
        env: variables,
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
      }).then(
        (value) => ({ ...value, code: 0 }),
        (error: { stdout: string; stderr: string; code: number }) => ({
          stdout: error.stdout,
          stderr: error.stderr,
          code: error.code,
        }),
      );
      output += result.stdout + result.stderr;
      expect(output.includes(secret)).toBe(false);
      expect(result.code).toBe(code);
      return result.stdout;
    };

    const intake = await bashBlocks(join(skill, "import.md"));
    expect(intake).toHaveLength(7);
    const fillPlaceholders = (block: string, bid = "") =>
      block
        .replaceAll("<BID>", bid)
        .replaceAll("<附件所在的文件夹>", `"${FILES_DIR}"`)
        .replaceAll("<文件或文件夹>", `"${FILES_DIR}"`);

    await shell(intake[1]!);
    const reference = JSON.parse(
      await readFile(join(WORK_DIR, "instructions.json"), "utf8"),
    ).result;
    expect(reference.semantics.join(" ")).toContain("metadata_only");

    const request = (name: string, value: unknown) =>
      writeFile(
        join(WORK_DIR, name + ".json"),
        JSON.stringify({ protocol_version: 1, request: value }),
        { mode: 0o600 },
      );
    await writeFile(join(FILES_DIR, "files/a.pdf"), workbenchPdf());
    const bibliography =
      "@article{a,title={Synthetic literature workbench},doi={10.5555/sciretriever.fixture},file={PDF:files/a.pdf:application/pdf}}\n" +
      "@article{b,title={Synthetic missing attachment},file={PDF:files/missing.pdf:application/pdf}}\n" +
      "@article{c,title={Synthetic metadata only record}}";
    await request("empty", {});
    await request("data-0", { sequence: 0, data: bibliography });
    let lastBatch = "";
    for (const metadataOnly of [false, true]) {
      await request("create", {
        source: null,
        format: "bibtex",
        scope: "three synthetic records",
        file_name: "synthetic.bib",
        metadata_only: metadataOnly,
      });
      await shell(intake[2]!);
      const created = JSON.parse(
        await readFile(join(WORK_DIR, "created.json"), "utf8"),
      ).result.batch;
      lastBatch = created.batch_id;
      await shell(fillPlaceholders(intake[3]!, lastBatch));
      await shell(fillPlaceholders(intake[4]!, lastBatch));
      await vi.waitFor(
        async () =>
          expect(
            (await env.app.importSessions.status(lastBatch)).progress?.phase,
          ).not.toBe("metadata"),
        { timeout: 20_000 },
      );
      if (!metadataOnly) {
        const uploaded = await shell(
          fillPlaceholders(intake[5]!, lastBatch),
          1,
        );
        expect(uploaded).toContain("本次成功 1 个");
        expect(uploaded).toContain("file-not-found");
      }
      const finished = await shell(fillPlaceholders(intake[6]!, lastBatch));
      expect(finished).toContain('"state":"finished"');
      const report = await env.app.importSessions.report(lastBatch);
      expect(report.batch.result).toBe(metadataOnly ? "completed" : "partial");
      expect(report.summary.files.uploaded).toBe(metadataOnly ? 0 : 1);
      expect(report.summary.files.missing).toBe(metadataOnly ? 0 : 1);
      if (metadataOnly) {
        expect(report.summary.excluded).toEqual(
          expect.arrayContaining([
            { kind: "metadata-only-attachment", count: 2 },
          ]),
        );
        expect(
          (await env.app.importSessions.missingFiles(lastBatch)).items,
        ).toEqual([]);
      }
    }

    // The first import.md block runs the unified import_files.py on plain PDFs.
    expect(intake[0]).toContain("import_files.py");
    const pdfsOnly = await shell(fillPlaceholders(intake[0]!));
    expect(pdfsOnly).toContain("批次编号：");
    expect(pdfsOnly).toContain("书目统计：");
    expect(pdfsOnly).toContain("层级文件夹：新建 2 个，沿用 0 个，放入 1 篇。");
    expect(pdfsOnly).toContain("全文取得情况：");
    expect(pdfsOnly).toMatch(/\?view=disc&session=[0-9a-f-]+/u);
    expect(pdfsOnly.includes(FILES_DIR)).toBe(false);

    // Unified import_files.py with export file + paired/unpaired PDFs + --folder + /finish.
    const createdFolder = (await env.app.folders.manage({
      operation: "create",
      request: { name: "导入测试夹", parent_id: null },
    })) as { folder_id: string };
    const bundleDir = join(env.home, "import-bundle");
    await mkdir(join(bundleDir, "files"), { recursive: true });
    await writeFile(
      join(bundleDir, "files/paired.pdf"),
      workbenchPdf("10.5555/sciretriever.import-files-1"),
    );
    await writeFile(
      join(bundleDir, "orphan.pdf"),
      workbenchPdf("10.5555/sciretriever.orphan"),
    );
    await writeFile(join(bundleDir, "readme.txt"), "not a bibliography file");
    await writeFile(
      join(bundleDir, "export.bib"),
      "@article{p1,title={Unified Import Paired Paper},doi={10.5555/sciretriever.import-files-1},file={PDF:files/paired.pdf:application/pdf}}\n" +
        "@article{p2,title={Unified Import Missing PDF},doi={10.5555/sciretriever.import-files-2},file={PDF:files/absent.pdf:application/pdf}}\n",
    );
    const unified = await shell(
      `python3 "$SKILL_DIR/scripts/import_files.py" --folder "导入测试夹" "${bundleDir}"`,
    );
    // Spec 6.4.19 (a7614492): import_files.py splits one run into batches —
    // orphan.pdf goes to its own file batch (with path_folders) while export.bib
    // takes only the PDFs it references, so neither batch reports unpaired files.
    expect(unified).toContain("--- 批次 1/2（1 个 PDF）---");
    expect(unified).toContain(
      "--- 批次 2/2（导出文件 export.bib 与 1 个 PDF）---",
    );
    const unifiedBatchIds = [
      ...unified.matchAll(/批次编号：([0-9a-f-]+)/gu),
    ].map((m) => m[1]!);
    expect(unifiedBatchIds).toHaveLength(2);
    expect(unified).toContain("未配对的文件 0 个，未交的文件 1 个");
    expect(unified).toContain("absent.pdf");
    expect(unified).toContain("readme.txt");
    expect(unified.includes(bundleDir)).toBe(false);
    const batch1Items = await env.app.importSessions.items(unifiedBatchIds[0]!);
    expect(batch1Items.items.map((item) => item.file_name)).toContain(
      "orphan.pdf",
    );
    const listedFolders = (await env.app.folders.query({
      operation: "list",
      request: {},
    })) as {
      items: {
        folder_id: string;
        name: string;
        parent_id: string | null;
        own_count: number;
      }[];
    };
    expect(
      listedFolders.items.find((f) => f.folder_id === createdFolder.folder_id)
        ?.own_count,
    ).toBe(2);
    expect(
      listedFolders.items.find(
        (f) =>
          f.parent_id === createdFolder.folder_id && f.name === "import-bundle",
      )?.own_count,
    ).toBe(1);

    // MCP over Streamable HTTP + connection.py mcp --args-file.
    const argsFile = join(WORK_DIR, "mcp-args.json");
    await writeFile(argsFile, JSON.stringify({ batch_id: lastBatch }), {
      mode: 0o600,
    });
    const cliMcp = await execute(
      "python3",
      [
        "-I",
        join(SKILL_DIR, "scripts/connection.py"),
        "--config-dir",
        CONFIG_DIR,
        "mcp",
        "intake_batch_report",
        "--args-file",
        argsFile,
      ],
      { env: variables, timeout: 30_000 },
    );
    expect(cliMcp.stdout.includes(secret)).toBe(false);
    expect(cliMcp.stdout).toContain(lastBatch);

    const transport = new StreamableHTTPClientTransport(
      new URL("/mcp", env.server.origin),
      { requestInit: { headers: { Authorization: `Bearer ${secret}` } } },
    );
    client.onerror = () => {};
    await client.connect(new SdkTransportAdapter(transport));
    const listed = await client.listTools();
    expect(listed.tools.some((tool) => tool.name === "find")).toBe(true);
    expect(
      listed.tools.some((tool) => tool.name === "intake_batch_status"),
    ).toBe(false);
    const intakeTopic = await client.callTool({
      name: "more_tools",
      arguments: { topic: "intake" },
    });
    expect(
      (
        intakeTopic.structuredContent as {
          result: { tools: { name: string }[] };
        }
      ).result.tools.map((tool) => tool.name),
    ).toContain("intake_batch_status");
    expect(listed.tools.some((tool) => tool.name === "more_tools")).toBe(true);
    expect(listed.tools.some((tool) => tool.name === "call_tool")).toBe(true);
    const report = await client.callTool({
      name: "call_tool",
      arguments: {
        name: "intake_batch_report",
        arguments: { batch_id: lastBatch },
      },
    });
    expect(report.isError).not.toBe(true);
    expect(
      (
        await client.callTool({
          name: "search_library",
          arguments: { query: { text: "Synthetic" }, limit: 20 },
        })
      ).isError,
    ).not.toBe(true);
  } finally {
    await client.close();
    await env.close();
  }
}, 60_000);

it("gives the skill a version made from its contents", async () => {
  const work = await mkdtemp(join(tmpdir(), "sciretriever-skill-version-"));
  try {
    const source = join(work, "source");
    await cp(skill, source, { recursive: true });
    const build = async () => {
      const target = await buildAgentAccess(source, join(work, "package"));
      const { version } = JSON.parse(
        await readFile(join(target, "skill.version.json"), "utf8"),
      ) as { version: string };
      expect(version).toMatch(/^[0-9a-f]{8}$/u);
      expect(await readFile(join(target, "skill.zip"), "utf8")).toContain(
        `\n# SciRetriever 文献库\n\nskill 版本：\`${version}\`\n`,
      );
      return version;
    };
    const first = await build();
    expect(await build()).toBe(first);
    const script = join(source, "scripts/upload_files.py");
    const text = await readFile(script, "utf8");
    await writeFile(script, text.replace("a", "b"));
    expect(await build()).not.toBe(first);
    await writeFile(script, text);
    expect(await build()).toBe(first);
    expect(await readFile(join(skill, "SKILL.md"), "utf8")).not.toMatch(
      /^skill 版本：/mu,
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

it("tells a new session which skill is current, and `update` installs that one", async () => {
  const env = await startSyntheticLibrary();
  try {
    const HOME = join(env.home, "agent-home");
    const keyFile = join(env.home, "service-web-key");
    await mkdir(HOME);
    await writeFile(keyFile, `${WORKBENCH_TEST_PASSWORD}\n`, { mode: 0o600 });
    const installed = join(HOME, ".agents/skills/sciretriever");
    const agent = { HOME, PATH: process.env.PATH ?? "/usr/bin:/bin" };
    const connection = async (from: string, ...args: string[]) =>
      (
        await execute(
          "python3",
          ["-I", join(from, "scripts/connection.py"), ...args],
          { env: agent, timeout: 30_000 },
        )
      ).stdout;
    const inSkill = async () =>
      /^skill 版本：`(.+)`$/mu.exec(
        await readFile(join(installed, "SKILL.md"), "utf8"),
      )?.[1];
    /** What an Agent is told on connecting, over HTTP or through mcp_stdio.py. */
    const told = async (stdio = false) => {
      const client = new Client({ name: "synthetic-agent", version: "1" });
      await client.connect(
        stdio
          ? new StdioClientTransport({
              command: "python3",
              args: ["-I", join(installed, "scripts/mcp_stdio.py")],
              env: agent,
            })
          : new SdkTransportAdapter(
              new StreamableHTTPClientTransport(
                new URL("/mcp", env.server.origin),
                {
                  requestInit: {
                    headers: {
                      Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
                    },
                  },
                },
              ),
            ),
      );
      const instructions = client.getInstructions() ?? "";
      expect(instructions).toContain("“联网与加工”档");
      await client.close();
      return /现在的 skill 版本是 ([0-9a-f]{8})。/u.exec(instructions)?.[1];
    };

    await connection(
      skill,
      "setup",
      "--address",
      env.server.origin,
      "--key-file",
      keyFile,
      "--skill-dir",
      installed,
    );
    const first = await inSkill();
    expect(first).toBeTruthy();
    expect(await told()).toBe(first);

    const source = join(env.home, "next-skill");
    await cp(skill, source, { recursive: true });
    await writeFile(join(source, "use.md"), "# 检索与阅读\n\n换了一版。\n");
    await buildAgentAccess(source, env.artifact);
    const next = await told();
    expect(next).toBeTruthy();
    expect(next).not.toBe(first);
    expect(await told(true)).toBe(next);
    expect(await inSkill()).toBe(first);

    expect(await connection(installed, "update")).toContain(
      `从 ${first} 更新到 ${next}`,
    );
    expect(await inSkill()).toBe(next);
    expect(await readFile(join(installed, "use.md"), "utf8")).toContain(
      "换了一版",
    );
    expect(await connection(installed, "update")).toContain(
      `已是最新（${next}）`,
    );

    // Without a package there is nothing to compare with, and nothing is said.
    await rm(env.artifact, { recursive: true });
    expect(await told()).toBeUndefined();
  } finally {
    await env.close();
  }
}, 60_000);
