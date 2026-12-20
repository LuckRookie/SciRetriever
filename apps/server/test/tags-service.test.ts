import { expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import {
  parseLibrarySearchRequest,
  parseTag,
  type TagAssignment,
} from "@sciretriever/contracts";
import { tagFixture, topicDraft } from "./tag-fixture.js";
import type { TagModel } from "../src/tags/service.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
const usage = { calls: 1, input_tokens: 20, output_tokens: 10 };
// Reached 2.1 s under Full (36/12) load, too close to the 5 s default.
it("uses two model steps, requires candidate rejection and corrected evidence, and reuses an existing alias", async () => {
  const calls: string[] = [];
  let observedCoverage: unknown;
  const model: TagModel = {
    identity: "a".repeat(64),
    async run(task, input) {
      calls.push(task);
      const v = input as {
        fragments?: { segment_id: string }[];
        topics?: { candidates: { tag_id: string }[] }[];
        coverage?: unknown;
      };
      if (task === "topics") observedCoverage = v.coverage;
      if (task === "select")
        for (const candidate of v.topics![0]!.candidates)
          expect(() => parseTag(candidate)).not.toThrow();
      return {
        value:
          task === "topics"
            ? {
                topics: [
                  {
                    name: "Photoredox",
                    reason: "Main topic",
                    segment_ids: [v.fragments![0]!.segment_id],
                  },
                ],
              }
            : {
                choices: [
                  {
                    topic_index: 0,
                    tag_id: v.topics![0]!.candidates[0]?.tag_id ?? null,
                    create: v.topics![0]!.candidates.length
                      ? null
                      : topicDraft("Photoredox"),
                    rejected_candidates: [],
                  },
                ],
              },
        usage,
      };
    },
  };
  const e = await tagFixture(model);
  try {
    // The fixture supplied a PDF. Start the tag test with an uncollected
    // paper to model an automatic acquisition from discovery.
    const catalog = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      // The application may still be writing (CI saw "database is locked").
      catalog.exec("PRAGMA busy_timeout=5000");
      catalog
        .prepare("DELETE FROM library_collected WHERE literature_id=?")
        .run(e.id);
    } finally {
      catalog.close();
    }
    const first = await e.tags.build(e.request);
    expect((await e.app.library.detail(e.id)).collected).toBe(false);
    expect(first.input_coverage).toEqual({
      document_version_id: e.doc.document_version_id,
      annotation_id: e.annotation.annotation_id,
      ...(observedCoverage as object),
    });
    expect(first.input_coverage.truncated).toBe(false);
    expect(first.input_coverage.included_segment_ids.length).toBeGreaterThan(0);
    expect(first.usage).toEqual({
      calls: 2,
      input_tokens: 40,
      output_tokens: 20,
    });
    expect(first.created_tags).toBe(1);
    expect(first.assignment.items).toHaveLength(1);
    const second = await e.tags.build(e.request);
    expect(second.created_tags).toBe(0);
    expect(second.assignment.items[0]!.tag_id).toBe(
      first.assignment.items[0]!.tag_id,
    );
    expect(calls).toEqual(["topics", "select", "topics", "select"]);
    await expect(
      e.tags.assign({
        literature_id: e.id,
        items: [
          {
            ...second.assignment.items[0],
            evidence: [
              {
                document_version_id: e.doc.document_version_id,
                segment_ids: ["forged"],
              },
            ],
          },
        ],
        expected_revision: second.assignment.revision,
        expected_version: (await e.tags.state()).version,
        reason: "Invalid evidence",
        model: null,
      }),
    ).rejects.toMatchObject({ code: "tag-evidence-invalid" });
    expect((await e.app.library.detail(e.id)).collected).toBe(false);
    await e.assign([first.assignment.items[0]!.tag_id], true);
    expect((await e.app.library.detail(e.id)).collected).toBe(true);
    const replacement = await e.create("Replacement topic");
    await e.assign([replacement]);
    expect(
      (await e.tags.assignment(e.id))?.items.map((item) => item.tag_id),
    ).toEqual([replacement]);
    expect((await e.app.library.detail(e.id)).collected).toBe(true);
  } finally {
    await e.close();
  }
}, 30_000);
// Reached 2.7 s under Full (36/12) load, too close to the 5 s default.
it("filters primary/any/parent/aliases consistently for pages and frozen selection and reports unexamined old assignments", async () => {
  const e = await tagFixture();
  try {
    const primary = await e.create("Energy"),
      parent = await e.create("Catalysis"),
      child = await e.create("Photoredox", parent);
    await e.assign([primary, child], false, "auto");
    const search = (ids: string[], mode: "primary" | "any") =>
      e.app.library.search({ query: { tags: { ids, mode } } });
    expect((await search([parent], "any")).total_count).toBe(1);
    expect((await search(["Photoredox"], "primary")).total_count).toBe(0);
    expect((await search(["Energy"], "primary")).total_count).toBe(1);
    const snapshot = await e.app.library.selectionSnapshot(
      parseLibrarySearchRequest({
        query: { tags: { ids: [parent], mode: "any" } },
      }).query,
    );
    expect(snapshot.matches.map((r) => r.literature.literature_id)).toEqual([
      e.id,
    ]);
    const newer = await e.create("Synthetic studies");
    expect(await search([newer], "any")).toMatchObject({
      total_count: 0,
      tag_backfill_pending: 1,
    });
    const mcp = createMcpServer({ home: e.home }),
      client = new Client({ name: "tags-fixture", version: "1" }),
      [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await mcp.connect(a);
      await client.connect(b);
      const searched = await client.callTool({
        name: "search_library",
        arguments: { query: { tags: { ids: [parent], mode: "any" } } },
      });
      expect(searched.isError).not.toBe(true);
      expect(searched.structuredContent).toMatchObject({
        result: { total_count: 1 },
      });
      const response = await client.callTool({
        name: "tags_query",
        arguments: { operation: "show", request: { tag_id: child } },
      });
      expect(response.isError).not.toBe(true);
      expect(response.structuredContent).toMatchObject({
        result: { tag: { tag_id: child } },
      });
    } finally {
      await client.close();
      await mcp.close();
    }
  } finally {
    await e.close();
  }
}, 30_000);
// Reached 2.5 s under Full (36/12) load, too close to the 5 s default.
it("preserves locked assignments, atomically merges ranks, and detects an intervening manual edit before undo", async () => {
  const e = await tagFixture();
  try {
    const a = await e.create("Topic A"),
      b = await e.create("Topic B");
    await e.assign([a, b], true);
    const mutate = async (
      op: unknown,
      actor: "manual" | "consolidation" = "manual",
    ) =>
      e.tags.change(
        {
          mutation: op,
          expected_version: (await e.tags.state()).version,
          reason: "Synthetic merge",
        },
        actor,
      );
    expect(
      (await mutate({ op: "merge", tag_id: a, into: b }, "consolidation"))
        .outcome,
    ).toBe("skipped-locked");
    await e.assign([a, b], false);
    const merged = await mutate({ op: "merge", tag_id: a, into: b });
    expect(
      (await e.tags.assignment(e.id))!.items.map((i) => [i.tag_id, i.rank]),
    ).toEqual([[b, 1]]);
    await e.assign([b], true);
    await expect(
      mutate({ op: "undo", change_version: merged.version, cascade: false }),
    ).rejects.toMatchObject({ code: "tag-undo-assignment-conflict" });
    expect((await e.tags.get(a))!.tag.status).toBe("merged");
  } finally {
    await e.close();
  }
}, 30_000);
// Reached 2.3 s under Full (36/12) load, too close to the 5 s default.
it("previews backfill without a model and groups each paper with all candidate tags in one call", async () => {
  let calls = 0;
  const model: TagModel = {
    identity: "a".repeat(64),
    async run(task, input) {
      expect(task).toBe("backfill");
      calls++;
      const v = input as {
        tags: { tag_id: string }[];
        materials: { literature_id: string; assignment: TagAssignment }[];
      };
      return {
        value: {
          decisions: v.materials.map((m) => ({
            literature_id: m.literature_id,
            tag_ids: m.assignment.items.map((i) => i.tag_id),
            reason: "Keep existing scope",
          })),
        },
        usage,
      };
    },
  };
  const e = await tagFixture(model);
  try {
    await e.assign([await e.create("Photoredox")], false, "auto");
    const tag = await e.create("Synthetic");
    expect(await e.tags.backfill([tag])).toMatchObject({
      candidate_count: 1,
      estimated_calls: 1,
      batch_size: 8,
    });
    expect(calls).toBe(0);
    expect(await e.tags.backfill([tag], false)).toMatchObject({
      examined: 1,
      updated: 0,
      usage,
    });
    expect(calls).toBe(1);
    expect(await e.tags.backfill([tag])).toMatchObject({ candidate_count: 0 });
    expect(
      (await e.tags.get(tag))!.tag.backfilled_vocab_version,
    ).not.toBeNull();
  } finally {
    await e.close();
  }
}, 30_000);

