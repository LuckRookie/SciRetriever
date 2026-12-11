import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import {
  canonicalJsonBytes,
  parseArtifactRef,
  parseDocumentLayersRequest,
  parseDocumentLayersResult,
} from "@sciretriever/contracts";
import { AgentFailure } from "../src/agents/protocol.js";
import { DocumentLayersStore } from "../src/layers/document.js";
import {
  archiveLayersKeyBeforeTranslateLast,
  archiveStepKey,
} from "../src/archive/input-key.js";
import { artifactReference } from "../src/storage/artifact-layout.js";
import type { ArchiveStepReceipt } from "@sciretriever/contracts";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { startQueryOnlyWorkbench } from "../src/bootstrap/workbench.js";
import { runCli } from "../src/cli/main.js";
import { createMcpServer } from "../src/mcp/server.js";
import { executeQuery } from "../src/entry/query-operations.js";
import { SqliteArchiveTextStorage } from "../src/storage/archive-text.js";
import { LiteratureMetadataService } from "../src/literature/metadata-service.js";
import { archiveFixture } from "./archive-fixture.js";
import {
  defaultLayersReply,
  defaultLayersTranslationReply,
  layersParagraphs,
  type LayersCall,
} from "./core-processing-fixture.js";

// Spec 10.8: the layers step written paragraph by paragraph and its reads, with the fake model only.
const sentences = (topic: string, from: number) =>
  Array.from(
    { length: 5 },
    (_, i) =>
      `The ${topic} sample ${from + i} showed a stable synthetic spectrum near ${400 + from + i} nm in water.`,
  ).join(" ");
const SECTIONS = ["Introduction", "Methods", "Results", "Conclusion"];
/**
 * About 3,400 code points of body text: enough for reading layers. Nine
 * paragraphs p1 to p9 (the abstract, then two per section); headings s1
 * (Abstract) to s5 (Conclusion), s6 the references.
 */
export const LONG_TEXT =
  "# Abstract\n\n" +
  sentences("abstract", 1) +
  "\n\n" +
  SECTIONS.map(
    (title, s) =>
      `# ${title}\n\n${sentences(title.toLowerCase(), 10 * s + 10)}\n\n${sentences(`${title.toLowerCase()} second`, 10 * s + 15)}`,
  ).join("\n\n") +
  "\n\n# References\n\n[1] Example synthetic reference.\n";

type Fixture = Awaited<ReturnType<typeof archiveFixture>>;
type Reply = (call: LayersCall) => unknown;
/** Calls of the layers step, recorded; `answer` overrides some, the rest get the default. */
async function fixture(
  options: Parameters<typeof archiveFixture>[0] = {},
  text = LONG_TEXT,
): Promise<
  Fixture & {
    calls: LayersCall[];
    answer: (reply: (call: LayersCall) => unknown) => void;
    count: (kind: LayersCall["kind"], section?: string) => number;
  }
> {
  const e = await archiveFixture({ offline: true, ...options });
  // No real source or model can be reached: the provider is a closed loopback port.
  expect(e.app.configuration.providers.fixture?.base_url).toBe(
    "http://127.0.0.1:9/v1",
  );
  e.setText(text);
  const calls: LayersCall[] = [];
  let override: Reply = () => undefined;
  const reply = (fallback: Reply) => (call: LayersCall) => {
    calls.push(call);
    return override(call) ?? fallback(call);
  };
  e.setLayers(reply(defaultLayersReply));
  e.setLayersTranslation(reply(defaultLayersTranslationReply));
  return Object.assign(e, {
    calls,
    answer: (r: Reply) => {
      override = r;
    },
    count: (kind: LayersCall["kind"], section?: string) =>
      calls.filter(
        (c) =>
          c.kind === kind && (section === undefined || inSection(c, section)),
      ).length,
  });
}
/** Whether a call is about the section of that heading. */
const inSection = (call: LayersCall, heading: string) =>
  typeof call.input === "string"
    ? new RegExp(`^This section: (?:\\[s\\d+\\] )?${heading}$`, "mu").test(
        call.input,
      )
    : "section" in call.input && call.input.section === `译文：${heading}`;
const main = async (e: Fixture) =>
  (await e.app.archive.status(e.id)).parts.find((p) => p.part === "main")!;
const step = async (e: Fixture) =>
  (await main(e)).steps.find((s) => s.step === "layers") as
    | (ArchiveStepReceipt & { output: { layers: Record<string, unknown> } })
    | undefined;
/** The translate step: its `output.layers` is the layers' translation part (ADR 0074 section 5). */
const translateStep = async (e: Fixture) =>
  (await main(e)).steps.find((s) => s.step === "translate") as
    | (ArchiveStepReceipt & {
        output: {
          layers: Record<string, unknown>;
          translation: Record<string, unknown>;
        };
      })
    | undefined;
const layersRow = async (e: Fixture) => {
  const part = await main(e);
  return new DocumentLayersStore(e.app.database, e.app.files).row({
    literature_id: e.id,
    asset_id: part.asset_id,
    document_version_id: part.document_version_id!,
    content_version: part.content_version!,
  });
};
async function read<T = Record<string, unknown>>(
  e: Fixture,
  operation: string,
  request: Record<string, unknown>,
): Promise<T> {
  const q = await createQueryApplication(e.home);
  try {
    return (await executeQuery(q, operation as never, request)) as T;
  } finally {
    await q.close();
  }
}
// Results are checked by shape in each test; loose typing keeps them short.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;
const layers = (e: Fixture, request: Record<string, unknown>) =>
  read<Loose>(e, "document-layers", request).catch(
    (error: unknown) => error as Loose,
  );
const describe = async (e: Fixture, document_version_id: string) =>
  (
    await read<{ layers?: Record<string, unknown> }>(e, "document-describe", {
      document_version_id,
    })
  ).layers;
const numbers = (points: { number: number }[]) => points.map((p) => p.number);

