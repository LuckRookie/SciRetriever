import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseMetadataObservation } from "@sciretriever/contracts";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import type { RawItemSession } from "../src/metadata/ports.js";
import { METADATA_SEGMENT_ITEMS } from "../src/storage/sqlite/worker.js";

const observation = parseMetadataObservation({
  source_type: null,
  source_type_mapping_version: null,
  observation_id: "00000000-0000-4000-8f00-000000000001",
  provenance: {
    provenance_id: "00000000-0000-4000-8f00-000000000002",
    source_kind: "metadata-provider",
    source_name: "fixture",
    source_record_id: "fixture-1",
    observed_at: "2026-09-11T00:00:00Z",
    input_sha256:
      "0000000000000000000000000000000000000000000000000000000000000001",
    parameters_sha256: null,
  },
  metadata: {
    title: "Discovery fixture",
    authors: [],
    abstract: null,
    publication_date: "2026-01-01",
    publication_year: 2026,
    publication_form: "journal-article" as const,
    article_kind: null,
    language: "en",
    venue: "Fixture Journal",
    publisher: null,
    volume: null,
    issue: null,
    pages: null,
    identifiers: [{ namespace: "doi", value: "10.1000/discovery-fixture" }],
    keywords: [],
  },
  version_role: "published",
  version_links: [],
  declared_keywords: [],
  reference_texts: [],
  reference_count: null,
  cited_by_count: null,
  asset_hints: [],
});

const session = (): RawItemSession => {
  let delivered = false;
  return {
    pull_raw_item: () => {
      if (delivered) return null;
      delivered = true;
      return { raw_item: observation, source_exhausted_after: true };
    },
    convert_raw_item: () => ({ observations: [observation], relations: [] }),
  };
};

describe("topic discovery migration slice", () => {
  it("publishes provider outcomes, identity causes and a durable run", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-discovery-"));
    const application = await createApplication(home, {
      metadata: {
        topic_search_ports: [
          {
            provider_name: "fixture",
            open_topic_search: () => session(),
          },
        ],
      },
    });
    try {
      const report = await application.discovery.run({
        origin: "cli",
        query: "  retrieval ",
        year_from: 2020,
        year_to: 2026,
        providers: [{ provider_name: "fixture", scan_limit: 5 }],
      });
      expect(report.status).toBe("COMPLETED");
      expect(report.accepted_count).toBe(1);
      expect(report.matched_count).toBe(0);
      const durable = await application.database.getDiscovery(
        report.discovery_run_id,
      );
      expect(durable?.run).toMatchObject({
        kind: "topic",
        status: "COMPLETED",
        query: "retrieval",
      });
      expect(durable?.results).toHaveLength(1);
      expect(durable?.topic_causes).toHaveLength(1);
      expect(
        (await application.database.snapshotCounts()).tables.discovery_runs,
      ).toBe(1);

      const partial = await application.discovery.run({
        origin: "cli",
        query: "retrieval",
        providers: [
          { provider_name: "unavailable-fixture", scan_limit: 2 },
          { provider_name: "fixture", scan_limit: 5 },
        ],
      });
      expect(partial).toMatchObject({
        status: "PARTIAL",
        accepted_count: 0,
        matched_count: 1,
        source_results: [
          { provider_name: "unavailable-fixture", outcome: "FAILED" },
          { provider_name: "fixture", outcome: "EXHAUSTED" },
        ],
      });
      const durablePartial = await application.database.getDiscovery(
        partial.discovery_run_id,
      );
      expect(durablePartial?.run.status).toBe("PARTIAL");
      expect(durablePartial?.results).toHaveLength(1);
      expect(durablePartial?.topic_causes).toHaveLength(1);
      expect(
        await application.database.findLiteratureByIdentifiers([
          { namespace: "doi", value: "10.1000/discovery-fixture" },
        ]),
      ).toHaveLength(1);
    } finally {
      await application.close();
    }
  });
});

it("keeps provider date variants outside the requested normalized publication year out of topic results", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-topic-year-"));
  const app = await createApplication(home, {
    metadata: {
      topic_search_ports: [
        { provider_name: "fixture", open_topic_search: () => session() },
      ],
    },
  });
  try {
    const report = await app.discovery.run({
      origin: "cli",
      query: "retrieval",
      year_to: 2025,
      providers: [{ provider_name: "fixture", scan_limit: 5 }],
    });
    expect(report.accepted_count).toBe(0);
    expect(report.source_results[0]!.outcome).toBe("EXHAUSTED");
    expect(
      (await app.database.getDiscovery(report.discovery_run_id))!.results,
    ).toHaveLength(0);
  } finally {
    await app.close();
  }
});