// Reached 2.8 s under Full (36/12) load, too close to the 5 s default.
it("absorbs a concurrently created vocabulary name across two corrected papers instead of creating duplicates", async () => {
  let selected = 0,
    release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const model: TagModel = {
    identity: "b".repeat(64),
    async run(task, input) {
      const v = input as { fragments?: { segment_id: string }[] };
      if (task === "topics")
        return {
          value: {
            topics: [
              {
                name: "Shared topic",
                reason: "Main topic",
                segment_ids: [v.fragments![0]!.segment_id],
              },
            ],
          },
          usage,
        };
      selected++;
      if (selected === 2) release();
      await barrier;
      return {
        value: {
          choices: [
            {
              topic_index: 0,
              tag_id: null,
              create: topicDraft("Shared topic"),
              rejected_candidates: [],
            },
          ],
        },
        usage,
      };
    },
  };
  const e = await tagFixture(model);
  try {
    const other = "00000000-0000-4000-9000-000000009999";
    const current = (await e.app.library.detail(e.id)).literature;
    await e.app.database.putLiterature({
      ...current,
      literature_id: other as typeof current.literature_id,
      meta_literature_id:
        "00000000-0000-4000-9000-000000009998" as typeof current.meta_literature_id,
      metadata: { ...current.metadata, identifiers: [] },
    });
    const source = (await e.app.library.detail(e.id)).primary_pdf!;
    await e.app.database.putLiteratureAsset({
      ...source.literature_asset,
      literature_id: other as typeof current.literature_id,
      literature_asset_id:
        "00000000-0000-4000-9000-000000009997" as typeof source.literature_asset.literature_asset_id,
      asset: source.asset,
    });
    const currentDefault = await e.app.database.documentDefault(
      other,
      e.asset.asset_id,
      e.asset.sha256,
    );
    const published = await e.app.proofreadDocuments.publish({
      literature_id: other,
      asset_id: e.asset.asset_id,
      proofread_id: e.doc.schema_version === 2 ? e.doc.proofread_id : null,
      expected_default_revision: currentDefault?.revision ?? null,
    });
    expect(published.default_updated).toBe(true);
    const doc = published.document;
    const annotation = await e.app.structureAnnotations!.build({
      document_version_id: doc.document_version_id,
      max_prefix_characters: 128,
    });
    const [a, b] = await Promise.all([
      e.tags.build(e.request),
      e.tags.build({
        literature_id: other,
        document_version_id: doc.document_version_id,
        annotation_id: annotation.annotation_id,
      }),
    ]);
    expect(a.assignment.items[0]!.tag_id).toBe(b.assignment.items[0]!.tag_id);
    expect((await e.tags.list()).total).toBe(1);
    expect(a.created_tags + b.created_tags).toBe(1);
  } finally {
    release();
    await e.close();
  }
}, 30_000);