it("writes a note per paragraph, a line per section and the digest once; reads overview, outline, three texts and Markdown", async () => {
  const e = await fixture();
  try {
    await e.submit("layers-all");
    expect((await e.app.archive.status(e.id)).status).toBe("READY");
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({ status: "done", reason: null });
    expect(receipt.output.layers).toMatchObject({
      status: "complete",
      redone: "all",
      annotatable: 9,
      points: 9,
      sections: 5,
      primary: 3,
    });
    // The layers step writes the original only; the translate step writes
    // the translation part and its receipt (ADR 0074 section 5).
    expect(receipt.output.layers).not.toHaveProperty("translation");
    const translated_receipt = (await translateStep(e))!;
    expect(translated_receipt).toMatchObject({ status: "done", reason: null });
    expect(translated_receipt.output.translation).toMatchObject({
      status: "complete",
    });
    expect(translated_receipt.output.layers).toMatchObject({
      status: "done",
      target_language: "zh-Hans",
      translated_points: 9,
      translated_sections: 5,
      aligned: 9,
    });
    // One call per section, one for the whole document, the same for the translation part.
    expect(
      [
        "section",
        "line",
        "document",
        "translation-section",
        "translation-document",
      ].map((k) => e.count(k as LayersCall["kind"])),
    ).toEqual([5, 0, 1, 5, 1]);
    expect(receipt.calls).toBe(6);
    // The glossary, the full text in one batch, then the six calls of the translation part.
    expect(translated_receipt.calls).toBe(1 + 1 + 6);
    // A section call: title, abstract, outline with this section marked, its paragraphs as their text.
    const methods = e.calls.find(
      (c) => c.kind === "section" && inSection(c, "Methods"),
    )!.input as string;
    expect(methods).toContain(
      "Abstract, for context:\nThe abstract sample 1 showed",
    );
    expect(methods).toContain("▶ [s3] Methods");
    expect(methods).toContain("\n[s2] Introduction\n");
    expect(methods).toMatch(
      /^\[p4\] paragraph\nThe methods sample 20 showed a stable synthetic spectrum near 420 nm in water\. The methods sample 21 .* 424 nm in water\.$/mu,
    );
    expect(methods).not.toContain("<1>");
    expect(methods).not.toContain("[p2]");
    expect(methods).not.toContain("Example synthetic reference");
    // The whole-document call sees titles, lines and notes, never the full text.
    const whole = e.calls.find((c) => c.kind === "document")!.input as string;
    expect(whole).toContain(
      "[s3] Methods: The Methods section establishes stable spectra.",
    );
    expect(whole).toContain(
      "[p4] result: The methods sample 20 showed a stable synthetic spectrum near 420 nm in water.",
    );
    expect(whole).not.toContain("methods sample 21");
    // The translation part is written from the stored translation, with the original evidence.
    const translated = e.calls.find(
      (c) => c.kind === "translation-section" && inSection(c, "Methods"),
    )!;
    expect(translated.input).toMatchObject({
      section: "译文：Methods",
      part: null,
      paragraphs: [
        {
          id: "p4",
          kind: "result",
          // The stored translation unsplit.
          text: expect.stringMatching(
            /^译文：The methods sample 20 showed a stable synthetic spectrum near 420 nm in water\. .*424 nm in water\.$/u,
          ),
          evidence: [
            {
              id: "e1",
              original:
                "The methods sample 20 showed a stable synthetic spectrum near 420 nm in water.",
            },
          ],
        },
        expect.objectContaining({ id: "p5" }),
      ],
    });
    const document_version_id = (await main(e)).document_version_id!;
    expect(await describe(e, document_version_id)).toEqual({
      state: "complete",
      points: 9,
      target_language: "zh-Hans",
      reason: null,
    });
    const overview = await layers(e, { document_version_id, part: "overview" });
    expect(overview).toMatchObject({
      part: "overview",
      format: "json",
      text: "original",
      state: "complete",
      machine_written: true,
      prompt_version: "reading-layers-v5",
    });
    expect(overview).not.toHaveProperty("machine_translation");
    // The authors list no keywords and the model writes none (2026-11-30):
    // there are none.
    expect(whole).not.toMatch(/keyword/iu);
    expect(overview.keywords).toEqual({ source: null, items: [] });
    expect(overview.summary).toEqual({
      text: "A synthetic study of spectra measured in water. It records each sample and concludes that the spectra are stable.",
      key_terms: ["synthetic study"],
      units: [{ unit_id: expect.any(String), paragraph: 2 }],
    });
    expect(overview.limits).toEqual([
      {
        text: "Only water was used as the medium.",
        units: [{ unit_id: expect.any(String), paragraph: 2 }],
      },
    ]);
    // The reading advice is no longer asked for; the item stays, empty.
    expect(e.calls.find((c) => c.kind === "document")!.input).not.toMatch(
      /advice/iu,
    );
    expect(overview.advice).toEqual({
      text: null,
      not_given: null,
      key_terms: [],
      units: [],
      places: [],
    });
    expect(overview.data).toEqual([
      {
        quantity: "Spectrum of the first sample",
        value: "401 nm",
        source: { kind: "unit", unit_id: expect.any(String), paragraph: 2 },
      },
    ]);
    // The trunk marks three notes; the basis is each one's first evidence.
    expect(numbers(overview.primary)).toEqual([1, 2, 3]);
    expect(overview.primary[1].basis).toMatchObject({
      kind: "sentence",
      text: "The introduction sample 10 showed a stable synthetic spectrum near 410 nm in water.",
      paragraph: 4,
      sentences: [1],
      fallback: false,
    });
    // Every section with its line and all its notes, in the author's order.
    expect(
      overview.sections.map((s: Loose) => [
        s.title,
        s.statement,
        s.label,
        s.points.length,
      ]),
    ).toEqual([
      [
        "Abstract",
        "The Abstract section establishes stable spectra.",
        "stable spectra",
        1,
      ],
      [
        "Introduction",
        "The Introduction section establishes stable spectra.",
        "stable spectra",
        2,
      ],
      [
        "Methods",
        "The Methods section establishes stable spectra.",
        "stable spectra",
        2,
      ],
      [
        "Results",
        "The Results section establishes stable spectra.",
        "stable spectra",
        2,
      ],
      [
        "Conclusion",
        "The Conclusion section establishes stable spectra.",
        "stable spectra",
        2,
      ],
    ]);
    expect(overview.sections[1].points[0]).toEqual({
      number: 2,
      unit_id: expect.any(String),
      paragraph: 4,
      statement:
        "The introduction sample 10 showed a stable synthetic spectrum near 410 nm in water.",
      reason:
        "The introduction sample 11 showed a stable synthetic spectrum near 411 nm in water.",
      key_terms: ["introduction"],
      section_id: overview.sections[1].section_id,
      section_title: "Introduction",
      primary: true,
      label: "introduction sample 10",
      kind: "result",
      relations: [
        {
          word: "follows",
          targets: [{ kind: "point", number: 1, paragraph: 2 }],
        },
      ],
    });
    // The outline pages by notes, each page with its sections' lines.
    const first = await layers(e, {
      document_version_id,
      part: "outline",
      limit: 4,
    });
    expect(numbers(first.points)).toEqual([1, 2, 3, 4]);
    expect(first.total).toBe(9);
    expect(first.sections.map((s: Loose) => s.title)).toEqual([
      "Abstract",
      "Introduction",
      "Methods",
    ]);
    const evidence = first.points[1].evidence[0];
    expect(evidence).toMatchObject({
      kind: "sentence",
      paragraph: 4,
      sentences: [1],
      text: "The introduction sample 10 showed a stable synthetic spectrum near 410 nm in water.",
    });
    expect(evidence.end_utf8 - evidence.start_utf8).toBe(
      Buffer.byteLength(evidence.text),
    );
    const second = await layers(e, {
      document_version_id,
      part: "outline",
      limit: 4,
      cursor: first.next_cursor,
    });
    expect(numbers(second.points)).toEqual([5, 6, 7, 8]);
    const third = await layers(e, {
      document_version_id,
      part: "outline",
      limit: 4,
      cursor: second.next_cursor,
    });
    expect(numbers(third.points)).toEqual([9]);
    expect(third.next_cursor).toBeNull();
    // Each evidence reference resolves to the original text like a slice's.
    const ref = first.evidence.find(
      (r: { locator: { segment_id: string } }) =>
        r.locator.segment_id === evidence.segment_ids[0],
    );
    const resolved = await read<{ text: string }>(e, "document-evidence", {
      evidence: ref,
      max_bytes: 65536,
      continuation: null,
    });
    expect(resolved.text).toContain(evidence.text);
    // Translation: notes, reasons, labels, lines and evidence of the version in the target language.
    const outline = await layers(e, {
      document_version_id,
      part: "outline",
      text: "translation",
      limit: 2,
    });
    expect(outline).toMatchObject({
      machine_translation: true,
      target_language: "zh-Hans",
      untranslated: 0,
    });
    expect(outline.points[1]).toMatchObject({
      statement:
        "译文：The introduction sample 10 showed a stable synthetic spectrum near 410 nm in water.",
      reason:
        "The introduction sample 11 showed a stable synthetic spectrum near 411 nm in water.",
      label: "译文：The introduction sample",
      key_terms: ["introduction"],
      kind: "result",
      translated: true,
    });
    expect(outline.sections[1]).toMatchObject({
      title: "译文：Introduction",
      statement: "译文：译文：Introduction一节确立了稳定的光谱。",
      label: "稳定的光谱",
      translated: true,
    });
    // The stored translation is the unit's whole text prefixed: its sentence 1.
    expect(outline.points[1].evidence[0]).toMatchObject({
      start_utf8: evidence.start_utf8,
      translated: true,
      aligned: true,
      text: "译文：The introduction sample 10 showed a stable synthetic spectrum near 410 nm in water.",
    });
    const both = await layers(e, {
      document_version_id,
      part: "overview",
      text: "bilingual",
    });
    expect(both.summary.translation).toEqual({
      text: "译文：A synthetic study of spectra measured in water. It records each sample and concludes that the spectra are stable.",
      key_terms: ["synthetic study"],
    });
    expect(both.limits[0].translation).toEqual({
      text: "译文：Only water was used as the medium.",
    });
    expect(both.advice.translation).toEqual({
      text: null,
      key_terms: [],
      places: [],
    });
    // No keywords are asked for in the translation part (v8).
    expect(
      e.calls.find((c) => c.kind === "translation-document")!.input,
    ).toMatchObject({
      write: {
        // The data rows go as the names of what is measured (v7).
        data: [{ id: "Q1", name: "Spectrum of the first sample" }],
      },
    });
    for (const key of ["write.advice", "write.keywords"])
      expect(
        e.calls.find((c) => c.kind === "translation-document")!.input,
      ).not.toHaveProperty(key);
    expect(both.keywords).toEqual({ source: null, items: [], translation: [] });
    // The quantity has a version; the value never has.
    expect(both.data[0]).toMatchObject({
      value: "401 nm",
      translation: { quantity: "译文：Spectrum of the first sample" },
    });
    expect(both.sections[0].translation).toEqual({
      title: "译文：Abstract",
      statement: "译文：译文：Abstract一节确立了稳定的光谱。",
      label: "稳定的光谱",
    });
    expect(both.sections[0].points[0].translation).toMatchObject({
      statement:
        "译文：The abstract sample 1 showed a stable synthetic spectrum near 401 nm in water.",
      reason:
        "The abstract sample 2 showed a stable synthetic spectrum near 402 nm in water.",
    });
    // Markdown: the machine note first, the digest, then each section's line and each note by its paragraph.
    const markdown = await layers(e, {
      document_version_id,
      part: "outline",
      format: "markdown",
      limit: 50,
    });
    expect(markdown.format).toBe("markdown");
    expect(markdown.markdown.split("\n")[0]).toBe(
      "> 批语与提要由机器写成，不是证据；依据是原文里的句子与图表。",
    );
    for (const heading of ["## 提要", "## 数据", "## 局限"])
      expect(markdown.markdown).toContain(heading);
    expect(markdown.markdown).not.toContain("精读建议");
    // No keywords line without the authors' keywords.
    expect(markdown.markdown).toMatch(/^# .*\n\n## 提要\n/mu);
    expect(markdown.markdown).not.toContain("关键词");
    expect(markdown.markdown).toContain(
      "| Spectrum of the first sample | 401 nm | ¶2 |",
    );
    // The limits the authors state, with no judgment line.
    expect(markdown.markdown).toContain(
      "## 局限\n\n- Only water was used as the medium.（¶2）",
    );
    expect(markdown.markdown).not.toContain("评判");
    expect(markdown.markdown).toContain(
      "## Introduction\n\n*节旨：The Introduction section establishes stable spectra.*\n\n**¶4** ● 〔结果〕The introduction sample 10 showed a stable synthetic spectrum near 410 nm in water. The introduction sample 11 showed",
    );
    expect(markdown.markdown).toContain("（承接 ¶2）");
    expect(markdown.markdown).toContain(
      "> The introduction sample 10 showed a stable synthetic spectrum near 410 nm in water.\n> — ¶4·1",
    );
    // A note outside the trunk has no mark.
    expect(markdown.markdown).toContain("**¶7** 〔结果〕");
    const bilingual = await layers(e, {
      document_version_id,
      part: "outline",
      format: "markdown",
      text: "bilingual",
    });
    expect(bilingual.markdown.split("\n")[0]).toContain("译文为机器翻译。");
    expect(bilingual.markdown).toContain(
      "\n>\n> 译文：The introduction sample 10 showed",
    );
    const overviewMarkdown = await layers(e, {
      document_version_id,
      part: "overview",
      format: "markdown",
    });
    expect(overviewMarkdown.markdown).toContain(
      "*节旨：The Results section establishes stable spectra.*",
    );
    expect(overviewMarkdown.markdown).not.toContain("> — ¶");
    // The same contract through the CLI.
    let out = "";
    const cli = await runCli(["document", "layers", "--request", "-"], {
      home: e.home,
      stdin: (async function* () {
        yield Buffer.from(
          JSON.stringify({ document_version_id, part: "outline", limit: 1 }),
        );
      })(),
      stdout: (s) => {
        out += s;
      },
    });
    expect(cli.code).toBe(0);
    expect(JSON.parse(out).result).toMatchObject({
      total: 9,
      points: [first.points[0]],
    });
    // Archiving again with the same input skips the step: no model call.
    const calls = e.modelCalls;
    await e.submit("layers-again");
    expect(e.modelCalls).toBe(calls);
    expect((await step(e))!.output.usage).toMatchObject({ calls: 0 });
  } finally {
    await e.close();
  }
}, 0);

it("reads the authors' keywords, one unit each and the lead-in left out, in three texts; the file holds none", async () => {
  const text = LONG_TEXT.replace(
    "\n\n# Introduction",
    "\n\n# Keywords\n\nKey words:\n\nperovskite films\n\nhole transport;\n\n# Introduction",
  );
  const e = await fixture({}, text);
  try {
    await e.submit("layers-keywords");
    expect((await step(e))!.output.layers).toMatchObject({
      status: "complete",
    });
    // The authors' keywords are no paragraphs and are not sent.
    expect(e.count("section", "Keywords")).toBe(0);
    const whole = e.calls.find((c) => c.kind === "document")!.input as string;
    expect(whole).not.toContain("perovskite films");
    // The file holds no keywords: they are read from the text.
    const stored = await new DocumentLayersStore(
      e.app.database,
      e.app.files,
    ).load((await layersRow(e))!);
    expect(stored.digest.keywords).toEqual([]);
    const document_version_id = (await main(e)).document_version_id!;
    const overview = await layers(e, { document_version_id, part: "overview" });
    expect(overview.keywords).toEqual({
      source: "author",
      items: ["perovskite films", "hole transport"],
    });
    const translated = await layers(e, {
      document_version_id,
      part: "overview",
      text: "translation",
    });
    expect(translated.keywords).toEqual({
      source: "author",
      items: ["译文：perovskite films", "译文：hole transport"],
      translated: true,
    });
    expect(translated.untranslated).toBe(0);
    const both = await layers(e, {
      document_version_id,
      part: "overview",
      text: "bilingual",
    });
    expect(both.keywords).toEqual({
      source: "author",
      items: ["perovskite films", "hole transport"],
      translation: ["译文：perovskite films", "译文：hole transport"],
    });
    // The contract the web and other clients parse with accepts each.
    for (const [text, result] of [
      ["original", overview],
      ["translation", translated],
      ["bilingual", both],
    ] as const) {
      const request = parseDocumentLayersRequest({
        document_version_id,
        part: "overview",
        text,
      });
      expect(
        parseDocumentLayersResult(JSON.parse(JSON.stringify(result)), request),
      ).toMatchObject({ keywords: result.keywords });
    }
    const markdown = await layers(e, {
      document_version_id,
      part: "overview",
      format: "markdown",
      text: "bilingual",
    });
    expect(markdown.markdown).toContain(
      "关键词：perovskite films · hole transport\n\n译文：perovskite films · 译文：hole transport\n\n## 提要",
    );
  } finally {
    await e.close();
  }
}, 0);

it("drops what fails the checks and counts it; a note without evidence is no note", async () => {
  const e = await fixture();
  try {
    e.answer((call) => {
      if (call.kind !== "section" || !inSection(call, "Methods")) return;
      const base = defaultLayersReply(call) as Loose;
      const [p4, p5] = base.units;
      return {
        ...base,
        units: [
          {
            ...p4,
            // The first and third sentences are two evidence; a third quote is dropped.
            evidence: [
              "The methods sample 22 showed a stable synthetic spectrum near 422 nm in water.",
              "The methods sample 20 showed a stable synthetic spectrum",
              "The methods sample 21 showed",
            ],
            key_terms: ["absent term", "methods"],
            label: "not in the note",
            kind: "bogus",
            reason: "x ".repeat(40).trim(),
            see: ["f9"],
          },
          // Not in the paragraph, and too long: no evidence, no note.
          {
            ...p5,
            evidence: [
              "The methods sample 99 showed nothing at all.",
              "x".repeat(301),
            ],
          },
        ],
      };
    });
    await e.submit("layers-drops");
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({ status: "done" });
    expect(receipt.output.layers).toMatchObject({
      points: 8,
      dropped: {
        points: 1,
        evidence: 3,
        key_terms: 1,
        labels: 1,
        kinds: 1,
        reasons: 1,
        see: 1,
        unanswered: 0,
      },
    });
    const document_version_id = (await main(e)).document_version_id!;
    const outline = await layers(e, { document_version_id, part: "outline" });
    const p4 = outline.points.find((p: Loose) => p.paragraph === 7);
    expect(p4).toMatchObject({
      kind: null,
      label: null,
      reason: null,
      key_terms: ["methods"],
      relations: [{ word: "follows" }],
    });
    // Sorted by position, shown with their display sentence numbers; apart, they are two evidence.
    expect(p4.evidence.map((x: Loose) => x.sentences)).toEqual([[1], [3]]);
    expect(p4.evidence[0].text).toBe(
      "The methods sample 20 showed a stable synthetic spectrum",
    );
    // The Methods section's second paragraph has no note.
    expect(outline.points.some((p: Loose) => p.paragraph === 8)).toBe(false);
    expect(numbers(outline.points)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  } finally {
    await e.close();
  }
}, 0);

it("leaves a section answered badly twice without notes and keeps the others", async () => {
  const e = await fixture();
  try {
    e.answer((call) =>
      call.kind === "section" && inSection(call, "Results")
        ? { section: { statement: "", label: "" }, units: "nothing" }
        : undefined,
    );
    await e.submit("layers-bad-section");
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({ status: "done" });
    expect(e.count("section", "Results")).toBe(2);
    // Seven of nine paragraphs have notes: at least two thirds.
    expect(receipt.output.layers).toMatchObject({
      annotatable: 9,
      points: 7,
      sections: 4,
      dropped: { unanswered: 2 },
    });
    const document_version_id = (await main(e)).document_version_id!;
    const overview = await layers(e, { document_version_id, part: "overview" });
    expect(overview.sections.map((s: Loose) => s.title)).toEqual([
      "Abstract",
      "Introduction",
      "Methods",
      "Conclusion",
    ]);
  } finally {
    await e.close();
  }
}, 0);

it("fails below two thirds of the paragraphs, keeps the full text ready, and redoes the step on resume", async () => {
  const e = await fixture();
  try {
    e.answer((call) =>
      call.kind === "section" &&
      ["Methods", "Results", "Conclusion"].some((s) => inSection(call, s))
        ? { section: { statement: "", label: "" }, units: [] }
        : undefined,
    );
    await e.submit("layers-too-few");
    const state = await e.app.archive.status(e.id);
    expect(state.status).toBe("READY");
    const failed = (await step(e))!;
    expect(failed).toMatchObject({
      status: "failed",
      reason: "layers-incomplete",
    });
    expect(failed.output.layers).toMatchObject({
      annotatable: 9,
      annotated: 3,
      primary: 0,
      summary_missing: true,
      missing_annotatable: {
        unanswered: 6,
        empty: 0,
        overlong: 0,
        no_evidence: 0,
        units_truncated: false,
      },
    });
    expect(
      (
        failed.output.layers as {
          missing_annotatable: { units: { reason: string }[] };
        }
      ).missing_annotatable.units,
    ).toHaveLength(6);
    // The whole-document call is not made for notes that cover too little.
    expect(e.count("document")).toBe(0);
    expect(state.issues).toContainEqual(
      expect.objectContaining({
        step: "layers",
        reason: "layers-incomplete",
        affects_readiness: false,
        resolution: null,
      }),
    );
    // The steps after it still ran; nothing was published.
    for (const name of ["metadata", "references", "tags"])
      expect((await main(e)).steps.find((s) => s.step === name)?.status).toBe(
        "done",
      );
    const document_version_id = (await main(e)).document_version_id!;
    expect(await describe(e, document_version_id)).toEqual({
      state: "none",
      points: 0,
      target_language: null,
      reason: null,
    });
    expect(
      await layers(e, { document_version_id, part: "overview" }),
    ).toMatchObject({
      code: "layers-unavailable",
      details: { state: "none", reason: null },
    });
    // Resume: the step runs again.
    e.answer(() => undefined);
    await e.submit("layers-resume");
    expect(await step(e)).toMatchObject({ status: "done" });
    expect(
      (await e.app.archive.status(e.id)).issues.find((i) => i.step === "layers")
        ?.resolution,
    ).toBe("continue");
  } finally {
    await e.close();
  }
}, 0);

it("explains every missing annotatable paragraph in a layers-incomplete receipt, including empty model statements", async () => {
  const e = await fixture();
  try {
    // Every section returns a valid answer (unanswered = 0), but the model
    // leaves 3 annotatable paragraphs with empty statements and 1 with
    // unlocatable evidence, leaving 5/9 (< 2/3) annotated.
    e.answer((call) => {
      if (call.kind !== "section") return undefined;
      if (inSection(call, "Methods")) {
        const ps = layersParagraphs(call.input);
        return {
          section: { statement: "Methods summary.", label: "Methods" },
          units: ps.map((p, idx) => ({
            id: p.id,
            kind: "method",
            statement: idx === 0 ? "Method statement." : "",
            reason: "",
            label: "",
            evidence: idx === 0 ? ["not present anywhere in paragraph"] : [],
            key_terms: [],
            see: [],
          })),
        };
      }
      if (inSection(call, "Results")) {
        const ps = layersParagraphs(call.input);
        return {
          section: { statement: "Results summary.", label: "Results" },
          units: ps.map((p) => ({
            id: p.id,
            kind: "result",
            statement: "",
            reason: "",
            label: "",
            evidence: [],
            key_terms: [],
            see: [],
          })),
        };
      }
      return undefined;
    });
    await e.submit("layers-empty-explain");
    const failed = (await step(e))!;
    expect(failed).toMatchObject({
      status: "failed",
      reason: "layers-incomplete",
    });
    const out = failed.output.layers as {
      annotatable: number;
      annotated: number;
      dropped: { unanswered: number; points: number };
      missing_annotatable: {
        unanswered: number;
        empty: number;
        overlong: number;
        no_evidence: number;
        units: {
          unit_id: string;
          short: string;
          section_id: string | null;
          reason: string;
        }[];
        units_truncated: boolean;
      };
    };
    expect(out).toMatchObject({
      annotatable: 9,
      annotated: 5,
      dropped: { unanswered: 0, points: 1 },
      missing_annotatable: {
        unanswered: 0,
        empty: 3,
        overlong: 0,
        no_evidence: 1,
        units_truncated: false,
      },
    });
    expect(
      out.annotated +
        out.missing_annotatable.unanswered +
        out.missing_annotatable.empty +
        out.missing_annotatable.overlong +
        out.missing_annotatable.no_evidence,
    ).toBe(out.annotatable);
    expect(out.missing_annotatable.units.map((u) => u.reason)).toEqual([
      "no-evidence",
      "empty",
      "empty",
      "empty",
    ]);
  } finally {
    await e.close();
  }
}, 0);

it("splits a cut-off section in halves and writes its line from their notes; a cut-off digest is asked again", async () => {
  const e = await fixture();
  try {
    let digest = 0;
    e.answer((call) => {
      if (
        call.kind === "section" &&
        inSection(call, "Introduction") &&
        !/^This is part /mu.test(call.input as string)
      )
        return { truncated: true };
      if (call.kind === "document" && !digest++) return { truncated: true };
      return undefined;
    });
    await e.submit("layers-truncated");
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({ status: "done" });
    // The whole section, then each half with one paragraph; then its line.
    const intro = e.calls.filter(
      (c) => c.kind === "section" && inSection(c, "Introduction"),
    );
    expect(intro).toHaveLength(3);
    expect(
      intro
        .slice(1)
        .map(
          (c) =>
            /^This is part \d of 2 of this section: paragraphs (p\d+) to \1\.$/mu.exec(
              c.input as string,
            )?.[1],
        )
        .sort(),
    ).toEqual(["p2", "p3"]);
    expect(e.count("line")).toBe(1);
    expect(e.calls.find((c) => c.kind === "line")!.input).toContain(
      "Notes of its paragraphs:\n[p2] The introduction sample 10",
    );
    expect(e.count("document")).toBe(2);
    expect(receipt.output.layers).toMatchObject({ points: 9, sections: 5 });
    const document_version_id = (await main(e)).document_version_id!;
    const overview = await layers(e, { document_version_id, part: "overview" });
    expect(overview.sections[1]).toMatchObject({
      title: "Introduction",
      statement: "The section establishes stable spectra.",
    });
  } finally {
    await e.close();
  }
}, 0);

it("fails when the digest is invalid twice or the trunk has fewer than three notes", async () => {
  const e = await fixture();
  try {
    e.answer((call) =>
      call.kind === "document" ? { digest: "nothing" } : undefined,
    );
    await e.submit("layers-bad-digest");
    expect((await e.app.archive.status(e.id)).status).toBe("READY");
    expect(e.count("document")).toBe(2);
    expect(await step(e)).toMatchObject({
      status: "failed",
      reason: "layers-incomplete",
      output: { layers: { annotated: 9, summary_missing: true } },
    });
    e.answer((call) =>
      call.kind === "document"
        ? { ...(defaultLayersReply(call) as Loose), primary: ["p1", "p99"] }
        : undefined,
    );
    await e.submit("layers-few-primary");
    expect(await step(e)).toMatchObject({
      status: "failed",
      reason: "layers-incomplete",
      output: {
        layers: { primary: 1, summary_missing: false, dropped: { primary: 1 } },
      },
    });
  } finally {
    await e.close();
  }
}, 0);

it("writes no note for a table note: it goes with its table and is still translated", async () => {
  const NOTE =
    "$^{a}$ Measured in water at room temperature after drying every salt for twelve hours under vacuum, three times for each sample.";
  const table = `Table 1. Peaks of the samples.\n\n| sample | peak |\n| --- | --- |\n| 1 | 401 nm |\n\n${NOTE}`;
  const e = await fixture(
    // MinerU takes a note under a table as a footnote from that table.
    {
      rawBlock: (b) =>
        b.text.startsWith("$^{a}$")
          ? { type: "footnote", source_type: "table" }
          : b.text.startsWith("Table 1.")
            ? { type: "caption", source_type: "table" }
            : undefined,
    },
    LONG_TEXT.replace("\n\n# Conclusion", `\n\n${table}\n\n# Conclusion`),
  );
  const translated: string[] = [];
  e.setTranslation((input) => {
    translated.push(...input.units.map((u) => u.text));
    return {
      translations: input.units.map((u) => ({
        id: u.id,
        translation: `译文：${u.text}`,
      })),
    };
  });
  try {
    await e.submit("layers-table-note");
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({ status: "done" });
    // The section has its table; the note under it is no paragraph and is
    // sent to no call.
    const results = e.calls.find(
      (c) => c.kind === "section" && inSection(c, "Results"),
    )!.input as string;
    expect(results).toMatch(/^\[f1\] table: /mu);
    expect(
      [...results.matchAll(/^\[p\d+\] (.+)$/gmu)].map((m) => m[1]),
    ).toEqual(["paragraph", "paragraph", "caption"]);
    expect(
      e.calls.some((c) =>
        JSON.stringify(c.input).includes("Measured in water"),
      ),
    ).toBe(false);
    expect(receipt.output.layers).toMatchObject({ annotatable: 9, points: 10 });
    // The translation still translates it.
    expect(translated.some((t) => t.includes("Measured in water"))).toBe(true);
  } finally {
    await e.close();
  }
}, 0);

it("records a short paper as not applicable without asking the model", async () => {
  const e = await fixture(
    {},
    "# Abstract\n\nFixture Author studies spectroscopy.\n\n# Introduction\n\nA short synthetic study.\n\n# References\n\n[1] Example synthetic reference.\n",
  );
  try {
    await e.submit("layers-short");
    expect(await step(e)).toMatchObject({ status: "done", calls: 0 });
    expect((await step(e))!.output.layers).toMatchObject({
      status: "not-applicable",
      reason: "too-short",
    });
    expect(e.calls).toEqual([]);
    const document_version_id = (await main(e)).document_version_id!;
    expect(await describe(e, document_version_id)).toEqual({
      state: "not-applicable",
      points: 0,
      target_language: null,
      reason: "too-short",
    });
    expect(
      await layers(e, { document_version_id, part: "outline" }),
    ).toMatchObject({
      code: "layers-unavailable",
      details: { state: "not-applicable", reason: "too-short" },
    });
    // The same refusal over HTTP (409, with state and reason) and MCP.
    const web = await startQueryOnlyWorkbench({
      home: e.home,
      assets: new Map(),
    });
    try {
      const response = await fetch(
        web.origin + "/api/v1/query/document-layers",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-SciRetriever-Protocol-Version": "1",
          },
          body: JSON.stringify({
            protocol_version: 1,
            request: { document_version_id, part: "overview" },
          }),
        },
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        protocol_version: 1,
        code: "layers-unavailable",
        state: "not-applicable",
        reason: "too-short",
      });
    } finally {
      await web.close();
    }
    const server = createMcpServer({ home: e.home }),
      client = new Client({ name: "layers", version: "1" }),
      [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(a);
      await client.connect(b);
      const result = await client.callTool({
        name: "document_read",
        arguments: {
          operation: "layers",
          request: { document_version_id, part: "overview" },
        },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        result: {
          failure: {
            code: "layers-unavailable",
            state: "not-applicable",
            reason: "too-short",
          },
        },
      });
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    await e.close();
  }
}, 0);

