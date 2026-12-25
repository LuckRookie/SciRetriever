import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { ArchiveStepReceipt } from "@sciretriever/contracts";
import {
  layersSectionKey,
  layersStaticPrefix,
  packLayersSections,
  sectionsInputParts,
  translationSectionsInput,
} from "../src/layers/batch.js";
import {
  checkSectionsAnswer,
  checkTranslationSectionsAnswer,
  emptyDropped,
  layersParts,
  numberedPoints,
  translationDocumentInput,
  type LayersFigure,
  type LayersGroup,
  type LayersParagraph,
  type LayersPlan,
} from "../src/layers/check.js";
import { DocumentLayersStore } from "../src/layers/document.js";
import {
  DocumentTranslationService,
  DocumentTranslationStore,
} from "../src/translation/document.js";
import { archiveFixture, mainBuildTarget } from "./archive-fixture.js";
import { defaultLayersReply } from "./core-processing-fixture.js";

const syntheticSentence = (topic: string, from: number) =>
  Array.from(
    { length: 5 },
    (_, i) =>
      `The ${topic} sample ${from + i} showed a stable synthetic spectrum near ${400 + from + i} nm in water.`,
  ).join(" ");

function buildSamplePaper(bodyCount: number, repeats: number): string {
  const para = (n: number) =>
    `Sample ${n} measured optical absorption spectra in water across repeated runs. `.repeat(
      repeats,
    );
  const middle = Array.from({ length: Math.max(0, bodyCount - 2) }, (_, i) =>
    para(i + 2),
  ).join("\n\n");
  return (
    `# Abstract\n\n${para(1)}\n\n# Introduction\n\n${middle}\n\n` +
    `# Conclusion\n\n${para(bodyCount)}\n\n# References\n\n[1] Synthetic.\n`
  );
}

function classifyLane2Substep(system: string): string | null {
  if (system.startsWith("You write the reading notes of one "))
    return "layers-section";
  if (system.startsWith("You write the digest of a whole document"))
    return "layers-document";
  if (system.startsWith("You extract a bilingual terminology glossary"))
    return "glossary";
  if (system.startsWith("You translate the paragraphs")) return "translate";
  if (/^You rewrite in .+ the reading notes of one /u.test(system))
    return "layers-translation-section";
  if (/^You rewrite in .+ the digest of a whole document/u.test(system))
    return "layers-translation-document";
  if (system.startsWith("You align a scientific paper's paragraphs"))
    return "align";
  return null;
}

async function mainSteps(
  e: Awaited<ReturnType<typeof archiveFixture>>,
): Promise<readonly ArchiveStepReceipt[]> {
  return (await e.app.archive.status(e.id)).parts.find(
    (p) => p.part === "main",
  )!.steps;
}

