import { expect, it } from "vitest";
import {
  parseDocumentLayout,
  parseArchiveBuildRequest,
  parseArchiveTextBundleV2,
  parseProofreadVersionV2,
  verifyStructureAnnotation,
  type ArchiveTextBundleV2,
  type ArrangementOperation,
} from "@sciretriever/contracts";
import { archiveTextFixture, arranged } from "./archive-text-fixture.js";
import { byteHash } from "../src/archive/text-source.js";
import {
  renderArrangement,
  arrangedBuilderFor,
  arrangementAnnotation,
  arrangedStructureSatisfied,
} from "../src/archive/render.js";
import {
  archiveTextVersion,
  pendingArchivePages,
} from "../src/archive/text-pipeline.js";
import { emptyArchiveUsage } from "../src/archive/text-session.js";
import { mapMarkdownEdit } from "../src/archive/markdown-edit.js";
import {
  reviewArrangement,
  acceptArrangement,
} from "../src/archive/arrangement.js";
const assigned = (
  id: string,
  role: import("@sciretriever/contracts").ArchiveSectionRole,
): Extract<ArrangementOperation, { kind: "assign" }> => ({
  kind: "assign",
  leaf_id: id,
  target:
    role === "additional" ? { role, original_heading_leaf_id: null } : { role },
  presentation: { kind: "content" },
});
const doc = "00000000-0000-0000-0000-000000000999";
it("renders equation LaTeX once and excludes its unused screenshot from the v4 closure", async () => {
  const f = await archiveTextFixture([
    { text: "E = mc^2", type: "equation", image: true },
    { text: "$$\nF = ma\n$$", type: "equation", image: true },
    { text: "\\[x = y\\]", type: "equation", image: true },
  ]);
  const b = bundle(f.source),
    rendered = renderArrangement(b, f.source.raw.resources);
  expect(rendered.markdown.toString()).toBe(
    "$$\nE = mc^2\n$$\n\n$$\nF = ma\n$$\n\n\\[x = y\\]\n\n",
  );
  expect(rendered.resources).toEqual([]);
  expect(
    rendered.structural_ranges.some((r) => r.kind === "resource-reference"),
  ).toBe(false);
  for (const span of rendered.source_map)
    expect(
      rendered.markdown.subarray(span.start_utf8, span.end_utf8).toString(),
    ).toBe(
      b.leaves.find((r) => r.leaf.leaf_id === span.leaf_id)!.corrected_text,
    );
});
it("retains screenshots for empty equations and ordinary images in v4", async () => {
  const f = await archiveTextFixture([
    { text: "", type: "equation", image: true },
    { text: "  \n", type: "equation", image: true },
    { text: "", type: "image", image: true },
  ]);
  const rendered = renderArrangement(bundle(f.source), f.source.raw.resources);
  expect(
    rendered.markdown.toString().match(/!\[\]\(images\/fixture.png\)/g),
  ).toHaveLength(3);
  expect(rendered.markdown.toString()).not.toContain("$$");
  expect(rendered.resources).toEqual(f.source.raw.resources);
});
it.each([
  [
    "source-order-leaves-v3",
    "7a92ccddc553c1ea08e919065d9bef3a4421cefe1aed7450c6ff14a1514babb3",
    "9368139eedf87760b496db2d9b6f96628ee999765d5e741ce87753e93b7e93f5",
  ],
  [
    "arranged-leaves-v2",
    "530626c8ab28d7df6c254abf14835af733d601a657a660d22f347dc65b2c8fdf",
    "93602e341a1fcb7ae625d7eb1d0b75eccaf4d42f0161fc17a3cdb8cfb72430d3",
  ],
] as const)(
  "reproduces the pre-v4 Markdown and structure bytes for %s",
  async (builder, markdownHash, structureHash) => {
    const f = await archiveTextFixture([
      { text: "Original equation heading", type: "title" },
      { text: "E = mc^2", type: "equation", image: true },
      { text: "$$\nF = ma\n$$", type: "equation", image: true },
      { text: "原文 α🙂 continues.", page: 1 },
    ]);
    const rendered = renderArrangement(
      bundle(f.source),
      f.source.raw.resources,
      builder,
    );
    expect(byteHash(rendered.markdown)).toBe(markdownHash);
    expect(rendered.sha256).toBe(structureHash);
    expect(rendered.resources).toEqual(f.source.raw.resources);
  },
);
function bundle(
  source: Awaited<ReturnType<typeof archiveTextFixture>>["source"],
  operations?: readonly ArrangementOperation[],
  format_rule?: string,
): ArchiveTextBundleV2 {
  const base = operations ?? arranged(source).operations,
    review = reviewArrangement(source, base);
  const snapshot = acceptArrangement(
      source,
      {
        schema_version: 1,
        source_input_sha256: source.input_sha256,
        reviewed_candidates_sha256: review.candidates_sha256,
        operations: base,
        break_decisions: review.candidates.map((c) =>
          base.some(
            (o) =>
              o.kind === "merge" &&
              o.leaf_ids.includes(c.left_leaf_id) &&
              o.leaf_ids.includes(c.right_leaf_id),
          )
            ? { candidate_id: c.candidate_id, decision: "merge" }
            : {
                candidate_id: c.candidate_id,
                decision: "keep",
                reason: "synthetic",
              },
        ),
      },
      "c".repeat(64),
      { format_rule },
    ),
    destinations = new Map(
      snapshot.destinations.map((d) => [d.leaf_id, d.destination]),
    );
  return parseArchiveTextBundleV2({
    schema_version: 2,
    page_count: source.raw.page_count,
    source_blocks: source.blocks,
    arrangement: snapshot,
    leaves: snapshot.leaves.map((leaf) => ({
      leaf,
      destination: destinations.get(leaf.leaf_id),
      corrected_text: leaf.original_text,
      correction_ids: [],
      text_source: "parser",
      basis: "text-layer",
    })),
  });
}
it("renders cross-footnote/figure/caption merges in place, with exact leaf payload ranges and retained resource closure", async () => {
  const f = await archiveTextFixture([
    { text: "Cross-" },
    { text: "Independent note.", type: "footnote" },
    { text: "", type: "image", image: true },
    { text: "Figure 1. Synthetic.", type: "caption" },
    { text: "page paragraph." },
    { text: "Keywords: exact.", type: "text" },
  ]);
  const leaves = arranged(f.source).leaves,
    ops: ArrangementOperation[] = leaves.map((l, i) => ({
      ...assigned(
        l.leaf_id,
        i === 1 ? "end-matter" : i === 5 ? "keywords" : "methods",
      ),
    }));
  ops.push(
    { kind: "merge", leaf_ids: [leaves[0]!.leaf_id, leaves[4]!.leaf_id] },
    {
      kind: "caption",
      object_leaf_id: leaves[2]!.leaf_id,
      caption_leaf_ids: [leaves[3]!.leaf_id],
      object_kind: "figure",
    },
  );
  const b = bundle(f.source, ops),
    rendered = renderArrangement(b, f.source.raw.resources),
    text = rendered.markdown.toString();
  expect(text).toContain("Cross-page paragraph.");
  expect(text.indexOf("Independent note.")).toBeGreaterThan(
    text.indexOf("Cross-page paragraph."),
  );
  expect(rendered.source_map).toHaveLength(6);
  for (const range of rendered.source_map)
    expect(
      rendered.markdown.subarray(range.start_utf8, range.end_utf8).toString(),
    ).toBe(leaves.find((l) => l.leaf_id === range.leaf_id)!.original_text);
  const a = arrangementAnnotation(doc, "main", b, rendered);
  expect(await verifyStructureAnnotation(a)).toEqual(a);
  expect(a.figures[0]!.caption_segment_ids).toEqual([leaves[3]!.leaf_id]);
  expect(
    a.segment_roles.find((s) => s.segment_id === leaves[1]!.leaf_id)!.role,
  ).toBe("end-matter");
  expect(a.sections.some((s) => s.role === "keywords")).toBe(true);
  expect(rendered.resources).toHaveLength(1);
});
it("keeps original subheadings and excludes heading-only sections from readiness", async () => {
  const f = await archiveTextFixture([
      { text: "Experimental Section", type: "title" },
    ]),
    leaf = arranged(f.source).leaves[0]!,
    b = bundle(f.source, [
      {
        ...assigned(leaf.leaf_id, "methods"),
        presentation: { kind: "subheading", level: 3 },
      },
    ]),
    rendered = renderArrangement(b, []),
    annotation = arrangementAnnotation(doc, "main", b, rendered);
  expect(rendered.markdown.toString()).toContain("### Experimental Section");
  expect(rendered.structure.sections).toHaveLength(1);
  expect(annotation.body_content_leaf_ids).toEqual([]);
  expect(arrangedStructureSatisfied(annotation, b)).toBe(false);
});
it("keeps first-page article information before the body instead of sorting by skeleton role", async () => {
  const f = await archiveTextFixture([
      { text: "Affiliation: Northlight Institute.", page: 0 },
      { text: "We introduce the work.", page: 0 },
      { text: "The work is concluded.", page: 2 },
    ]),
    [affiliation, intro, conclusion] = arranged(f.source).leaves,
    b = bundle(f.source, [
      assigned(affiliation!.leaf_id, "end-matter"),
      assigned(intro!.leaf_id, "introduction"),
      assigned(conclusion!.leaf_id, "conclusion"),
    ]),
    rendered = renderArrangement(b, []),
    text = rendered.markdown.toString();
  expect(text.indexOf("The work is concluded.")).toBeGreaterThan(
    text.indexOf("Affiliation: Northlight Institute."),
  );
  expect(rendered.structure.segments.map((s) => s.page)).toEqual([0, 0, 2]);
});
it("renders native headings once and adds display-math structure without altering formula payload", async () => {
  const f = await archiveTextFixture([
      { text: "Original title", type: "title" },
      { text: "Experimental Section", type: "title" },
      { text: "E = mc^2", type: "equation" },
      { text: "$$\nF = ma\n$$", type: "equation" },
    ]),
    leaves = arranged(f.source).leaves;
  const b = bundle(
      f.source,
      leaves.map((l, i) => ({
        ...assigned(l.leaf_id, i === 0 ? "title" : "methods"),
        presentation:
          i < 2
            ? { kind: "section-heading" as const }
            : { kind: "content" as const },
      })),
    ),
    r = renderArrangement(b, []),
    text = r.markdown.toString();
  expect(text).toContain(
    "# Original title\n\n## Experimental Section\n\n$$\nE = mc^2\n$$",
  );
  expect(text).not.toContain("## 标题");
  expect(text).not.toContain("## 方法");
  expect(text.match(/\$\$/gu)).toHaveLength(4);
  for (const span of r.source_map)
    expect(r.markdown.subarray(span.start_utf8, span.end_utf8).toString()).toBe(
      leaves.find((l) => l.leaf_id === span.leaf_id)!.original_text,
    );
  expect(
    r.structural_ranges.filter((s) => s.kind === "equation-delimiter"),
  ).toHaveLength(2);
});
it("keeps split copyright out of Markdown without changing any other code point", async () => {
  const f = await archiveTextFixture([
      { text: "ABSTRACT: A😀B. © 2001 Elsevier. All rights reserved." },
    ]),
    root = f.source.blocks[0]!,
    cut = [...root.text.slice(0, root.text.indexOf("©"))].length;
  const { arrangementLeafId } = await import("../src/archive/arrangement.js"),
    left = arrangementLeafId(
      root.root_block_id,
      0,
      cut,
      f.source.raw.result_sha256,
    ),
    right = arrangementLeafId(
      root.root_block_id,
      cut,
      [...root.text].length,
      f.source.raw.result_sha256,
    );
  const b = bundle(f.source, [
      { kind: "split", root_block_id: root.root_block_id, cuts: [cut] },
      assigned(left, "abstract"),
      { kind: "drop", leaf_id: right, reason: "copyright" },
    ]),
    r = renderArrangement(b, []);
  expect(r.markdown.toString()).toContain("ABSTRACT: A😀B. ");
  expect(r.markdown.toString()).not.toContain("©");
  expect(r.source_map.map((s) => s.leaf_id)).toEqual([left]);
});
it("validates new archive requests and immutable V2 manifests without accepting the old write contract", async () => {
  expect(
    parseArchiveBuildRequest({
      schema_version: 2,
      literature_id: doc,
      mode: "full",
      from_step: "proofread",
      retry_page_indexes: [0, 2],
    }).retry_page_indexes,
  ).toEqual([0, 2]);
  for (const old of [
    { literature_id: doc },
    { schema_version: 2, literature_id: doc, from_step: "document" },
  ])
    expect(() => parseArchiveBuildRequest(old)).toThrow(
      expect.objectContaining({ code: "archive-contract-obsolete" }),
    );
  expect(() =>
    parseArchiveBuildRequest({
      schema_version: 2,
      literature_id: doc,
      from_step: "proofread",
      retry_page_indexes: [0, 0],
    }),
  ).toThrow();
  const f = await archiveTextFixture([{ text: "Exact." }]),
    snapshot = arranged(f.source),
    output = await archiveTextVersion(
      f.source,
      snapshot,
      pendingArchivePages(f.source, snapshot),
      emptyArchiveUsage(),
      {
        arrange: "synthetic",
        page_classify: "synthetic",
        suspects: "synthetic",
        correction: "synthetic",
        model_config_sha256: null,
      },
      [],
      null,
    );
  expect(await parseProofreadVersionV2(output.version)).toEqual(output.version);
  await expect(
    parseProofreadVersionV2({ ...output.version, unexpected: 1 }),
  ).rejects.toThrow();
  await expect(
    parseProofreadVersionV2({
      ...output.version,
      content_sha256: "0".repeat(64),
    }),
  ).rejects.toThrow();
  expect(() =>
    parseArchiveTextBundleV2({ ...output.bundle, leaves: [] }),
  ).toThrow();
});
it("refuses structural or ambiguous Markdown edits while mapping a unique leaf edit", async () => {
  const f = await archiveTextFixture([
      { text: "A😀B." },
      { text: "Another paragraph." },
    ]),
    b = bundle(f.source),
    r = renderArrangement(b, []),
    text = r.markdown.toString();
  expect(
    mapMarkdownEdit(r.markdown, text.replace("A😀B.", "AβB."), r.source_map),
  ).toMatchObject({
    status: "mapped",
    changes: [{ leaf_id: b.leaves[0]!.leaf.leaf_id, text: "AβB." }],
  });
  expect(
    mapMarkdownEdit(r.markdown, "new document", r.source_map),
  ).toMatchObject({ status: "mapping-conflict" });
});
it("sets a table note right below its table and caption in v6, records it in the table's group, and keeps moving page footnotes", async () => {
  const f = await archiveTextFixture([
      { text: "We report data$^{a}$ and notes$^{b}$." },
      { text: "", type: "table", html: "<table><tr><td>1</td></tr></table>" },
      { text: "Table 1 Optical data.", type: "caption" },
      { text: "$^{a}$ Absorption maximum.", type: "footnote" },
      { text: "$^{b}$ A page note.", type: "footnote" },
    ]),
    leaves = arranged(f.source).leaves.map((l) => l.leaf_id),
    base: ArrangementOperation[] = [
      ...leaves.map((id) => assigned(id, "results-discussion")),
      {
        kind: "caption",
        object_leaf_id: leaves[1]!,
        caption_leaf_ids: [leaves[2]!],
        object_kind: "table",
      },
    ];
  const order = (r: ReturnType<typeof renderArrangement>) =>
    r.structure.segments.map((s) => leaves.indexOf(s.segment_id));
  // Before the rule (v4): the table note is a page footnote and moves to the citing paragraph.
  const old = bundle(f.source, base),
    v4 = renderArrangement(old, []);
  expect(order(v4)).toEqual([0, 3, 4, 1, 2]);
  const fresh = bundle(
      f.source,
      [
        ...base,
        {
          kind: "caption",
          object_leaf_id: leaves[1]!,
          caption_leaf_ids: [leaves[3]!],
          object_kind: "table",
          relation: "table-note",
          source: "program",
          rule: "format-normalize-v1/table-note",
        },
      ],
      "format-normalize-v1",
    ),
    v6 = renderArrangement(fresh, []);
  expect(order(v6)).toEqual([0, 4, 1, 2, 3]);
  const [group] = v6.structure.layout!.figure_groups;
  expect(group).toMatchObject({
    kind: "table",
    objects: [{ segment_id: leaves[1] }],
    captions: [{ segment_id: leaves[2] }],
    notes: [{ segment_id: leaves[3] }],
  });
  expect(v6.structure.layout!.footnotes.map((n) => n.segment_id)).toEqual([
    leaves[4],
  ]);
  // The caption stays the table's caption in the annotation; the note is not one.
  expect(
    arrangementAnnotation(doc, "main", fresh, v6).figures[0]!
      .caption_segment_ids,
  ).toEqual([leaves[2]]);
  // The builder is chosen by the arrangement; an older one knows no table notes.
  expect(arrangedBuilderFor(old)).toBe("source-order-leaves-v4");
  expect(arrangedBuilderFor(fresh)).toBe("source-order-leaves-v6");
  expect(
    renderArrangement(fresh, [], "source-order-leaves-v4").structure.layout!
      .footnotes,
  ).toHaveLength(2);
  // A fixed v4 version still rebuilds byte for byte with its recorded builder.
  const again = renderArrangement(old, [], "source-order-leaves-v4");
  expect(byteHash(again.markdown)).toBe(byteHash(v4.markdown));
  expect(again.sha256).toBe(v4.sha256);
  expect(v4.structure.layout!.figure_groups[0]).not.toHaveProperty("notes");
});
it("groups a caption-less table with its note and refuses notes on non-tables in the layout", async () => {
  const f = await archiveTextFixture([
      { text: "", type: "table", html: "<table><tr><td>1</td></tr></table>" },
      { text: "$^{a}$ Note.", type: "footnote" },
    ]),
    leaves = arranged(f.source).leaves.map((l) => l.leaf_id),
    b = bundle(
      f.source,
      [
        ...leaves.map((id) => assigned(id, "results-discussion")),
        {
          kind: "caption",
          object_leaf_id: leaves[0]!,
          caption_leaf_ids: [leaves[1]!],
          object_kind: "table",
          relation: "table-note",
          source: "program",
          rule: "format-normalize-v1/table-note",
        },
      ],
      "format-normalize-v1",
    ),
    r = renderArrangement(b, []),
    layout = r.structure.layout!;
  expect(layout.figure_groups).toEqual([
    expect.objectContaining({
      captions: [],
      notes: [expect.objectContaining({ segment_id: leaves[1] })],
    }),
  ]);
  expect(layout.footnotes).toEqual([]);
  expect(() =>
    parseDocumentLayout({
      ...layout,
      figure_groups: [{ ...layout.figure_groups[0]!, kind: "figure" }],
    }),
  ).toThrow();
  expect(() =>
    parseDocumentLayout({
      ...layout,
      figure_groups: [{ ...layout.figure_groups[0]!, notes: [] }],
    }),
  ).toThrow();
});