it("records a long document as not applicable", async () => {
  const e = await fixture({
    pageCount: 51,
    sourcePdf: pagesPdf(51),
    pageText: (page) =>
      page === 0
        ? `# Introduction\n\n${sentences("long", 1)}`
        : sentences(`page ${page}`, page),
  });
  try {
    await e.submit("layers-long");
    expect((await main(e)).long_document).not.toBeNull();
    expect((await step(e))!.output.layers).toMatchObject({
      status: "not-applicable",
      reason: "long-document",
    });
    expect(e.calls).toEqual([]);
  } finally {
    await e.close();
  }
}, 0);

it("writes the translation part per section; a paragraph missing in the translation has no version; only a changed translation is redone", async () => {
  const e = await fixture();
  try {
    // First the translation misses the second Methods paragraph.
    e.setTranslation((input) => ({
      translations: input.units
        .filter((u) => !u.text.includes("methods second sample"))
        .map((u) => ({ id: u.id, translation: `译文：${u.text}` })),
    }));
    await e.submit("layers-partial-translation");
    // A partial full text is the translate step's problem; its layers part
    // is still written from the units translated.
    const before = (await translateStep(e))!;
    expect(before).toMatchObject({
      status: "failed",
      reason: "translation-incomplete",
    });
    expect(before.output.layers).toMatchObject({
      status: "done",
      points: 9,
      expected_points: 8,
      translated_points: 8,
      missing_points: 0,
      missing: 0,
    });
    expect(await step(e)).toMatchObject({ status: "done" });
    const beforeSha = (await layersRow(e))!.sha256;
    // The Methods call was asked for the translated paragraph only.
    const methods = e.calls.find(
      (c) => c.kind === "translation-section" && inSection(c, "Methods"),
    )!.input as Loose;
    expect(methods.paragraphs.map((p: Loose) => p.id)).toEqual(["p4"]);
    const document_version_id = (await main(e)).document_version_id!;
    const partial = await layers(e, {
      document_version_id,
      part: "outline",
      text: "translation",
    });
    // The note keeps the original; its evidence too.
    expect(partial.points[4]).toMatchObject({
      paragraph: 8,
      translated: false,
      statement: expect.stringContaining("The methods second sample 25"),
    });
    expect(partial.untranslated).toBe(1);
    expect(partial.points[4].evidence[0]).toMatchObject({
      translated: false,
      aligned: false,
    });
    const asked = e.calls.length;
    e.setTranslation((input) => ({
      translations: input.units.map((u) => ({
        id: u.id,
        translation: `译文：${u.text}`,
      })),
    }));
    await e.submit("layers-full-translation");
    const after = (await translateStep(e))!;
    expect(after).toMatchObject({ status: "done", reason: null });
    expect(after.output.translation).toMatchObject({
      status: "complete",
      requested: 1,
    });
    expect(after.output.layers).toMatchObject({
      status: "done",
      translated_points: 9,
    });
    expect((await layersRow(e))!.sha256).not.toBe(beforeSha);
    // The layers step is kept; only the translation part's calls: one per
    // section and one for the digest, after the missing unit's batch.
    expect(await step(e)).toMatchObject({ status: "done", calls: 0 });
    expect(e.calls.slice(asked).map((c) => c.kind)).toEqual([
      ...Array(5).fill("translation-section"),
      "translation-document",
    ]);
    expect(after.calls).toBe(1 + 6);
    const full = await layers(e, {
      document_version_id,
      part: "outline",
      text: "translation",
    });
    expect(full.points[4]).toMatchObject({ translated: true });
    expect(full.points[4].evidence[0]).toMatchObject({
      translated: true,
      aligned: true,
    });
  } finally {
    await e.close();
  }
}, 0);

