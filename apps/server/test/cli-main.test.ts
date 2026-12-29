import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, stat, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseAsset, sha256 } from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { runCli } from "../src/cli/main.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";

const id = (n: number) =>
  `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

const digest = async (path: string) => sha256(await readFile(path));

async function* input(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}

describe("TypeScript CLI", () => {
  it("lists only retained startup, ops, config, import/export, archive and job commands in help without opening a library", async () => {
    const printed: string[] = [];
    expect(
      (
        await runCli(["--help"], {
          home: "/unopened-synthetic-help",
          stdout: (text) => printed.push(text),
          stderr: () => {},
        })
      ).code,
    ).toBe(0);
    const help = printed.join("");
    for (const retained of [
      "web [--port 4174]",
      "mcp [--maintenance]",
      "browser session --workbench-url URL",
      "jobs runtime --workbench-url URL",
      "doctor",
      "storage inspect|backup",
      "maintenance rebuild-index|refresh-index [--full-text]|verify-index|verify-catalog|verify-projections|rebuild-library-search|rebuild-processor-index|index-status",
      "document parse --literature-id ID",
      "config [--theme auto|dark|light|mono]",
      "import metadata [FORMAT] SOURCE",
      "export metadata FORMAT OUTPUT",
      "archive build IDS",
      "jobs list|inspect --request FILE|- | jobs show|pause|cancel|resume|retry JOB_ID",
    ])
      expect(help).toContain(retained);
    for (const removed of [
      "discover ",
      "literature ",
      "complete ",
      "context ",
      "analysis ",
      "extraction ",
      "folders ",
      "filters ",
      "marks ",
      "tags ",
      "notes ",
      "attachments ",
      "processors ",
      "snapshot ",
      "proofread ",
      "usage ",
      "agents ",
      "operations ",
    ])
      expect(help).not.toContain(removed);
  });

  // Reached 2.6 s under Full (36/12) load, too close to the 5 s default.
  it("keeps backup create-if-absent and refuses unsafe target paths", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-cli-backup-"));
    const catalog = join(home, "catalog.sqlite");
    const backup = join(home, "catalog-copy.sqlite");
    const absent = join(home, "absent.sqlite");
    try {
      const app = await createApplication(home);
      await app.close();
      const catalogDigest = await digest(catalog);

      const relative = await runCli(
        ["storage", "backup", "--path", "catalog-copy.sqlite"],
        { home },
      );
      expect(relative.code).toBe(2);

      const selfCopy = await runCli(["storage", "backup", "--path", catalog], {
        home,
      });
      expect(selfCopy.code).not.toBe(0);
      expect(await digest(catalog)).toBe(catalogDigest);

      await writeFile(backup, "existing-backup-bytes");
      const existing = await runCli(["storage", "backup", "--path", backup], {
        home,
      });
      expect(existing.code).not.toBe(0);
      expect(await readFile(backup, "utf8")).toBe("existing-backup-bytes");
      await rm(backup, { force: true });

      const backed = await runCli(["storage", "backup", "--path", backup], {
        home,
      });
      expect(backed.code).toBe(0);
      expect(await digest(catalog)).toBe(catalogDigest);
      const backupDigest = await digest(backup);

      const missing = await runCli(
        ["storage", "restore-check", "--path", absent],
        { home },
      );
      expect(missing.code).not.toBe(0);
      expect(existsSync(absent)).toBe(false);
      expect(
        (
          await runCli(["storage", "restore-check", "--path", "missing"], {
            home,
          })
        ).code,
      ).toBe(2);
      const selfCheck = await runCli(
        ["storage", "restore-check", "--path", catalog],
        { home },
      );
      expect(selfCheck.code).not.toBe(0);
      const checked = await runCli(
        ["storage", "restore-check", "--path", backup],
        { home },
      );
      expect(checked.code).toBe(0);
      expect(await digest(backup)).toBe(backupDigest);
      expect(await digest(catalog)).toBe(catalogDigest);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);

  it("imports bibliographic metadata and exports the matching record through CLI", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-cli-import-"));
    const source = join(home, "records.bib");
    try {
      await writeFile(
        source,
        "@article{one, title={CLI paper}, author={Lovelace, Ada}, year={2026}, doi={10.1234/cli}}",
      );
      const beforeBytes = await readFile(source);
      const before = await stat(source);
      const imported = await runCli(
        ["import", "metadata", source, "--format", "bibtex"],
        { home },
      );
      expect(imported.code).toBe(0);
      expect(imported.value).toMatchObject({
        items: [{ disposition: "created" }],
      });
      expect(await readFile(source)).toEqual(beforeBytes);
      const after = await stat(source);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
      const raw: Buffer[] = [];
      const exported = await runCli(
        ["export", "metadata", "csl-json", "-", "--query", "CLI paper"],
        { home, stdoutBytes: (value) => raw.push(Buffer.from(value)) },
      );
      expect(exported.code).toBe(0);
      expect(JSON.parse(Buffer.concat(raw).toString())).toMatchObject([
        { title: "CLI paper", DOI: "10.1234/cli" },
      ]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("imports metadata from stdin and writes a raw bibliography to stdout", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-cli-pipes-"));
    const source = Buffer.from(
      "@article{pipe, title={Piped paper}, year={2026}, doi={10.1234/pipe}}",
    );
    try {
      const imported = await runCli(
        ["import", "metadata", "bibtex", "-", "--json"],
        { home, stdin: input(source) },
      );
      expect(imported.code).toBe(0);
      const raw: Buffer[] = [];
      const text: string[] = [];
      const exported = await runCli(
        ["export", "metadata", "csl-json", "-", "--query", "Piped"],
        {
          home,
          stdout: (value) => text.push(value),
          stdoutBytes: (value) => raw.push(Buffer.from(value)),
        },
      );
      expect(exported.code).toBe(0);
      expect(text).toEqual([]);
      expect(JSON.parse(Buffer.concat(raw).toString())).toMatchObject([
        { title: "Piped paper", DOI: "10.1234/pipe" },
      ]);
      await expect(
        runCli(
          ["export", "metadata", "csl-json", "-", "--query", "Piped", "--json"],
          { home },
        ),
      ).resolves.toMatchObject({ code: 2 });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("streams raw artifacts to stdout and rejects raw output with JSON mode", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-cli-artifact-"));
    const bytes = Buffer.from("%PDF-1.4\nsynthetic-cli-export\n%%EOF\n");
    const app = await createApplication(home);
    try {
      await app.database.putLiterature(FIXTURE_LITERATURE);
      const stage = await app.files.stage({ maxBytes: bytes.length });
      await stage.write(bytes);
      await app.files.publish(stage, "objects/cli.pdf");
      const asset = parseAsset({
        asset_id: id(700),
        sha256: await sha256(bytes),
        size_bytes: bytes.length,
        media_type: "application/pdf",
        path: "objects/cli.pdf",
      });
      await app.database.putLiteratureAsset({
        literature_asset_id: id(701),
        literature_id: FIXTURE_LITERATURE.literature_id,
        asset,
        role: "primary-pdf",
        source_url: null,
        provenance: {
          provenance_id: id(702),
          source_kind: "user",
          source_name: "cli-fixture",
          source_record_id: null,
          observed_at: "2026-09-11T00:00:00Z",
          input_sha256: asset.sha256,
          parameters_sha256: null,
        },
      });
    } finally {
      await app.close();
    }
    try {
      const raw: Buffer[] = [];
      const exported = await runCli(
        ["export", "pdf", FIXTURE_LITERATURE.literature_id, "-"],
        { home, stdoutBytes: (value) => raw.push(Buffer.from(value)) },
      );
      expect(exported.code).toBe(0);
      expect(Buffer.concat(raw)).toEqual(bytes);
      await expect(
        runCli(
          ["export", "pdf", FIXTURE_LITERATURE.literature_id, "-", "--json"],
          { home },
        ),
      ).resolves.toMatchObject({ code: 2 });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  // Reached 2.1 s under Full (36/12) load, too close to the 5 s default.
  it("exports metadata selected by meta literature and discovery run", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-cli-export-"));
    const source = join(home, "record.bib");
    const byMeta = join(home, "by-meta.bib");
    const byRun = join(home, "by-run.json");
    await writeFile(
      source,
      "@article{one, title={Selected paper}, year={2026}, doi={10.1234/selected}}",
    );
    try {
      const imported = await runCli(
        ["import", "metadata", source, "--format", "bibtex"],
        { home },
      );
      const literatureId = (
        imported.value as { items: readonly { literature_id: string }[] }
      ).items[0]!.literature_id;
      const app = await createApplication(home);
      let metaId: string;
      try {
        const detail = await app.library.detail(literatureId);
        metaId = detail.literature.meta_literature_id;
        await app.database.putDiscovery({
          run: {
            discovery_run_id: id(400),
            kind: "topic",
            status: "COMPLETED",
            started_at: "2026-09-11T00:00:00Z",
            query: "selected",
            year_from: null,
            year_to: null,
          },
          providers: [],
          source_results: [],
          results: [{ meta_literature_id: metaId }],
          topic_causes: [
            {
              meta_literature_id: metaId,
              metadata_observation_id:
                detail.metadata_observations[0]!.observation_id,
              actual_literature_id: literatureId,
            },
          ],
          citation_causes: [],
        });
      } finally {
        await app.close();
      }
      const metaResult = await runCli(
        [
          "export",
          "metadata",
          "bibtex",
          byMeta,
          "--meta-literature-id",
          metaId!,
        ],
        { home },
      );
      const runResult = await runCli(
        [
          "export",
          "metadata",
          "csl-json",
          byRun,
          "--discovery-run-id",
          id(400),
        ],
        { home },
      );
      expect(metaResult.value).toMatchObject({ exported: 1, path: byMeta });
      expect(runResult.value).toMatchObject({ exported: 1, path: byRun });
      expect(await readFile(byMeta, "utf8")).toContain("Selected paper");
      expect(JSON.parse(await readFile(byRun, "utf8"))).toHaveLength(1);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);

  it("dispatches configuration test through the read-only probe without Storage effects", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-cli-config-test-"));
    try {
      const parse = await runCli(["config", "test", "parse", "--json"], {
        home,
      });
      expect(parse.code).toBe(3);
      expect(parse.value).toMatchObject({
        owner: "parse",
        outcome: "blocked",
        reason: "parser-configuration-incomplete",
        network_performed: false,
        browser_launched: false,
        article_entitlement: "not-proven",
        persisted: false,
      });
      const browser = await runCli(
        ["config", "test", "browser", "model", "--json"],
        { home },
      );
      expect(browser.code).toBe(3);
      expect(browser.value).toMatchObject({
        owner: "browser-model",
        outcome: "skipped",
        reason: "browser-disabled",
      });
      // A probe never constructs the durable runtime or creates a catalog.
      expect(existsSync(join(home, "catalog.sqlite"))).toBe(false);
      expect(existsSync(join(home, "artifacts"))).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("retains offline ops, maintenance, archive, jobs, document parse, doctor and connection validation", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-cli-retained-"));
    try {
      const app = await createApplication(home);
      await app.close();

      expect(
        (await runCli(["storage", "inspect", "--json"], { home })).code,
      ).toBe(0);
      expect(
        (await runCli(["maintenance", "index-status", "--json"], { home }))
          .code,
      ).toBe(0);
      expect(
        (await runCli(["maintenance", "verify-catalog", "--json"], { home }))
          .code,
      ).toBe(0);
      expect(
        (await runCli(["archive", "stats", "--json"], { home })).code,
      ).toBe(0);
      expect(
        (await runCli(["archive", "issue-count", "--json"], { home })).code,
      ).toBe(0);
      const listed = await runCli(
        ["jobs", "list", "--request", "-", "--json"],
        {
          home,
          stdin: input(Buffer.from("{}")),
        },
      );
      expect(listed.code).toBe(0);
      expect(listed.value).toMatchObject({
        protocol_version: 1,
        result: { tasks: [] },
      });
      expect((await runCli(["config", "read", "--json"], { home })).code).toBe(
        0,
      );
      const doctor = await runCli(["doctor", "--json"], { home });
      expect([0, 3]).toContain(doctor.code);
      expect(doctor.value).toMatchObject({ schema_version: 1 });

      // Retained `document parse` reaches parser execution rather than rejecting as unknown command.
      const parseMissing = await runCli(
        [
          "document",
          "parse",
          "--literature-id",
          id(901),
          "--asset-id",
          id(902),
          "--asset-sha256",
          "a".repeat(64),
          "--json",
        ],
        { home },
      );
      expect(parseMissing.code).toBe(3);

      // Retained connection commands validate flags offline without starting servers.
      for (const invalidArgs of [
        ["mcp", "--unknown-flag"],
        ["browser", "session"],
        ["jobs", "runtime"],
      ])
        expect((await runCli(invalidArgs, { home })).code).toBe(2);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([
    [["discover", "topic"]],
    [["metadata", "lookup"]],
    [["sources", "statistics"]],
    [["complete", "pdf"]],
    [["literature", "search"]],
    [["literature", "show", id(1)]],
    [["literature", "counts", "--request", "-"]],
    [["literature", "trash", "count"]],
    [["document", "describe", id(1)]],
    [["document", "role", id(1)]],
    [["document", "publish-proofread", "--request", "-"]],
    [["context", "search"]],
    [["analysis", "prepare"]],
    [["extraction", "create"]],
    [["form-drafts", "preview"]],
    [["library", "batches"]],
    [["acquire-pdf", "preview"]],
    [["jobs", "create"]],
    [["jobs", "submit"]],
    [["jobs", "run", id(1)]],
    [["jobs", "create-request"]],
    [["jobs", "resolve"]],
    [["jobs", "progress", id(1)]],
    [["tags", "list"]],
    [["filters", "list"]],
    [["folders", "list"]],
    [["marks", "list"]],
    [["attachments", "list"]],
    [["notes", "list"]],
    [["processors", "list"]],
    [["snapshot", "list"]],
    [["proofread", "text"]],
    [["proofread", "decide"]],
    [["archive", "arrangement"]],
    [["archive", "arrangement-edit"]],
    [["usage", "estimate"]],
    [["agents", "sessions"]],
    [["operations", "history"]],
  ])(
    "rejects removed business command %j with unknown-command error",
    async (argv) => {
      const errors: string[] = [];
      const result = await runCli([...argv, "--json"], {
        home: "/unopened-synthetic-removed",
        stderr: (text) => errors.push(text),
      });
      expect(result.code).toBe(2);
      expect(errors.join("")).toBe('{"code":"invalid-command-input"}\n');
    },
  );

  it("rejects SCIRETRIEVER_HOME pointing elsewhere without touching files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-env-")),
      home = join(dir, "h"),
      other = join(dir, "o");
    try {
      vi.stubEnv("SCIRETRIEVER_HOME", other);
      let err = "";
      const o = { home, stdout: () => {}, stderr: (t: string) => (err += t) };
      expect((await runCli(["config", "status", "--json"], o)).code).toBe(2);
      expect(err).toMatch(/SCIRETRIEVER_HOME.*ADR 0025.*HOME=/u);
      expect(existsSync(home) || existsSync(other)).toBe(false);
      vi.stubEnv("SCIRETRIEVER_HOME", `${home}/`);
      expect((await runCli(["--help"], o)).code).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