// Reached 2.8 s under Full (36/12) load, too close to the 5 s default.
it("backfills a new tag using corrected abstract evidence, and can undo a chain of merges without rewinding assignment revisions", async () => {
  const model: TagModel = {
    identity: "c".repeat(64),
    async run(task, input) {
      expect(task).toBe("backfill");
      const v = input as {
        tags: { tag_id: string }[];
        materials: { literature_id: string; assignment: TagAssignment }[];
      };
      return {
        value: {
          decisions: v.materials.map((m) => ({
            literature_id: m.literature_id,
            tag_ids: [
              ...v.tags.map((t) => t.tag_id),
              ...m.assignment.items.map((i) => i.tag_id),
            ],
            reason: "The corrected abstract supports this theme",
          })),
        },
        usage,
      };
    },
  };
  const e = await tagFixture(model);
  try {
    const metadata = await e.app.metadataFields.read(e.id);
    await e.app.metadataFields.edit({
      literature_id: e.id,
      expected_revision: metadata.metadata_revision,
      set: [
        { field: "abstract", value: "Synthetic photoredox catalysis studies." },
      ],
      unlock: [],
    });
    const first = await e.create("Topic A");
    await e.assign([first], false, "auto");
    const newer = await e.create("Synthetic");
    const result = await e.tags.backfill([newer], false);
    expect(result).toMatchObject({ updated: 1 });
    const assigned = (await e.tags.assignment(e.id))!;
    expect(assigned.items[0]).toMatchObject({
      tag_id: newer,
      origin: "backfill",
      evidence: [{ document_version_id: e.doc.document_version_id }],
    });
    const second = await e.create("Topic B"),
      third = await e.create("Topic C");
    const mutate = async (mutation: unknown) =>
      e.tags.change({
        mutation,
        expected_version: (await e.tags.state()).version,
        reason: "Synthetic inverse",
      });
    const a = await mutate({ op: "merge", tag_id: first, into: second });
    await mutate({ op: "merge", tag_id: second, into: third });
    await expect(
      mutate({ op: "undo", change_version: a.version, cascade: false }),
    ).rejects.toMatchObject({ code: "tag-undo-dependencies" });
    await mutate({ op: "undo", change_version: a.version, cascade: true });
    const restored = (await e.tags.assignment(e.id))!;
    expect(restored.items.map((i) => i.tag_id)).toEqual([newer, first]);
    expect(restored.revision).toBeGreaterThan(assigned.revision);
  } finally {
    await e.close();
  }
}, 30_000);