it("leaves unconfirmed translated evidence without a position and drops what fails the checks", async () => {
  const e = await fixture();
  try {
    e.answer((call) => {
      if (call.kind !== "translation-section" || !inSection(call, "Abstract"))
        return;
      const base = defaultLayersTranslationReply(call) as Loose;
      return {
        ...base,
        units: base.units.map((u: Loose) => ({
          ...u,
          evidence: [
            { id: "e1", quote: "这一段不在译文里，也找不到相近的地方。" },
          ],
          key_terms: ["不存在的词"],
          label: "不在批语里",
        })),
      };
    });
    await e.submit("layers-translation-checks");
    const receipt = (await translateStep(e))!;
    expect(receipt.output.layers).toMatchObject({
      status: "done",
      evidence: 9,
      aligned: 8,
      dropped: { evidence: 1, key_terms: 1, labels: 1 },
    });
    const document_version_id = (await main(e)).document_version_id!;
    const outline = await layers(e, {
      document_version_id,
      part: "outline",
      text: "translation",
    });
    expect(outline.points[0]).toMatchObject({
      translated: true,
      key_terms: [],
      // The original label stands in for a dropped one.
      label: "abstract sample 1",
    });
    // Without a confirmed position the whole unit's translation is given.
    expect(outline.points[0].evidence[0]).toMatchObject({
      translated: true,
      aligned: false,
      text: expect.stringMatching(
        /^译文：The abstract sample 1 .* sample 5 .*water\.$/u,
      ),
    });
    expect(outline.points[1].evidence[0]).toMatchObject({ aligned: true });
  } finally {
    await e.close();
  }
}, 0);