it("Scheme 1 & 3 unit checks: packs small sections, skips empty, keeps static prefix first, checks dropped.sections and omits notes from translationDocumentInput", () => {
  const p1: LayersParagraph = {
    short: "p1",
    unit_id: "u1",
    source:
      "The first sample showed a peak near 401 nm in water. It was stable for 12 days.",
    start_utf8: 0,
    kind: "paragraph",
    figure: null,
    section_id: "sec1",
    annotatable: true,
  };
  const p2: LayersParagraph = {
    short: "p2",
    unit_id: "u2",
    source: "The second sample showed a peak near 402 nm. Its yield was 85 %.",
    start_utf8: 100,
    kind: "paragraph",
    figure: null,
    section_id: "sec3",
    annotatable: true,
  };
  const f1: LayersFigure = {
    short: "f1",
    segment_id: "fig1",
    kind: "figure",
    start_utf8: 90,
    caption: "Figure 1. Spectra.",
    text: "Figure 1. Spectra.",
    section_id: "sec1",
  };
  const f2: LayersFigure = {
    short: "f2",
    segment_id: "tab1",
    kind: "table",
    start_utf8: 200,
    caption: "Table 1. Yields.",
    text: "Table 1. Yields.",
    section_id: "sec3",
  };
  const g1: LayersGroup = {
    section_id: "sec1",
    heading: {
      short: "s1",
      segment_id: "h1",
      section_id: "sec1",
      line: "Introduction",
      level: 1,
    },
    paragraphs: [p1],
    figures: [f1],
    parts: [[p1]],
  };
  const emptyGroup: LayersGroup = {
    section_id: "sec-empty",
    heading: {
      short: "s2",
      segment_id: "h2",
      section_id: "sec-empty",
      line: "Empty",
      level: 1,
    },
    paragraphs: [],
    figures: [],
    parts: [],
  };
  const g3: LayersGroup = {
    section_id: "sec3",
    heading: {
      short: "s3",
      segment_id: "h3",
      section_id: "sec3",
      line: "Results",
      level: 1,
    },
    paragraphs: [p2],
    figures: [f2],
    parts: [[p2]],
  };
  const bigParagraphs = Array.from({ length: 45 }, (_, i) => ({
    ...p1,
    short: `p${i + 10}`,
    unit_id: `u${i + 10}`,
    section_id: "sec4",
  }));
  const g4: LayersGroup = {
    section_id: "sec4",
    heading: {
      short: "s4",
      segment_id: "h4",
      section_id: "sec4",
      line: "Discussion",
      level: 1,
    },
    paragraphs: bigParagraphs,
    figures: [],
    parts: layersParts(bigParagraphs, (p) => p.source),
  };

  const packed = packLayersSections(
    [
      { group: g1, items: g1.paragraphs },
      { group: emptyGroup, items: emptyGroup.paragraphs },
      { group: g3, items: g3.paragraphs },
      { group: g4, items: g4.paragraphs },
    ],
    (p) => p.source,
  );
  expect(packed.length).toBe(3);
  expect(packed[0]!.map((s) => layersSectionKey(s.group))).toEqual([
    "s1",
    "s3",
  ]);
  expect(packed[1]![0]!.part).toEqual({ index: 1, of: 2 });
  expect(packed[2]![0]!.part).toEqual({ index: 2, of: 2 });

  const plan: LayersPlan = {
    title: "Synthetic spectra",
    abstract: "Synthetic abstract context.",
    headings: new Map([
      ["s1", g1.heading!],
      ["s3", g3.heading!],
      ["s4", g4.heading!],
    ]),
    paragraphs: new Map([
      ["p1", p1],
      ["p2", p2],
    ]),
    units: new Map([
      ["u1", p1],
      ["u2", p2],
    ]),
    figures: new Map([
      ["f1", f1],
      ["f2", f2],
    ]),
    groups: [g1, g3, g4],
    body_code_points: 4000,
    annotatable: 2,
  };
  const firstParts = sectionsInputParts(
    plan,
    packed[0]!.map((s) => ({
      group: s.group,
      paragraphs: s.items,
      part: s.part,
    })),
  );
  const secondParts = sectionsInputParts(
    plan,
    packed[1]!.map((s) => ({
      group: s.group,
      paragraphs: s.items,
      part: s.part,
    })),
  );
  expect(firstParts.prefix).toBe(layersStaticPrefix(plan) + "\n\n");
  expect(firstParts.prefix).toBe(secondParts.prefix);
  expect(firstParts.prefix).not.toContain("▶");
  expect(firstParts.dynamic).toContain(
    "Current sections (▶ marks each section in this request):\n▶ [s1] Introduction\n▶ [s3] Results",
  );

  // checkSectionsAnswer splits output back per section, scopes `see`, and counts missing sections.
  const dropped = emptyDropped();
  const checked = checkSectionsAnswer(
    {
      sections: [
        {
          section_id: "s1",
          statement: "Introduction states the peak.",
          label: "peak",
        },
      ],
      units: [
        {
          id: "p1",
          statement: "First sample peaks at 401 nm.",
          reason: "",
          label: "peak",
          kind: "finding",
          key_terms: [],
          evidence: ["The first sample showed a peak near 401 nm in water."],
          see: ["f1", "f2"],
        },
        {
          id: "p2",
          statement: "Second sample yields 85 %.",
          reason: "",
          label: "yield",
          kind: "finding",
          key_terms: [],
          evidence: ["The second sample showed a peak near 402 nm."],
          see: ["f2"],
        },
      ],
    },
    [
      { group: g1, paragraphs: [p1], part: false },
      { group: g3, paragraphs: [p2], part: false },
    ],
    dropped,
  );
  expect(checked.notes[0]!.see).toEqual(["fig1"]);
  expect(checked.notes[1]!.see).toEqual(["tab1"]);
  expect(checked.lines.get("sec1")).toEqual({
    statement: "Introduction states the peak.",
    label: "peak",
  });
  expect(checked.lines.has("sec3")).toBe(false);
  expect(dropped).toMatchObject({ sections: 1, see: 1 });

  // Multi-section translation check splits lines & counts missing section.
  const points = numberedPoints(checked.notes, null);
  const trBatch = [
    {
      group: g1,
      heading: "引言",
      paragraphs: [
        {
          paragraph: p1,
          point: points[0]!,
          translation: "第一样品峰值。",
          evidence: [0],
        },
      ],
      part: null,
      originalLine: "Introduction states the peak.",
    },
    {
      group: g3,
      heading: "结果",
      paragraphs: [
        {
          paragraph: p2,
          point: points[1]!,
          translation: "第二样品收率。",
          evidence: [0],
        },
      ],
      part: null,
      originalLine: "Results show high yield.",
    },
  ];
  const trInput = JSON.parse(
    translationSectionsInput(
      plan,
      trBatch,
      Buffer.from(`${p1.source}\n\n${p2.source}`),
    ),
  ) as { sections: { section_id: string }[] };
  expect(trInput.sections.map((s) => s.section_id)).toEqual(["s1", "s3"]);
  const trDropped = {
    points: 0,
    sections: 0,
    reasons: 0,
    labels: 0,
    key_terms: 0,
    evidence: 0,
    places: 0,
    data_values: 0,
  };
  const trChecked = checkTranslationSectionsAnswer(
    {
      sections: [
        { section_id: "s1", statement: "引言提出峰值。", label: "峰值" },
      ],
      units: [
        {
          id: "p1",
          statement: "第一样品峰值。",
          reason: "",
          label: "峰值",
          key_terms: [],
          evidence: [{ id: "e1", quote: "第一样品峰值。" }],
        },
        {
          id: "p2",
          statement: "第二样品收率。",
          reason: "",
          label: "收率",
          key_terms: [],
          evidence: [{ id: "e1", quote: "第二样品收率。" }],
        },
      ],
    },
    trBatch.map((s) => ({ ...s, part: false })),
    trDropped,
  );
  expect(trChecked.lines.get("sec1")).toEqual({
    statement: "引言提出峰值。",
    label: "峰值",
  });
  expect(trChecked.lines.has("sec3")).toBe(false);
  expect(trDropped.sections).toBe(1);

  // Scheme 3: translationDocumentInput omits per-paragraph notes.
  const docJson = JSON.parse(
    translationDocumentInput(
      plan,
      {
        digest: {
          summary: { text: "Summary.", units: ["u1"], key_terms: [] },
          keywords: [],
          limits: [],
          advice: {
            text: null,
            not_given: null,
            units: [],
            key_terms: [],
            places: [],
          },
        },
        data: [],
      },
      [{ heading: "引言", line: "引言提出峰值。" }],
    ),
  ) as { sections: Record<string, unknown>[] };
  expect(docJson.sections).toEqual([
    { heading: "引言", line: "引言提出峰值。" },
  ]);
  expect(docJson.sections[0]).not.toHaveProperty("notes");
});

