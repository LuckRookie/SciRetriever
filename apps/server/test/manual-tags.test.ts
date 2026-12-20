import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import {
  EMPTY_METADATA,
  parseTagAssignment,
  parseTagListItem,
} from "@sciretriever/contracts";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { manageTags, queryTags } from "../src/entry/tag-operations.js";
import { createMcpServer } from "../src/mcp/server.js";
import { archiveStates } from "../src/storage/sqlite/archive-engine.js";
import { startQueryOnlyHttp } from "../src/workbench/http.js";
import type { TagModel } from "../src/tags/service.js";
import { tagFixture, topicDraft } from "./tag-fixture.js";

const usage = { calls: 1, input_tokens: 1, output_tokens: 1 };

async function unparsedFixture() {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-manual-tags-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false },
  });
  const batch = await app.importSessions.create(
    {
      format: "records",
      source: null,
      scope: "manual-tags",
      file_name: "m.json",
    },
    { kind: "local", origin: "web" },
  );
  await app.importSessions.putData(batch.batch_id, 0, {
    groups: [],
    records: [
      {
        external_id: "r1",
        metadata: {
          ...EMPTY_METADATA,
          title: "Unparsed Manual Tag Study",
          publication_year: 2026,
        },
        groups: [],
        user_tags: [],
        files: [],
      },
    ],
  });
  await app.importSessions.confirm(batch.batch_id);
  const litId = (
    await app.library.search({
      query: { text: "Unparsed Manual Tag Study" },
    })
  ).items[0]!.literature.literature_id;
  return {
    home,
    app,
    litId,
    sql<T>(query: string): T {
      const db = new DatabaseSync(join(home, "catalog.sqlite"), {
        readOnly: true,
      });
      try {
        return db.prepare(query).all() as T;
      } finally {
        db.close();
      }
    },
    async close() {
      await app.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

it("supports evidence-free manual add/remove, free tag creation/reuse, empty items: [], and monotonic revisions", async () => {
  const f = await unparsedFixture();
  try {
    const controlledChange = await f.app.tags.change({
      mutation: { op: "create", tag: topicDraft("Catalysis") },
      expected_version: 0,
      reason: "Seed controlled tag",
    });
    const controlledId = controlledChange.inverse[0]!.tag_id;
    const versionBefore = (await f.app.tags.state()).version;

    // 1. Add by new name on an unparsed paper: creates uncontrolled free tag without bumping vocab version.
    const addedFree = await manageTags(f.app.tags, {
      operation: "add",
      request: { literature_id: f.litId, name: "To Read Later" },
    });
    const a1 = parseTagAssignment(addedFree);
    expect(a1.vocab_version).toBe(0);
    expect(a1.revision).toBe(1);
    expect(a1.items).toHaveLength(1);
    expect(a1.items[0]).toMatchObject({
      origin: "manual",
      locked: true,
      evidence: [],
      reason: "",
    });
    expect((await f.app.tags.state()).version).toBe(versionBefore);
    const freeTagId = a1.items[0]!.tag_id;
    const freeTag = (await f.app.tags.get(freeTagId))!.tag;
    expect(freeTag.controlled).toBe(false);
    expect(freeTag.examples).toEqual([]);

    // 2. Adding by existing name (case-insensitive) reuses both free and controlled tags.
    const reusedFree = parseTagAssignment(
      await manageTags(f.app.tags, {
        operation: "add",
        request: { literature_id: f.litId, name: "to read later" },
      }),
    );
    expect(reusedFree.items).toHaveLength(1);

    const addedControlled = parseTagAssignment(
      await manageTags(f.app.tags, {
        operation: "add",
        request: { literature_id: f.litId, name: "catalysis" },
      }),
    );
    expect(addedControlled.items.map((i) => i.tag_id)).toEqual([
      freeTagId,
      controlledId,
    ]);
    expect(addedControlled.vocab_version).toBe(0);

    // 3. Remove all tags down to items: []; row stays for monotonic revision, re-add succeeds cleanly.
    const afterRemove1 = parseTagAssignment(
      await manageTags(f.app.tags, {
        operation: "remove",
        request: { literature_id: f.litId, tag_id: freeTagId },
      }),
    );
    expect(afterRemove1.items.map((i) => i.tag_id)).toEqual([controlledId]);
    const emptied = parseTagAssignment(
      await manageTags(f.app.tags, {
        operation: "remove",
        request: { literature_id: f.litId, tag_id: controlledId },
      }),
    );
    expect(emptied.items).toEqual([]);
    expect(emptied.suppressed_tag_ids).toContain(controlledId);
    expect(emptied.revision).toBeGreaterThan(afterRemove1.revision);
    expect(
      f.sql<{ n: number }[]>(
        "SELECT count(*) AS n FROM literature_tag_assignments",
      )[0]!.n,
    ).toBe(1);

    const readded = parseTagAssignment(
      await manageTags(f.app.tags, {
        operation: "add",
        request: { literature_id: f.litId, tag_id: controlledId },
      }),
    );
    expect(readded.revision).toBe(emptied.revision + 1);
    expect(readded.items.map((i) => i.tag_id)).toEqual([controlledId]);
    expect(readded.suppressed_tag_ids ?? []).not.toContain(controlledId);
  } finally {
    await f.close();
  }
}, 30_000);

it("keeps both parent and child tags and preserves suppressed_tag_ids on manual full-page assign", async () => {
  const f = await unparsedFixture();
  try {
    const parentChange = await f.app.tags.change({
      mutation: { op: "create", tag: topicDraft("Electrochemistry") },
      expected_version: 0,
      reason: "Seed parent tag",
    });
    const parentId = parentChange.inverse[0]!.tag_id;
    const childChange = await f.app.tags.change({
      mutation: {
        op: "create",
        tag: topicDraft("Electrocatalysis", parentId),
      },
      expected_version: parentChange.version,
      reason: "Seed child tag",
    });
    const childId = childChange.inverse[0]!.tag_id;

    const afterParent = parseTagAssignment(
      await manageTags(f.app.tags, {
        operation: "add",
        request: { literature_id: f.litId, tag_id: parentId },
      }),
    );
    expect(afterParent.items.map((i) => i.tag_id)).toEqual([parentId]);

    const afterChild = parseTagAssignment(
      await manageTags(f.app.tags, {
        operation: "add",
        request: { literature_id: f.litId, tag_id: childId },
      }),
    );
    expect(afterChild.items.map((i) => i.tag_id)).toEqual([parentId, childId]);
    const suppressedBefore = afterChild.suppressed_tag_ids ?? [];

    // Full-page manual assign moving the child tag up ahead of its parent.
    const movedUp = parseTagAssignment(
      await manageTags(f.app.tags, {
        operation: "assign",
        request: {
          literature_id: f.litId,
          items: [
            {
              tag_id: childId,
              rank: 1,
              reason: "",
              evidence: [],
              origin: "manual",
              locked: true,
            },
            {
              tag_id: parentId,
              rank: 2,
              reason: "",
              evidence: [],
              origin: "manual",
              locked: true,
            },
          ],
          expected_revision: afterChild.revision,
          expected_version: (await f.app.tags.state()).version,
          model: null,
          reason: "Move child tag up",
        },
      }),
    );
    expect(movedUp.items.map((i) => [i.tag_id, i.rank])).toEqual([
      [childId, 1],
      [parentId, 2],
    ]);
    expect(movedUp.suppressed_tag_ids ?? []).toEqual(suppressedBefore);
  } finally {
    await f.close();
  }
}, 30_000);

it("preserves model origin/evidence on manual assign/lock, protects manual tags & suppressed_tag_ids in build/backfill, and isolates READY", async () => {
  let buildNames = ["Photoredox", "Catalysis"];
  const model: TagModel = {
    identity: "c".repeat(64),
    async run(task, input) {
      if (task === "topics") {
        const seg = (input as { fragments: { segment_id: string }[] })
          .fragments[0]!.segment_id;
        return {
          value: {
            topics: buildNames.map((name) => ({
              name,
              reason: `Model ${name}`,
              segment_ids: [seg],
            })),
          },
          usage,
        };
      }
      if (task === "select") {
        const topics = (
          input as {
            topics: {
              name: string;
              candidates: { tag_id: string; name_en: string }[];
            }[];
          }
        ).topics;
        return {
          value: {
            choices: topics.map((t, topic_index) => {
              const hit = t.candidates.find(
                (c) => c.name_en.toLowerCase() === t.name.toLowerCase(),
              );
              return hit
                ? {
                    topic_index,
                    tag_id: hit.tag_id,
                    create: null,
                    rejected_candidates: [],
                  }
                : {
                    topic_index,
                    tag_id: null,
                    create: topicDraft(t.name),
                    rejected_candidates: t.candidates.map((c) => ({
                      tag_id: c.tag_id,
                      reason: "Different",
                    })),
                  };
            }),
          },
          usage,
        };
      }
      if (task === "backfill") {
        const v = input as {
          tags: { tag_id: string }[];
          materials: {
            literature_id: string;
            assignment: {
              items: { tag_id: string; locked: boolean; origin: string }[];
            } | null;
          }[];
        };
        return {
          value: {
            decisions: v.materials.map((lit) => {
              const kept = (lit.assignment?.items ?? [])
                .filter((i) => i.locked && i.origin !== "manual")
                .map((i) => i.tag_id);
              const added = v.tags
                .map((t) => t.tag_id)
                .filter((id) => !kept.includes(id));
              return {
                literature_id: lit.literature_id,
                tag_ids: [...kept, ...added],
                reason: "Backfill match",
              };
            }),
          },
          usage,
        };
      }
      return { value: { changes: [] }, usage };
    },
  };
  const e = await tagFixture(model);
  try {
    // 1. Three manual tags with zero model tags: READY must NOT be satisfied.
    for (const name of ["Manual One", "Manual Two", "Manual Three"]) {
      await manageTags(e.tags, {
        operation: "add",
        request: { literature_id: e.id, name },
      });
    }
    const readTagCount = () => {
      const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
        readOnly: true,
      });
      try {
        return archiveStates(db, e.id).get(e.id)!.tag_count;
      } finally {
        db.close();
      }
    };
    expect(readTagCount()).toBe(0);
    expect((await e.app.library.detail(e.id)).literature.status).not.toBe(
      "READY",
    );

    // 2. Manual-only paper (vocab_version = 0) never enters backfill candidates for a new controlled tag.
    const lateControlled = await e.create("Electrochemistry");
    const previewManualOnly = await e.tags.backfill([lateControlled], true);
    expect(previewManualOnly.candidate_count).toBe(0);

    // 3. Model build with 6 topics against default max_per_literature=6 keeps all 6 model tags AND preserves all 3 manual tags (total 9 > 6)!
    buildNames = [
      "Photoredox",
      "Catalysis",
      "Visible Light",
      "Electron Transfer",
      "Organic Synthesis",
      "Radical Chemistry",
    ];
    const built = await e.tags.build(e.request);
    const modelItems = built.assignment.items.filter(
      (i) => i.origin !== "manual",
    );
    const manualItems = built.assignment.items.filter(
      (i) => i.origin === "manual",
    );
    expect(modelItems).toHaveLength(6);
    expect(manualItems).toHaveLength(3);
    expect(built.assignment.vocab_version).toBeGreaterThan(0);

    // READY tag_count counts only the 6 model tags (manual tags do not push tag_count above maxTags=6).
    for (let k = 4; k <= 8; k++) {
      await manageTags(e.tags, {
        operation: "add",
        request: { literature_id: e.id, name: `Manual ${k}` },
      });
    }
    expect(readTagCount()).toBe(6);

    // 4. Dirty-write fix: web-style full `assign` preserves existing model tag's origin, locked, and evidence,
    //    and forces new manual items to locked:true with client-supplied evidence stripped.
    const current = (await e.tags.assignment(e.id))!;
    const autoItem = current.items.find((i) => i.origin === "auto")!;
    const manualKeep = current.items.find((i) => i.origin === "manual")!;
    const extraManualTag = await e.create("Manual Added Via Assign");
    const saved = parseTagAssignment(
      await manageTags(e.tags, {
        operation: "assign",
        request: {
          literature_id: e.id,
          items: [
            {
              tag_id: autoItem.tag_id,
              rank: 1,
              reason: "Kept",
              evidence: [],
              origin: "manual",
              locked: true,
            },
            {
              tag_id: manualKeep.tag_id,
              rank: 2,
              reason: "",
              evidence: [],
              origin: "manual",
              locked: false,
            },
            {
              tag_id: extraManualTag,
              rank: 3,
              reason: "Added on web",
              evidence: autoItem.evidence,
              origin: "manual",
              locked: false,
            },
          ],
          expected_revision: current.revision,
          expected_version: (await e.tags.state()).version,
          model: null,
          reason: "Manual trim",
        },
      }),
    );
    expect(saved.items[0]).toMatchObject({
      tag_id: autoItem.tag_id,
      origin: "auto",
      locked: false,
      evidence: autoItem.evidence,
    });
    expect(saved.items[1]).toMatchObject({
      tag_id: manualKeep.tag_id,
      origin: "manual",
      locked: true,
    });
    expect(saved.items[2]).toMatchObject({
      tag_id: extraManualTag,
      origin: "manual",
      locked: true,
      evidence: [],
    });

    // 5. Removing the model tag records suppressed_tag_ids; neither build nor backfill resurrects it.
    const removedAuto = parseTagAssignment(
      await manageTags(e.tags, {
        operation: "remove",
        request: { literature_id: e.id, tag_id: autoItem.tag_id },
      }),
    );
    expect(removedAuto.suppressed_tag_ids).toContain(autoItem.tag_id);

    buildNames = ["Photoredox"];
    const rebuilt = await e.tags.build(e.request);
    expect(
      rebuilt.assignment.items.some((i) => i.tag_id === autoItem.tag_id),
    ).toBe(false);
    expect(
      rebuilt.assignment.items.some((i) => i.tag_id === manualKeep.tag_id),
    ).toBe(true);

    // Backfill for a brand-new controlled tag works on vocab_version > 0, unless suppressed.
    const supTag = await e.create("Supramolecular");
    await manageTags(e.tags, {
      operation: "add",
      request: { literature_id: e.id, tag_id: supTag },
    });
    await manageTags(e.tags, {
      operation: "remove",
      request: { literature_id: e.id, tag_id: supTag },
    });
    const backfilled = await e.tags.backfill([supTag], false);
    expect(backfilled.updated).toBe(0);
    expect(
      (await e.tags.assignment(e.id))!.items.some((i) => i.tag_id === supTag),
    ).toBe(false);

    // 6. Model creating a tag with the same name as a free tag (locked on paper) promotes it in place.
    const freeId = manualKeep.tag_id;
    expect((await e.tags.get(freeId))!.tag.controlled).toBe(false);
    buildNames = ["Manual One"];
    await e.tags.build(e.request);
    expect((await e.tags.get(freeId))!.tag.controlled).toBe(true);

    // A free tag locked at the vocabulary level refuses silent uncontrolled write during model build.
    const lockedFreeAssign = parseTagAssignment(
      await manageTags(e.tags, {
        operation: "add",
        request: { literature_id: e.id, name: "Vocab Locked Free" },
      }),
    );
    const lockedFreeId = lockedFreeAssign.items.at(-1)!.tag_id;
    await e.tags.change({
      mutation: { op: "set-lock", tag_id: lockedFreeId, locked: true },
      expected_version: (await e.tags.state()).version,
      reason: "Lock free tag in vocabulary",
    });
    buildNames = ["Vocab Locked Free"];
    await expect(e.tags.build(e.request)).rejects.toMatchObject({
      code: "tag-unavailable",
    });
    expect((await e.tags.get(lockedFreeId))!.tag.controlled).toBe(false);

    // 7. Manual item ahead of a locked model item does not break build or backfill;
    //    and model picking the parent of a manual child preserves the manual child without error.
    const meta = await e.app.metadataFields.read(e.id);
    await e.app.metadataFields.edit({
      literature_id: e.id,
      expected_revision: meta.metadata_revision,
      set: [
        {
          field: "abstract",
          value: "Synthetic photoredox catalysis studies.",
        },
      ],
      unlock: [],
    });
    const parentTopic = await e.create("Solar Energy");
    const childTopic = await e.create("Solar Photoredox", parentTopic);
    const autoAnchor = await e.create("Locked Anchor");
    buildNames = ["Locked Anchor"];
    const seededAnchor = await e.tags.build(e.request);
    const placeManualFirst = async (
      assignment: NonNullable<Awaited<ReturnType<typeof e.tags.assignment>>>,
      reason: string,
    ) => {
      const locked = assignment.items.find((i) => i.tag_id === autoAnchor)!;
      await e.tags.assign(
        {
          literature_id: e.id,
          items: [
            {
              tag_id: childTopic,
              rank: 1,
              reason: "",
              evidence: [],
              origin: "manual",
              locked: true,
            },
            { ...locked, rank: 2, locked: true },
          ],
          expected_revision: assignment.revision,
          expected_version: (await e.tags.state()).version,
          model: null,
          reason,
        },
        "manual",
      );
    };
    // Place manual child at rank 1 ahead of locked model tag at rank 2.
    await placeManualFirst(
      seededAnchor.assignment,
      "Put manual child ahead of locked model",
    );
    // Model picks parentTopic (parent of manual childTopic) + a new topic: neither drops childTopic nor errors on locked autoAnchor.
    buildNames = ["Solar Energy", "New Photochemistry"];
    const rebuiltWithManualFirst = await e.tags.build(e.request);
    expect(
      rebuiltWithManualFirst.assignment.items.map((i) => i.tag_id),
    ).toContain(childTopic);
    expect(
      rebuiltWithManualFirst.assignment.items.map((i) => i.tag_id),
    ).toContain(autoAnchor);

    // Backfill also succeeds when manual item precedes locked model item.
    const bfTag = await e.create("Synthetic");
    await placeManualFirst(
      (await e.tags.assignment(e.id))!,
      "Manual first before backfill",
    );
    const bfResult = await e.tags.backfill([bfTag], false);
    expect(bfResult.updated).toBe(1);
    const afterBf = (await e.tags.assignment(e.id))!;
    expect(afterBf.items.map((i) => i.tag_id)).toContain(childTopic);
    expect(afterBf.items.map((i) => i.tag_id)).toContain(autoAnchor);
    expect(afterBf.items.map((i) => i.tag_id)).toContain(bfTag);

    // 8. Vocabulary merge on a model-tagged paper (vocab_version > 0) advances vocab_version and preserves manual origin.
    const mergeTarget = await e.create("Merged Target");
    const vBeforeMerge = (await e.tags.state()).version;
    await e.tags.change({
      mutation: { op: "merge", tag_id: childTopic, into: mergeTarget },
      expected_version: vBeforeMerge,
      reason: "Merge manual tag into controlled",
    });
    const afterModelMerge = (await e.tags.assignment(e.id))!;
    expect(afterModelMerge.vocab_version).toBe(vBeforeMerge + 1);
    expect(
      afterModelMerge.items.find((i) => i.tag_id === mergeTarget)?.origin,
    ).toBe("manual");

    // 9. Manual save supplying new non-empty evidence pointing to a non-default document version is rejected with tag-evidence-stale.
    const staleTag = await e.create("Stale Evidence Target");
    const catalog = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      catalog
        .prepare("DELETE FROM document_defaults WHERE document_version_id=?")
        .run(e.doc.document_version_id);
    } finally {
      catalog.close();
    }
    const revBeforeStale = (await e.tags.assignment(e.id))!.revision;
    await expect(
      e.tags.assign(
        {
          literature_id: e.id,
          items: [
            {
              tag_id: staleTag,
              rank: 1,
              reason: "Non-default doc evidence",
              evidence: [
                {
                  document_version_id: e.doc.document_version_id,
                  segment_ids: e.segments,
                },
              ],
              origin: "manual",
              locked: true,
            },
          ],
          expected_revision: revBeforeStale,
          expected_version: (await e.tags.state()).version,
          model: null,
          reason: "Stale evidence check",
        },
        "manual",
      ),
    ).rejects.toMatchObject({ code: "tag-evidence-stale" });
  } finally {
    await e.close();
  }
}, 45_000);

