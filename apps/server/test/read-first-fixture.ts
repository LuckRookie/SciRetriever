import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { parseLiterature, sha256, type AssetId } from "@sciretriever/contracts";
import { vi } from "vitest";
import {
  createQueryApplication,
  type QueryApplication,
} from "../src/bootstrap/application.js";
import { executeQuery } from "../src/entry/query-operations.js";
import { createTaskOperations } from "../src/entry/task-operations.js";
import { ParsingFailure } from "../src/parsing/ports.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import { archiveFixture, syntheticTextPagesPdf } from "./archive-fixture.js";
import { rawParserFixture } from "./raw-parser-fixture.js";

// Papers before a model and a parse service that are fakes (spec 9.11).
export type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Fixture = Awaited<ReturnType<typeof archiveFixture>>;
type Units = readonly { id: string; text: string }[];

/** Paragraphs long enough that a batch of 3,000 code points holds two. */
const paragraph = (name: string, n: number) =>
  `Paragraph ${n} of ${name} says that ` +
  `the measured spectrum stays stable in water. `.repeat(28).trim();
const textOf = (name: string, paragraphs = 6) =>
  `# Study of ${name}\n\n` +
  Array.from({ length: paragraphs }, (_, i) => paragraph(name, i + 1)).join(
    "\n\n",
  ) +
  `\n\n# References\n\n[1] A synthetic reference of ${name}.\n`;
export const answer = (units: Units) => ({
  translations: units.map((u) => ({
    id: u.id,
    translation: `译文：${u.text}`,
  })),
});
/** A door that is shut until opened; the library opens all when it closes. */
const doors = new Set<() => void>();
export function door() {
  let open!: () => void;
  const through = new Promise<void>((resolve) => {
    open = resolve;
  });
  doors.add(open);
  return { open, through };
}
/** Whether a batch holds this paragraph: requests of one paper arrive in any order. */
export const holds = (units: Units, n: number) =>
  units.some((u) => u.text.startsWith(`Paragraph ${n} `));
export const until = (condition: () => unknown) =>
  vi.waitFor(
    async () => {
      if (!(await condition())) throw new Error("not yet");
    },
    { timeout: 30_000, interval: 20 },
  );

/** Several papers, each with a text of its own, before a parse service that can go away. */
export async function library(
  count: number,
  options: Parameters<typeof archiveFixture>[0] = {},
) {
  const service = {
      up: true,
      parses: 0,
      failAfter: Infinity,
      /** Requests that found it down. */
      refused: 0,
      /** The PDF that brings it down for a moment, and how often it did. */
      breaking: "",
      broken: 0,
    },
    texts = new Map<string, string>(),
    parser = rawParserFixture({
      parse: async (request) => {
        if (service.parses >= service.failAfter) service.up = false;
        if (!service.up) {
          service.refused++;
          throw new ParsingFailure("parser-unavailable");
        }
        if (request.source_asset_id === service.breaking) {
          service.broken++;
          service.up = false;
          setTimeout(() => (service.up = true), 30);
          throw new ParsingFailure("parser-unavailable", undefined, true);
        }
        service.parses++;
        const bytes = Buffer.from(texts.get(request.source_asset_id)!);
        return {
          source_asset_id: request.source_asset_id,
          source_sha256: request.source_sha256,
          page_count: 1,
          markdown: {
            artifact: {
              sha256: await sha256(bytes),
              byte_size: bytes.length,
              media_type: "text/markdown",
            },
            bytes,
          },
          resources: [],
          provenance: null as never,
        };
      },
    });
  const e = await archiveFixture({
      offline: true,
      draft_first: true,
      rawParser: parser,
      parserReachability: {
        reachable: async () => service.up,
        ask_every_ms: 50,
      },
      ...options,
    }),
    ids: string[] = [];
  for (let n = 0; n < count; n++) {
    let id = e.id as string,
      asset = e.asset.asset_id as AssetId;
    if (n) {
      const paper = parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: randomUUID(),
        meta_literature_id: randomUUID(),
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title: `Study of paper ${n + 1}`,
          identifiers: [{ namespace: "doi", value: `10.1000/first.${n}` }],
        },
      });
      id = paper.literature_id;
      await e.app.database.putLiterature(paper);
      await e.app.maintenance!.ingestPdf({
        literature_id: id,
        bytes: syntheticTextPagesPdf([`Paper ${n + 1}`]),
      });
      asset = (await e.app.library.detail(paper.literature_id)).primary_pdf!
        .asset.asset_id;
    }
    ids.push(id);
    texts.set(asset, textOf(`paper ${n + 1}`));
  }
  const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
      readOnly: true,
    }),
    query = await createQueryApplication(e.home, {
      translating: e.app.translating,
    }),
    tasks = createTaskOperations(e.app)!;
  return {
    e,
    ids,
    texts,
    service,
    db,
    query,
    tasks,
    rows: (sql: string, ...given: string[]) =>
      db.prepare(sql).all(...given) as Loose[],
    begin: async (literature_ids: readonly string[] = ids, key = "read") => {
      const job = (await tasks.create({
        kind: "parse-documents",
        idempotency_key: key,
        selector: { kind: "literatures", literature_ids },
        translate: { target_language: "zh-Hans" },
      })) as { job_id: string };
      await tasks.start(job.job_id);
      return job.job_id;
    },
    task: (job: string) => tasks.read(job) as Promise<Loose>,
    ended: (job: string) =>
      until(async () =>
        ["completed", "failed"].includes(
          ((await tasks.read(job)) as Loose).job.status,
        ),
      ),
    async close() {
      for (const open of doors) open();
      doors.clear();
      db.close();
      await query.close();
      await e.close();
    },
  };
}
export const main = async (e: Fixture, id: string) =>
  (await e.app.archive.status(id)).parts.find((p) => p.part === "main")!;
export const read = async (
  q: QueryApplication,
  document_version_id: string,
) => {
  const ask = (operation: string, more: Loose = {}) =>
      executeQuery(q, operation as never, {
        document_version_id,
        ...more,
      }) as Promise<Loose>,
    { segments } = await ask("document-segments", {
      section_id: null,
      limit: 200,
      cursor: null,
    }),
    slice = (text?: string) =>
      ask("document-slice", {
        selector: {
          kind: "range",
          start_utf8: 0,
          end_utf8: segments.at(-1).end_utf8,
        },
        max_bytes: 65536,
        continuation: null,
        ...(text ? { text } : {}),
      });
  return {
    describe: await ask("document-describe"),
    units: await ask("document-translation", {
      section_id: null,
      limit: 200,
      cursor: null,
    }),
    original: await slice(),
    slice,
  };
};
