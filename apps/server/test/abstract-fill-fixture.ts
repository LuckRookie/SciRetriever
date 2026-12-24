import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_METADATA,
  parseMetadataObservation,
} from "@sciretriever/contracts";
import { afterEach, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { createMcpServer } from "../src/mcp/server.js";
import { MetadataProviderFailure } from "../src/metadata/ports.js";
import { openAlexAbstracts } from "../src/providers/openalex/abstracts.js";
import { semanticScholarAbstracts } from "../src/providers/semantic-scholar/abstracts.js";

export const MINUTE = 60_000;
export const refused = (
  code: string,
  retry_after_ms?: number,
  retryable = code !== "metadata-provider-http",
) =>
  new MetadataProviderFailure(
    {
      ...{ code, reason: "Refused by the fixture.", action: "Wait." },
      retryable,
    },
    retry_after_ms === undefined ? {} : { retry_after_ms },
  );
export const inverted = (text: string) => {
  const index: Record<string, number[]> = {};
  text.split(" ").forEach((word, at) => (index[word] ??= []).push(at));
  return index;
};

/** The two sources as they answer over HTTP, knowing only what they are given. */
function sources() {
  const s = {
    /** Several texts are several works with one number. */
    openalex: new Map<string, string | readonly string[]>(),
    scholar: new Map<string, string>(),
    asked: [] as { source: string; values: string[] }[],
    /** Runs before each answer; may throw, or stop the task. */
    before: undefined as
      | ((nth: number, source: string, values: readonly string[]) => unknown)
      | undefined,
  };
  const take = async (source: string, values: string[]) => {
    s.asked.push({ source, values });
    await s.before?.(s.asked.length, source, values);
    return values;
  };
  const openalex = {
    async request(url: string) {
      const filter = new URL(url).searchParams.get("filter")!,
        [, kind, list] = /^(\w+):(.*)$/u.exec(filter)!,
        values = await take("openalex", list!.split("|"));
      // Backwards, each DOI spelled as the publisher does, and some unknown.
      const works = values.reverse().flatMap((value) =>
        [s.openalex.get(value) ?? []].flat().map((text, copy) => ({
          id: `https://openalex.org/${kind === "openalex" ? value.toUpperCase() : `W${1000 + [...s.openalex.keys()].indexOf(value) + copy * 100_000}`}`,
          doi: kind === "doi" ? `https://doi.org/${value.toUpperCase()}` : null,
          ids: {},
          abstract_inverted_index: text ? inverted(text) : null,
        })),
      );
      return { meta: { count: works.length }, results: works.slice(0, 100) };
    },
  };
  const scholar = {
    async request(_url: string, options?: { readonly body?: unknown }) {
      const { ids } = options!.body as { ids: string[] },
        values = await take("semantic-scholar", ids);
      return values
        .map((value) => {
          const doi = value.replace("DOI:", ""),
            text = s.scholar.get(doi);
          return text === undefined
            ? null
            : {
                paperId: `s2-${doi}`,
                externalIds: { DOI: doi.toUpperCase() },
                abstract: text || null,
              };
        })
        .reverse();
    },
  };
  return { s, openalex, scholar };
}

class Clock {
  time = Date.parse("2026-12-24T10:00:00Z");
  readonly waits: number[] = [];
  now = () => this.time;
  wait(ms: number, signal?: AbortSignal) {
    this.waits.push(ms);
    this.time += ms;
    signal?.throwIfAborted();
    return Promise.resolve();
  }
}

const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

export async function library() {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-abstracts-")),
    { s, openalex, scholar } = sources(),
    clock = new Clock(),
    lookup = (provider_name: string) => ({
      provider_name,
      open_lookup: () => {
        throw new Error("nothing is looked up one by one");
      },
    }),
    open = () =>
      createApplication(home, {
        metadata: {
          lookup_ports: [lookup("openalex"), lookup("semantic-scholar")],
          abstract_ports: [
            openAlexAbstracts(openalex, "https://api.openalex.test"),
            semanticScholarAbstracts(scholar, "https://s2.test/graph/v1"),
          ],
        },
        citationClock: clock,
        indexRefreshIntervalMs: null,
        browserHost: () => null,
      });
  closing.push(() => rm(home, { recursive: true, force: true }));
  const l = {
    ...{ home, s, clock, app: await open() },
    async restart() {
      await l.app.close();
      l.app = await open();
    },
    /** A candidate, as a topic search brings it: no abstract. */
    async paper(
      name: string,
      more: Partial<typeof EMPTY_METADATA> = {},
      source = { name: "crossref", record: name },
      days_ago = 3,
    ) {
      const decision = await l.app.identity.observe(
        parseMetadataObservation({
          ...{ source_type: null, source_type_mapping_version: null },
          observation_id: randomUUID(),
          provenance: {
            ...{
              provenance_id: randomUUID(),
              source_kind: "metadata-provider",
            },
            ...{ source_name: source.name, source_record_id: source.record },
            ...{
              observed_at: new Date(
                Date.now() - days_ago * 86_400_000,
              ).toISOString(),
              parameters_sha256: null,
            },
            input_sha256: "a".repeat(64),
          },
          metadata: {
            ...EMPTY_METADATA,
            title: `Paper ${name}`,
            venue: "Journal",
            identifiers: [{ namespace: "doi", value: `10.5555/${name}` }],
            ...more,
          },
          ...{ version_role: "published", version_links: [] },
          ...{ reference_count: null, cited_by_count: null },
          ...{ declared_keywords: [], reference_texts: [], asset_hints: [] },
        }),
      );
      if (decision.disposition !== "accepted") throw new Error(decision.reason);
      return decision.literature_id;
    },
    metadata: async (id: string) =>
      (await l.app.library.detail(id)).literature.metadata,
    fill: (request: Record<string, unknown>) =>
      executeMaintenance(l.app, "abstract-fill", request) as ReturnType<
        typeof l.app.abstracts.submit
      >,
    async ended(job: string | null) {
      expect(job).toEqual(expect.any(String));
      return vi.waitFor(async () => {
        const task = await l.app.processingTasks!.read(job!);
        expect(["queued", "running"]).not.toContain(task.job.status);
        return task;
      });
    },
  };
  closing.push(() => l.app.close());
  return l;
}
export const all = { scope: { kind: "candidates" } };

/** An Agent at this library: what it is told by a tool, in plain words. */
export async function agent(l: Awaited<ReturnType<typeof library>>) {
  const query = await createQueryApplication(l.home),
    server = createMcpServer({
      ...{ home: l.home, maintenance: true, sharedApplications: true },
      applicationFactory: async () => l.app,
      queryFactory: async () => query,
    }),
    client = new Client({ name: "abstracts", version: "1" }),
    [one, other] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(other), client.connect(one)]);
  closing.push(async () => {
    await client.close();
    await server.close();
    await query.close();
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const { content } = await client.callTool({ name, arguments: args }),
      text = (content as { text: string }[]).map((c) => c.text).join("\n");
    if (process.env.SCIRETRIEVER_ANSWERS)
      console.log(`### ${name} ${JSON.stringify(args)}\n${text}\n`);
    expect(text).not.toMatch(/undefined|NaN|metadata-provider|abstract-fill/u);
    return text;
  };
  return call;
}