it("supports promote and manual merge from free to controlled (even when locked) and isolates free tags from backfill/consolidate", async () => {
  const f = await unparsedFixture();
  try {
    const controlledId = (
      await f.app.tags.change({
        mutation: { op: "create", tag: topicDraft("Photochemistry") },
        expected_version: 0,
        reason: "Seed controlled",
      })
    ).inverse[0]!.tag_id;
    const a1 = parseTagAssignment(
      await manageTags(f.app.tags, {
        operation: "add",
        request: { literature_id: f.litId, name: "Free Alpha" },
      }),
    );
    const freeAlphaId = a1.items[0]!.tag_id;
    const a2 = parseTagAssignment(
      await manageTags(f.app.tags, {
        operation: "add",
        request: { literature_id: f.litId, name: "Free Beta" },
      }),
    );
    const freeBetaId = a2.items.find((i) => i.tag_id !== freeAlphaId)!.tag_id;

    // Free tags are filtered properly by controlled flag and skipped by backfill-preview.
    const onlyControlled = await f.app.tags.list({ controlled: true });
    const onlyFree = await f.app.tags.list({ controlled: false });
    expect(onlyControlled.items.map((t) => t.tag_id)).toEqual([controlledId]);
    expect(onlyFree.items.map((t) => t.tag_id).sort()).toEqual(
      [freeAlphaId, freeBetaId].sort(),
    );
    expect(
      (await f.app.tags.backfill([freeAlphaId], true)).candidate_count,
    ).toBe(0);

    // Promote Free Alpha -> controlled.
    const v1 = (await f.app.tags.state()).version;
    await manageTags(f.app.tags, {
      operation: "promote",
      request: {
        tag_id: freeAlphaId,
        definition: { includes: "Alpha topic", excludes: "" },
        expected_version: v1,
        reason: "Promote free tag",
      },
    });
    const promoted = (await f.app.tags.get(freeAlphaId))!.tag;
    expect(promoted.controlled).toBe(true);
    expect(promoted.definition.includes).toBe("Alpha topic");
    expect((await f.app.tags.state()).version).toBe(v1 + 1);

    // Reject merging controlled -> uncontrolled.
    const v2 = (await f.app.tags.state()).version;
    await expect(
      manageTags(f.app.tags, {
        operation: "change",
        request: {
          mutation: { op: "merge", tag_id: controlledId, into: freeBetaId },
          expected_version: v2,
          reason: "Invalid merge",
        },
      }),
    ).rejects.toMatchObject({ code: "tag-hierarchy-invalid" });

    // Manual merge Free Beta -> Photochemistry succeeds even though manual assignment is locked!
    const merged = await manageTags(f.app.tags, {
      operation: "change",
      request: {
        mutation: { op: "merge", tag_id: freeBetaId, into: controlledId },
        expected_version: v2,
        reason: "Merge free into controlled",
      },
    });
    expect(merged).toMatchObject({ op: "merge" });
    const afterMerge = (await f.app.tags.assignment(f.litId))!;
    expect(afterMerge.items.map((i) => i.tag_id)).toContain(controlledId);
    expect(afterMerge.items.map((i) => i.tag_id)).not.toContain(freeBetaId);
    expect(afterMerge.vocab_version).toBe(0);
  } finally {
    await f.close();
  }
}, 30_000);