// Reached 2.1 s under Full (36/12) load, too close to the 5 s default.
it("consolidates changed tags once and rechecks assigned papers after a definition change with combined usage", async () => {
  const calls: string[] = [];
  let source = "",
    target = "";
  const model: TagModel = {
    identity: "d".repeat(64),
    async run(task, input) {
      calls.push(task);
      if (task === "consolidate")
        return {
          value: {
            operations: [
              {
                mutation: { op: "merge", tag_id: source, into: target },
                reason: "Equivalent theme",
              },
              {
                mutation: {
                  op: "edit-definition",
                  tag_id: target,
                  definition: {
                    includes: "Synthetic catalysis",
                    excludes: "Unrelated themes",
                  },
                },
                reason: "Clarify scope",
              },
            ],
          },
          usage,
        };
      const v = input as {
        materials: { literature_id: string; assignment: TagAssignment }[];
      };
      return {
        value: {
          decisions: v.materials.map((m) => ({
            literature_id: m.literature_id,
            tag_ids: m.assignment.items.map((i) => i.tag_id),
            reason: "Still applicable",
          })),
        },
        usage,
      };
    },
  };
  const e = await tagFixture(model);
  try {
    source = await e.create("Topic one");
    target = await e.create("Topic two");
    await e.assign([source]);
    expect(calls).toEqual([]);
    const result = await e.tags.consolidate();
    expect(calls).toEqual(["consolidate", "backfill"]);
    expect(result.usage).toEqual({
      calls: 2,
      input_tokens: 40,
      output_tokens: 20,
    });
    expect((await e.tags.assignment(e.id))!.items[0]!.tag_id).toBe(target);
  } finally {
    await e.close();
  }
}, 30_000);

