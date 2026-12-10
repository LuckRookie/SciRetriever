import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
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
  countGlossaryMissedUnits,
  documentGlossarySystem,
  documentTranslationSystem,
  documentUnitKey,
  filterGlossaryForTexts,
  glossaryDigest,
  mathSpans,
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
  prompt_version: translation === null ? null : "document-translation-v3",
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