it("imports Zotero manual user_tags as evidence-free manual tags without creating folders (named source & adhoc)", async () => {
  const f = await unparsedFixture();
  try {
    const existingId = (
      await f.app.tags.change({
        mutation: { op: "create", tag: topicDraft("Reused Controlled") },
        expected_version: 0,
        reason: "Existing controlled",
      })
    ).inverse[0]!.tag_id;

    // Named Zotero-like source with groups=[] and user_tags=[...]: creates ZERO folders.
    const named = await f.app.importSessions.create(
      {
        format: "records",
        source: {
          system: "zotero",
          library_id: "user:1",
          identity: "global",
          name: "My Zotero",
        },
        scope: "Zotero tags",
        import_user_tags: true,
      },
      { kind: "local", origin: "web" },
    );
    await f.app.importSessions.putData(named.batch_id, 0, {
      groups: [],
      records: [
        {
          external_id: "z-item-1",
          metadata: {
            ...EMPTY_METADATA,
            title: "Zotero Tagged Paper",
            publication_year: 2025,
          },
          groups: [],
          user_tags: ["Reused Controlled", "Zotero Free Tag"],
          files: [],
        },
      ],
    });
    await f.app.importSessions.confirm(named.batch_id);
    expect(
      f.sql<{ n: number }[]>("SELECT count(*) AS n FROM folders")[0]!.n,
    ).toBe(0);
    const zLit = (
      await f.app.library.search({ query: { text: "Zotero Tagged Paper" } })
    ).items[0]!.literature.literature_id;
    const zAssign = (await f.app.tags.assignment(zLit))!;
    expect(zAssign.vocab_version).toBe(0);
    expect(zAssign.items).toHaveLength(2);
    expect(
      zAssign.items.every(
        (i) => i.origin === "manual" && i.evidence.length === 0,
      ),
    ).toBe(true);
    expect(zAssign.items.map((i) => i.tag_id)).toContain(existingId);
    const freeList = await f.app.tags.list({ controlled: false });
    expect(freeList.items.map((t) => t.name_en)).toEqual(["Zotero Free Tag"]);

    // Adhoc batch with import_user_tags: false still reports user-tags-disabled.
    const adhocDisabled = await f.app.importSessions.create(
      {
        format: "records",
        source: null,
        scope: "Adhoc disabled",
        file_name: "disabled.json",
        import_user_tags: false,
      },
      { kind: "local", origin: "web" },
    );
    await f.app.importSessions.putData(adhocDisabled.batch_id, 0, {
      groups: [],
      records: [
        {
          external_id: "ad-1",
          metadata: {
            ...EMPTY_METADATA,
            title: "Adhoc Disabled Paper",
            publication_year: 2025,
          },
          groups: [],
          user_tags: ["Should Not Import"],
          files: [],
        },
      ],
    });
    await f.app.importSessions.confirm(adhocDisabled.batch_id);
    const report = await f.app.importSessions.report(adhocDisabled.batch_id);
    expect(report.summary.excluded).toContainEqual({
      kind: "user-tags-disabled",
      count: 1,
    });
  } finally {
    await f.close();
  }
}, 30_000);