it("Scheme 2: alignment batches by 16,000-code-point bilingual limit and uses dedicated cache_key", async () => {
  const runAlignCase = async (bodyCount: number, tag: string) => {
    const seenKeys = new Set<string>();
    const batchSizes: number[] = [];
    const e = await archiveFixture({
      offline: true,
      inspectAgentRequest: ({ headers, system }) => {
        if (classifyLane2Substep(system) === "align") {
          const key = headers.find(([k]) => k === "session_id")?.[1];
          if (key) seenKeys.add(key);
        }
      },
    });
    try {
      e.setText(buildSamplePaper(bodyCount, 9));
      e.setTranslation((input) => ({
        translations: input.units.map((u) =>
          ["Abstract", "Introduction", "Conclusion"].includes(u.text)
            ? { id: u.id, translation: `译${u.text.slice(0, 2)}` }
            : {
                id: u.id,
                translation:
                  `我们在水溶液中对样品 ${u.id} 进行了重复的紫外可见吸收光谱测定，记录了峰位与半峰宽并在多次独立重复实验中获得了高度稳定的光谱结果。`.repeat(
                    9,
                  ),
              },
        ),
      }));
      e.setAlignment((input) => {
        batchSizes.push(input.units.length);
        return {
          units: input.units.map((u) => {
            const eCount = [...u.original.matchAll(/\[(\d+)\]/gu)].length;
            const cCount = [...u.translation.matchAll(/\[(\d+)\]/gu)].length;
            const common = Math.min(eCount, cCount);
            const pairs: string[] = [];
            for (let i = 1; i < common; i++) pairs.push(`${i}|${i}`);
            if (common > 0)
              pairs.push(
                `${common === eCount ? eCount : `${common}-${eCount}`}|${common === cCount ? cCount : `${common}-${cCount}`}`,
              );
            return { id: u.id, pairs };
          }),
        };
      });
      await e.submit(tag);
      const alignStep = (await mainSteps(e)).find((s) => s.step === "align")!;
      return {
        calls: alignStep.calls,
        status: alignStep.status,
        batchSizes,
        seenKeys,
      };
    } finally {
      await e.close();
    }
  };

  // ~14,000 combined bilingual chars -> 1 batch under 16,000 (was 3 under 6,000).
  const single = await runAlignCase(10, "align-16k-one");
  expect(single.status).toBe("done");
  expect(single.calls).toBe(1);
  expect(single.batchSizes).toEqual([10]);
  expect(single.seenKeys.size).toBe(1);

  // ~20,000 combined bilingual chars -> splits into 2 batches.
  const split = await runAlignCase(14, "align-16k-two");
  expect(split.status).toBe("done");
  expect(split.calls).toBe(2);
  expect(split.batchSizes.length).toBe(2);
  expect(split.batchSizes.reduce((a, b) => a + b, 0)).toBe(14);
}, 30_000);