// Reached 2.4 s under Full (36/12) load, too close to the 5 s default.
it("rejects model output whose metadata input changed while the model was reading", async () => {
  let edit: () => Promise<void> = async () => {};
  const model: TagModel = {
    identity: "e".repeat(64),
    async run(task, input) {
      if (task === "topics") {
        const v = input as { fragments: { segment_id: string }[] };
        return {
          value: {
            topics: [
              {
                name: "Synthetic",
                reason: "Main topic",
                segment_ids: [v.fragments[0]!.segment_id],
              },
            ],
          },
          usage,
        };
      }
      await edit();
      return {
        value: {
          choices: [
            {
              topic_index: 0,
              tag_id: null,
              create: topicDraft("Synthetic"),
              rejected_candidates: [],
            },
          ],
        },
        usage,
      };
    },
  };
  const e = await tagFixture(model);
  edit = async () => {
    const before = await e.app.metadataFields.read(e.id);
    await e.app.metadataFields.edit({
      literature_id: e.id,
      expected_revision: before.metadata_revision,
      set: [{ field: "title", value: "A newer manual title" }],
      unlock: [],
    });
  };
  try {
    await expect(e.tags.build(e.request)).rejects.toMatchObject({
      code: "tag-input-stale",
    });
    expect(await e.tags.assignment(e.id)).toBeNull();
  } finally {
    await e.close();
  }
}, 30_000);

it("drops an invalid compound tag with a count while keeping valid tags, and preserves usage if all are dropped", async () => {
  const compoundDraft = {
    ...topicDraft("Lithium cobalt oxide"),
    name_zh: "钴酸锂",
    aliases: ["LiCoO2"],
    kind: "compound" as const,
  };
  let dropAll = false;
  const model: TagModel = {
    identity: "f".repeat(64),
    async run(task, input) {
      if (task === "topics") {
        const v = input as { fragments: { segment_id: string }[] };
        const seg = [v.fragments[0]!.segment_id];
        return {
          value: {
            topics: dropAll
              ? [
                  {
                    name: "Lithium cobalt oxide",
                    reason: "Compound",
                    segment_ids: seg,
                  },
                ]
              : [
                  {
                    name: "Lithium cobalt oxide",
                    reason: "Compound",
                    segment_ids: seg,
                  },
                  {
                    name: "Cathode materials",
                    reason: "Main topic",
                    segment_ids: seg,
                  },
                ],
          },
          usage,
        };
      }
      return {
        value: {
          choices: dropAll
            ? [
                {
                  topic_index: 0,
                  tag_id: null,
                  create: compoundDraft,
                  rejected_candidates: [],
                },
              ]
            : [
                {
                  topic_index: 0,
                  tag_id: null,
                  create: compoundDraft,
                  rejected_candidates: [],
                },
                {
                  topic_index: 1,
                  tag_id: null,
                  create: topicDraft("Cathode materials"),
                  rejected_candidates: [],
                },
              ],
        },
        usage,
      };
    },
  };
  const e = await tagFixture(model);
  try {
    const built = await e.tags.build(e.request);
    expect(built.created_tags).toBe(1);
    expect(built.dropped).toEqual({
      compound_name_invalid: 0,
      compound_evidence_missing: 1,
    });
    expect(built.assignment.items).toHaveLength(1);
    expect(built.assignment.items[0]!.rank).toBe(1);
    const vocab = await e.tags.list({ status: "active" });
    expect(vocab.items.map((t) => t.name_en)).toEqual(["Cathode materials"]);

    dropAll = true;
    await expect(e.tags.build(e.request)).rejects.toMatchObject({
      code: "tags-empty",
      output: {
        usage: { calls: 2, input_tokens: 40, output_tokens: 20 },
        dropped: { compound_name_invalid: 0, compound_evidence_missing: 1 },
      },
    });
  } finally {
    await e.close();
  }
}, 30_000);