it("has no translation part for a paper already in the target language", async () => {
  const e = await fixture({
    configurationText: '[translation]\ntarget_language="en"\n',
  });
  try {
    await e.submit("layers-same-language");
    expect((await step(e))!.output.layers).toMatchObject({
      status: "complete",
    });
    expect((await translateStep(e))!.output).toMatchObject({
      translation: { status: "same-language" },
      layers: { status: "not-needed" },
    });
    expect(e.count("translation-section")).toBe(0);
    expect(e.count("translation-document")).toBe(0);
    const document_version_id = (await main(e)).document_version_id!;
    expect(await describe(e, document_version_id)).toMatchObject({
      state: "complete",
      target_language: null,
    });
    expect(
      await layers(e, {
        document_version_id,
        part: "overview",
        text: "bilingual",
      }),
    ).toMatchObject({ code: "translation-unavailable" });
  } finally {
    await e.close();
  }
}, 0);

it("has none for a draft, reads stale after the text changes, and redoes everything from the layers step", async () => {
  const e = await fixture();
  try {
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    const draft = await main(e);
    expect(draft.text_level).toBe("draft");
    expect(await describe(e, draft.document_version_id!)).toEqual({
      state: "none",
      points: 0,
      target_language: null,
      reason: null,
    });
    await e.submit("layers-before-edit");
    const before = await main(e);
    const current = (await new SqliteArchiveTextStorage(
      e.app.database,
      e.app.files,
    ).load(before.proofread_id!))!;
    const text = await e.app.proofreading!.editor({
      asset_id: before.asset_id,
    });
    await e.app.archiveArrangement.save(
      {
        schema_version: 2,
        literature_id: e.id,
        asset_id: before.asset_id,
        proofread_id: before.proofread_id,
        expected_arrangement_id: current.version.arrangement_id,
        expected_manual_revision: 0,
        markdown: text.text.replace(
          "sample 10 showed",
          "sample 10 clearly showed",
        ),
        actor: "fixture-user",
      },
      "fixture-user",
    );
    const edited = await main(e);
    expect(edited.document_version_id).not.toBe(before.document_version_id);
    expect(await describe(e, edited.document_version_id!)).toEqual({
      state: "stale",
      points: 0,
      target_language: null,
      reason: null,
    });
    expect(
      await layers(e, {
        document_version_id: edited.document_version_id,
        part: "overview",
      }),
    ).toMatchObject({
      code: "layers-unavailable",
      details: { state: "stale", reason: null },
    });
    // The old version keeps its own layers.
    expect(await describe(e, before.document_version_id!)).toMatchObject({
      state: "complete",
    });
    // A new content version redoes the layers as a whole.
    await e.submit("layers-after-edit");
    expect(e.count("document")).toBe(2);
    expect((await step(e))!.output.layers).toMatchObject({ redone: "all" });
    // from_step layers redoes them although nothing changed.
    await e.submit("layers-from-step", undefined, "layers");
    expect(e.count("document")).toBe(3);
    expect((await step(e))!.output.layers).toMatchObject({ redone: "all" });
  } finally {
    await e.close();
  }
}, 0);

/** A PDF of `count` text pages; the parser and page inspections stay synthetic ports. */
function pagesPdf(count: number) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${Array.from({ length: count }, (_, i) => `${4 + 2 * i} 0 R`).join(" ")}] /Count ${count} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (let i = 0; i < count; i++) {
    const stream = `BT /F1 12 Tf 40 740 Td (Synthetic page ${i + 1}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`,
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    );
  }
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = Buffer.byteLength(body);
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(body);
  return Buffer.from(
    body +
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
      offsets
        .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
        .join("") +
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
  );
}

/**
 * Replaces the registered layers file with `edit` of it, as an earlier
 * release would have written it; returns the registration key.
 */
async function republishLayers(
  e: Fixture,
  edit: (file: Loose) => unknown,
): Promise<{ document_version_id: string }> {
  const part = await main(e);
  const store = new DocumentLayersStore(e.app.database, e.app.files);
  const key = {
    literature_id: e.id,
    asset_id: part.asset_id,
    document_version_id: part.document_version_id!,
    content_version: part.content_version!,
  };
  const row = (await store.row(key))!;
  const bytes = canonicalJsonBytes(
    edit(JSON.parse(JSON.stringify(await store.load(row))) as Loose),
  );
  const ref = parseArtifactRef({
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byte_size: bytes.length,
    media_type: "application/json",
  });
  await e.app.files.withWrite(async () => {
    const reference = artifactReference("document-layers", ref);
    const stage = await e.app.files.stage({ maxBytes: bytes.length });
    try {
      await stage.write(bytes);
      await e.app.files.publish(stage, reference);
    } finally {
      await stage.discard();
    }
    await e.app.database.archive("layers-publish", {
      row: {
        ...row,
        artifact_reference: reference,
        sha256: ref.sha256,
        byte_size: ref.byte_size,
      },
    });
  });
  return key;
}

it("reads a version 4 file without keywords, and one of 2026-11-29 with machine keywords, as having none; everything else as stored", async () => {
  for (const edit of [
    (file: Loose) => {
      delete file.digest.keywords;
      delete file.translation.digest.keywords;
      return file;
    },
    // Machine keywords written 2026-11-29 are never read.
    (file: Loose) => {
      file.digest.keywords = ["synthetic spectra", "spectroscopy"];
      file.translation.digest.keywords = ["合成光谱", "光谱学"];
      return file;
    },
  ])
    await readsWithoutKeywords(edit);
}, 0);
async function readsWithoutKeywords(edit: (file: Loose) => unknown) {
  const e = await fixture();
  try {
    await e.submit("layers-current");
    const key = await republishLayers(e, edit);
    expect(await describe(e, key.document_version_id)).toMatchObject({
      state: "complete",
      points: 9,
    });
    for (const text of ["original", "translation", "bilingual"]) {
      const overview = await layers(e, {
        document_version_id: key.document_version_id,
        part: "overview",
        text,
      });
      expect(overview.keywords).toMatchObject({ source: null, items: [] });
      expect(overview.summary.text).toMatch(/A synthetic study/u);
    }
    const markdown = await layers(e, {
      document_version_id: key.document_version_id,
      part: "overview",
      format: "markdown",
    });
    expect(markdown.markdown).not.toContain("关键词");
  } finally {
    await e.close();
  }
}

it("reads a version 3 file as stale and redoes the layers on the next archive", async () => {
  const e = await fixture();
  try {
    await e.submit("layers-current");
    // A file as the earlier release wrote it: only its version differs here.
    const key = await republishLayers(e, (file) => ({
      ...file,
      schema_version: 3,
    }));
    expect(await describe(e, key.document_version_id)).toEqual({
      state: "stale",
      points: 0,
      target_language: null,
      reason: null,
    });
    expect(
      await layers(e, {
        document_version_id: key.document_version_id,
        part: "overview",
      }),
    ).toMatchObject({
      code: "layers-unavailable",
      details: { state: "stale" },
    });
    // A receipt of the earlier release has an input key of file version 3,
    // so archiving again redoes the layers as a whole.
    await e.app.close();
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      db.prepare(
        "UPDATE archive_steps SET input_sha256=? WHERE step='layers'",
      ).run("0".repeat(64));
    } finally {
      db.close();
    }
    await e.reopen();
    await e.submit("layers-after-upgrade");
    expect(e.count("document")).toBe(2);
    expect((await step(e))!.output.layers).toMatchObject({ redone: "all" });
    expect(await describe(e, key.document_version_id)).toMatchObject({
      state: "complete",
    });
  } finally {
    await e.close();
  }
}, 0);

/** Every model call in order: the layers calls by kind, the full text as `text`. */
function track(e: Awaited<ReturnType<typeof fixture>>) {
  const order: string[] = [];
  e.answer((call) => {
    order.push(call.kind);
    return undefined;
  });
  e.setTranslation((input) => {
    order.push("text");
    return {
      translations: input.units.map((u) => ({
        id: u.id,
        translation: `译文：${u.text}`,
      })),
    };
  });
  return order;
}
const ORIGINAL = ["section", "line", "document"];
const PART = [
  "translation-section",
  "translation-line",
  "translation-document",
];

// ADR 0074 section 5: translation last, then the layers' translation part.
it("translates last: the full text after the original layers, then the layers' translation part", async () => {
  const e = await fixture();
  try {
    const order = track(e);
    const run = await e.submit("translate-last");
    const text = order.indexOf("text");
    expect(text).toBeGreaterThan(0);
    expect(order.slice(0, text).every((k) => ORIGINAL.includes(k))).toBe(true);
    expect(order.slice(text + 1).every((k) => PART.includes(k))).toBe(true);
    expect(order.filter((k) => PART.includes(k))).toHaveLength(6);
    // Two-lane step order (Technical 04 §6.5 / commit 7f10ca24).
    const events = await e.app.jobs!.listEvents(run.job.job_id, -1, 1000);
    expect(
      events
        .filter(
          (v) =>
            v.kind === "archive-progress" &&
            (v.payload as { phase: string }).phase === "completed",
        )
        .map((v) => (v.payload as { step: string }).step),
    ).toEqual([
      "parse",
      "arrange",
      "proofread",
      "render",
      "metadata",
      "references",
      "tags",
      "layers",
      "translate",
      "align",
    ]);
  } finally {
    await e.close();
  }
}, 0);

