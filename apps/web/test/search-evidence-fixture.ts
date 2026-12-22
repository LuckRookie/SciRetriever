import { parseLiterature } from "@sciretriever/contracts";
import type { Locator, Page } from "playwright";
import { expect } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { syntheticTextPagesPdf } from "../../server/test/archive-fixture.js";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";

type Workspace = Awaited<ReturnType<typeof nextWorkspace>>;
type Env = Workspace["env"];

/** A paper's id in this library, by the name the tests know it by. */
export const paper = {
  benchmark: "00000000-0000-0000-0000-000000007001",
  strategies: "00000000-0000-0000-0000-000000007003",
  generation: "00000000-0000-0000-0000-000000007005",
  /** Found by one passage alone: nothing in its bibliography. */
  flow: "00000000-0000-0000-0000-000000007007",
  /** Found by its reference list alone. */
  cited: "00000000-0000-0000-0000-000000007009",
  /** Found by its title, by its abstract, and neither with a full text. */
  titled: "00000000-0000-0000-0000-000000007011",
  abstracted: "00000000-0000-0000-0000-000000007013",
} as const;

const FILLER =
  "The remaining settings follow the usual protocol and are reported with the code. ";
const PLANNING = [
  "Evaluation in retrosynthesis is largely constrained by two realities. First, actually performing synthesis in the lab is costly, time-consuming, and requires expertise that few groups have.",
  "More broadly, some works have highlighted the deficiencies of retrosynthesis evaluation. Separate evaluation of single-step and multi-step models may not lead to effective planning programs, because the two are used together and their errors add up along a route.",
  "Single-step retrosynthesis models have several functions in planning programs: they define which reactions are feasible ways of obtaining a given molecule in one step, and so the environment that is searched.",
];
/** The benchmark's text, a page to each part. */
const BENCHMARK = [
  `# 1. Introduction\n\nMany programs plan routes. ${FILLER}`,
  `# 2. Prior Work on Benchmarking\n\n${PLANNING[1]}\n\n# 3. Pitfalls and Best Practice\n\n${PLANNING[0]}\n\n## 3.1. Single-Step Models\n\n${PLANNING[2]}`,
  `# 4. Results\n\n${Array.from({ length: 13 }, (_, i) => `In setting ${i + 1} the retrosynthesis model is run with a beam of ${10 * (i + 1)}. ${FILLER}`).join("\n\n")}`,
  "# References\n\n[1] Retrosynthesis by neural networks. Synthetic Journal (2017).\n\n[2] Machine learning in retrosynthesis. Synthetic Journal (2018).",
].join("\f");
const FLOW =
  "Both approaches have demonstrated success in molecular applications such as protein design, small-molecule generation, retrosynthesis and transition state prediction.";
const TEXTS: Readonly<Record<string, string>> = {
  [paper.benchmark]: BENCHMARK,
  [paper.strategies]: [
    `# Introduction\n\n${FILLER}`,
    "# Higher-Level Single-Step Retrosynthesis Model with Abstracted Substructures\n\nFor the single-step retrosynthesis model, we opted for a template-based approach that aims to predict the most chemically sound reaction templates for a given molecule.\n\nThe template relevance module was used to train the retrosynthesis model.",
    `# Discussion\n\n${FILLER}`,
  ].join("\f"),
  [paper.generation]: [
    "# 1. Background\n\nLoading costs $5 per gram for retrosynthesis screening, while the same catalyst later costs $9 per gram.\n\nCrystals of the retrosynthesis target belong to the space group P2$_{1}$2$_{1}$2$_{1}$ at 100 K.",
    `# 2.3. Synthesizable Molecule Generation\n\nEarlier groups guide the generation of string representations that are written one character at a time using retrosynthesis-driven reward shaping, retrosynthesis scores and a policy gradient.`,
    `# 3. Outlook\n\n${FILLER}`,
  ].join("\f"),
  [paper.flow]: [FLOW, `# Methods\n\n${FILLER}`].join("\f"),
  [paper.cited]: [
    `# Methods\n\n${FILLER}`,
    "# References\n\n[1] Planning of retrosynthesis routes. Synthetic Journal (2020).",
  ].join("\f"),
};

const PAGES = 4;
const pdf = (name: string) =>
  syntheticTextPagesPdf(
    Array.from({ length: PAGES }, (_, i) => `${name} page ${i + 1}`),
  );