it("Scheme 3: full-text translation batches up to 3,000 code points and separates glossary/translate cache keys", async () => {
  const runTranslateCase = async (bodyCount: number, tag: string) => {
    const keysByKind = new Map<string, Set<string>>();
    const batchCounts: number[] = [];
    const e = await archiveFixture({
      offline: true,
      inspectAgentRequest: ({ headers, system }) => {
        const kind = classifyLane2Substep(system);
        const key = headers.find(([k]) => k === "session_id")?.[1];
        if (!kind || !key) return;
        const set = keysByKind.get(kind) ?? new Set<string>();
        set.add(key);
        keysByKind.set(kind, set);
      },
    });
    try {
      e.setText(buildSamplePaper(bodyCount, 12));
      e.setTranslation((input) => {
        batchCounts.push(input.units.length);
        return {
          translations: input.units.map((u) => ({
            id: u.id,
            translation: `译文：${u.text}`,
          })),
        };
      });
      await e.submit(tag);
      const tStep = (await mainSteps(e)).find((s) => s.step === "translate")!;
      return { tStep, batchCounts, keysByKind };
    } finally {
      await e.close();
    }
  };

  // ~9,500 chars, three paragraphs of ~940 to a batch: small batches bring the first pages early.
  const one = await runTranslateCase(10, "translate-one");
  expect(one.tStep.output.translation).toMatchObject({
    status: "complete",
    batches: 4,
  });
  expect(one.batchCounts).toHaveLength(4);
  expect(one.keysByKind.get("glossary")?.size).toBe(1);
  expect(one.keysByKind.get("translate")?.size).toBe(1);
  expect([...one.keysByKind.get("glossary")!][0]).not.toBe(
    [...one.keysByKind.get("translate")!][0],
  );

  // ~15,000 chars.
  const two = await runTranslateCase(16, "translate-two");
  expect(two.tStep.output.translation).toMatchObject({
    status: "complete",
    batches: 6,
  });
  expect(two.batchCounts).toHaveLength(6);
}, 30_000);

