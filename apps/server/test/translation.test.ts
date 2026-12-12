import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  DOCUMENT_TRANSLATION_PROMPT_VERSION,
  TranslationInputError,
  parseRawParse,
  type DocumentRef,
  type DocumentTranslationFile,
  type DocumentTranslationState,
  rawParseIdentity,
  sha256,
} from "@sciretriever/contracts";
import { archiveTextFixture } from "./archive-text-fixture.js";
import { coreProcessingFixture } from "./core-processing-fixture.js";
import { DshAgentRuntime } from "../src/agents/dsh/runtime.js";
import {
  AgentFailure,
  type AgentCall,
  type AgentResult,
} from "../src/agents/protocol.js";
import { TranslationCache } from "../src/translation/cache.js";
import {
  DOCUMENT_TRANSLATION_GLOSSARY_PROMPT_VERSION,
  TRANSLATION_FORMULA_DIAGNOSTIC_MAX_CHARS,
  TRANSLATION_FORMULA_DIAGNOSTIC_MAX_SPANS,
  canonicalMathSpan,
  countGlossaryMissedUnits,
  documentGlossarySystem,
  documentTranslationSystem,
  documentUnitKey,
  filterGlossaryForTexts,
  formulaMismatch,
  formulaMismatchDiagnostic,
  glossaryDigest,
  mathSpans,
  mathSpansMatch,
  normalizeUnitText,
  TRANSLATION_PROMPT_VERSION,
  TranslationService,
  normalizeTranslationText,
  verifyGlossary,
} from "../src/translation/service.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true });
});
async function setup(limit?: number, failure?: AgentFailure) {
  const dir = await mkdtemp(join(tmpdir(), "translation-"));
  dirs.push(dir);
  const calls: AgentCall[] = [];
  const execute =
    (model: string) =>
    async (call: AgentCall): Promise<AgentResult> => {
      calls.push(call);
      if (failure) throw failure;
      const part = call.messages[1]!.parts[0]!;
      return {
        kind: "structured",
        value: { translation: `译:${"text" in part ? part.text : ""}` },
        provenance: {
          provider: "fixture",
          model,
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      };
    };
  const runtimes = new Map<string, DshAgentRuntime>();
  const runtime = (reference: string) => {
    let r = runtimes.get(reference);
    if (!r) {
      r = new DshAgentRuntime([
        {
          role: "translation",
          provider: "fixture",
          model: reference,
          capabilities: ["structured_text"],
          reasoning: "medium",
          stream: false,
          context_window_tokens: 100_000,
          max_output_tokens: 10_000,
          adapter: {
            provider: "fixture",
            model: reference,
            execute: execute(reference),
          },
        },
      ]);
      runtimes.set(reference, r);
    }
    return r;
  };
  const path = join(dir, ".sciretriever", "cache", "translations.sqlite");
  const cache = new TranslationCache(path, limit);
  const service = new TranslationService({
    models: ["p/a", "p/b"],
    defaultModel: "p/a",
    runtime,
    cache,
  });
  return { service, cache, calls, path, runtimes };
}
const ask = (text: string, extra: Record<string, unknown> = {}) => ({
  text,
  target_language: "zh-Hans",
  model: null,
  force: false,
  ...extra,
});

// Plan 28: a figure's label is written one way per language, in captions and
// in the text, so the stored translation needs no matching afterwards.
it("asks the full-text translation to write figure, table and scheme labels the target language's way", () => {
  expect(documentTranslationSystem("zh-Hans")).toContain(
    '"图 8", "表 3", "方案 1"',
  );
  expect(documentTranslationSystem("ja")).toContain('"図 8", "表 3"');
  expect(documentTranslationSystem("en")).toContain('"Fig. 8", "Table 3"');
});

it("sends the built-in prompt with the passage once, then answers the same sentence from the cache", async () => {
  const { service, cache, calls } = await setup();
  try {
    const first = await service.translate(
      ask("Hydrogen  evolution\nreaction."),
    );
    expect(first).toEqual({
      translation: "译:Hydrogen evolution reaction.",
      target_language: "zh-Hans",
      model: "p/a",
      cached: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.role).toBe("translation");
    const system = calls[0]!.messages[0]!.parts[0]!;
    expect("text" in system && system.text).toMatch(/Simplified Chinese/u);
    // Whitespace and Unicode width differences still match the same entry.
    const again = await service.translate(
      ask(" Hydrogen evolution reaction． ", { model: "p/b" }),
    );
    expect(again).toMatchObject({ cached: true, model: "p/a" });
    expect(calls).toHaveLength(1);
    // Another language is another entry.
    await service.translate(
      ask("Hydrogen evolution reaction.", { target_language: "ja" }),
    );
    expect(calls).toHaveLength(2);
    // Translating again skips the cache and records the new model.
    const forced = await service.translate(
      ask("Hydrogen evolution reaction.", { model: "p/b", force: true }),
    );
    expect(forced).toMatchObject({ cached: false, model: "p/b" });
    expect(calls).toHaveLength(3);
    expect(
      await service.translate(ask("Hydrogen evolution reaction.")),
    ).toMatchObject({ cached: true, model: "p/b" });
    expect(await cache.size()).toBe(2);
  } finally {
    await cache.close();
  }
});
it("keeps at most the configured number of entries, evicting the one used longest ago, across restarts", async () => {
  const { service, cache, calls, path } = await setup(2);
  try {
    await service.translate(ask("one"));
    await service.translate(ask("two"));
    await service.translate(ask("one")); // "two" is now the least recently used
    await service.translate(ask("three"));
    expect(await cache.size()).toBe(2);
    expect(calls).toHaveLength(3);
  } finally {
    await cache.close();
  }
  const reopened = new TranslationCache(path, 2);
  try {
    const { TranslationService: Service } = await import(
      "../src/translation/service.js"
    );
    const again = new Service({
      models: ["p/a"],
      defaultModel: "p/a",
      runtime: () => {
        throw new Error("no model call expected");
      },
      cache: reopened,
    });
    expect(await again.translate(ask("one"))).toMatchObject({ cached: true });
    expect(await again.translate(ask("three"))).toMatchObject({ cached: true });
    await expect(again.translate(ask("two"))).rejects.toThrow();
  } finally {
    await reopened.close();
  }
});
it("refuses an unregistered model, oversized or malformed input, and never calls a model for them", async () => {
  const { service, cache, calls } = await setup();
  try {
    await expect(
      service.translate(ask("x", { model: "p/unknown" })),
    ).rejects.toMatchObject({
      code: "translation-model-unavailable",
    });
    await expect(
      service.translate(ask("a".repeat(4001))),
    ).rejects.toBeInstanceOf(TranslationInputError);
    await expect(service.translate(ask("  "))).rejects.toBeInstanceOf(
      TranslationInputError,
    );
    await expect(
      service.translate({ ...ask("x"), target_language: "xx" }),
    ).rejects.toBeInstanceOf(TranslationInputError);
    await expect(service.translate({ text: "x" })).rejects.toBeInstanceOf(
      TranslationInputError,
    );
    expect(calls).toHaveLength(0);
    expect(service.catalog()).toMatchObject({
      models: ["p/a", "p/b"],
      default_model: "p/a",
      max_chars: 4000,
    });
    expect(normalizeTranslationText(" a\\u00a0 b ")).toBe(
      "a\\u00a0 b".normalize("NFKC").replace(/\\s+/gu, " "),
    );
    expect(TRANSLATION_PROMPT_VERSION).toBe("translation-v1");
  } finally {
    await cache.close();
  }
});
it("names the model failure behind a failed translation and caches nothing", async () => {
  const { service, cache } = await setup(
    undefined,
    new AgentFailure("agent-auth"),
  );
  try {
    await expect(service.translate(ask("x"))).rejects.toMatchObject({
      code: "translation-failed",
      reason: "agent-auth",
    });
    // A paper's units: two failed calls with unknown usage, nothing kept.
    await expect(
      service.translateUnits(
        { title: null, sections: [], units: [{ id: "a", text: "x" }] },
        "zh-Hans",
      ),
    ).resolves.toMatchObject({
      usage: { calls: 2, input_tokens: null, output_tokens: null },
    });
    expect(await cache.size()).toBe(0);
  } finally {
    await cache.close();
  }
});

/** The PDF view over a stored translation (ADR 0068): no translator at all. */
async function fullText(
  stored: (language: string) => {
    state: DocumentTranslationState;
    file: DocumentTranslationFile | null;
  },
) {
  const blocks = [
    {
      leaf_id: "l1",
      type: "title",
      role: "title",
      region: [80, 130, 910, 180] as const,
      page_index: 0,
      source: "A Title",
    },
    {
      leaf_id: "l2",
      type: "text",
      role: "authors",
      region: [80, 185, 530, 200] as const,
      page_index: 0,
      source: "Ada Author",
    },
    {
      leaf_id: "l3",
      type: "text",
      role: "abstract",
      region: [80, 290, 600, 420] as const,
      page_index: 0,
      source: "Both enantiomers suffered,",
    },
    {
      leaf_id: "l4",
      type: "image",
      role: "abstract",
      region: [600, 290, 900, 390] as const,
      page_index: 0,
      source: "",
    },
    {
      leaf_id: "l7",
      type: "caption",
      role: "abstract",
      region: [600, 290, 900, 390] as const,
      page_index: 0,
      source: "Scheme 1. A caption.",
    },
    {
      leaf_id: "l8",
      type: "text",
      role: "abstract",
      region: [80, 60, 600, 120] as const,
      page_index: 1,
      source: "and both recovered.",
    },
    {
      leaf_id: "l5",
      type: "reference",
      role: "references",
      region: null,
      page_index: 1,
      source: "(1) Ref.",
    },
    {
      leaf_id: "l6",
      type: "text",
      role: "conclusion",
      region: null,
      page_index: 1,
      source: "In summary, it works.",
    },
  ];
  const languages: string[] = [];
  const { FullTextTranslation } = await import(
    "../src/translation/fulltext.js"
  );
  const full = new FullTextTranslation({
    source: async (id) =>
      id === ID
        ? {
            page_count: 3,
            blocks,
            document: { schema_version: 2 } as unknown as DocumentRef,
          }
        : null,
    stored: async (_document, language) => {
      languages.push(language);
      return stored(language);
    },
  });
  return { full, languages };
}
const unit = (ids: string[], translation: string | null) => ({
  unit_id: ids[0]!,
  segment_ids: ids,
  source_sha256: "0".repeat(64),
  translation,
  model: translation === null ? null : "p/a",
  prompt_version: translation === null ? null : "document-translation-v4",
});
const storedFile = (units: ReturnType<typeof unit>[]) =>
  ({
    schema_version: 1,
    literature_id: ID,
    asset_id: ID,
    document_version_id: ID,
    annotation_id: "a".repeat(64),
    content_version: "c".repeat(64),
    target_language: "zh-Hans",
    status: units.every((u) => u.translation) ? "complete" : "partial",
    units,
  }) as DocumentTranslationFile;
const ID = "00000000-0000-4000-8000-000000000001";
const pageOf = (page_index: number, extra: Record<string, unknown> = {}) => ({
  literature_id: ID,
  page_index,
  target_language: "zh-Hans",
  model: null,
  force: false,
  ...extra,
});

it("shows a primary default draft by raw block type with no translation, never asking a model or falling back to an old corrected source", async () => {
  let fixture = await archiveTextFixture([
    { text: "Synthetic title", type: "title" },
    { text: "Ada Author.", type: "text" },
    { text: "A synthetic finding.", type: "text" },
    { text: "[1] Known reference.", type: "reference" },
  ]);
  let parses = 0;
  const f = await coreProcessingFixture({
    offline: true,
    rawParser: {
      identity: async () => ({
        parser_version: fixture.input.parser_version,
        model_identity: fixture.input.model_identity,
        parameters_sha256: fixture.input.parameters_sha256,
      }),
      async parseRaw(request, profile) {
        parses++;
        const privateBytes = Buffer.from("[]");
        const input = {
          ...fixture.input,
          source_asset_id: request.source_asset_id,
          source_sha256: request.source_sha256,
          profile,
          private_content_list: {
            sha256: await sha256(privateBytes),
            byte_size: privateBytes.length,
            media_type: "application/json",
          },
        };
        return {
          result: await parseRawParse({
            ...input,
            ...(await rawParseIdentity(input)),
          }),
          blocks: { artifact: input.blocks!, bytes: fixture.bytes },
          private_content_list: {
            artifact: input.private_content_list,
            bytes: privateBytes,
          },
          markdown: { artifact: input.markdown, bytes: fixture.markdown },
          resources: [],
        };
      },
    },
  });
  try {
    f.setText(fixture.markdown.toString());
    const lit = f.rawParseRequest.literature_id;
    await expect(
      f.app.fullTextTranslation.summary(lit, "zh-Hans"),
    ).rejects.toMatchObject({ code: "translation-not-archived" });
    const receipt = await f.app.documentProcessing.parseDocuments({
      ...f.rawParseRequest,
      profiles: ["vlm-engine"],
    });
    expect(receipt.draft, JSON.stringify(receipt)).toMatchObject({
      status: "formed",
    });
    const pages = vi
      .spyOn(f.app.archiveText!.pdf, "inspect")
      .mockRejectedValue(new Error("Synthetic unavailable page tools"));
    // A draft is not archived, so it has no translation (spec 9.1).
    expect(
      await f.app.fullTextTranslation.summary(lit, "zh-Hans"),
    ).toMatchObject({ page_count: 1, pages: [{ blocks: 3 }], state: "none" });
    const result = await f.app.fullTextTranslation.page({
      ...pageOf(0),
      literature_id: lit,
    });
    expect(
      result.blocks.map((block) => [
        block.source,
        block.role,
        block.translation,
      ]),
    ).toEqual([
      ["Synthetic title", "", null],
      ["Ada Author.", "", null],
      ["A synthetic finding.", "", null],
    ]);
    expect(pages).not.toHaveBeenCalled();
    expect(parses).toBe(1);
    expect(f.modelCalls).toBe(0);
    pages.mockRestore();
    // Switching the default to a corrected fixed version still works. The
    // translator must not select an unrelated current proofread instead.
    const proofread = await f.app.proofreading!.build({
      asset_id: f.asset.asset_id,
    });
    await f.app.proofreadDocuments.publish({
      literature_id: lit,
      asset_id: f.asset.asset_id,
      proofread_id: proofread.version.proofread_id,
      expected_default_revision: 1,
    });
    expect(
      await f.app.fullTextTranslation.summary(lit, "zh-Hans"),
    ).toMatchObject({ page_count: 1 });
    fixture = await archiveTextFixture([
      { text: "A newly parsed synthetic finding.", type: "text" },
    ]);
    f.setText(fixture.markdown.toString());
    vi.spyOn(f.app.archiveText!.pdf, "inspect").mockRejectedValue(
      new Error("Synthetic unavailable page tools"),
    );
    await f.app.documentProcessing.parseDocuments({
      ...f.rawParseRequest,
      profiles: ["vlm-engine"],
      force: true,
    });
    // A failed formation after force reparse removes the default. An old
    // corrected source is still stored, but must not be translated implicitly.
    await expect(
      f.app.fullTextTranslation.summary(lit, "zh-Hans"),
    ).rejects.toMatchObject({ code: "translation-not-archived" });
  } finally {
    vi.restoreAllMocks();
    await f.close();
  }
}, 60_000);

// The Owner's benzothiadiazole paper, 2026-12-03: the parser gave Table 2's
// caption the table's whole box, and its translation covered the table.
it("places a caption boxed over its table or formula by the text layer, never covering what keeps its print (ADR 0051 §1, §3)", async () => {
  const { FullTextTranslation } = await import(
    "../src/translation/fulltext.js"
  );
  const block = (
    leaf_id: string,
    type: string,
    region: readonly [number, number, number, number],
    source: string,
  ) => ({ leaf_id, type, role: "results", region, page_index: 0, source });
  const full = new FullTextTranslation({
    source: async () => ({
      page_count: 1,
      blocks: [
        block("table", "table", [60, 771, 485, 900], "<table></table>"),
        block("t-cap", "caption", [60, 771, 485, 900], "Table 2 FMO energies."),
        block("eq", "equation", [57, 66, 485, 90], "\\eta = 1"),
        block("eq-text", "text", [57, 60, 485, 92], "where the hardness is"),
        block("body", "text", [507, 717, 937, 742], "Considering the cluster."),
      ],
      document: { schema_version: 2 } as unknown as DocumentRef,
    }),
    stored: async () => ({ state: "none" as const, file: null }),
  });
  const page = await full.page(pageOf(0));
  expect(page.blocks.map((b) => [b.leaf_id, b.placement])).toEqual([
    ["t-cap", "text-layer"],
    ["eq-text", "text-layer"],
    ["body", "region"],
  ]);
});

it("places the stored translation of a page's blocks, keeps references, authors and figures, and never asks a model", async () => {
  const file = storedFile([
    unit(["l1"], "标题"),
    unit(["l3", "l8"], "两种对映体都受损，并且都恢复了。"),
    unit(["l7"], "图式 1. 图注。"),
    unit(["l6"], null),
  ]);
  const { full, languages } = await fullText(() => ({
    state: "partial",
    file,
  }));
  expect(await full.summary(ID, "zh-Hans")).toMatchObject({
    page_count: 3,
    state: "partial",
    pages: [
      { page_index: 0, blocks: 3, saved: true },
      { page_index: 1, blocks: 2, saved: false },
      { page_index: 2, blocks: 0, saved: true },
    ],
  });
  // force is accepted and translates nothing: there is no translator.
  const first = await full.page(pageOf(0, { force: true }));
  expect(first).toMatchObject({ saved: true, model: "p/a", state: "partial" });
  expect(
    first.blocks.map((b) => [b.leaf_id, b.translation, b.placement]),
  ).toEqual([
    ["l1", "标题", "region"],
    ["l3", "两种对映体都受损，", "region"],
    // A caption the parser boxed over its figure is placed from the text layer.
    ["l7", "图式 1. 图注。", "text-layer"],
  ]);
  // The merged paragraph's second region on the next page has the rest.
  expect(
    (await full.page(pageOf(1))).blocks.map((b) => [b.leaf_id, b.translation]),
  ).toEqual([
    ["l8", "并且都恢复了。"],
    ["l6", null],
  ]);
  expect(languages).toEqual(["zh-Hans", "zh-Hans", "zh-Hans"]);
  await expect(
    full.page({
      ...pageOf(0),
      literature_id: "00000000-0000-4000-8000-000000000002",
    }),
  ).rejects.toMatchObject({ code: "translation-not-archived" });
  await expect(full.page(pageOf(9))).rejects.toBeInstanceOf(
    TranslationInputError,
  );
});
it("shows the print with no translation when none is stored in the language asked", async () => {
  const { full, languages } = await fullText((language) => ({
    state: language === "ja" ? "none" : "stale",
    file: null,
  }));
  const page = await full.page(pageOf(0, { target_language: "ja" }));
  expect(page).toMatchObject({ state: "none", saved: false, model: null });
  expect(page.blocks.map((b) => [b.leaf_id, b.translation])).toEqual([
    ["l1", null],
    ["l3", null],
    ["l7", null],
  ]);
  expect(await full.summary(ID, "zh-Hans")).toMatchObject({ state: "stale" });
  expect(languages).toEqual(["ja", "zh-Hans"]);
});

it("scans adjacent inline, display, and stray-dollar formulas without swallowing plain text", async () => {
  // Real sentence from 035740bf (¶75, block 20549cf6): stray `$` after `$p_{\mathrm{z}}$`.
  const realSentence =
    "In addition, since the number of adatoms equals the number of rest atoms, the surface is non-metallic, i.e., the distorted  $p^3$ surface states are full and the predominately  $p_{\\mathrm{z}}$$ character nonbonding  $sp^2$ surface states are empty.";
  expect(mathSpans(realSentence)).toEqual([
    "$p^3$",
    "$p_{\\mathrm{z}}$",
    "$sp^2$",
  ]);
  expect(normalizeUnitText(realSentence)).toContain(
    "$p_{\\mathrm{z}}$$ character nonbonding $sp^2$",
  );

  expect(mathSpans("$a$$b$")).toEqual(["$a$", "$b$"]);
  expect(mathSpans("$a$$b$ and $c$$d$")).toEqual(["$a$", "$b$", "$c$", "$d$"]);
  expect(mathSpans("$(2\\times 1)$$\\pi$-bonded chain")).toEqual([
    "$(2\\times 1)$",
    "$\\pi$",
  ]);
  expect(mathSpans("$x$ and $y$")).toEqual(["$x$", "$y$"]);
  expect(mathSpans("Given $x$ and $y$, $$E=mc^2$$ yields $E$.")).toEqual([
    "$$E=mc^2$$",
    "$E$",
    "$x$",
    "$y$",
  ]);
  expect(mathSpans("$a$$$E=mc^2$$ and $$F=ma$$$b$")).toEqual([
    "$$E=mc^2$$",
    "$$F=ma$$",
    "$a$",
    "$b$",
  ]);
  expect(mathSpans("costs \\$5 and $x = \\$1$ plus $a\\\\$")).toEqual([
    "$a\\\\$",
    "$x = \\$1$",
  ]);

  // TranslationService.translateUnits accepts the translated real sentence whether the
  // model drops or keeps the stray `$`, without rejecting formulas.
  const dir = await mkdtemp(join(tmpdir(), "translation-math-"));
  dirs.push(dir);
  const cache = new TranslationCache(join(dir, "translations.sqlite"));
  const translated =
    "此外，由于吸附原子数等于剩余原子数，表面呈非金属性，即畸变的 $p^3$ 表面态被填满，而主要呈 $p_{\\mathrm{z}}$ 特征的非键 $sp^2$ 表面态为空。";
  let calls = 0;
  const rt = new DshAgentRuntime([
    {
      role: "translation",
      provider: "fixture",
      model: "p/a",
      capabilities: ["structured_text"],
      reasoning: "medium",
      stream: false,
      context_window_tokens: 100_000,
      max_output_tokens: 10_000,
      adapter: {
        provider: "fixture",
        model: "p/a",
        execute: async () => {
          calls++;
          return {
            kind: "structured",
            value: { translations: [{ id: "u1", translation: translated }] },
            provenance: {
              provider: "fixture",
              model: "p/a",
              usage: { input_tokens: 20, output_tokens: 20 },
            },
          };
        },
      },
    },
  ]);
  try {
    const svc = new TranslationService({
      models: ["p/a"],
      defaultModel: "p/a",
      runtime: () => rt,
      cache,
    });
    const out = await svc.translateUnits(
      {
        title: null,
        sections: [],
        units: [{ id: "u75", text: realSentence }],
      },
      "zh-Hans",
    );
    expect(calls).toBe(1);
    expect(out.translations.get("u75")?.translation).toBe(translated);
    expect(mathSpans(translated)).toEqual(mathSpans(realSentence));
  } finally {
    await cache.close();
  }
});

it("verifies glossary terms against full text, filters per batch, counts missed units, and keys cache by glossary digest", async () => {
  expect(documentTranslationSystem("zh-Hans")).toContain("glossary");
  expect(documentGlossarySystem("zh-Hans")).toContain("20 to 40");

  const fullText =
    "Rhombohedral boron nitride domains collapse at the pore boundary. Ion transport occurs.";
  const verified = verifyGlossary(
    [
      { source: "boron nitride", translation: "氮化硼" },
      { source: "domain", translation: "畴" },
      { source: "Domain", translation: "晶畴" }, // duplicate (case-insensitive)
      { source: "pore", translation: "孔隙" },
      { source: "ion", translation: "离子" },
      { source: "superconductor", translation: "超导体" }, // absent from fullText
      { source: "x", translation: "变量" }, // single ASCII letter
      { source: "   ", translation: "空" },
    ],
    fullText,
  );
  expect(verified).toEqual([
    { source: "boron nitride", translation: "氮化硼" },
    { source: "domain", translation: "畴" },
    { source: "pore", translation: "孔隙" },
    { source: "ion", translation: "离子" },
  ]);

  // Per-batch filtering: only terms appearing in that batch; word-bounded so "ion"
  // does not match inside "reaction", while "domain" matches plural "domains".
  expect(
    filterGlossaryForTexts(verified, [
      "Rhombohedral domains appear after reaction.",
    ]),
  ).toEqual([{ source: "domain", translation: "畴" }]);
  expect(filterGlossaryForTexts(verified, ["No matching terms here."])).toEqual(
    [],
  );

  // Diagnostic miss count counts units where source appeared but listed translation did not.
  expect(
    countGlossaryMissedUnits(
      [
        { source: "The domain grew.", translation: "该畴长大。" },
        { source: "The domains merged.", translation: "晶畴合并了。" }, // missed "畴"? Wait: "晶畴" contains "畴", use "区域"
        { source: "Pore collapse happened.", translation: "孔洞坍塌发生。" },
        { source: "Pore size", translation: null },
      ],
      verified,
    ),
  ).toBe(1);
  expect(
    countGlossaryMissedUnits(
      [
        { source: "The domain grew.", translation: "该区域长大。" },
        { source: "The pore shrank.", translation: "该孔隙收缩。" },
      ],
      verified,
    ),
  ).toBe(1);

  // Cache key changes with glossary digest.
  const g1 = [{ source: "domain", translation: "畴" }];
  const g2 = [{ source: "domain", translation: "晶畴" }];
  expect(glossaryDigest([])).toBeNull();
  expect(glossaryDigest(g1)).not.toBe(glossaryDigest(g2));
  expect(documentUnitKey("domain", "zh-Hans")).not.toBe(
    documentUnitKey("domain", "zh-Hans", glossaryDigest(g1)),
  );
  expect(documentUnitKey("domain", "zh-Hans", glossaryDigest(g1))).not.toBe(
    documentUnitKey("domain", "zh-Hans", glossaryDigest(g2)),
  );

  // TranslationService.translateUnits uses glossary digest in cache and injects only matching terms.
  const dir = await mkdtemp(join(tmpdir(), "translation-glossary-"));
  dirs.push(dir);
  const cache = new TranslationCache(join(dir, "translations.sqlite"));
  const sentBodies: Record<string, unknown>[] = [];
  let failNextGlossary = false;
  const rt = new DshAgentRuntime([
    {
      role: "translation",
      provider: "fixture",
      model: "p/a",
      capabilities: ["structured_text"],
      reasoning: "medium",
      stream: false,
      context_window_tokens: 100_000,
      max_output_tokens: 10_000,
      adapter: {
        provider: "fixture",
        model: "p/a",
        execute: async (call) => {
          const sys =
            "text" in call.messages[0]!.parts[0]!
              ? call.messages[0]!.parts[0]!.text
              : "";
          const user = JSON.parse(
            "text" in call.messages[1]!.parts[0]!
              ? call.messages[1]!.parts[0]!.text
              : "{}",
          ) as Record<string, unknown>;
          if (sys.startsWith("You extract a bilingual terminology glossary")) {
            if (failNextGlossary) throw new AgentFailure("agent-remote");
            return {
              kind: "structured",
              value: { terms: [{ source: "domain", translation: "畴" }] },
              provenance: {
                provider: "fixture",
                model: "p/a",
                usage: { input_tokens: 30, output_tokens: 15 },
              },
            };
          }
          sentBodies.push(user);
          const units = user.units as { id: string; text: string }[];
          const gl =
            (user.glossary as
              | { source: string; translation: string }[]
              | undefined) ?? [];
          return {
            kind: "structured",
            value: {
              translations: units.map((u) => ({
                id: u.id,
                translation: `${gl[0]?.translation ?? "无"}:${u.text}`,
              })),
            },
            provenance: {
              provider: "fixture",
              model: "p/a",
              usage: { input_tokens: 20, output_tokens: 10 },
            },
          };
        },
      },
    },
  ]);
  try {
    const svc = new TranslationService({
      models: ["p/a"],
      defaultModel: "p/a",
      runtime: () => rt,
      cache,
    });
    // Glossary failure returns failed:true and empty glossary without throwing.
    failNextGlossary = true;
    const failed = await svc.extractGlossary(
      { title: "T", abstract: null, headings: [], keywords: [] },
      "zh-Hans",
      "The domain grows.",
    );
    expect(failed.failed).toBe(true);
    expect(failed.glossary).toEqual([]);
    expect(failed.usage).toEqual({
      calls: 1,
      input_tokens: null,
      output_tokens: null,
    });

    // Same unit with g1 -> miss (call 1), then hit (0 calls); with g2 -> miss (call 2).
    const r1 = await svc.translateUnits(
      {
        title: null,
        sections: [],
        glossary: [...g1, { source: "pore", translation: "孔隙" }],
        units: [{ id: "u1", text: "The domain grows." }],
      },
      "zh-Hans",
    );
    expect(r1.usage.calls).toBe(1);
    expect(sentBodies[0]!.glossary).toEqual(g1);
    expect(r1.translations.get("u1")?.translation).toBe("畴:The domain grows.");

    const r1Cached = await svc.translateUnits(
      {
        title: null,
        sections: [],
        glossary: [...g1, { source: "pore", translation: "孔隙" }],
        units: [{ id: "u1", text: "The domain grows." }],
      },
      "zh-Hans",
    );
    expect(r1Cached.usage.calls).toBe(0);

    const r2 = await svc.translateUnits(
      {
        title: null,
        sections: [],
        glossary: [...g2, { source: "pore", translation: "孔隙" }],
        units: [{ id: "u1", text: "The domain grows." }],
      },
      "zh-Hans",
    );
    expect(r2.usage.calls).toBe(1);
    expect(sentBodies[1]!.glossary).toEqual(g2);
    expect(r2.translations.get("u1")?.translation).toBe(
      "晶畴:The domain grows.",
    );
  } finally {
    await cache.close();
  }
});

it("accepts unbalanced parser parens and LaTeX spacing in formulas on 01396779 V.A paragraph 1 and feeds back genuine formula mismatches", async () => {
  // Real merged V.A first paragraph from 01396779-67e3-4e78-8203-af1f08372d18:
  // contains `$(22\% s$ character, see Table I)` (unbalanced `(` inside math) and `$0.5\,\mathrm{eV}$`.
  const paragraph = [
    "Let us start our discussion with electronic properties of (100) surfaces. The atoms at the top of the hydrogen-free  $(2\\times 1)$ surface possess one unbound  $sp^{3.59}$ (Ref. 3.59) hybrid orbital  $(22\\% s$ character, see Table I), which gives rise to a  $\\pi$-like bond with the symmetrically arranged neighbor surface atom. The total bond order of this bond, calculated by us via Löwdin orthogonalized hybrid orbitals, $^{62}$ is 1.765. This value is large enough to specify this bond as a double bond, as was done using different methods by Verwoerd. $^{31}$",
    "The  $\\pi$-like character may clearly be seen from the LDOS shown in Fig. 11. The relatively weak interaction of the free hybrids yields bonding and antibonding states grouped around the Fermi energy inside the bulk-diamond gap region. These states are strongly localized",
    "to the first surface layer and consequently have only minor influence on the LDOS of lower-lying atoms. Furthermore, a characteristic one-dimensional-like low valence band edge is found at all atoms, accompanied by a small lowering of this edge of about  $0.5\\,\\mathrm{eV}$ on atom 2 compared to bulk diamond. This effect is ascribed to the inclined chains formed by the first and second surface-layer atoms. Along these chains, the hybrid orbitals show increased  $s$ orbital character, whereas the interatomic distances are decreased compared to bulk-diamond values. The interaction between these chains, indicated by the larger  $p$ character of the orbitals parallel to the surface, proves to be more  $p$-like and affects mainly the dominating  $p$ peak in the surface DOS.",
  ].join("\n");

  expect(canonicalMathSpan("$(22\\% s$")).toBe("$22\\% s$");
  expect(canonicalMathSpan("$(2\\times 1)$")).toBe("$(2\\times 1)$");
  expect(canonicalMathSpan("$0.5\\,\\mathrm{eV}$")).toBe("$0.5\\mathrm{eV}$");
  expect(canonicalMathSpan("$[0, 1)$")).toBe("$[0,1)$");
  expect(canonicalMathSpan("$(a, b]$")).toBe("$(a,b]$");
  // Balanced `[...]` does not block stripping a trailing parser-swallowed `)` (0bd3da72).
  expect(canonicalMathSpan("$[2^{\\mathrm{calc}}]^{-})$")).toBe(
    canonicalMathSpan("$[2^{\\mathrm{calc}}]^{-}$"),
  );
  expect(canonicalMathSpan("$[2^{\\mathrm{calc}}]^{-})$")).toBe(
    "$[2^{\\mathrm{calc}}]^{-}$",
  );
  expect(
    mathSpansMatch(
      "The cluster ($[2^{\\mathrm{calc}}]^{-})$ is stable.",
      "该团簇（$[2^{\\mathrm{calc}}]^{-}$）保持稳定。",
    ),
  ).toBe(true);
  expect(canonicalMathSpan("$\\left[2^{\\mathrm{calc}}\\right]^{-})$")).toBe(
    "$\\left[2^{\\mathrm{calc}}\\right]^{-}$",
  );
  expect(canonicalMathSpan("$\\left[0, 1\\right)$")).toBe(
    "$\\left[0,1\\right)$",
  );
  expect(canonicalMathSpan("$([2^{\\mathrm{calc}}]^{-}$")).toBe(
    "$[2^{\\mathrm{calc}}]^{-}$",
  );

  // Natural Chinese translation moves the stray `(` outside `$` and writes `$0.5\mathrm{eV}$`.
  const naturalTranslation =
    "我们首先讨论 (100) 表面的电子性质。无氢 $(2\\times 1)$ 表面顶部的原子具有一个未成键的 $sp^{3.59}$（参考文献 3.59）杂化轨道（$22\\% s$ 成分，见表 I），该轨道与对称排列的相邻表面原子形成一个类 $\\pi$ 键。我们通过 Löwdin 正交化杂化轨道$^{62}$计算得到该键的总键级为 1.765。该值足以将此键确定为双键，与 Verwoerd 使用不同方法所得的结论一致。$^{31}$ 从图 11 所示的 LDOS 可以清楚地看出其类 $\\pi$ 特征。自由杂化轨道之间相对较弱的相互作用产生了成键态和反键态，集中在体相金刚石带隙区域内的费米能附近。这些态强烈局域于第一表面层，因此对更深层原子的 LDOS 仅有很小的影响。此外，所有原子均呈现出具有一维特征的低能价带边缘，其中原子 2 的该带边相对于体相金刚石略微降低了约 $0.5\\mathrm{eV}$。这一效应归因于第一和第二表面层原子形成的倾斜链。沿这些链的杂化轨道具有更高的 $s$ 轨道成分，而原子间距相对于体相金刚石的数值有所减小。这些链之间的相互作用表现出更强的类 $p$ 特征，平行于表面的轨道具有更高的 $p$ 成分即表明了这一点；这种相互作用主要影响表面 DOS 中占主导地位的 $p$ 峰。";
  expect(mathSpansMatch(paragraph, naturalTranslation)).toBe(true);

  // Genuine formula edits (changing exponent or dropping balanced parens) are still rejected.
  const wrongExponent = naturalTranslation.replace("$sp^{3.59}$", "$sp^{3.5}$");
  expect(mathSpansMatch(paragraph, wrongExponent)).toBe(false);
  expect(formulaMismatch(paragraph, wrongExponent)).toEqual({
    missing: ["$sp^{3.59}$"],
    unexpected: ["$sp^{3.5}$"],
  });
  expect(
    mathSpansMatch(
      paragraph,
      naturalTranslation.replace("$(2\\times 1)$", "$2\\times 1$"),
    ),
  ).toBe(false);

  // translateUnits accepts naturalTranslation immediately, and when a model genuinely alters
  // `$sp^{3.59}$` on attempt 1 it passes `formula_feedback` on retry and recovers.
  const dir = await mkdtemp(join(tmpdir(), "translation-prb-"));
  dirs.push(dir);
  const cache = new TranslationCache(join(dir, "translations.sqlite"));
  const sentUnits: {
    text: string;
    formula_feedback?: { missing: string[]; unexpected: string[] };
  }[][] = [];
  let attempt = 0;
  const rt = new DshAgentRuntime([
    {
      role: "translation",
      provider: "p",
      model: "a",
      capabilities: ["structured_text"],
      reasoning: "default",
      stream: false,
      context_window_tokens: 100_000,
      max_output_tokens: 4096,
      adapter: {
        provider: "p",
        model: "a",
        async execute(call: AgentCall): Promise<AgentResult> {
          attempt++;
          const userPart = call.messages.find((m) => m.role === "user")!
            .parts[0]!;
          const body = JSON.parse(
            "text" in userPart ? userPart.text : "{}",
          ) as {
            units: {
              id: string;
              text: string;
              formula_feedback?: { missing: string[]; unexpected: string[] };
            }[];
          };
          sentUnits.push(body.units);
          return {
            kind: "structured",
            value: {
              translations: [
                {
                  id: body.units[0]!.id,
                  translation:
                    attempt === 1 ? wrongExponent : naturalTranslation,
                },
              ],
            },
            provenance: {
              provider: "p",
              model: "a",
              usage: { input_tokens: 50, output_tokens: 50 },
            },
          };
        },
      },
    },
  ]);
  try {
    const svc = new TranslationService({
      models: ["p/a"],
      defaultModel: "p/a",
      runtime: () => rt,
      cache,
    });
    const out = await svc.translateUnits(
      {
        title: "Stability of diamond surfaces",
        sections: ["V. ELECTRONIC PROPERTIES OF DIAMOND SURFACES"],
        units: [{ id: "e60b43b8", text: paragraph }],
      },
      "zh-Hans",
    );
    expect(attempt).toBe(2);
    expect(sentUnits[0]![0]!.formula_feedback).toBeUndefined();
    expect(sentUnits[1]![0]!.formula_feedback).toEqual({
      missing: ["$sp^{3.59}$"],
      unexpected: ["$sp^{3.5}$"],
    });
    expect(out.translations.get("e60b43b8")?.translation).toBe(
      naturalTranslation,
    );
    expect(out.mismatches.size).toBe(0);
  } finally {
    await cache.close();
  }
});

it("keeps abbreviations unexpanded, unifies proper-noun spelling in glossary, and bumps prompt versions", () => {
  expect(DOCUMENT_TRANSLATION_PROMPT_VERSION).toBe("document-translation-v4");
  expect(DOCUMENT_TRANSLATION_GLOSSARY_PROMPT_VERSION).toBe(
    "document-glossary-v2",
  );
  const glossaryPrompt = documentGlossarySystem("zh-Hans");
  expect(glossaryPrompt).toContain(
    "never expand a standalone abbreviation or compound code",
  );
  expect(glossaryPrompt).toContain("multiple spellings or casings");
  const translatePrompt = documentTranslationSystem("zh-Hans");
  expect(translatePrompt).toContain(
    "never expand an abbreviation or compound code",
  );
  expect(translatePrompt).toContain("formula_feedback");

  const fullText =
    "CL-20 void collapse is simulated with MCTS and SYNTHESEUS (also written Syntheseus) using molecular-dynamics (MD) annealing.";
  const verified = verifyGlossary(
    [
      // Expanded compound code & acronym must be dropped.
      { source: "CL-20", translation: "六硝基六氮杂异伍兹烷" },
      { source: "MCTS", translation: "蒙特卡洛树搜索" },
      // Verbatim compound code is kept.
      { source: "CL-20", translation: "CL-20" },
      // Proper-noun casing unification is kept.
      { source: "SYNTHESEUS", translation: "Syntheseus" },
      // Full-name-with-abbreviation and hyphenated lowercase terms are kept.
      {
        source: "molecular-dynamics (MD) annealing",
        translation: "分子动力学(MD)退火",
      },
      { source: "molecular-dynamics", translation: "分子动力学" },
      { source: "void collapse", translation: "空洞塌缩" },
    ],
    fullText,
  );
  expect(verified).toEqual([
    { source: "CL-20", translation: "CL-20" },
    { source: "SYNTHESEUS", translation: "Syntheseus" },
    {
      source: "molecular-dynamics (MD) annealing",
      translation: "分子动力学(MD)退火",
    },
    { source: "molecular-dynamics", translation: "分子动力学" },
    { source: "void collapse", translation: "空洞塌缩" },
  ]);
});

it("waits jittered backoff or Retry-After before retrying translateUnits on retryable remote failures, and skips waiting on non-retryable failures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "translation-backoff-"));
  dirs.push(dir);
  let plan: (attempt: number) => AgentFailure | null = () => null;
  let attempts = 0;
  const runtime = new DshAgentRuntime([
    {
      role: "translation",
      provider: "fixture",
      model: "p/a",
      capabilities: ["structured_text"],
      reasoning: "medium",
      stream: false,
      context_window_tokens: 100_000,
      max_output_tokens: 10_000,
      adapter: {
        provider: "fixture",
        model: "p/a",
        execute: async (call): Promise<AgentResult> => {
          attempts++;
          const failure = plan(attempts);
          if (failure) throw failure;
          const part = call.messages[1]!.parts[0]!;
          const body = JSON.parse("text" in part ? part.text : "{}") as {
            units: { id: string; text: string }[];
          };
          return {
            kind: "structured",
            value: {
              translations: body.units.map((u) => ({
                id: u.id,
                translation: `译:${u.text}`,
              })),
            },
            provenance: {
              provider: "fixture",
              model: "p/a",
              usage: { input_tokens: 10, output_tokens: 5 },
            },
          };
        },
      },
    },
  ]);
  const cache = new TranslationCache(join(dir, "translations.sqlite"));
  const service = new TranslationService({
    models: ["p/a"],
    defaultModel: "p/a",
    runtime: () => runtime,
    cache,
  });
  const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const flushUntil = async (done: () => boolean) => {
    for (let i = 0; i < 500 && !done(); i++)
      await new Promise<void>((r) => setImmediate(r));
  };
  try {
    // 1. Retryable remote failure without Retry-After waits 22_500 ms (15-30 s jitter at 0.5).
    attempts = 0;
    plan = (n) =>
      n === 1
        ? new AgentFailure("agent-remote", true, { http_status: 503 })
        : null;
    const p1 = service.translateUnits(
      {
        title: null,
        sections: [],
        units: [{ id: "u1", text: "Alpha wave." }],
      },
      "zh-Hans",
      { force: true, retry: true },
    );
    await flushUntil(() => attempts === 1 && vi.getTimerCount() > 0);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(22_499);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    const r1 = await p1;
    expect(attempts).toBe(2);
    expect(r1.translations.get("u1")?.translation).toBe("译:Alpha wave.");

    // 2. Retry-After is honored and capped at 60_000 ms.
    attempts = 0;
    plan = (n) =>
      n === 1
        ? new AgentFailure("agent-remote", true, {
            http_status: 429,
            retry_after_ms: 45_000,
          })
        : null;
    const p2 = service.translateUnits(
      {
        title: null,
        sections: [],
        units: [{ id: "u2", text: "Beta wave." }],
      },
      "zh-Hans",
      { force: true, retry: true },
    );
    await flushUntil(() => attempts === 1 && vi.getTimerCount() > 0);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await p2;
    expect(attempts).toBe(2);

    attempts = 0;
    plan = (n) =>
      n === 1
        ? new AgentFailure("agent-remote", true, {
            http_status: 429,
            retry_after_ms: 120_000,
          })
        : null;
    const p3 = service.translateUnits(
      {
        title: null,
        sections: [],
        units: [{ id: "u3", text: "Gamma wave." }],
      },
      "zh-Hans",
      { force: true, retry: true },
    );
    await flushUntil(() => attempts === 1 && vi.getTimerCount() > 0);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await p3;
    expect(attempts).toBe(2);

    // 3. Non-retryable failure resends immediately without waiting.
    attempts = 0;
    plan = (n) =>
      n === 1
        ? new AgentFailure("agent-remote", false, { http_status: 400 })
        : null;
    const r4 = await service.translateUnits(
      {
        title: null,
        sections: [],
        units: [{ id: "u4", text: "Delta wave." }],
      },
      "zh-Hans",
      { force: true, retry: true },
    );
    expect(attempts).toBe(2);
    expect(r4.translations.get("u4")?.translation).toBe("译:Delta wave.");
  } finally {
    vi.useRealTimers();
    randomSpy.mockRestore();
    await runtime.close();
    await cache.close();
  }
});

it("accepts occurrence-count differences under canonical formula sets, rejects missing/extra distinct formulas, and bounds mismatch diagnostics", async () => {
  // 1. Set-based formula matching: extra or fewer occurrences of existing canonical formulas pass.
  const extraCountSource = "Measured $E_1$ and $T_c$.";
  const extraCountTr = "测得 $E_1$、$T_c$ 以及 $E_1$。";
  expect(formulaMismatch(extraCountSource, extraCountTr)).toBeNull();
  expect(mathSpansMatch(extraCountSource, extraCountTr)).toBe(true);

  const fewerCountSource =
    "Both $\\mathrm{MgO}$ and $\\mathrm{MgO}$ form $\\mathrm{MgO}$ shells around $\\mathrm{MgH_2}$.";
  const fewerCountTr = "氧化镁 $\\mathrm{MgO}$ 在 $\\mathrm{MgH_2}$ 周围成壳。";
  expect(formulaMismatch(fewerCountSource, fewerCountTr)).toBeNull();
  expect(mathSpansMatch(fewerCountSource, fewerCountTr)).toBe(true);

  // Missing a formula unique to source is still rejected.
  const droppedSource = "Measured $E_1$ and $T_c$.";
  const droppedTr = "测得 $E_1$。";
  const droppedMismatch = formulaMismatch(droppedSource, droppedTr);
  expect(droppedMismatch).toEqual({
    missing: ["$T_c$"],
    unexpected: [],
  });
  expect(mathSpansMatch(droppedSource, droppedTr)).toBe(false);
  expect(
    formulaMismatchDiagnostic(
      "u-drop",
      droppedSource,
      droppedTr,
      droppedMismatch!,
    ),
  ).toEqual({
    unit_id: "u-drop",
    missing: ["$T_c$"],
    unexpected: [],
    count_only: false,
  });

  // Introducing a formula absent from source is still rejected.
  const extraDistinctSource = "Measured $E_1$.";
  const extraDistinctTr = "测得 $E_1$ 与 $T_c$。";
  const extraDistinctMismatch = formulaMismatch(
    extraDistinctSource,
    extraDistinctTr,
  );
  expect(extraDistinctMismatch).toEqual({
    missing: [],
    unexpected: ["$T_c$"],
  });
  expect(mathSpansMatch(extraDistinctSource, extraDistinctTr)).toBe(false);
  expect(
    formulaMismatchDiagnostic(
      "u-extra",
      extraDistinctSource,
      extraDistinctTr,
      extraDistinctMismatch!,
    ),
  ).toEqual({
    unit_id: "u-extra",
    missing: [],
    unexpected: ["$T_c$"],
    count_only: false,
  });

  // Cap at 10 spans per side and 120 code points per span.
  const longSpan = `$${"a".repeat(150)}$`;
  const manyFormulas = [
    longSpan,
    ...Array.from({ length: 12 }, (_, i) => `$f_{${i}}$`),
  ];
  const capSource = `Body text ${manyFormulas.join(" ")} end.`;
  const capTr = "没有公式的译文。";
  const capDiag = formulaMismatchDiagnostic(
    "u-cap",
    capSource,
    capTr,
    formulaMismatch(capSource, capTr)!,
  );
  expect(capDiag.count_only).toBe(false);
  expect(capDiag.missing).toHaveLength(
    TRANSLATION_FORMULA_DIAGNOSTIC_MAX_SPANS,
  );
  expect(capDiag.unexpected).toEqual([]);
  for (const span of capDiag.missing) {
    expect([...span].length).toBeLessThanOrEqual(
      TRANSLATION_FORMULA_DIAGNOSTIC_MAX_CHARS,
    );
  }
  expect(capDiag.missing.some((s) => [...s].length === 120)).toBe(true);
  expect(JSON.stringify(capDiag)).not.toContain("Body text");
  expect(JSON.stringify(capDiag)).not.toContain("没有公式");

  // 2. translateUnits accepts count-only differences and records per-unit rejection reasons across all branches.
  const dir = await mkdtemp(join(tmpdir(), "translation-rejections-"));
  dirs.push(dir);
  const cache = new TranslationCache(join(dir, "translations.sqlite"));
  let mode: "mixed" | "truncated" | "remote" = "mixed";
  const runtime = new DshAgentRuntime([
    {
      role: "translation",
      provider: "fixture",
      model: "p/a",
      capabilities: ["structured_text"],
      reasoning: "medium",
      stream: false,
      context_window_tokens: 100_000,
      max_output_tokens: 10_000,
      adapter: {
        provider: "fixture",
        model: "p/a",
        execute: async (call): Promise<AgentResult> => {
          if (mode === "truncated") throw new AgentFailure("agent-truncated");
          if (mode === "remote")
            throw new AgentFailure("agent-remote", false, { http_status: 400 });
          const part = call.messages[1]!.parts[0]!;
          const body = JSON.parse("text" in part ? part.text : "{}") as {
            units: { id: string; text: string }[];
          };
          return {
            kind: "structured",
            value: {
              translations: body.units.flatMap((u) => {
                if (u.text.includes("$a$")) {
                  return [{ id: u.id, translation: "译文：$a$ 与 $a$" }];
                }
                if (u.text.includes("$m$")) {
                  return [{ id: u.id, translation: "译文：$m$" }];
                }
                if (u.text.includes("$p$")) {
                  return [{ id: u.id, translation: "译文：$p$ 与 $q$" }];
                }
                if (u.text.includes("EMPTY")) {
                  return [{ id: u.id, translation: "   " }];
                }
                if (u.text.includes("OMIT")) {
                  return [];
                }
                return [{ id: u.id, translation: `译文：${u.text}` }];
              }),
            },
            provenance: {
              provider: "fixture",
              model: "p/a",
              usage: { input_tokens: 20, output_tokens: 10 },
            },
          };
        },
      },
    },
  ]);
  const service = new TranslationService({
    models: ["p/a"],
    defaultModel: "p/a",
    runtime: () => runtime,
    cache,
  });
  try {
    const mixed = await service.translateUnits(
      {
        title: null,
        sections: [],
        units: [
          { id: "ok", text: "Normal sentence." },
          { id: "more", text: "Formula $a$." },
          { id: "less", text: "Repeated $m$ and $m$." },
          { id: "fm", text: "Extra $p$." },
          { id: "em", text: "EMPTY sentence." },
          { id: "om", text: "OMIT sentence." },
        ],
      },
      "zh-Hans",
      { force: true, retry: false },
    );
    expect(mixed.translations.has("ok")).toBe(true);
    expect(mixed.translations.has("more")).toBe(true);
    expect(mixed.translations.has("less")).toBe(true);
    expect(mixed.rejections.has("ok")).toBe(false);
    expect(mixed.rejections.has("more")).toBe(false);
    expect(mixed.rejections.has("less")).toBe(false);
    expect(mixed.rejections.get("fm")).toBe("formula_mismatch");
    expect(mixed.rejections.get("em")).toBe("empty_answer");
    expect(mixed.rejections.get("om")).toBe("unmatched_unit");
    expect(mixed.formulaDiagnostics.get("fm")).toEqual({
      unit_id: "fm",
      missing: [],
      unexpected: ["$q$"],
      count_only: false,
    });
    expect(mixed.formulaDiagnostics.size).toBe(1);

    mode = "truncated";
    const trunc = await service.translateUnits(
      {
        title: null,
        sections: [],
        units: [{ id: "tr", text: "Too long." }],
      },
      "zh-Hans",
      { force: true, retry: false },
    );
    expect(trunc.rejections.get("tr")).toBe("truncated");

    mode = "remote";
    const err = await service.translateUnits(
      {
        title: null,
        sections: [],
        units: [{ id: "oth", text: "Failing call." }],
      },
      "zh-Hans",
      { force: true, retry: false },
    );
    expect(err.rejections.get("oth")).toBe("other");
  } finally {
    await runtime.close();
    await cache.close();
  }
});