it("normalizes chapter-prefixed and formula-initial numbered headings in v7 while preserving v4 bytes (035740bf)", async () => {
  const f = await archiveTextFixture([
    {
      text: "Surface Structures of Elemental and Compound Semiconductors",
      type: "title",
      page: 0,
    },
    { text: "C.B. DUKE", page: 0 },
    { text: "Xerox Webster Research Center", page: 0 },
    { text: "6.1. Introduction", type: "title", page: 1 },
    { text: "6.1.1. Scope and purpose", type: "title", page: 1 },
    { text: "The purpose of this chapter is to survey surfaces.", page: 1 },
    { text: "6.2. Elemental semiconductors", type: "title", page: 2 },
    { text: "6.2.1. Silicon", type: "title", page: 2 },
    {
      text: "6.2.1.1. Overview of Si surface structures",
      type: "title",
      page: 2,
    },
    { text: "6.2.1.2. $Si(111)(2\\times 1)$", type: "title", page: 3 },
    { text: "Cleaved Si(111) reconstructs.", page: 3 },
    { text: "References", type: "title", page: 4 },
    { text: "[1] Synthetic reference.", type: "reference", page: 4 },
  ]);
  const ids = arranged(f.source).leaves.map((l) => l.leaf_id);
  const ops: ArrangementOperation[] = [
    assigned(ids[0]!, "title"),
    assigned(ids[1]!, "authors"),
    assigned(ids[2]!, "end-matter"),
    {
      kind: "assign",
      leaf_id: ids[3]!,
      target: { role: "introduction" },
      presentation: { kind: "section-heading" },
    },
    {
      kind: "assign",
      leaf_id: ids[4]!,
      target: { role: "introduction" },
      presentation: { kind: "subheading", level: 2 },
    },
    assigned(ids[5]!, "introduction"),
    {
      kind: "assign",
      leaf_id: ids[6]!,
      target: { role: "results-discussion" },
      presentation: { kind: "section-heading" },
    },
    {
      kind: "assign",
      leaf_id: ids[7]!,
      target: { role: "results-discussion" },
      presentation: { kind: "subheading", level: 2 },
    },
    {
      kind: "assign",
      leaf_id: ids[8]!,
      target: { role: "results-discussion" },
      presentation: { kind: "subheading", level: 3 },
    },
    {
      kind: "assign",
      leaf_id: ids[9]!,
      target: { role: "results-discussion" },
      presentation: { kind: "subheading", level: 3 },
    },
    assigned(ids[10]!, "results-discussion"),
    {
      kind: "assign",
      leaf_id: ids[11]!,
      target: { role: "references" },
      presentation: { kind: "section-heading" },
    },
    assigned(ids[12]!, "references"),
  ];
  const b = bundle(f.source, ops);
  expect(arrangedBuilderFor(b)).toBe("source-order-leaves-v8");

  const v8 = renderArrangement(b, [], "source-order-leaves-v8");
  const sec = (title: string) =>
    v8.structure.sections.find((s) => s.title === title)!;
  const affil = v8.structure.sections.find(
    (s) => s.section_id === `s-${ids[2]}`,
  )!;
  expect(sec("6.1. Introduction").level).toBe(2);
  expect(sec("6.1.1. Scope and purpose").level).toBe(3);
  expect(sec("6.2. Elemental semiconductors").level).toBe(2);
  expect(sec("6.2.1. Silicon").level).toBe(3);
  expect(sec("6.2.1.1. Overview of Si surface structures").level).toBe(4);
  expect(sec("6.2.1.2. $Si(111)(2\\times 1)$").level).toBe(4);
  // First-page affiliation section closes before 6.1 instead of wrapping the whole chapter.
  expect(affil.end_utf8).toBe(sec("6.1. Introduction").start_utf8);

  // Historical v7 produces identical bytes when all non-abstract top headings are numbered.
  const v7 = renderArrangement(b, [], "source-order-leaves-v7");
  expect(v7.sha256).toBe(v8.sha256);
  expect(v7.markdown.equals(v8.markdown)).toBe(true);

  // Historical v4 reproduces the pre-v7 heading levels and wrapping behavior identically.
  const v4 = renderArrangement(b, [], "source-order-leaves-v4");
  expect(
    v4.structure.sections.find((s) => s.title === "6.1. Introduction")!.level,
  ).toBe(3);
  expect(
    v4.structure.sections.find(
      (s) => s.title === "6.2.1.2. $Si(111)(2\\times 1)$",
    )!.level,
  ).toBe(3);
  const v4Affil = v4.structure.sections.find(
    (s) => s.section_id === `s-${ids[2]}`,
  )!;
  expect(v4Affil.end_utf8).toBe(
    v4.structure.sections.find((s) => s.title === "References")!.start_utf8,
  );
});