it("from_step layers redoes the layers and their translation part only; the full text and Lane 1 steps are kept", async () => {
  const e = await fixture();
  try {
    await e.submit("layers-first");
    const first = (await translateStep(e))!;
    const beforeLane1 = (await main(e)).steps.filter((s) =>
      ["metadata", "references", "tags"].includes(s.step),
    );
    const order = track(e);
    await e.submit("layers-again-from-step", undefined, "layers");
    expect(order.filter((k) => k === "text")).toEqual([]);
    expect(order.filter((k) => ORIGINAL.includes(k))).toHaveLength(6);
    expect(order.filter((k) => PART.includes(k))).toHaveLength(6);
    const after = (await translateStep(e))!;
    expect(after).toMatchObject({ status: "done", calls: 6 });
    // The full text is reused untouched: the same file, nothing asked.
    expect(after.output.translation).toMatchObject({
      status: "complete",
      requested: 0,
      sha256: first.output.translation.sha256,
    });
    expect(after.output.layers).toMatchObject({
      status: "done",
      translated_points: 9,
    });
    // Technical 04 §6.5 / commit 7f10ca24: metadata/references/tags belong to
    // Lane 1 ahead of Lane 2 (layers -> translate -> align), so from_step
    // layers skips Lane 1 and leaves their recorded step receipts untouched.
    const afterSteps = (await main(e)).steps;
    expect(beforeLane1).toHaveLength(3);
    for (const prev of beforeLane1) {
      expect(prev.status).toBe("done");
      expect(afterSteps.find((s) => s.step === prev.step)).toEqual(prev);
    }
  } finally {
    await e.close();
  }
}, 0);

it("when only the original layers changed, keeps the full-text translation and redoes only the translation part", async () => {
  const e = await fixture();
  try {
    await e.submit("layers-before-change");
    const first = (await translateStep(e))!;
    // New original-language layers of the same content version, without a
    // translation part, as a redone layers step leaves them.
    const store = new DocumentLayersStore(e.app.database, e.app.files);
    const file = await store.load((await layersRow(e))!);
    await store.publish({
      ...file,
      digest: {
        ...file.digest,
        summary: { ...file.digest.summary, text: "A changed summary." },
      },
      translation: null,
    });
    const order = track(e);
    await e.submit("layers-after-change");
    expect(order).toEqual([
      ...Array(5).fill("translation-section"),
      "translation-document",
    ]);
    expect(await step(e)).toMatchObject({ status: "done", calls: 0 });
    const after = (await translateStep(e))!;
    expect(after.output.translation).toMatchObject({
      requested: 0,
      sha256: first.output.translation.sha256,
    });
    expect(after.output.layers).toMatchObject({ status: "done" });
    expect((await layersRow(e))!.translation_sha256).toBe(
      first.output.translation.sha256,
    );
  } finally {
    await e.close();
  }
}, 0);

it("resumes a complete document without asking any model, also under the input keys written before translation came last", async () => {
  const e = await fixture();
  try {
    await e.submit("complete");
    const calls = e.modelCalls;
    await e.submit("resume");
    expect(e.modelCalls).toBe(calls);
    // A document completed before ADR 0074 section 5: the layers key named
    // the language and the translation file, the translate key no layers.
    const part = await main(e);
    const translation = String(
      (await translateStep(e))!.output.translation.sha256,
    );
    const layersSha = (await layersRow(e))!.sha256;
    const legacyLayers = await archiveLayersKeyBeforeTranslateLast(
      part,
      "zh-Hans",
      translation,
    );
    const legacyTranslate = await archiveStepKey(
      "",
      "full",
      part,
      "translate",
      null,
      null,
      "zh-Hans",
    );
    await e.app.close();
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      const set = db.prepare(
        "UPDATE archive_steps SET input_sha256=? WHERE step=?",
      );
      set.run(legacyLayers, "layers");
      set.run(legacyTranslate, "translate");
    } finally {
      db.close();
    }
    await e.reopen();
    await e.submit("resume-after-reorder");
    expect(e.modelCalls).toBe(calls);
    // Both steps were skipped, not run again: they keep their first output.
    expect((await step(e))!.output.layers).toMatchObject({ redone: "all" });
    expect((await translateStep(e))!.output.translation).toMatchObject({
      requested: expect.any(Number),
      reused: 0,
    });
    expect(
      Number((await translateStep(e))!.output.translation.requested),
    ).toBeGreaterThan(0);
    // Nothing was written again; the receipts now carry the current keys.
    expect((await layersRow(e))!.sha256).toBe(layersSha);
    const store = new DocumentLayersStore(e.app.database, e.app.files);
    const now = await main(e);
    expect(now.steps.find((s) => s.step === "layers")).toMatchObject({
      status: "done",
      calls: 0,
      input_sha256: await archiveStepKey("", "full", now, "layers", null, null),
    });
    expect(now.steps.find((s) => s.step === "translate")).toMatchObject({
      status: "done",
      calls: 0,
      input_sha256: await archiveStepKey(
        "",
        "full",
        now,
        "translate",
        null,
        null,
        "zh-Hans",
        await store.originalSha256({
          literature_id: e.id,
          asset_id: now.asset_id,
          document_version_id: now.document_version_id!,
          content_version: now.content_version!,
        }),
      ),
    });
  } finally {
    await e.close();
  }
}, 0);

it("translates a section line even when the section has no paragraph with both an original note and a translation", async () => {
  const e = await fixture();
  try {
    // Methods gets an original section line while its paragraphs keep no notes
    // (like a setup or figure-only section), leaving asked.length === 0 during translate.
    e.answer((call) => {
      if (call.kind !== "section" || !inSection(call, "Methods")) return;
      const base = defaultLayersReply(call) as {
        section: { statement: string; label: string };
        units: Record<string, unknown>[];
      };
      return {
        ...base,
        units: base.units.map((u) => ({
          ...u,
          statement: "",
          reason: "",
          label: "",
          evidence: [],
          key_terms: [],
          see: [],
        })),
      };
    });
    await e.submit("layers-noteless-section-line");
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({ status: "done", reason: null });
    expect(receipt.output.layers).toMatchObject({
      status: "complete",
      points: 7,
      sections: 5,
    });
    const translated = (await translateStep(e))!;
    expect(translated).toMatchObject({ status: "done", reason: null });
    expect(translated.output.layers).toMatchObject({
      status: "done",
      points: 7,
      translated_points: 7,
      sections: 5,
      translated_sections: 5,
      dropped: { sections: 0 },
    });
    // Four normal section calls plus one standalone translation-line call for Methods.
    expect(e.count("translation-section")).toBe(4);
    expect(e.count("translation-line")).toBe(1);
    const lineCall = e.calls.find((c) => c.kind === "translation-line")!;
    expect(lineCall.input).toContain("This section: 译文：Methods");
    expect(lineCall.input).toContain(
      "Original section line:\nThe Methods section establishes stable spectra.",
    );
    expect(lineCall.input).toContain("Stored translations of its paragraphs:");
    const store = new DocumentLayersStore(e.app.database, e.app.files);
    const saved = await store.load((await layersRow(e))!);
    expect(saved.translation?.prompt_version).toBe(
      "reading-layers-translation-v12",
    );
    const document_version_id = (await main(e)).document_version_id!;
    const overview = await layers(e, {
      document_version_id,
      part: "overview",
      text: "translation",
    });
    expect(overview.untranslated).toBe(0);
    const methods = overview.sections.find(
      (s: Loose) => s.title === "译文：Methods",
    );
    expect(methods).toMatchObject({
      title: "译文：Methods",
      statement: "译文：译文：Methods一节确立了稳定的光谱。",
      label: "稳定的光谱",
      translated: true,
      points: [],
    });
  } finally {
    await e.close();
  }
}, 0);

it("repairs a missing or copied-original translated note in one repair round", async () => {
  const e = await fixture();
  try {
    let methodsCalls = 0;
    e.answer((call) => {
      if (call.kind !== "translation-section" || !inSection(call, "Methods"))
        return;
      methodsCalls++;
      const base = defaultLayersTranslationReply(call) as {
        section: { statement: string; label: string };
        units: { id: string; statement: string }[];
      };
      if (methodsCalls === 1) {
        // First pass echoes the original English statement for p5: treated as missing.
        return {
          ...base,
          units: base.units.map((u) =>
            u.id === "p5"
              ? {
                  ...u,
                  statement:
                    "The methods second sample 25 showed a stable synthetic spectrum near 425 nm in water.",
                }
              : u,
          ),
        };
      }
      return base;
    });
    await e.submit("layers-repair-once");
    const translated = (await translateStep(e))!;
    expect(translated).toMatchObject({ status: "done", reason: null });
    expect(translated.output.layers).toMatchObject({
      status: "done",
      points: 9,
      expected_points: 9,
      translated_points: 9,
      missing_points: 0,
      missing: 0,
      repair_rounds: 1,
      repaired: 1,
    });
    // One normal Methods call plus one single-paragraph repair call for p5.
    const methodsInputs = e.calls
      .filter(
        (c) => c.kind === "translation-section" && inSection(c, "Methods"),
      )
      .map((c) => (c.input as Loose).paragraphs.map((p: Loose) => p.id));
    expect(methodsInputs).toEqual([["p4", "p5"], ["p5"]]);
  } finally {
    await e.close();
  }
}, 0);

it("reports layers-translation-incomplete after two repair rounds, publishes partial items, and resumes only what is missing", async () => {
  const e = await fixture();
  try {
    e.answer((call) => {
      if (call.kind === "translation-section" && inSection(call, "Methods")) {
        const base = defaultLayersTranslationReply(call) as {
          section: { statement: string; label: string };
          units: { id: string; statement: string }[];
        };
        return {
          ...base,
          units: base.units.map((u) =>
            u.id === "p5" ? { ...u, statement: "" } : u,
          ),
        };
      }
      if (call.kind === "translation-document") {
        const base = defaultLayersTranslationReply(call) as {
          summary: { text: string; key_terms: string[] };
          limits: { id: string; text: string }[];
          data: { id: string; name: string }[];
        };
        // Return the original English data name unchanged: counted as missing.
        return {
          ...base,
          data: call.input.write.data.map((d) => ({
            id: d.id,
            name: d.name,
            value: "",
          })),
        };
      }
      return undefined;
    });
    await e.submit("layers-incomplete-part");
    // Missing layers translations never block document readiness.
    expect((await e.app.archive.status(e.id)).status).toBe("READY");
    const first = (await translateStep(e))!;
    expect(first).toMatchObject({
      status: "failed",
      reason: "layers-translation-incomplete",
    });
    expect(first.output.layers).toMatchObject({
      status: "incomplete",
      points: 9,
      expected_points: 9,
      translated_points: 8,
      missing_points: 1,
      sections: 5,
      translated_sections: 5,
      missing_sections: 0,
      digest: 3,
      translated_digest: 2,
      missing_digest: 1,
      translated: 15,
      missing: 2,
      repair_rounds: 2,
      repaired: 0,
    });
    // Already-written items stay published for reading and resume.
    const store = new DocumentLayersStore(e.app.database, e.app.files);
    const partial = await store.load((await layersRow(e))!);
    expect(partial.translation).not.toBeNull();
    expect(partial.translation!.points.filter((p) => p !== null)).toHaveLength(
      8,
    );
    expect(partial.translation!.data).toEqual([
      { quantity: null, value: null },
    ]);

    // Resume fills only the two missing items (p5 and data Q1), reusing everything else.
    const beforeResume = e.calls.length;
    e.answer(() => undefined);
    await e.submit("layers-resume-missing");
    const second = (await translateStep(e))!;
    expect(second).toMatchObject({ status: "done", reason: null });
    expect(second.output.layers).toMatchObject({
      status: "done",
      translated_points: 9,
      missing_points: 0,
      translated_sections: 5,
      missing_sections: 0,
      translated_digest: 3,
      missing_digest: 0,
      translated: 17,
      missing: 0,
      repair_rounds: 0,
      repaired: 0,
    });
    const resumeCalls = e.calls.slice(beforeResume);
    expect(resumeCalls.map((c) => c.kind)).toEqual([
      "translation-section",
      "translation-document",
    ]);
    expect(
      (resumeCalls[0]!.input as Loose).paragraphs.map((p: Loose) => p.id),
    ).toEqual(["p5"]);
    expect((resumeCalls[1]!.input as Loose).write).toMatchObject({
      summary: "",
      limits: [],
      data: [{ id: "Q1", name: "Spectrum of the first sample" }],
    });
  } finally {
    await e.close();
  }
}, 0);