function makeTopicObservation(index: number, runTag = "r1") {
  const n = String(index).padStart(12, "0");
  const tagHex = runTag === "r1" ? "1" : runTag === "r2" ? "2" : "3";
  return parseMetadataObservation({
    source_type: null,
    source_type_mapping_version: null,
    observation_id: `00000000-0000-4000-8f0${tagHex}-${n}`,
    provenance: {
      provenance_id: `00000000-0000-4000-9f0${tagHex}-${n}`,
      source_kind: "metadata-provider",
      source_name: "fixture",
      source_record_id: `fixture-${runTag}-${index}`,
      observed_at: "2026-09-11T00:00:00Z",
      input_sha256: `${tagHex}${String(index).padStart(63, "0")}`,
      parameters_sha256: null,
    },
    metadata: {
      title: `Segmented topic paper ${index}`,
      authors: [],
      abstract: null,
      publication_date: "2026-01-01",
      publication_year: 2026,
      publication_form: "journal-article" as const,
      article_kind: null,
      language: "en",
      venue: "Fixture Journal",
      publisher: null,
      volume: null,
      issue: null,
      pages: null,
      identifiers: [
        { namespace: "doi", value: `10.1000/segmented-topic-${index}` },
      ],
      keywords: [],
    },
    version_role: "published",
    version_links: [],
    declared_keywords: [],
    reference_texts: [],
    reference_count: null,
    cited_by_count: null,
    asset_hints: [],
  });
}

function batchSession(
  items: readonly ReturnType<typeof parseMetadataObservation>[],
): RawItemSession {
  let cursor = 0;
  return {
    pull_raw_item: () => {
      if (cursor >= items.length) return null;
      const raw_item = items[cursor++]!;
      return { raw_item, source_exhausted_after: cursor >= items.length };
    },
    convert_raw_item: (raw) => ({
      observations: [raw as ReturnType<typeof parseMetadataObservation>],
      relations: [],
    }),
  };
}

