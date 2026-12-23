import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseLiterature, type AgentKeyTier } from "@sciretriever/contracts";
import { expect, vi } from "vitest";
import {
  createQueryApplication,
  type QueryApplication,
} from "../src/bootstrap/application.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { createMcpServer } from "../src/mcp/server.js";
import {
  MetadataProviderFailure,
  type RawItemSession,
} from "../src/metadata/ports.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import { archiveFixture, syntheticTextPagesPdf } from "./archive-fixture.js";

/** What an answer never holds: error codes, revisions, whole hashes. */
const INTERNALS =
  /[0-9a-f]{40}|-stale|-invalid|-unavailable|-failed|not-found|revision|undefined|NaN|\[object/u;
const session = (
  item: unknown,
  given: ReturnType<RawItemSession["convert_raw_item"]>,
): RawItemSession => {
  let left = true;
  return {
    pull_raw_item: () => {
      if (!left) return null;
      left = false;
      return { raw_item: item, source_exhausted_after: true };
    },
    convert_raw_item: () => given,
  };
};
const observed = (n: number, title: string, record: string) => ({
  ...{ source_type: null, source_type_mapping_version: null },
  observation_id: randomUUID(),
  provenance: {
    ...{ provenance_id: randomUUID(), source_kind: "metadata-provider" },
    ...{ source_name: "crossref", source_record_id: record },
    ...{ observed_at: "2026-09-11T00:00:00Z", parameters_sha256: null },
    input_sha256: String(n).padStart(64, "0"),
  },
  metadata: {
    ...FIXTURE_LITERATURE.metadata,
    title,
    identifiers: [{ namespace: "doi", value: `10.1000/out.${n}` }],
  },
  ...{ version_role: "published", version_links: [], declared_keywords: [] },
  ...{ reference_texts: [], reference_count: null, cited_by_count: null },
  asset_hints: [],
});

/** An Agent at a library of its own: real jobs, with only models, parser and sources faked. */
export async function agentWork(name: string) {
  const sources = { down: false },
    failing = () => {
      throw new MetadataProviderFailure({
        ...{ code: "metadata-timeout", reason: "Synthetic timeout." },
        ...{ action: "Retry.", retryable: false },
      });
    },
    found = [observed(1, "Magnetism of zigzag ribbons", "one")],
    relation = {
      observation_id: randomUUID(),
      provenance: found[0]!.provenance,
      citing: {
        record_id: null,
        identifiers: [{ namespace: "doi", value: "10.1000/out.2" }],
      },
      cited: {
        record_id: null,
        identifiers: [{ namespace: "doi", value: "10.1000/get.1" }],
      },
    };
  const e = await archiveFixture({
    offline: true,
    restoreRequestedTasks: true,
    doiLandingSource: {
      ...{ source_name: "doi-landing", ready: true },
      acquisition_stage: "public-web",
      discover: async () => [],
      download_candidate: failing,
    },
    metadata: {
      topic_search_ports: [
        {
          provider_name: "crossref",
          open_topic_search: () =>
            sources.down
              ? failing()
              : session(found[0], {
                  observations: found,
                  relations: [],
                } as never),
        },
        { provider_name: "openalex", open_topic_search: failing },
      ],
      reference_query_ports: [
        {
          provider_name: "crossref",
          open_reference_query: () =>
            session(relation, {
              observations: [],
              relations: [relation],
            } as never),
        },
      ],
      lookup_ports: [
        {
          provider_name: "crossref",
          open_lookup: () => {
            const target = observed(2, "A citing paper", "two");
            return session(target, {
              observations: [target],
              relations: [],
            } as never);
          },
        },
      ],
    },
  });
  const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
      readOnly: true,
    }),
    /** Answers as they were, for the receipt; written only when asked for. */
    answers: string[] = [];
  let n = 0,
    q: QueryApplication,
    client: Client,
    close: () => Promise<void>;
  const call = async (name: string, args: Record<string, unknown>) => {
    const reply = await client.callTool({ name, arguments: args }),
      text = (reply.content as { text?: string }[])
        .map((c) => c.text ?? "")
        .join("\n");
    answers.push(`### ${name} ${JSON.stringify(args)} [${w.tier}]\n${text}\n`);
    expect(text).not.toMatch(INTERNALS);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(32_000);
    return { error: reply.isError === true, text };
  };
  const get = (args: Record<string, unknown>) => call("get", args);
  const discover = (args: Record<string, unknown>) => call("discover", args);
  const run = (args: Record<string, unknown>) => call("process", args);
  const codeIn = ({ text }: { text: string }) =>
    /confirm: "([0-9a-f]{8})"/u.exec(text)?.[1];
  const jobIn = ({ text }: { text: string }) =>
    /任务 (processing-[0-9a-f]{32})/u.exec(text)?.[1] ?? "";
  const rows = (sql: string, ...values: string[]) =>
    db.prepare(sql).all(...values) as Record<string, string>[];
  const jobs = () => rows("SELECT job_id FROM execution_jobs").length;
  const level = (id: string) =>
    rows(
      "SELECT material_level FROM library_literature_states WHERE literature_id=?",
      id,
    )[0]?.material_level;
  const over = async (job: string) => {
    expect(job).not.toBe("");
    await vi.waitFor(
      () =>
        expect(
          rows("SELECT status FROM execution_jobs WHERE job_id=?", job)[0]!
            .status,
        ).toMatch(/completed|failed/u),
      { timeout: 90_000, interval: 100 },
    );
  };
  /** Nothing was begun and no model asked by what `work` does. */
  const nothing = async <T>(work: () => Promise<T>): Promise<T> => {
    const before = [jobs(), w.e.modelCalls, w.e.parseCalls],
      done = await work();
    expect([jobs(), w.e.modelCalls, w.e.parseCalls]).toEqual(before);
    return done;
  };
  const collect = (literature_ids: readonly string[]) =>
    executeMaintenance(w.e.app, "library-collect", {
      selector: { kind: "literatures", literature_ids },
    });
  const paper = async (pdf = "", more: Record<string, unknown> = {}) => {
    const it = parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: randomUUID(),
        meta_literature_id: randomUUID(),
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title: `Nanoribbon study ${++n}`,
          identifiers: [{ namespace: "doi", value: `10.1000/get.${n}` }],
          ...more,
        },
      }),
      { literature_id } = it;
    await w.e.app.database.putLiterature(it);
    if (pdf)
      await w.e.app.maintenance!.ingestPdf({
        literature_id,
        bytes: syntheticTextPagesPdf([pdf]),
      });
    await collect([literature_id]);
    return String(literature_id);
  };
  const folder = async (name: string, literature_ids: readonly string[]) => {
    const { folder_id } = (await executeMaintenance(w.e.app, "folders", {
      operation: "create",
      request: { name, parent_id: null },
    })) as { folder_id: string };
    await executeMaintenance(w.e.app, "folders", {
      operation: "add",
      request: { folder_id, literature_ids },
    });
  };
  const trash = (operation: "delete" | "restore", id: string) =>
    executeMaintenance(w.e.app, "library-trash", {
      operation,
      selector: { kind: "literatures", literature_ids: [id] },
    });
  const connect = async (): Promise<void> => {
    q = await createQueryApplication(w.e.home);
    const host = createMcpServer({
      home: w.e.home,
      maintenance: true,
      httpAccess: { actor: "mcp:web-key", key: () => ({ tier: w.tier }) },
      sharedApplications: true,
      applicationFactory: async () => w.e.app,
      queryFactory: async () => q,
    });
    client = new Client({ name: "get", version: "1" });
    const [one, other] = InMemoryTransport.createLinkedPair();
    await Promise.all([host.connect(other), client.connect(one)]);
    close = async () => {
      await client.close();
      await host.close();
      await q.close();
    };
  };

  const w = {
    ...{ e, sources },
    tier: "network-process" as AgentKeyTier,
    ...{ call, get, discover, run, codeIn, jobIn, rows, jobs, level, over },
    ...{ nothing, collect, paper, folder, trash },
    client: () => client,
    /** The service stops, and starts with whatever is configured now. */
    async restart(changed = (config: string) => config) {
      await close();
      const file = join(e.home, ".sciretriever", "config.toml");
      writeFileSync(file, changed(readFileSync(file, "utf8")));
      await e.reopen();
      await connect();
    },
    async close() {
      const out = process.env.SCIRETRIEVER_ANSWERS;
      if (out) {
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, `${name}.txt`), answers.join("\n"));
      }
      await close();
      db.close();
      await e.close();
    },
  };
  await connect();
  return w;
}