it("skips invalid consolidation set-parent while applying later valid ops, passes has_children, and advances past own writes", async () => {
  let root = "",
    child = "",
    grandchildCandidate = "",
    siblingChild = "",
    siblingParent = "";
  let seenTags: {
    tag_id: string;
    parent_id: string | null;
    has_children: boolean;
  }[] = [];
  let calls = 0;
  const model: TagModel = {
    identity: "f".repeat(64),
    async run(task, input) {
      expect(task).toBe("consolidate");
      calls++;
      seenTags = (
        input as {
          tags: {
            tag_id: string;
            parent_id: string | null;
            has_children: boolean;
          }[];
        }
      ).tags;
      return {
        value: {
          operations: [
            // Invalid 3-level hierarchy: child already has parent `root`.
            {
              mutation: {
                op: "set-parent",
                tag_id: grandchildCandidate,
                parent_id: child,
              },
              reason: "Attempt 3-level parent",
            },
            // Valid 2-level hierarchy: must still apply even though op 1 was skipped.
            {
              mutation: {
                op: "set-parent",
                tag_id: siblingChild,
                parent_id: siblingParent,
              },
              reason: "Valid 2-level parent",
            },
          ],
        },
        usage,
      };
    },
  };
  const e = await tagFixture(model);
  try {
    root = await e.create("Materials synthesis");
    child = await e.create("Diamond growth");
    const v1 = (await e.tags.state()).version;
    await e.tags.change({
      mutation: { op: "set-parent", tag_id: child, parent_id: root },
      expected_version: v1,
      reason: "Initial 2-level link",
    });
    grandchildCandidate = await e.create("Diamond CVD");
    siblingParent = await e.create("Surface bonding");
    siblingChild = await e.create("Dangling bonds");

    const result = await e.tags.consolidate();
    expect(calls).toBe(1);
    // Input must accurately mark has_children for root/child/leaf tags.
    expect(seenTags.find((t) => t.tag_id === root)?.has_children).toBe(true);
    expect(seenTags.find((t) => t.tag_id === child)?.has_children).toBe(false);
    expect(
      seenTags.find((t) => t.tag_id === grandchildCandidate)?.has_children,
    ).toBe(false);
    // Invalid op recorded in skipped; later valid op applied.
    expect(result.skipped_count).toBe(1);
    expect(result.skipped).toEqual([
      {
        op: "set-parent",
        tag_id: grandchildCandidate,
        code: "tag-hierarchy-invalid",
        reason: "Attempt 3-level parent",
      },
    ]);
    expect(result.changed_count).toBe(1);
    expect((await e.tags.get(grandchildCandidate))!.tag.parent_id).toBeNull();
    expect((await e.tags.get(siblingChild))!.tag.parent_id).toBe(siblingParent);
    // consolidated_version advances past consolidation's own written version.
    const state = await e.tags.state();
    expect(state.consolidated_version).toBe(state.version);
    expect(result.through_version).toBe(state.version);

    // Calling consolidate again does NOT re-read consolidation's own writes.
    const second = await e.tags.consolidate();
    expect(calls).toBe(1);
    expect(second.changed_count).toBe(0);
    expect(second.skipped_count).toBe(0);
    expect(second.usage.calls).toBe(0);
  } finally {
    await e.close();
  }
}, 30_000);

it("ignores prior consolidation-actor changes without calling the model and still throws unexpected errors", async () => {
  let calls = 0;
  let throwUnexpected = false;
  let tagA = "",
    tagB = "";
  const model: TagModel = {
    identity: "1".repeat(64),
    async run(task) {
      expect(task).toBe("consolidate");
      calls++;
      if (throwUnexpected) throw new Error("unexpected-transport-failure");
      return {
        value: {
          operations: [
            {
              mutation: { op: "set-parent", tag_id: tagA, parent_id: tagB },
              reason: "Link tags",
            },
          ],
        },
        usage,
      };
    },
  };
  const e = await tagFixture(model);
  try {
    tagA = await e.create("Alpha topic");
    tagB = await e.create("Beta topic");
    // Advance consolidated_version to current, then record a consolidation-actor change directly
    // (simulating a leftover consolidation write behind a stuck watermark).
    const before = (await e.tags.state()).version;
    await e.app.database.tags("consolidated", { version: before });
    await e.tags.change(
      {
        mutation: { op: "set-category", tag_id: tagA, category: "chemistry" },
        expected_version: before,
        reason: "Prior consolidation write",
      },
      "consolidation",
    );
    const afterWrite = await e.tags.state();
    expect(afterWrite.version).toBe(before + 1);
    expect(afterWrite.consolidated_version).toBe(before);

    // consolidate() sees only consolidation-actor changes: advances watermark with 0 model calls.
    const res = await e.tags.consolidate();
    expect(calls).toBe(0);
    expect(res.changed_count).toBe(0);
    expect((await e.tags.state()).consolidated_version).toBe(
      afterWrite.version,
    );

    // Unexpected errors are NOT swallowed into skipped.
    await e.create("Gamma topic");
    throwUnexpected = true;
    await expect(e.tags.consolidate()).rejects.toThrow(
      "unexpected-transport-failure",
    );
  } finally {
    await e.close();
  }
}, 30_000);