const author = (family_name: string, given_name: string) => ({
  kind: "person",
  display_name: `${given_name} ${family_name}`,
  given_name,
  family_name,
  orcid: null,
  affiliations: [],
});
const BIBLIOGRAPHY: Readonly<
  Record<string, { title: string; year: number } & Record<string, unknown>>
> = {
  [paper.benchmark]: {
    title: "Re-evaluating retrosynthesis algorithms with shared benchmarks",
    year: 2025,
    venue: "Faraday Discussions",
    authors: [
      author("Maziarz", "Krzysztof"),
      author("Tripp", "Austin"),
      author("Liu", "Guoqing"),
      author("Stanley", "Megan"),
    ],
    abstract:
      "Automated planning has emerged as a research area between chemistry and machine learning. Despite steady progress, imperfect benchmarks and inconsistent comparisons mask the shortcomings of existing retrosynthesis techniques.",
  },
  [paper.strategies]: {
    title: "Higher-Level Strategies for Computer-Aided Retrosynthesis",
    year: 2026,
    authors: [author("Roh", "Jihye")],
  },
  [paper.generation]: {
    title:
      "Synthesizable Molecular Generation via Soft-Constrained Networks with Rich Chemical Priors",
    year: 2026,
    venue: "Digital Discovery",
    authors: [author("Kim", "Hyeon"), author("Park", "Jin")],
  },
  [paper.flow]: {
    title:
      "Electron flow matching for generative reaction mechanism prediction",
    year: 2025,
    venue: "Nature",
    authors: [author("Joung", "Min")],
  },
  [paper.cited]: {
    title: "A robotic platform for flow chemistry",
    year: 2019,
    venue: "Science",
    authors: [author("Coley", "Connor")],
  },
  [paper.titled]: {
    title: "Artificial Intelligence for Retrosynthesis Prediction",
    year: 2023,
    venue: "Engineering",
    authors: [author("Jiang", "Yinjie"), author("Yu", "Yemin")],
  },
  [paper.abstracted]: {
    title: "Transformers for organic chemistry",
    year: 2020,
    venue: "Chemical Science",
    authors: [author("Schwaller", "Philippe")],
    abstract:
      "Organic synthesis is one of the key stumbling blocks in medicinal and materials chemistry. A necessary yet unsolved step in planning is solving the forward problem; we then report its use in retrosynthesis.",
  },
};
const CANDIDATES = [
  "Pathway-Aware Template-Based Retrosynthesis",
  "Applications of Biocatalytic Retrosynthesis",
  "Biocatalytic retrosynthesis",
  "Radical Retrosynthesis",
  "Combining biocatalytic and radical retrosynthesis for efficient synthesis",
  "Assessing the extrapolation capability of template-free retrosynthesis models",
];

export async function put(
  env: Env,
  id: string,
  { year, ...metadata }: { title: string; year: number; abstract?: string },
) {
  await env.app.database.putLiterature(
    parseLiterature({
      ...FIXTURE_LITERATURE,
      literature_id: id,
      meta_literature_id: id.replace(/7(\d+)$/u, "8$1"),
      metadata: {
        ...FIXTURE_LITERATURE.metadata,
        identifiers: [],
        publication_year: year,
        ...metadata,
      },
    }),
  );
}
/** `count` more papers of the library, each found by its abstract. */
export async function addAbstracted(env: Env, count: number) {
  const ids = Array.from(
    { length: count },
    (_, i) => `00000000-0000-0000-0000-0000007${String(10_000 + i)}`,
  );
  for (const [i, id] of ids.entries())
    await put(env, id, {
      title: `Planning study number ${i + 1}`,
      year: 2010,
      abstract: `Study ${i + 1} reports on retrosynthesis with a new model.`,
    });
  await env.app.database.collectLiteratures(ids);
  return ids;
}

/** Saves a result made from one paper alone, with “Retrosynthesis” in it. */
export async function extractMethod(env: Env, id: string) {
  const { app } = env;
  env.setModel(({ segments }) => ({
    records: [
      {
        values: { method: "Retrosynthesis with a beam of 50 routes" },
        evidence: { method: [segments![0]!.segment_id] },
        missing: { method: null },
      },
    ],
  }));
  const job = await app.processors!.submit({
    schema_version: 1,
    idempotency_key: `methods-${id}`,
    name: "Methods",
    processor: { id: "records", version: "2" },
    spec: {
      record_meaning: "Extract methods",
      fields: [{ name: "method", description: "method" }],
    },
    inputs: [{ kind: "literature", literature_id: id }],
  });
  await app.processingTasks!.run(job.job_id);
  const { failures } = await app.processingTasks!.read(job.job_id);
  if (failures.length) throw new Error(JSON.stringify(failures));
}