it("Schemes 1–4 end-to-end on a 10-section paper: call reduction, cache telemetry persistence, substep keys, truncation split, and legacy artifact non-invalidation", async () => {
  const tenSections = [
    "Introduction",
    "Background",
    "Materials",
    "Synthesis",
    "Characterization",
    "Spectroscopy",
    "Kinetics",
    "Mechanism",
    "Discussion",
  ];
  const tenSectionText =
    "# Abstract\n\n" +
    syntheticSentence("abstract", 1) +
    "\n\n" +
    tenSections
      .map(
        (title, s) =>
          `# ${title}\n\n${syntheticSentence(title.toLowerCase(), 10 * s + 10)}\n\n${syntheticSentence(`${title.toLowerCase()} second`, 10 * s + 15)}`,
      )
      .join("\n\n") +
    "\n\n# Empty Heading\n\n# References\n\n[1] Example synthetic reference.\n";

  const seenKeysByKind = new Map<string, Set<string>>();
  const e = await archiveFixture({
    offline: true,
    usageDetails: {
      prompt_tokens_details: { cached_tokens: 60, cache_write_tokens: 10 },
    },
    inspectAgentRequest: ({ headers, system }) => {
      const kind = classifyLane2Substep(system);
      const key = headers.find(([k]) => k === "session_id")?.[1];
      if (!kind || !key) return;
      const set = seenKeysByKind.get(kind) ?? new Set<string>();
      set.add(key);
      seenKeysByKind.set(kind, set);
    },
  });
  try {
    e.setText(tenSectionText);
    await e.submit("lane2-10-sections");
    const steps = await mainSteps(e);
    const lStep = steps.find((s) => s.step === "layers")!;
    const tStep = steps.find((s) => s.step === "translate")!;
    const aStep = steps.find((s) => s.step === "align")!;

    // Call reduction on 10 non-empty sections (+ 1 skipped empty heading):
    // layers = 2 calls (down from 11); translate = 7 calls (glossary, small text batches and the layers part); align = 2 calls (down from 4).
    expect(lStep.calls).toBe(2);
    expect(tStep.calls).toBe(7);
    expect(aStep.calls).toBe(2);
    expect(lStep.output.layers).toMatchObject({
      status: "complete",
      sections: 10,
      points: 19,
    });
    expect(tStep.output.layers).toMatchObject({
      status: "done",
      translated_sections: 10,
      translated_points: 19,
    });

    // Scheme 4: cache telemetry persisted in archive_steps.output_json.
    expect(lStep.output.usage).toMatchObject({
      calls: 2,
      cached_input_tokens: 120,
      cache_write_tokens: 20,
    });
    expect(tStep.output.usage).toMatchObject({
      calls: 7,
      cached_input_tokens: 420,
      cache_write_tokens: 70,
    });
    expect(aStep.output.usage).toMatchObject({
      calls: 2,
      cached_input_tokens: 120,
      cache_write_tokens: 20,
    });

    // Scheme 4: all 7 Lane-2 substeps use distinct cache keys.
    const expectedSubsteps = [
      "layers-section",
      "layers-document",
      "glossary",
      "translate",
      "layers-translation-section",
      "layers-translation-document",
      "align",
    ];
    const uniqueKeys = new Set<string>();
    for (const kind of expectedSubsteps) {
      const keys = seenKeysByKind.get(kind);
      expect(keys?.size).toBe(1);
      uniqueKeys.add([...keys!][0]!);
    }
    expect(uniqueKeys.size).toBe(expectedSubsteps.length);

    // Scheme 4: cache telemetry persisted in agent_sessions.subject_json & agent_session_events.payload_json.
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
      readOnly: true,
    });
    try {
      const sessionRow = db
        .prepare(
          "SELECT session_id, subject_json FROM agent_sessions WHERE literature_id=? AND json_extract(subject_json,'$.kind')='layers' LIMIT 1",
        )
        .get(e.id) as { session_id: string; subject_json: string } | undefined;
      expect(JSON.parse(sessionRow!.subject_json)).toMatchObject({
        cached_input_tokens: 60,
        cache_write_tokens: 10,
      });
      const usageEvent = db
        .prepare(
          "SELECT payload_json FROM agent_session_events WHERE session_id=? AND kind='usage' ORDER BY sequence DESC LIMIT 1",
        )
        .get(sessionRow!.session_id) as { payload_json: string } | undefined;
      expect(JSON.parse(usageEvent!.payload_json)).toMatchObject({
        cached_input_tokens: 60,
        cache_write_tokens: 10,
      });
    } finally {
      db.close();
    }

    // Legacy artifact non-invalidation: overwrite stored prompt versions to pre-change v5 / v12,
    // re-run archive -> 0 model calls across layers, translate and align.
    const store = new DocumentLayersStore(e.app.database, e.app.files);
    const row = (await store.latest(e.id))!;
    const currentFile = await store.load(row);
    await store.publish({
      ...currentFile,
      prompt_version: "reading-layers-v5",
      translation: currentFile.translation
        ? {
            ...currentFile.translation,
            prompt_version: "reading-layers-translation-v12",
          }
        : null,
    });
    const callsBefore = e.modelCalls;
    await e.submit("lane2-legacy-no-redo");
    expect(e.modelCalls).toBe(callsBefore);
    for (const s of await mainSteps(e)) {
      if (["layers", "translate", "align"].includes(s.step))
        expect(s.output.usage).toMatchObject({ calls: 0 });
    }
  } finally {
    await e.close();
  }
}, 30_000);