it("passes the document primary language so an English abstract in a Chinese paper gets Chinese notes", async () => {
  const zhParagraph = (topic: string, n: number) =>
    Array.from(
      { length: 8 },
      (_, i) =>
        `第${n + i}组${topic}实验在室温水相体系中测得稳定的合成吸收光谱，特征峰位于${400 + n + i}纳米附近，重复测量结果保持高度一致。`,
    ).join("");
  const zhPaper =
    "# 摘要\n\n" +
    zhParagraph("摘要", 1) +
    "\n\n# 引言\n\n" +
    zhParagraph("引言", 10) +
    "\n\n" +
    zhParagraph("引言对照", 20) +
    "\n\n# 结果与讨论\n\n" +
    zhParagraph("结果", 30) +
    "\n\n" +
    zhParagraph("讨论", 40) +
    "\n\n# 结论\n\n" +
    zhParagraph("结论", 50) +
    "\n\n# ABSTRACT\n\n" +
    sentences("english abstract", 60) +
    "\n";
  const e = await fixture({}, zhPaper);
  try {
    // Clear the synthetic fixture's default bibliographic language ("en") so
    // the paper's Chinese text determines the primary language, like real Chinese PDFs.
    const meta = new LiteratureMetadataService(e.app.database);
    const snap = await meta.read(e.id);
    await meta.edit({
      literature_id: e.id,
      expected_revision: snap.metadata_revision,
      set: [{ field: "language", value: null }],
      unlock: [],
    });
    e.answer((call) => {
      if (call.kind === "section") {
        const lang = /^Document language: (.+)$/mu.exec(call.input)?.[1];
        const paragraphs = layersParagraphs(call.input);
        const heading =
          /^This section: (?:\[s\d+\] )?(.*)$/mu.exec(call.input)?.[1] ?? "";
        if (lang === "Chinese") {
          return {
            section: {
              statement: `${heading}一节确立了稳定的合成光谱特征。`,
              label: "合成光谱特征",
            },
            units: paragraphs.map((p, idx) => ({
              id: p.id,
              kind: idx === 0 ? "context" : "result",
              statement: `段落${p.id}测得稳定的合成光谱特征峰。`,
              reason: `重复测量显示${p.id}的峰值位置保持稳定。`,
              label: "合成光谱特征峰",
              evidence: [p.text.slice(0, 60)],
              key_terms: ["合成光谱"],
              see: [],
            })),
          };
        }
      }
      if (call.kind === "document") {
        const base = defaultLayersReply(call) as Loose;
        return {
          ...base,
          digest: {
            summary: {
              text: "本文在室温水相体系中研究了多组合成样品的光谱稳定性。",
              units: ["p1"],
              key_terms: ["光谱稳定性"],
            },
            limits: [{ text: "实验仅在水相介质中开展。", units: ["p1"] }],
          },
          data: [],
        };
      }
      return undefined;
    });
    await e.submit("layers-zh-paper-en-abstract");
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({ status: "done", reason: null });
    const abstractCall = e.calls.find(
      (c) => c.kind === "section" && inSection(c, "ABSTRACT"),
    )!;
    expect(abstractCall.input).toContain("Document language: Chinese");
    const translated = (await translateStep(e))!;
    expect(translated.output.translation).toMatchObject({
      status: "same-language",
    });
    expect(translated.output.layers).toMatchObject({ status: "not-needed" });
    const document_version_id = (await main(e)).document_version_id!;
    const overview = await layers(e, { document_version_id, part: "overview" });
    const enAbstractSection = overview.sections.find(
      (s: Loose) => s.title === "ABSTRACT",
    );
    expect(enAbstractSection.statement).toMatch(/[\p{Script=Han}]/u);
    expect(enAbstractSection.points).toHaveLength(1);
    expect(enAbstractSection.points[0].statement).toMatch(/[\p{Script=Han}]/u);
  } finally {
    await e.close();
  }
}, 0);

it("translates data values with words, rejects altered-number values without marking incomplete, and skips pure numeric values", async () => {
  const e = await fixture();
  try {
    e.answer((call) => {
      if (call.kind === "document") {
        const base = defaultLayersReply(call) as Loose;
        return {
          ...base,
          data: [
            {
              quantity: "Threshold of sample 1",
              value: "above about 401 nm in water",
              source: "p1",
            },
            {
              quantity: "Peak of sample 2",
              value: "near 402 nm in water",
              source: "p1",
            },
            {
              quantity: "Yield of sample 3",
              value: "403 %",
              source: "p1",
            },
          ],
        };
      }
      if (call.kind === "translation-document") {
        const base = defaultLayersTranslationReply(call) as Loose;
        return {
          ...base,
          data: [
            {
              id: "Q1",
              name: "样品 1 的阈值",
              value: "在水中约 401 nm 以上",
            },
            {
              id: "Q2",
              name: "样品 2 的峰位",
              // Altered number ("402" -> "4020"): must be rejected and fall back to original.
              value: "水中约 4020 nm 附近",
            },
            {
              id: "Q3",
              name: "样品 3 的收率",
              value: "",
            },
          ],
        };
      }
      return undefined;
    });
    await e.submit("layers-data-values");
    const translated = (await translateStep(e))!;
    // Rejected value falls back to original and never marks translation incomplete.
    expect(translated).toMatchObject({ status: "done", reason: null });
    expect(translated.output.layers).toMatchObject({
      status: "done",
      missing: 0,
      missing_digest: 0,
      translated_data_values: 1,
      dropped: { data_values: 1 },
    });
    // Pure numeric value (Q3: "403 %") is not sent for translation.
    const docCall = e.calls.find((c) => c.kind === "translation-document")!;
    // Translation section calls anchor each paragraph and section line to the original version.
    const secCall = e.calls.find(
      (c) => c.kind === "translation-section" && inSection(c, "Abstract"),
    )!;
    expect(secCall.input).toMatchObject({
      original_section_line: "The Abstract section establishes stable spectra.",
      paragraphs: [
        {
          id: "p1",
          original_note: {
            statement: expect.stringContaining("sample 1"),
            reason: expect.stringContaining("sample 2"),
          },
        },
      ],
    });
    expect((docCall.input as Loose).write.data).toEqual([
      {
        id: "Q1",
        name: "Threshold of sample 1",
        value: "above about 401 nm in water",
      },
      {
        id: "Q2",
        name: "Peak of sample 2",
        value: "near 402 nm in water",
      },
      {
        id: "Q3",
        name: "Yield of sample 3",
      },
    ]);
    const document_version_id = (await main(e)).document_version_id!;
    const zhOverview = await layers(e, {
      document_version_id,
      part: "overview",
      text: "translation",
    });
    expect(zhOverview.untranslated).toBe(0);
    expect(
      zhOverview.data.map((r: Loose) => ({
        quantity: r.quantity,
        value: r.value,
        translated: r.translated,
      })),
    ).toEqual([
      {
        quantity: "样品 1 的阈值",
        value: "在水中约 401 nm 以上",
        translated: true,
      },
      {
        quantity: "样品 2 的峰位",
        value: "near 402 nm in water",
        translated: true,
      },
      {
        quantity: "样品 3 的收率",
        value: "403 %",
        translated: true,
      },
    ]);
    const bothOverview = await layers(e, {
      document_version_id,
      part: "overview",
      text: "bilingual",
    });
    expect(
      bothOverview.data.map((r: Loose) => ({
        value: r.value,
        translation: r.translation,
      })),
    ).toEqual([
      {
        value: "above about 401 nm in water",
        translation: {
          quantity: "样品 1 的阈值",
          value: "在水中约 401 nm 以上",
        },
      },
      {
        value: "near 402 nm in water",
        translation: { quantity: "样品 2 的峰位", value: null },
      },
      {
        value: "403 %",
        translation: { quantity: "样品 3 的收率", value: null },
      },
    ]);
    const zhMarkdown = await layers(e, {
      document_version_id,
      part: "outline",
      text: "translation",
      format: "markdown",
      limit: 50,
    });
    expect(zhMarkdown.markdown).toContain(
      "| 样品 1 的阈值 | 在水中约 401 nm 以上 | ¶2 |",
    );
    expect(zhMarkdown.markdown).toContain(
      "| 样品 2 的峰位 | near 402 nm in water | ¶2 |",
    );
    expect(zhMarkdown.markdown).toContain("| 样品 3 的收率 | 403 % | ¶2 |");
    const bothMarkdown = await layers(e, {
      document_version_id,
      part: "outline",
      text: "bilingual",
      format: "markdown",
      limit: 50,
    });
    expect(bothMarkdown.markdown).toContain(
      "| Threshold of sample 1（样品 1 的阈值） | above about 401 nm in water（在水中约 401 nm 以上） | ¶2 |",
    );
    expect(bothMarkdown.markdown).toContain(
      "| Peak of sample 2（样品 2 的峰位） | near 402 nm in water | ¶2 |",
    );
  } finally {
    await e.close();
  }
}, 0);