describe("topic discovery segmented registration (2-B22)", () => {
  it("registers over-one-segment results across multiple short write transactions and yields the write permit between segments", async () => {
    const total = METADATA_SEGMENT_ITEMS + 32;
    const items = Array.from({ length: total }, (_, i) =>
      makeTopicObservation(i + 1, "r1"),
    );
    const home = await mkdtemp(join(tmpdir(), "sciretriever-topic-seg-"));
    const app = await createApplication(home, {
      metadata: {
        topic_search_ports: [
          {
            provider_name: "fixture",
            open_topic_search: () => batchSession(items),
          },
        ],
      },
      indexRefreshIntervalMs: null,
    });
    try {
      const putDiscoverySpy = vi.spyOn(app.database, "putDiscovery");
      const origSegment = app.database.writeMetadataSegment.bind(app.database);
      const origWriteRun = app.writes.run.bind(app.writes);
      let segmentCalls = 0;
      let permitAcquires = 0;
      let competingRanBeforeSegment: number | null = null;
      let competingWrite: Promise<void> | null = null;
      vi.spyOn(app.writes, "run").mockImplementation((work, signal) => {
        permitAcquires++;
        return origWriteRun(work, signal);
      });
      vi.spyOn(app.database, "writeMetadataSegment").mockImplementation(
        async (write, signal) => {
          const callNo = ++segmentCalls;
          // While the first cause segment holds the write permit, queue an
          // independent foreground write and prove it runs before the final segment.
          if (callNo === 2) {
            return origSegment(async (expired) => {
              competingWrite = app.writes.run(async () => {
                competingRanBeforeSegment = segmentCalls;
              });
              return write(expired);
            }, signal);
          }
          return origSegment(write, signal);
        },
      );

      const report = await app.discovery.run({
        origin: "cli",
        query: "segmented retrieval",
        providers: [{ provider_name: "fixture", scan_limit: total + 10 }],
      });
      await competingWrite;

      expect(putDiscoverySpy).not.toHaveBeenCalled();
      // At least: 1 start + 2 cause segments (> METADATA_SEGMENT_ITEMS) + 1 finish.
      expect(segmentCalls).toBeGreaterThanOrEqual(4);
      expect(permitAcquires).toBeGreaterThanOrEqual(4);
      // The competing writer obtained the write permit before the final segment completed.
      expect(competingRanBeforeSegment).not.toBeNull();
      expect(competingRanBeforeSegment!).toBeLessThan(segmentCalls);

      expect(report.status).toBe("COMPLETED");
      expect(report.accepted_count).toBe(total);
      expect(report.matched_count).toBe(0);
      const durable = await app.database.getDiscovery(report.discovery_run_id);
      expect(durable?.run.status).toBe("COMPLETED");
      expect(durable?.results).toHaveLength(total);
      expect(durable?.topic_causes).toHaveLength(total);
      const page = await app.library.search({
        query: { discovery_run_ids: [report.discovery_run_id] },
        limit: total + 10,
      });
      expect(page.total_count).toBe(total);
      expect(page.items).toHaveLength(total);
    } finally {
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);

  it("isolates half-written segments while running and after cancellation so readers see only the previous complete round until rerun completes", async () => {
    const round1Items = Array.from({ length: 5 }, (_, i) =>
      makeTopicObservation(i + 1, "r1"),
    );
    const total = METADATA_SEGMENT_ITEMS + 32;
    let currentItems: readonly ReturnType<typeof parseMetadataObservation>[] =
      round1Items;
    const home = await mkdtemp(join(tmpdir(), "sciretriever-topic-cancel-"));
    const app = await createApplication(home, {
      metadata: {
        topic_search_ports: [
          {
            provider_name: "fixture",
            open_topic_search: () => batchSession(currentItems),
          },
        ],
      },
      indexRefreshIntervalMs: null,
    });
    const reader = await createQueryApplication(home);
    try {
      // Round 1 completes normally.
      const round1 = await app.discovery.run({
        origin: "cli",
        query: "spectroscopy",
        providers: [{ provider_name: "fixture", scan_limit: 10 }],
      });
      expect(round1.status).toBe("COMPLETED");
      const r1Page = await reader.query!.search({
        query: { discovery_run_ids: [round1.discovery_run_id] },
        limit: 20,
      });
      expect(r1Page.total_count).toBe(5);
      const firstLitId = r1Page.items[0]!.literature.literature_id;
      expect(r1Page.items[0]!.discovery_origin).toEqual({
        kind: "topic",
        intake_batch_id: round1.intake_batch_id,
      });

      // Round 2 starts with > 1 segment, commits segment 1, then pauses before segment 2.
      currentItems = Array.from({ length: total }, (_, i) =>
        makeTopicObservation(i + 1, "r2"),
      );
      const abort = new AbortController();
      let seg1Done!: () => void;
      const reachedPause = new Promise<void>((resolve) => {
        seg1Done = resolve;
      });
      let resumeRound2!: () => void;
      const waitResume = new Promise<void>((resolve) => {
        resumeRound2 = resolve;
      });
      const origSegment = app.database.writeMetadataSegment.bind(app.database);
      let round2Segments = 0;
      const spy = vi
        .spyOn(app.database, "writeMetadataSegment")
        .mockImplementation(async (write, signal) => {
          round2Segments++;
          if (round2Segments === 3) {
            seg1Done();
            await waitResume;
          }
          return origSegment(write, signal);
        });

      const running2 = app.discovery.run({
        origin: "cli",
        query: "spectroscopy",
        providers: [{ provider_name: "fixture", scan_limit: total + 10 }],
        signal: abort.signal,
      });
      await reachedPause;

      // Inspect raw DB to confirm Round 2 really committed segment 1 under RUNNING.
      const raw = new DatabaseSync(join(home, "catalog.sqlite"), {
        readOnly: true,
      });
      let run2Id: string;
      try {
        const runningRow = raw
          .prepare(
            "SELECT discovery_run_id,status FROM discovery_runs WHERE kind='topic' AND status='RUNNING'",
          )
          .get() as { discovery_run_id: string; status: string } | undefined;
        expect(runningRow?.status).toBe("RUNNING");
        run2Id = runningRow!.discovery_run_id;
        const stagedCount = Number(
          (
            raw
              .prepare(
                "SELECT count(*) AS n FROM topic_discovery_causes WHERE discovery_run_id=?",
              )
              .get(run2Id) as { n: number }
          ).n,
        );
        expect(stagedCount).toBeGreaterThan(0);
        expect(stagedCount).toBeLessThan(total);
        expect(stagedCount).toBeLessThanOrEqual(METADATA_SEGMENT_ITEMS);
      } finally {
        raw.close();
      }

      // While Round 2 is RUNNING: readers see ZERO half-written results from Round 2
      // and still see the complete Round 1.
      const runningDiscovery = await app.database.getDiscovery(run2Id);
      expect(runningDiscovery?.run.status).toBe("RUNNING");
      expect(runningDiscovery?.results).toEqual([]);
      expect(runningDiscovery?.topic_causes).toEqual([]);
      expect(
        (
          await reader.query!.search({
            query: { discovery_run_ids: [run2Id] },
          })
        ).total_count,
      ).toBe(0);
      expect(
        (
          await reader.query!.search({
            query: { discovery_run_ids: [round1.discovery_run_id] },
          })
        ).total_count,
      ).toBe(5);
      const r1During = await reader.query!.search({
        query: { discovery_run_ids: [round1.discovery_run_id] },
      });
      const paperDuring = r1During.items.find(
        (item) => item.literature.literature_id === firstLitId,
      );
      expect(paperDuring?.discovery_origin).toEqual({
        kind: "topic",
        intake_batch_id: round1.intake_batch_id,
      });

      // Cancel Round 2 mid-way and let it settle as INTERRUPTED.
      abort.abort();
      resumeRound2();
      const round2 = await running2;
      spy.mockRestore();
      expect(round2.discovery_run_id).toBe(run2Id);
      expect(round2.status).toBe("INTERRUPTED");

      // After cancellation: readers STILL see only Round 1, never Round 2's partial segment.
      const cancelledDiscovery = await app.database.getDiscovery(run2Id);
      expect(cancelledDiscovery?.run.status).toBe("INTERRUPTED");
      expect(cancelledDiscovery?.results).toEqual([]);
      expect(cancelledDiscovery?.topic_causes).toEqual([]);
      expect(
        (
          await reader.query!.search({
            query: { discovery_run_ids: [run2Id] },
          })
        ).total_count,
      ).toBe(0);
      const r1AfterCancel = await reader.query!.search({
        query: { discovery_run_ids: [round1.discovery_run_id] },
      });
      expect(r1AfterCancel.total_count).toBe(5);
      expect(
        r1AfterCancel.items.find(
          (item) => item.literature.literature_id === firstLitId,
        )?.discovery_origin,
      ).toEqual({
        kind: "topic",
        intake_batch_id: round1.intake_batch_id,
      });
      const snapAfterCancel = await app.database.librarySnapshot(
        null,
        [],
        false,
        [firstLitId],
      );
      expect(snapAfterCancel[0]?.discovery_run_ids).toEqual([
        round1.discovery_run_id,
      ]);

      // Round 3 reruns cleanly and produces a complete new round.
      currentItems = Array.from({ length: total }, (_, i) =>
        makeTopicObservation(i + 1, "r3"),
      );
      const round3 = await app.discovery.run({
        origin: "cli",
        query: "spectroscopy",
        providers: [{ provider_name: "fixture", scan_limit: total + 10 }],
      });
      expect(round3.status).toBe("COMPLETED");
      expect(round3.accepted_count + round3.matched_count).toBe(total);
      const durable3 = await app.database.getDiscovery(round3.discovery_run_id);
      expect(durable3?.run.status).toBe("COMPLETED");
      expect(durable3?.results).toHaveLength(total);
      expect(durable3?.topic_causes).toHaveLength(total);
      const r3Page = await reader.query!.search({
        query: { discovery_run_ids: [round3.discovery_run_id] },
        limit: total + 10,
      });
      expect(r3Page.total_count).toBe(total);
      expect(r3Page.items).toHaveLength(total);
      expect(
        r3Page.items.find(
          (item) => item.literature.literature_id === firstLitId,
        )?.discovery_origin,
      ).toEqual({
        kind: "topic",
        intake_batch_id: round3.intake_batch_id,
      });
      // Cancelled Round 2 remains isolated.
      expect(
        (
          await reader.query!.search({
            query: { discovery_run_ids: [run2Id] },
          })
        ).total_count,
      ).toBe(0);
    } finally {
      await reader.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);
});