it("Scheme 1 truncation recovery splits multi-section batch in halves and counts missing section lines in dropped.sections", async () => {
  const e = await archiveFixture({ offline: true });
  try {
    const fiveSectionText = [
      `# Abstract\n\n${syntheticSentence("abstract", 1)}`,
      `# Introduction\n\n${syntheticSentence("intro", 10)}\n\n${syntheticSentence("intro two", 15)}`,
      `# Methods\n\n${syntheticSentence("methods", 20)}\n\n${syntheticSentence("methods two", 25)}`,
      `# Results\n\n${syntheticSentence("results", 30)}\n\n${syntheticSentence("results two", 35)}`,
      `# Conclusion\n\n${syntheticSentence("conclusion", 40)}\n\n${syntheticSentence("conclusion two", 45)}`,
      "# References\n\n[1] Synthetic.\n",
    ].join("\n\n");
    e.setText(fiveSectionText);
    let sectionCalls = 0;
    let omittedOnce = false;
    e.setLayers((call) => {
      if (call.kind !== "section") return defaultLayersReply(call);
      sectionCalls++;
      // First packed 5-section call truncates -> must split into 3+2 halves.
      if (sectionCalls === 1) return { truncated: true };
      const reply = defaultLayersReply(call) as {
        sections: { section_id: string; statement: string; label: string }[];
        units: unknown[];
      };
      // One of the halved calls omits its last section entry -> dropped.sections must count it.
      if (!omittedOnce) {
        omittedOnce = true;
        return { ...reply, sections: reply.sections.slice(0, -1) };
      }
      return reply;
    });
    await e.submit("lane2-truncation-split");
    const lStep = (await mainSteps(e)).find((s) => s.step === "layers")!;
    expect(sectionCalls).toBe(3); // 1 truncated + 2 split halves
    expect(lStep.output.layers).toMatchObject({
      status: "complete",
      sections: 4, // 5 sections minus 1 intentionally omitted
      points: 9,
      dropped: expect.objectContaining({ sections: 1 }),
    });
  } finally {
    await e.close();
  }
}, 30_000);