it("passes matching glossary terms to translation layers, translates section titles on read, and filters/deduplicates classification keywords", async () => {
  const withKeywords = LONG_TEXT.replace(
    "\n\n# Introduction",
    "\n\n# Keywords\n\nKeywords:\n\nPACC: 8115; 8110; 8120; 8230\n\nPACC: 8115; 8110; 8120; 8230\n\nsynthetic spectrum\n\nSynthetic spectrum;\n\nwater medium\n\n# Introduction",
  );
  const e = await fixture({}, withKeywords);
  try {
    e.setGlossary(() => ({
      terms: [
        { source: "synthetic spectrum", translation: "合成光谱" },
        { source: "water", translation: "水相介质" },
        { source: "introduction", translation: "引言部分" },
      ],
    }));
    // Leave the Conclusion heading untranslated to verify fallback to original title.
    e.setTranslation((batch) => ({
      translations: batch.units.flatMap((u) =>
        u.text.trim() === "Conclusion"
          ? []
          : [{ id: u.id, translation: `译文：${u.text}` }],
      ),
    }));
    await e.submit("layers-glossary-titles-keywords");
    const translated = (await translateStep(e))!;
    expect(translated.output.layers).toMatchObject({ status: "done" });

    // Glossary entries appearing in each call's input are passed along; unrelated terms are omitted.
    const abstractCall = e.calls.find(
      (c) => c.kind === "translation-section" && inSection(c, "Abstract"),
    )!;
    expect((abstractCall.input as Loose).glossary).toEqual([
      { source: "synthetic spectrum", translation: "合成光谱" },
      { source: "water", translation: "水相介质" },
    ]);
    const introCall = e.calls.find(
      (c) => c.kind === "translation-section" && inSection(c, "Introduction"),
    )!;
    expect((introCall.input as Loose).glossary).toEqual([
      { source: "synthetic spectrum", translation: "合成光谱" },
      { source: "water", translation: "水相介质" },
      { source: "introduction", translation: "引言部分" },
    ]);
    const docCall = e.calls.find((c) => c.kind === "translation-document")!;
    expect((docCall.input as Loose).glossary).toEqual([
      { source: "water", translation: "水相介质" },
    ]);

    const document_version_id = (await main(e)).document_version_id!;
    const zhOverview = await layers(e, {
      document_version_id,
      part: "overview",
      text: "translation",
    });
    expect(zhOverview.untranslated).toBe(0);
    // Translated section titles are used when available; untranslated Conclusion falls back to original.
    expect(zhOverview.sections.map((s: Loose) => s.title)).toEqual([
      "译文：Abstract",
      "译文：Introduction",
      "译文：Methods",
      "译文：Results",
      "Conclusion",
    ]);
    expect(zhOverview.sections[1].points[0].section_title).toBe(
      "译文：Introduction",
    );
    // PACC classification lines are excluded and duplicate keywords appear once.
    expect(zhOverview.keywords).toEqual({
      source: "author",
      items: ["译文：synthetic spectrum", "译文：water medium"],
      translated: true,
    });

    const bothOverview = await layers(e, {
      document_version_id,
      part: "overview",
      text: "bilingual",
    });
    expect(
      bothOverview.sections.map((s: Loose) => [s.title, s.translation.title]),
    ).toEqual([
      ["Abstract", "译文：Abstract"],
      ["Introduction", "译文：Introduction"],
      ["Methods", "译文：Methods"],
      ["Results", "译文：Results"],
      ["Conclusion", null],
    ]);

    const zhMd = await layers(e, {
      document_version_id,
      part: "outline",
      text: "translation",
      format: "markdown",
      limit: 50,
    });
    expect(zhMd.markdown).toContain("## 译文：Introduction");
    expect(zhMd.markdown).toContain("## Conclusion");
    expect(zhMd.markdown).not.toContain("PACC");

    const bothMd = await layers(e, {
      document_version_id,
      part: "outline",
      text: "bilingual",
      format: "markdown",
      limit: 50,
    });
    expect(bothMd.markdown).toContain("## Introduction（译文：Introduction）");
    expect(bothMd.markdown).toContain("## Conclusion\n");
  } finally {
    await e.close();
  }
}, 0);

it("records layers model-response and model-failed events without body text and writes task_model_usage", async () => {
  const e = await fixture();
  try {
    let failedOnce = false;
    e.answer((call) => {
      if (!failedOnce && call.kind === "section") {
        failedOnce = true;
        throw new AgentFailure("agent-remote", true, {
          http_status: 503,
          remote_error_type: "server_error",
          remote_error_code: "service_unavailable",
          retry_after_ms: 200,
        });
      }
      return undefined;
    });
    const detail = await e.submit("layers-trace-job");
    const jobId = detail.job.job_id;
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
      readOnly: true,
    });
    try {
      const sessions = db
        .prepare(
          "SELECT session_id,role,job_id,literature_id,subject_json,status,calls,input_tokens,output_tokens FROM agent_sessions WHERE literature_id=? AND json_extract(subject_json,'$.kind')='layers'",
        )
        .all(e.id) as Record<string, unknown>[];
      expect(sessions.length).toBeGreaterThanOrEqual(2);
      expect(sessions.every((s) => s.role === "translation")).toBe(true);
      expect(sessions.every((s) => s.job_id === jobId)).toBe(true);
      expect(sessions.some((s) => s.status === "completed")).toBe(true);
      expect(sessions.some((s) => s.status === "failed")).toBe(true);

      const events = db
        .prepare(
          "SELECT e.kind,e.payload_json FROM agent_session_events e JOIN agent_sessions s USING(session_id) WHERE s.literature_id=? AND json_extract(s.subject_json,'$.kind')='layers'",
        )
        .all(e.id) as { kind: string; payload_json: string }[];
      const kinds = new Set(events.map((ev) => ev.kind));
      expect(kinds.has("model-response")).toBe(true);
      expect(kinds.has("model-failed")).toBe(true);
      expect(kinds.has("input")).toBe(false);
      expect(kinds.has("submission")).toBe(false);
      expect(events.map((ev) => ev.payload_json).join("\n")).not.toContain(
        "stable synthetic spectrum",
      );

      const failedPayload = JSON.parse(
        events.find((ev) => ev.kind === "model-failed")!.payload_json,
      ) as Record<string, unknown>;
      expect(failedPayload).toMatchObject({
        code: "agent-remote",
        retryable: true,
        http_status: 503,
        remote_error_type: "server_error",
        remote_error_code: "service_unavailable",
        retry_after_ms: 200,
        elapsed_ms: expect.any(Number),
      });

      const okPayload = JSON.parse(
        events.find((ev) => ev.kind === "model-response")!.payload_json,
      ) as Record<string, unknown>;
      expect(okPayload).toMatchObject({
        elapsed_ms: expect.any(Number),
        input_tokens: 100,
        output_tokens: 50,
      });

      const usage = db
        .prepare(
          "SELECT calls,input_tokens,output_tokens FROM task_model_usage WHERE job_id=? AND literature_id=? AND role='translation'",
        )
        .get(jobId, e.id) as Record<string, number>;
      expect(usage.calls).toBeGreaterThanOrEqual(sessions.length);
      expect(usage.input_tokens).toBeGreaterThan(0);
      expect(usage.output_tokens).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  } finally {
    await e.close();
  }
}, 30_000);

it("waits jittered backoff or Retry-After before retrying layers on retryable remote failures without pausing sibling sections or non-retryable retries", async () => {
  const e = await fixture();
  try {
    await e.submit("layers-backoff-setup");
    const part = (await e.app.archive.status(e.id)).parts.find(
      (p) => p.part === "main",
    )!;
    const sectionCounts = new Map<string, number>();
    e.answer((call) => {
      if (call.kind !== "section" || typeof call.input !== "string")
        return undefined;
      const key = call.input.includes("▶ [s1]")
        ? "s1"
        : call.input.includes("▶ [s2]")
          ? "s2"
          : call.input.includes("▶ [s3]")
            ? "s3"
            : "other";
      const count = (sectionCounts.get(key) ?? 0) + 1;
      sectionCounts.set(key, count);
      if (key === "s1" && count === 1) {
        throw new AgentFailure("agent-remote", true, { http_status: 503 });
      }
      if (key === "s2" && count === 1) {
        throw new AgentFailure("agent-remote", true, {
          http_status: 429,
          retry_after_ms: 42_000,
        });
      }
      if (key === "s3" && count === 1) {
        throw new AgentFailure("agent-remote", false, { http_status: 400 });
      }
      return undefined;
    });
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const waitDelays: number[] = [];
    const fakeSetTimeout = globalThis.setTimeout;
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (typeof delay === "number" && delay >= 15_000) waitDelays.push(delay);
      return fakeSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout);
    const flushUntil = async (done: () => boolean, timeoutMs = 10_000) => {
      const deadline = performance.now() + timeoutMs;
      while (!done() && performance.now() < deadline) {
        await new Promise<void>((r) => realSetTimeout(r, 10));
      }
    };
    let building: Promise<unknown> | null = null;
    try {
      building = e.app.archiveLayers.build({
        literature_id: e.id,
        asset_id: part.asset_id,
        document_version_id: part.document_version_id!,
        annotation_id: part.structure_annotation_id!,
        force: true,
      });
      building.catch(() => undefined);
      // Non-retryable s3 retries immediately while s1 & s2 wait their backoff.
      await flushUntil(
        () =>
          sectionCounts.get("s1") === 1 &&
          sectionCounts.get("s2") === 1 &&
          sectionCounts.get("s3") === 2 &&
          waitDelays.includes(22_500) &&
          waitDelays.includes(42_000),
      );
      expect(waitDelays.slice().sort((a, b) => a - b)).toEqual([
        22_500, 42_000,
      ]);
      expect(sectionCounts.get("s1")).toBe(1);
      expect(sectionCounts.get("s2")).toBe(1);
      expect(sectionCounts.get("s3")).toBe(2);
      await vi.advanceTimersByTimeAsync(22_499);
      expect(sectionCounts.get("s1")).toBe(1);
      expect(sectionCounts.get("s2")).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await flushUntil(() => sectionCounts.get("s1") === 2);
      expect(sectionCounts.get("s1")).toBe(2);
      expect(sectionCounts.get("s2")).toBe(1);
      await vi.advanceTimersByTimeAsync(19_499);
      expect(sectionCounts.get("s2")).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      const out = (await building) as Awaited<
        ReturnType<typeof e.app.archiveLayers.build>
      >;
      building = null;
      expect(sectionCounts.get("s2")).toBe(2);
      expect(out.layers).toMatchObject({ status: "complete" });
    } finally {
      timeoutSpy.mockRestore();
      vi.useRealTimers();
      randomSpy.mockRestore();
      if (building) await building.catch(() => undefined);
    }
  } finally {
    await e.close();
  }
}, 30_000);