/**
 * A library with real full texts, a result made from one paper and
 * candidates, searched through the real service: “retrosynthesis” is in
 * the titles, abstracts, texts, reference lists and a result.
 */
export async function searchWorkspace(options: { path?: string } = {}) {
  const w = await nextWorkspace({
    ready: "body",
    layers: false,
    core: {
      offline: true,
      pageCount: PAGES,
      sourcePdf: pdf("source"),
      pageText: (page, text) => text.split("\f")[page] ?? "",
    },
    setup: async (env) => {
      env.setTranslation(({ units }) => ({
        translations: units.map(({ id, text }) => ({
          id,
          translation:
            text === FLOW
              ? "两种方法都已用于分子问题，例如蛋白质设计、小分子生成、逆合成与过渡态预测。"
              : `译文：${text}`,
        })),
      }));
      for (const [id, metadata] of Object.entries(BIBLIOGRAPHY))
        await put(env, id, metadata);
      await env.app.database.collectLiteratures(Object.keys(BIBLIOGRAPHY));
      for (const [i, title] of CANDIDATES.entries())
        await put(
          env,
          `00000000-0000-0000-0000-0000000071${String(2 * i + 1).padStart(2, "0")}`,
          { title, year: 2013 + 2 * i },
        );
      for (const [id, text] of Object.entries(TEXTS)) {
        await env.app.maintenance!.ingestPdf({
          literature_id: id,
          bytes: pdf(id),
        });
        const { asset } = (await env.app.library.detail(id)).primary_pdf!;
        env.setText(text);
        await env.build({
          literature_id: id,
          asset_id: asset.asset_id,
          asset_sha256: asset.sha256,
        });
      }
      env.setText("# Measurements\n\nThe measured energy was 4.2 eV.");
    },
  });
  try {
    await extractMethod(w.env, paper.strategies);
    await w.env.app.maintenance!.rebuildIndex();
    await w.page.goto(`${w.origin}${options.path ?? "/"}`);
    return w;
  } catch (error) {
    await w.close();
    throw error;
  }
}
/** The address of a search started on a page: it names every place. */
export const searchPath = (words: string, more: Record<string, unknown> = {}) =>
  `/?view=lib&query=${encodeURIComponent(JSON.stringify({ text: words, match_in: "all", ...more }))}`;
/** A page of its own, so one case leaves nothing to the next. */
export async function openPage(
  w: Workspace,
  path: string,
  use: (page: Page) => Promise<void>,
  viewport = { width: 2000, height: 1040 },
) {
  const context = await w.browser.newContext({
    viewport,
    // A worker's requests are out of the test's hands.
    serviceWorkers: "block",
    storageState: await w.page.context().storageState(),
  });
  const page = await context.newPage(),
    errors: string[] = [];
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.goto(`${w.origin}${path}`);
    await use(page);
    expect(errors).toEqual([]);
  } finally {
    // Left first: a page only closed keeps its place among the server's 16.
    await page.goto("about:blank").catch(() => undefined);
    await context.close();
  }
}
export const TITLES = {
  flow: "Electron flow matching for generative reaction mechanism prediction",
  benchmark: "Re-evaluating retrosynthesis algorithms with shared benchmarks",
  titled: "Artificial Intelligence for Retrosynthesis Prediction",
  cited: "A robotic platform for flow chemistry",
  abstracted: "Transformers for organic chemistry",
  strategies: "Higher-Level Strategies for Computer-Aided Retrosynthesis",
  generation:
    "Synthesizable Molecular Generation via Soft-Constrained Networks with Rich Chemical Priors",
};
export const row = (page: Page, name: keyof typeof TITLES) =>
  page.locator(".paper-row", { hasText: TITLES[name] });
/** The search in the page's address. */
export const query = (page: Page) =>
  JSON.parse(new URL(page.url()).searchParams.get("query") ?? "{}") as Record<
    string,
    unknown
  >;
export const text = async (locator: Locator) =>
  (await locator.innerText()).replace(/\s+/gu, " ").trim();