it("closes first-page article_info before a deeper body heading in v7/v8", async () => {
  const f = await archiveTextFixture([
    { text: "Synthetic Article", type: "title", page: 0 },
    { text: "Department of Physics, Example University", page: 0 },
    { text: "Background", type: "title", page: 0 },
    { text: "Body text begins here.", page: 0 },
  ]);
  const ids = arranged(f.source).leaves.map((l) => l.leaf_id);
  const b = bundle(f.source, [
    assigned(ids[0]!, "title"),
    assigned(ids[1]!, "end-matter"),
    {
      kind: "assign",
      leaf_id: ids[2]!,
      target: { role: "introduction" },
      presentation: { kind: "subheading", level: 3 },
    },
    assigned(ids[3]!, "introduction"),
  ]);
  expect(arrangedBuilderFor(b)).toBe("source-order-leaves-v8");
  const v8 = renderArrangement(b, [], "source-order-leaves-v8");
  const affil = v8.structure.sections.find(
    (s) => s.section_id === `s-${ids[1]}`,
  )!;
  const bg = v8.structure.sections.find((s) => s.title === "Background")!;
  expect(affil.end_utf8).toBe(bg.start_utf8);
  const v7 = renderArrangement(b, [], "source-order-leaves-v7");
  expect(v7.sha256).toBe(v8.sha256);
  // Historical v4 keeps old nesting.
  const v4 = renderArrangement(b, [], "source-order-leaves-v4");
  const v4Affil = v4.structure.sections.find(
    (s) => s.section_id === `s-${ids[1]}`,
  )!;
  expect(v4Affil.end_utf8).toBeGreaterThan(bg.start_utf8);
});