it("re-asks an entire omitted section in a 3-section batch and finishes with dropped.unanswered = 0", async () => {
  const e = await archiveFixture({ offline: true });
  try {
    const threeSectionText = [
      `# Abstract\n\n${syntheticSentence("abstract", 1)}\n\n${syntheticSentence("abstract two", 6)}\n\n${syntheticSentence("abstract three", 11)}`,
      `# Introduction\n\n${syntheticSentence("intro", 20)}\n\n${syntheticSentence("intro two", 25)}\n\n${syntheticSentence("intro three", 30)}`,
      `# Methods\n\n${syntheticSentence("methods", 40)}\n\n${syntheticSentence("methods two", 45)}\n\n${syntheticSentence("methods three", 50)}`,
      "# References\n\n[1] Synthetic.\n",
    ].join("\n\n");
    e.setText(threeSectionText);
    const sectionInputs: string[] = [];
    e.setLayers((call) => {
      if (call.kind !== "section") return defaultLayersReply(call);
      sectionInputs.push(call.input);
      const full = defaultLayersReply(call) as {
        sections: { section_id: string; statement: string; label: string }[];
        units: { id: string }[];
      };
      // On the first 3-section batch, omit Introduction (s2, p4..p6) completely while answering the other 2 sections in full.
      if (sectionInputs.length === 1) {
        return {
          sections: full.sections.filter((s) => s.section_id !== "s2"),
          units: full.units.filter((u) => !["p4", "p5", "p6"].includes(u.id)),
        };
      }
      return full;
    });
    await e.submit("lane2-omitted-section-retry");
    const lStep = (await mainSteps(e)).find((s) => s.step === "layers")!;
    // First call asked all 3 sections; second call re-asked only the omitted section s2.
    expect(sectionInputs).toHaveLength(2);
    expect(sectionInputs[0]).toContain("▶ [s1] Abstract");
    expect(sectionInputs[0]).toContain("▶ [s2] Introduction");
    expect(sectionInputs[0]).toContain("▶ [s3] Methods");
    expect(sectionInputs[1]).toContain("▶ [s2] Introduction");
    expect(sectionInputs[1]).not.toContain("▶ [s1] Abstract");
    expect(sectionInputs[1]).not.toContain("▶ [s3] Methods");
    expect(lStep.output.layers).toMatchObject({
      status: "complete",
      sections: 3,
      points: 9,
      dropped: expect.objectContaining({ unanswered: 0, sections: 0 }),
    });
  } finally {
    await e.close();
  }
}, 30_000);

it("raising translation batch limit from 6,000 to 12,000 does not retranslate already-translated units (0 model calls)", async () => {
  const e = await archiveFixture({ offline: true });
  try {
    e.setText(buildSamplePaper(10, 12));
    e.setTranslation((input) => ({
      translations: input.units.map((u) => ({
        id: u.id,
        translation: `訳文：${u.text}`,
      })),
    }));
    await e.submit("limit-change-setup");
    const target = await mainBuildTarget(e);
    const store = new DocumentTranslationStore(
      e.app.database,
      e.app.files,
      "ja",
    );
    const makeService = (codePoints: number) =>
      new DocumentTranslationService({
        database: e.app.database,
        files: e.app.files,
        store,
        translation: e.app.translation,
        concurrency: 2,
        metadata: async () => ({ title: "Synthetic", language: "en" }),
        limits: { code_points: codePoints, units: 60 },
      });

    type BuildOut = {
      translation: {
        status: string;
        units: number;
        translated: number;
        batches: number;
      };
      usage: { calls: number };
    };
    // 1. Translate with old 6,000 code-point limit -> splits into 2 batches.
    const underOld = (await makeService(6000).build({
      ...target,
      target_language: "ja",
      force: false,
    })) as BuildOut;
    expect(underOld.translation).toMatchObject({
      status: "complete",
      batches: 2,
    });
    expect(underOld.usage.calls).toBeGreaterThan(0);

    // 2. Re-run with new 12,000 limit on the completed translation -> 0 model calls.
    const callsAfterOld = e.modelCalls;
    const underNewReuse = (await makeService(12_000).build({
      ...target,
      target_language: "ja",
      force: false,
    })) as BuildOut;
    expect(underNewReuse.usage.calls).toBe(0);
    expect(e.modelCalls).toBe(callsAfterOld);

    // 3. Even when the published row is absent (unit cache only), repacking the same units
    //    into a single 12,000-char batch still makes 0 model calls.
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      db.prepare(
        "DELETE FROM document_translations WHERE target_language='ja'",
      ).run();
    } finally {
      db.close();
    }
    const underNewCache = (await makeService(12_000).build({
      ...target,
      target_language: "ja",
      force: false,
    })) as BuildOut;
    expect(underNewCache.translation).toMatchObject({
      status: "complete",
      batches: 1,
      translated: underOld.translation.units,
    });
    expect(underNewCache.usage.calls).toBe(0);
    expect(e.modelCalls).toBe(callsAfterOld);
  } finally {
    await e.close();
  }
}, 30_000);