it("exposes controlled filtering, add, remove, and promote identically over MCP and HTTP", async () => {
  const f = await unparsedFixture();
  const query = await createQueryApplication(f.home);
  const host = createMcpServer({ home: f.home, maintenance: true });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "manual-tags-test", version: "1.0.0" });
  const web = await startQueryOnlyHttp({
    application: query,
    maintenance: {
      ingestPdf: f.app.maintenance!.ingestPdf,
      parseDocuments: f.app.documentProcessing.parseDocuments.bind(
        f.app.documentProcessing,
      ),
    },
    archiveOperation: async (op, req) =>
      op === "tags" ? manageTags(f.app.tags, req) : null,
  });
  try {
    await host.connect(serverTransport);
    await client.connect(clientTransport);

    // MCP add free tag -> list(controlled:false) -> promote -> remove.
    const mcpAdd = await client.callTool({
      name: "tags_manage",
      arguments: {
        operation: "add",
        request: { literature_id: f.litId, name: "MCP Free Tag" },
      },
    });
    expect(mcpAdd.isError).not.toBe(true);
    const mcpAssigned = parseTagAssignment(
      (mcpAdd.structuredContent as { result: unknown }).result,
    );
    const tagId = mcpAssigned.items[0]!.tag_id;

    const mcpList = await client.callTool({
      name: "tags_query",
      arguments: { operation: "list", request: { controlled: false } },
    });
    expect(mcpList.isError).not.toBe(true);
    const listedMcp = (
      mcpList.structuredContent as { result: { items: unknown[] } }
    ).result;
    const parsedMcp = listedMcp.items.map(parseTagListItem);
    expect(parsedMcp).toHaveLength(1);
    expect(parsedMcp[0]).toMatchObject({ tag_id: tagId, controlled: false });

    // HTTP session & verify identical query/maintenance tag endpoints.
    const root = await fetch(`${web.origin}/`);
    const cookie = root.headers.get("set-cookie")!.split(";")[0]!;
    const sess = await fetch(`${web.origin}/api/v1/maintenance/session`, {
      headers: { Cookie: cookie, Origin: web.origin },
    });
    expect(sess.status).toBe(200);
    const { csrf } = (await sess.json()) as { csrf: string };
    const headers = {
      "Content-Type": "application/json",
      Origin: web.origin,
      Cookie: cookie,
      "X-Sciretriever-Csrf": csrf,
      "X-Sciretriever-Protocol-Version": "1",
    };

    const httpList = await fetch(`${web.origin}/api/v1/query/tags`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        protocol_version: 1,
        request: { operation: "list", request: { controlled: false } },
      }),
    });
    expect(httpList.status).toBe(200);
    const httpItems = (
      (await httpList.json()) as {
        result: { items: { tag_id: string; controlled: boolean }[] };
      }
    ).result.items;
    expect(httpItems).toHaveLength(1);
    expect(httpItems[0]).toMatchObject({ tag_id: tagId, controlled: false });

    const httpPromote = await fetch(`${web.origin}/api/v1/maintenance/tags`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        protocol_version: 1,
        request: {
          operation: "promote",
          request: {
            tag_id: tagId,
            definition: { includes: "Promoted over HTTP", excludes: "" },
            expected_version: 0,
            reason: "HTTP promote",
          },
        },
      }),
    });
    expect(httpPromote.status).toBe(200);

    const httpRemove = await fetch(`${web.origin}/api/v1/maintenance/tags`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        protocol_version: 1,
        request: {
          operation: "remove",
          request: { literature_id: f.litId, tag_id: tagId },
        },
      }),
    });
    expect(httpRemove.status).toBe(200);
    const afterHttpRemove = parseTagAssignment(
      ((await httpRemove.json()) as { result: unknown }).result,
    );
    expect(afterHttpRemove.items).toEqual([]);
    expect(
      await queryTags(f.app.tags, {
        operation: "list",
        request: { controlled: true },
      }),
    ).toMatchObject({ total: 1 });
  } finally {
    await web.close();
    await query.close();
    await client.close();
    await host.close();
    await f.close();
  }
}, 45_000);
