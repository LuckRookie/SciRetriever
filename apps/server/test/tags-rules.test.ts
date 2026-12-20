import { expect, it } from "vitest";
import { parseConfiguration } from "../src/configuration/index.js";
import { renderConfigurationText } from "../src/configuration/owner.js";
import {
  validateCompoundName,
  orderedTagItems,
  mergeTagItems,
} from "../src/tags/rules.js";
import { topicDraft } from "./tag-fixture.js";
import type { Tag, TagAssignmentItem } from "@sciretriever/contracts";
const tag = (id: string, parent_id: string | null = null): Tag => ({
  ...topicDraft(id, parent_id),
  tag_id: id,
  status: "active",
  merged_into: null,
  controlled: true,
  locked: false,
  created_vocab_version: 1,
  backfilled_vocab_version: null,
  examples: [],
});
const item = (id: string, rank: number, locked = false): TagAssignmentItem => ({
  tag_id: id,
  rank,
  locked,
  reason: "Synthetic",
  origin: "auto",
  evidence: [],
});
it("rejects numbered compounds and code-only names and requires title/abstract support", () => {
  for (const name of ["compound 3a", "化合物 2", "ABC-123"])
    expect(() =>
      validateCompoundName({ ...topicDraft(name), kind: "compound" }),
    ).toThrow();
  expect(() =>
    validateCompoundName(
      { ...topicDraft("Zinc oxide"), kind: "compound" },
      "Nickel catalysis",
    ),
  ).toThrow();
  expect(() =>
    validateCompoundName(
      { ...topicDraft("Zinc oxide"), aliases: ["ZnO"], kind: "compound" },
      "ZnO photocatalysts",
    ),
  ).not.toThrow();
});
it("drops redundant ancestors, enforces contiguous order and prevents implicit movement of a locked tag", () => {
  const tags = new Map([
    ["parent", tag("parent")],
    ["child", tag("child", "parent")],
    ["other", tag("other")],
  ]);
  expect(
    orderedTagItems(
      [item("parent", 1), item("child", 2)],
      [],
      tags,
      6,
      "auto",
    ).map((i) => [i.tag_id, i.rank]),
  ).toEqual([["child", 1]]);
  // Manual full-page assign keeps both parent and child tags without dropping ancestors.
  expect(
    orderedTagItems(
      [item("child", 1), item("parent", 2)],
      [item("parent", 1), item("child", 2)],
      tags,
      6,
      "manual",
    ).map((i) => [i.tag_id, i.rank]),
  ).toEqual([
    ["child", 1],
    ["parent", 2],
  ]);
  expect(() =>
    orderedTagItems(
      [item("parent", 1), item("child", 2), item("other", 3)],
      [item("other", 3, true)],
      tags,
      6,
      "auto",
    ),
  ).toThrow();
});
it("keeps manual items out of locked-model rank conflicts, preserves manual children/parents during model runs, and retains manual origin on merge", () => {
  const tags = new Map([
    ["parent", tag("parent")],
    ["child", tag("child", "parent")],
    ["manual", tag("manual")],
    ["locked-auto", tag("locked-auto")],
    ["fresh-auto", tag("fresh-auto")],
  ]);
  const manualItem = (id: string, rank: number): TagAssignmentItem => ({
    tag_id: id,
    rank,
    locked: true,
    reason: "",
    origin: "manual",
    evidence: [],
  });
  // 1. Manual item ahead of a locked model item does not trigger tag-assignment-locked.
  const rebuilt = orderedTagItems(
    [
      item("locked-auto", 1, true),
      item("fresh-auto", 2, false),
      manualItem("manual", 3),
    ],
    [manualItem("manual", 1), item("locked-auto", 2, true)],
    tags,
    6,
    "auto",
  );
  expect(rebuilt.map((i) => [i.tag_id, i.origin])).toEqual([
    ["locked-auto", "auto"],
    ["fresh-auto", "auto"],
    ["manual", "manual"],
  ]);
  // 2. Model selecting parent of a manual child keeps the manual child without error.
  const withManualChild = orderedTagItems(
    [item("parent", 1, false), manualItem("child", 2)],
    [manualItem("child", 1)],
    tags,
    6,
    "auto",
  );
  expect(withManualChild.map((i) => [i.tag_id, i.origin])).toEqual([
    ["child", "manual"],
  ]);
  // 3. Model selecting child of a manual parent keeps both without dropping manual parent.
  const withManualParent = orderedTagItems(
    [item("child", 1, false), manualItem("parent", 2)],
    [manualItem("parent", 1)],
    tags,
    6,
    "auto",
  );
  expect(withManualParent.map((i) => [i.tag_id, i.origin])).toEqual([
    ["child", "auto"],
    ["parent", "manual"],
  ]);
  // 4. Merging manual + model item preserves origin:"manual" and attaches model evidence in either order.
  const ev = [
    {
      document_version_id: "00000000-0000-4000-8000-000000000099",
      segment_ids: ["s1"],
    },
  ];
  const m1 = mergeTagItems(
    [
      manualItem("manual", 1),
      { ...item("fresh-auto", 2, false), evidence: ev },
    ],
    "fresh-auto",
    "manual",
  );
  expect(m1).toEqual([
    expect.objectContaining({
      tag_id: "manual",
      origin: "manual",
      locked: true,
      evidence: ev,
    }),
  ]);
  const m2 = mergeTagItems(
    [
      { ...item("fresh-auto", 1, false), evidence: ev },
      manualItem("manual", 2),
    ],
    "manual",
    "fresh-auto",
  );
  expect(m2).toEqual([
    expect.objectContaining({
      tag_id: "fresh-auto",
      origin: "manual",
      locked: true,
      evidence: ev,
    }),
  ]);
});
it("roundtrips independent tag task bindings and bounded controls without changing the shared runtime backend", () => {
  const text =
    '[providers.fixture]\napi="openai-chat-completions"\nbase_url="http://127.0.0.1:1/v1"\n[models."fixture/tagger"]\n[models."fixture/curator"]\n[tags]\nmodel="fixture/tagger"\nconsolidation_model="fixture/curator"\nbackfill_model="fixture/tagger"\nmax_per_literature=4\ncandidate_k=12\nbackfill_batch=3\n';
  const config = parseConfiguration(text);
  expect(config.tags).toEqual({
    model: "fixture/tagger",
    consolidation_model: "fixture/curator",
    backfill_model: "fixture/tagger",
    max_per_literature: 4,
    candidate_k: 12,
    backfill_batch: 3,
  });
  expect(parseConfiguration(renderConfigurationText(config)).tags).toEqual(
    config.tags,
  );
  expect(() => parseConfiguration("[tags]\nmax_per_literature=0")).toThrow();
  expect(() => parseConfiguration('[tags]\nmodel="missing/model"')).toThrow();
});