it("opens a new body section for Extended Data figures after end-matter in v7/v8 while keeping body-internal floats unsplit (0dd2e454)", async () => {
  const f = await archiveTextFixture([
    {
      text: "Bevel-edge epitaxy of ferroelectric rBN single crystal",
      type: "title",
      page: 0,
    },
    { text: "Growth of rBN", type: "title", page: 0 },
    { text: "Main body paragraph.", page: 0 },
    { text: "", type: "image", image: true, page: 1 },
    { text: "Fig. 1 | Body figure caption.", type: "caption", page: 1 },
    { text: "Additional information", type: "title", page: 2 },
    {
      text: "Correspondence and requests for materials should be addressed to the authors.",
      page: 2,
    },
    { text: "", type: "image", image: true, page: 3 },
    {
      text: "Extended Data Fig. 1 | Designing terrace and bevel facets.",
      type: "caption",
      page: 3,
    },
  ]);
  const ids = arranged(f.source).leaves.map((l) => l.leaf_id);
  const b = bundle(f.source, [
    assigned(ids[0]!, "title"),
    {
      kind: "assign",
      leaf_id: ids[1]!,
      target: { role: "introduction" },
      presentation: { kind: "section-heading" },
    },
    assigned(ids[2]!, "introduction"),
    // A figure assigned to results-discussion inside body stays in Growth of rBN (no spurious split).
    assigned(ids[3]!, "results-discussion"),
    assigned(ids[4]!, "results-discussion"),
    {
      kind: "caption",
      object_leaf_id: ids[3]!,
      caption_leaf_ids: [ids[4]!],
      object_kind: "figure",
    },
    {
      kind: "assign",
      leaf_id: ids[5]!,
      target: { role: "end-matter" },
      presentation: { kind: "section-heading" },
    },
    assigned(ids[6]!, "end-matter"),
    // Extended Data Fig. 1 after Additional information (end-matter) has a body role.
    assigned(ids[7]!, "results-discussion"),
    assigned(ids[8]!, "results-discussion"),
    {
      kind: "caption",
      object_leaf_id: ids[7]!,
      caption_leaf_ids: [ids[8]!],
      object_kind: "figure",
    },
  ]);
  expect(arrangedBuilderFor(b)).toBe("source-order-leaves-v8");
  const v8 = renderArrangement(
    b,
    f.source.raw.resources,
    "source-order-leaves-v8",
  );
  const addInfo = v8.structure.sections.find(
    (s) => s.title === "Additional information",
  )!;
  const extSec = v8.structure.sections.find(
    (s) => s.section_id === `s-${ids[7]}`,
  )!;
  expect(extSec).toMatchObject({ level: 2, title: null });
  expect(addInfo.end_utf8).toBe(extSec.start_utf8);
  // Body-internal float (ids[3]) did NOT open a new section.
  expect(
    v8.structure.sections.find((s) => s.section_id === `s-${ids[3]}`),
  ).toBeUndefined();
  const annot = arrangementAnnotation(doc, "main", b, v8);
  expect(
    annot.sections.find((s) => s.section_id === extSec.section_id)?.role,
  ).toBe("results-discussion");

  // Historical v7 produces identical bytes for Extended Data figures after end-matter.
  const v7 = renderArrangement(
    b,
    f.source.raw.resources,
    "source-order-leaves-v7",
  );
  expect(v7.sha256).toBe(v8.sha256);
  expect(v7.markdown.equals(v8.markdown)).toBe(true);

  // Historical v4 keeps Extended Data Fig. 1 inside Additional information.
  const v4 = renderArrangement(
    b,
    f.source.raw.resources,
    "source-order-leaves-v4",
  );
  expect(
    v4.structure.sections.find((s) => s.section_id === `s-${ids[7]}`),
  ).toBeUndefined();
});

it("normalizes chapter-prefixed headings even after an unnumbered Contents section and avoids false shifts on ordinary papers (035740bf)", async () => {
  // Real 035740bf heading sequence when Contents is retained as an additional section-heading.
  const f = await archiveTextFixture([
    {
      text: "Surface Structures of Elemental and Compound Semiconductors",
      type: "title",
      page: 0,
    },
    { text: "C.B. DUKE", page: 0 },
    { text: "Xerox Webster Research Center", page: 0 },
    { text: "Contents", type: "title", page: 1 },
    { text: "6.1. Introduction 231", page: 1 },
    { text: "6.1. Introduction", type: "title", page: 2 },
    { text: "6.1.1. Scope and purpose", type: "title", page: 2 },
    { text: "Intro body.", page: 2 },
    { text: "6.2. Elemental semiconductors", type: "title", page: 3 },
    { text: "6.2.1. Silicon", type: "title", page: 3 },
    {
      text: "6.2.1.1. Overview of Si surface structures",
      type: "title",
      page: 3,
    },
    { text: "6.2.1.2. $Si(111)(2\\times 1)$", type: "title", page: 4 },
    { text: "6.5. Synopsis", type: "title", page: 5 },
    { text: "Chapter synopsis.", page: 5 },
    { text: "References", type: "title", page: 6 },
    { text: "[1] Synthetic reference.", type: "reference", page: 6 },
  ]);
  const ids = arranged(f.source).leaves.map((l) => l.leaf_id);
  const b = bundle(f.source, [
    assigned(ids[0]!, "title"),
    assigned(ids[1]!, "authors"),
    assigned(ids[2]!, "end-matter"),
    {
      kind: "assign",
      leaf_id: ids[3]!,
      target: { role: "additional", original_heading_leaf_id: ids[3]! },
      presentation: { kind: "section-heading" },
    },
    {
      kind: "assign",
      leaf_id: ids[4]!,
      target: { role: "additional", original_heading_leaf_id: ids[3]! },
      presentation: { kind: "content" },
    },
    {
      kind: "assign",
      leaf_id: ids[5]!,
      target: { role: "introduction" },
      presentation: { kind: "section-heading" },
    },
    {
      kind: "assign",
      leaf_id: ids[6]!,
      target: { role: "introduction" },
      presentation: { kind: "subheading", level: 2 },
    },
    assigned(ids[7]!, "introduction"),
    {
      kind: "assign",
      leaf_id: ids[8]!,
      target: { role: "results-discussion" },
      presentation: { kind: "section-heading" },
    },
    {
      kind: "assign",
      leaf_id: ids[9]!,
      target: { role: "results-discussion" },
      presentation: { kind: "subheading", level: 2 },
    },
    {
      kind: "assign",
      leaf_id: ids[10]!,
      target: { role: "results-discussion" },
      presentation: { kind: "subheading", level: 3 },
    },
    {
      kind: "assign",
      leaf_id: ids[11]!,
      target: { role: "results-discussion" },
      presentation: { kind: "subheading", level: 3 },
    },
    {
      kind: "assign",
      leaf_id: ids[12]!,
      target: { role: "conclusion" },
      presentation: { kind: "section-heading" },
    },
    assigned(ids[13]!, "conclusion"),
    {
      kind: "assign",
      leaf_id: ids[14]!,
      target: { role: "references" },
      presentation: { kind: "section-heading" },
    },
    assigned(ids[15]!, "references"),
  ]);
  expect(arrangedBuilderFor(b)).toBe("source-order-leaves-v8");
  const v8 = renderArrangement(b, [], "source-order-leaves-v8");
  const sec = (title: string) =>
    v8.structure.sections.find((s) => s.title === title)!;
  expect(sec("Contents").level).toBe(2);
  expect(sec("6.1. Introduction").level).toBe(2);
  expect(sec("6.1.1. Scope and purpose").level).toBe(3);
  expect(sec("6.2. Elemental semiconductors").level).toBe(2);
  expect(sec("6.2.1. Silicon").level).toBe(3);
  expect(sec("6.2.1.1. Overview of Si surface structures").level).toBe(4);
  expect(sec("6.2.1.2. $Si(111)(2\\times 1)$").level).toBe(4);
  expect(sec("6.5. Synopsis").level).toBe(2);
  // Contents closes cleanly right before 6.1. Introduction instead of wrapping the whole chapter.
  expect(sec("Contents").end_utf8).toBe(sec("6.1. Introduction").start_utf8);

  // Historical v7 preserves its frozen rule: unnumbered Contents blocks chapter-prefix shifting,
  // so 6.1-6.5 stay level 3 nested inside Contents up to References, while formula-initial 6.2.1.2 is level 5.
  const v7 = renderArrangement(b, [], "source-order-leaves-v7");
  const v7Sec = (title: string) =>
    v7.structure.sections.find((s) => s.title === title)!;
  expect(v7Sec("Contents").level).toBe(2);
  expect(v7Sec("6.1. Introduction").level).toBe(3);
  expect(v7Sec("6.2. Elemental semiconductors").level).toBe(3);
  expect(v7Sec("6.2.1.2. $Si(111)(2\\times 1)$").level).toBe(5);
  expect(v7Sec("6.5. Synopsis").level).toBe(3);
  expect(v7Sec("Contents").end_utf8).toBe(v7Sec("References").start_utf8);

  // Counterexample 1: numbered subheadings spanning different prefixes (1.1, 1.2, 2.1) do NOT shift.
  const multiPrefix = await archiveTextFixture([
    { text: "Paper Title", type: "title", page: 0 },
    { text: "1.1 Background", type: "title", page: 0 },
    { text: "1.2 Motivation", type: "title", page: 0 },
    { text: "2.1 Method", type: "title", page: 0 },
  ]);
  const mpIds = arranged(multiPrefix.source).leaves.map((l) => l.leaf_id);
  const mpBundle = bundle(multiPrefix.source, [
    assigned(mpIds[0]!, "title"),
    {
      kind: "assign",
      leaf_id: mpIds[1]!,
      target: { role: "introduction" },
      presentation: { kind: "section-heading" },
    },
    {
      kind: "assign",
      leaf_id: mpIds[2]!,
      target: { role: "introduction" },
      presentation: { kind: "section-heading" },
    },
    {
      kind: "assign",
      leaf_id: mpIds[3]!,
      target: { role: "methods" },
      presentation: { kind: "section-heading" },
    },
  ]);
  expect(arrangedBuilderFor(mpBundle)).toBe("source-order-leaves-v4");

  // Counterexample 2: short paper with unnumbered top sections (Introduction, Methods) and
  // numbered subheadings only under one section (2.1, 2.2) does NOT promote 2.1/2.2 to level 2.
  const subOnly = await archiveTextFixture([
    { text: "Short Paper", type: "title", page: 0 },
    { text: "Introduction", type: "title", page: 0 },
    { text: "Intro text.", page: 0 },
    { text: "Methods", type: "title", page: 0 },
    { text: "2.1 Preparation", type: "title", page: 0 },
    { text: "Prep text.", page: 0 },
    { text: "2.2 Measurement", type: "title", page: 0 },
    { text: "Measure text.", page: 0 },
  ]);
  const soIds = arranged(subOnly.source).leaves.map((l) => l.leaf_id);
  const soBundle = bundle(subOnly.source, [
    assigned(soIds[0]!, "title"),
    {
      kind: "assign",
      leaf_id: soIds[1]!,
      target: { role: "introduction" },
      presentation: { kind: "section-heading" },
    },
    assigned(soIds[2]!, "introduction"),
    {
      kind: "assign",
      leaf_id: soIds[3]!,
      target: { role: "methods" },
      presentation: { kind: "section-heading" },
    },
    {
      kind: "assign",
      leaf_id: soIds[4]!,
      target: { role: "methods" },
      presentation: { kind: "subheading", level: 3 },
    },
    assigned(soIds[5]!, "methods"),
    {
      kind: "assign",
      leaf_id: soIds[6]!,
      target: { role: "methods" },
      presentation: { kind: "subheading", level: 3 },
    },
    assigned(soIds[7]!, "methods"),
  ]);
  expect(arrangedBuilderFor(soBundle)).toBe("source-order-leaves-v4");
  const soRendered = renderArrangement(soBundle, [], "source-order-leaves-v8");
  expect(
    soRendered.structure.sections.find((s) => s.title === "Methods")!.level,
  ).toBe(2);
  expect(
    soRendered.structure.sections.find((s) => s.title === "2.1 Preparation")!
      .level,
  ).toBe(3);
  expect(
    soRendered.structure.sections.find((s) => s.title === "2.2 Measurement")!
      .level,
  ).toBe(3);
});
