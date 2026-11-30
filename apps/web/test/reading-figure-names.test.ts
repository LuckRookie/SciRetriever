import { expect, it } from "vitest";
import { colophonText } from "../src/reading/colophon.js";
import { outlineLeaf, overviewLeaf } from "../src/reading/layers/leaf.js";
import {
  captionParts,
  figureName,
  figureNameIn,
  quoteCut,
  type LayersModel,
  type LayersPort,
} from "../src/reading/layers/model.js";

// A note that points to figures and a table, and a port that knows them.
const point = (
  number: number,
  relations: { id: string; kind: "figure" | "table" }[],
) => ({
  number,
  unit_id: `p${number}`,
  paragraph: number + 1,
  section_id: null,
  primary: true,
  kind: "result",
  statement: `Note ${number}.`,
  reason: null,
  label: null,
  key_terms: [],
  translation: null,
  evidence: [],
  basis: {
    kind: "sentence",
    text: `Sentence ${number}.`,
    start_utf8: null,
    paragraph: number,
  },
  relations: relations.length
    ? [
        {
          word: "see",
          targets: relations.map((r) => ({
            kind: "block",
            segment_id: r.id,
            block_kind: r.kind,
            paragraph: 1,
          })),
        },
      ]
    : [],
});
const points = [
  point(1, [{ id: "fig-8", kind: "figure" }]),
  point(2, [
    { id: "fig-8", kind: "figure" },
    { id: "table-3", kind: "table" },
  ]),
];
const model = {
  points,
  primary: points,
  byNumber: new Map(points.map((p) => [p.number, p])),
  sections: [
    {
      section_id: null,
      title: null,
      line: { section_id: null, title: null, statement: null, label: null },
      numbers: [1, 2],
    },
  ],
  overview: {
    summary: { text: "Summary.", key_terms: [], translation: null },
    data: [],
    limits: [],
    advice: { text: null, not_given: "", places: [], translation: null },
  },
} as unknown as LayersModel;
const figure = (id: string, kind: "figure" | "table", lead: string) => ({
  segment_id: id,
  kind,
  label: lead,
  panels: id === "fig-8" ? ["fig-8", "fig-8b"] : [id],
  caption: () => `${lead}. Its caption.`,
  name: () => lead,
  start: 0,
  image: async () => null,
});
const port = {
  title: null,
  section: () => null,
  blocks: () => [],
  blockAt: () => undefined,
  unit: () => null,
  figure: (id: string) =>
    id === "fig-8"
      ? figure(id, "figure", "Fig. 8")
      : figure(id, "table", "Table 3"),
} as unknown as LayersPort;

// 脉络 on a wide sheet (reading-experience 3.3): a note's figure stands in its
// margin in place of its name among the relations; each figure once.
it("puts the figure a note points to in its margin in 脉络, in place of its name", () => {
  const { column, side } = outlineLeaf(model, port, "original", true);
  expect(column).not.toContain("rl-plate");
  const notes = side.split('<aside class="rl-pi rl-rel"').slice(1);
  // Note 1: the figure itself, “Fig. 8” under it, its name no longer a link.
  expect(notes[0]).toContain('<figure class="rl-mplate" data-fig="fig-8">');
  expect(notes[0]).toContain('data-image="fig-8b"');
  expect(notes[0]).toContain(
    "<figcaption><b>Fig. 8</b>Its caption.</figcaption>",
  );
  expect(notes[0]).not.toContain('<a data-fig="fig-8">');
  // Note 2: the figure is already beside note 1; a link goes there. A table
  // stays a name.
  expect(notes[1]).not.toContain("rl-mplate");
  expect(notes[1]).toContain('<a data-fig="fig-8">Fig. 8</a>');
  expect(notes[1]).toContain('<a data-fig="table-3">Table 3</a>');
});

// 脉络 on a sheet without a margin sets a note's figures under its sentences:
// the ones it stands on and the ones it points to, each figure once.
it("sets the figures a note points to under it in 脉络, each once", () => {
  const { column } = outlineLeaf(model, port, "original");
  const gangs = column.split('<section class="rl-gang').slice(1);
  expect(gangs[0]).toContain('<figure class="rl-plate" data-fig="fig-8"');
  expect(gangs[1]).not.toContain("rl-plate");
  expect(gangs[1]).toContain('<a data-fig="table-3">Table 3</a>');
  expect(column.match(/data-fig="fig-8"/g)).toHaveLength(1);
  // The whole figure: (a) and (b).
  expect(gangs[0]).toContain(
    'data-image="fig-8" data-zoom="fig-8" data-f="fig:fig-8"',
  );
  expect(gangs[0]).toContain('data-image="fig-8b"');
  // The 卷末 is the full text's own, from the engine.
  expect(
    outlineLeaf(
      model,
      { ...port, colophon: () => "<div>卷末</div>" } as unknown as LayersPort,
      "original",
    ).column.endsWith("<div>卷末</div>"),
  ).toBe(true);
});

// 概览 sets a trunk note's figures as 脉络 does, in the margin beside it
// (reading-experience 3.2).
it("sets the figures a trunk note points to in its margin in 概览, each once", () => {
  const { column, side } = overviewLeaf(
    model,
    port,
    "original",
    () => null,
    true,
  );
  expect(column).not.toContain("rl-plate");
  const notes = side.split('<aside class="rl-pi rl-rel"').slice(1);
  expect(notes).toHaveLength(2);
  expect(notes[0]).toContain('<figure class="rl-mplate" data-fig="fig-8">');
  expect(notes[0]).toContain('data-image="fig-8b"');
  expect(notes[0]).toContain(
    "<figcaption><b>Fig. 8</b>Its caption.</figcaption>",
  );
  expect(notes[1]).not.toContain("rl-mplate");
  expect(notes[1]).toContain('<a data-fig="fig-8">Fig. 8</a>');
  expect(notes[1]).toContain('<a data-fig="table-3">Table 3</a>');
});

// 概览 is 脉络 folded to its trunk (reading-experience 3.2): a top-level
// section's line takes its subsections' after it, their headings fold away;
// the abstract is not set; relations name only the trunk.
const note = (
  number: number,
  section: string,
  primary: boolean,
  relations: { word: string; to: number }[] = [],
) => ({
  number,
  unit_id: `u${number}`,
  paragraph: number,
  section_id: section,
  section_title: section,
  primary,
  kind: "result",
  statement: `Note ${number}.`,
  reason: `Reason ${number}.`,
  label: null,
  key_terms: [],
  evidence: [],
  basis: {
    kind: "sentence",
    text: `Quote ${number}.`,
    start_utf8: null,
    paragraph: number,
  },
  relations: relations.map((r) => ({
    word: r.word,
    targets: [{ kind: "point", number: r.to, paragraph: r.to }],
  })),
});
const sections = [
  ["s-abs", "Abstract", 1, "The abstract's line."],
  ["s1", "1. Introduction", 1, "Why the salts are compared."],
  ["s2", "2. Results", 1, "What the measurements show."],
  ["s21", "2.1 Thermal behaviour", 2, "Networks set the onset."],
  ["s22", "2.2 Impact", 2, null],
  ["s3", "3. Conclusions", 1, null],
] as const;
const notes = [
  note(1, "s-abs", true),
  note(2, "s21", true, [
    { word: "follows", to: 3 },
    { word: "see", to: 4 },
  ]),
  note(3, "s21", false),
  note(4, "s22", true),
];
const folded = {
  points: notes,
  primary: notes.filter((p) => p.primary),
  byNumber: new Map(notes.map((p) => [p.number, p])),
  sections: sections.map(([id, title, , statement]) => ({
    section_id: id,
    title,
    line: { section_id: id, title, statement, label: null },
    numbers: notes.filter((p) => p.section_id === id).map((p) => p.number),
  })),
  overview: {
    summary: { text: "Summary.", key_terms: [] },
    data: [
      {
        quantity: "C1 的光电转换效率",
        value: "5.01%",
        source: { kind: "unit", unit_id: "u2", paragraph: 2 },
        translation: { quantity: "C1 的光电转换效率" },
      },
      {
        quantity: "IPCE 最高值",
        value: "39%",
        source: { kind: "unit", unit_id: "u4", paragraph: 4 },
        translation: { quantity: "IPCE 最高值" },
      },
    ],
    limits: [
      { text: "只比较了三种给体。", units: [{ unit_id: "u2", paragraph: 2 }] },
      {
        text: "没有讨论效率差距的来源",
        units: [
          { unit_id: "u3", paragraph: 3 },
          { unit_id: "u4", paragraph: 4 },
        ],
      },
    ],
    advice: { text: "Read 2. Results.", not_given: null, places: [] },
    keywords: {
      source: "author",
      items: ["triazole salts", "thermal stability"],
      translation: ["三唑盐", "热稳定性"],
    },
  },
} as unknown as LayersModel;
const withKeywords = (keywords: unknown) =>
  ({
    ...folded,
    overview: { ...folded.overview, keywords },
  }) as unknown as LayersModel;
const levels = new Map(sections.map(([id, , level]) => [id, level]));
const foldedPort = {
  ...port,
  section: (id: string) => ({
    start: 0,
    level: levels.get(id as never) ?? 1,
    role: id === "s-abs" ? "abstract" : null,
    translation: null,
  }),
} as unknown as LayersPort;

it("folds 脉络 to its trunk in 概览: top-level sections, one line each, the trunk's relations", () => {
  const { column, side } = overviewLeaf(
    folded,
    foldedPort,
    "original",
    (id) => Number(id.slice(1)) * 10,
    true,
  );
  const heads = [...column.matchAll(/<h2 class="rl-h"[^>]*>(.*?)<\/h2>/gu)].map(
    (m) => m[1],
  );
  expect(heads).toEqual([
    '<span class="rl-hno">1</span>Introduction',
    '<span class="rl-hno">2</span>Results',
  ]);
  expect(column).not.toContain('<h3 class="rl-h"');
  expect(column).not.toContain("Thermal behaviour");
  expect(column).not.toContain("The abstract's line.");
  expect(column).toContain(
    '<p class="rl-sline" data-f="sline:s2" lang="en">What the measurements show. Networks set the onset.</p>',
  );
  // The trunk only, in text order, each with its reason and one line.
  expect(
    [
      ...column.matchAll(
        /<section class="rl-gang rl-main" data-point="(\d+)"/gu,
      ),
    ].map((m) => m[1]),
  ).toEqual(["2", "4"]);
  expect(column).toContain(
    '<span class="rl-reason" lang="en">Reason 2.</span>',
  );
  // ¶2 follows ¶3 (not on this leaf) and points to ¶4 (trunk).
  const beside = side.split('<aside class="rl-pi rl-rel" data-point="2">')[1]!;
  expect(beside.split("</aside>")[0]).toContain(
    '<span>见 <a data-point="4">¶4</a></span>',
  );
  expect(beside.split("</aside>")[0]).not.toContain("承接");
  // The tail: the data and the limits as one paragraph each, sources
  // before the stops; the judgment said in the margin.
  expect(column).toContain(
    'C1 的光电转换效率 5.01%<span class="rl-src"><a data-start="20">¶2</a></span>；IPCE 最高值 39%<span class="rl-src"><a data-start="40">¶4</a></span>。',
  );
  expect(column).toContain(
    '只比较了三种给体<span class="rl-src"><a data-start="20">¶2</a></span>。没有讨论效率差距的来源<span class="rl-src"><a data-start="30">¶3</a> <a data-start="40">¶4</a></span>。',
  );
  expect(column).not.toContain("非作者所述");
  expect(side).toContain(
    '<aside class="rl-pi rl-rel" data-beside="limits"><div class="rl-pi-h"><span class="rl-pi-kind">局限</span></div></aside>',
  );
  expect(column).not.toContain("Read 2. Results.");
  expect(column).not.toContain("<table");
});

// A top-level heading without a paragraph of its own has no line and is not
// among the sections the layers list; its subsections still fold under it,
// not under the section before (reading-experience 3.2).
it("folds subsections under a top-level heading that has no paragraph of its own", () => {
  const listed = [
    ["s2", "2. Experimental", "How the salts were made."],
    ["s21", "2.1 Materials", "From commercial precursors."],
    ["s31", "3.1 Thermal behaviour", "Networks set the onset."],
    ["s32", "3.2 Impact", "Networks lower the sensitivity."],
  ] as const;
  const trunk = [note(1, "s21", true), note(2, "s32", true)];
  const model = {
    ...folded,
    points: trunk,
    primary: trunk,
    byNumber: new Map(trunk.map((p) => [p.number, p])),
    sections: listed.map(([id, title, statement]) => ({
      section_id: id,
      title,
      line: { section_id: id, title, statement, label: null },
      numbers: trunk.filter((p) => p.section_id === id).map((p) => p.number),
    })),
  } as unknown as LayersModel;
  const headings = [
    ["s2", "2. Experimental", 1],
    ["s21", "2.1 Materials", 2],
    ["s3", "3. Results and discussion", 1],
    ["s31", "3.1 Thermal behaviour", 2],
    ["s32", "3.2 Impact", 2],
    ["s4", "References", 1],
  ] as const;
  const withHeadings = {
    ...port,
    headings: () =>
      headings.map(([section_id, title, level]) => ({
        section_id,
        title,
        level,
        role: null,
      })),
    section: (id: string) => ({
      start: 0,
      level: headings.find((h) => h[0] === id)?.[2] ?? 1,
      role: null,
      translation: null,
    }),
  } as unknown as LayersPort;
  const { column } = overviewLeaf(
    model,
    withHeadings,
    "original",
    () => null,
    true,
  );
  const blocks = column
    .split(/(?=<h[23] class="rl-h")/u)
    .slice(1)
    .map((b) => ({
      head: /data-part="([^"]*)"/u.exec(b)![1],
      line: /<p class="rl-sline"[^>]*>(.*?)<\/p>/u.exec(b)?.[1] ?? null,
      trunk: [
        ...b.matchAll(/class="rl-gang rl-main" data-point="(\d+)"/gu),
      ].map((m) => m[1]),
    }));
  expect(blocks.map((b) => b.head)).toEqual([
    "2. Experimental",
    "3. Results and discussion",
  ]);
  expect(blocks[0]).toEqual({
    head: "2. Experimental",
    line: "How the salts were made. From commercial precursors.",
    trunk: ["1"],
  });
  // Its number and title as 脉络 writes a heading, its subsections' lines.
  expect(column).toContain(
    '<h2 class="rl-h" data-f="sec:s3" data-beside="sec:s3" data-part="3. Results and discussion" lang="en"><span class="rl-hno">3</span>Results and discussion</h2>',
  );
  expect(blocks[1]).toEqual({
    head: "3. Results and discussion",
    line: "Networks set the onset. Networks lower the sensitivity.",
    trunk: ["2"],
  });
  // 脉络 sets the author's headings in order, that one too, without a
  // line; the same `data-f` lets the layer change move it. References,
  // with nothing listed under them, are left out.
  const outline = outlineLeaf(model, withHeadings, "original").column;
  expect(
    [...outline.matchAll(/<h[23] class="rl-h" data-f="([^"]*)"/gu)].map(
      (m) => m[1],
    ),
  ).toEqual(["sec:s2", "sec:s21", "sec:s3", "sec:s31", "sec:s32"]);
  expect(outline).toMatch(
    /<h2 class="rl-h" data-f="sec:s3"[^>]*>.*?<\/h2><h3 class="rl-h" data-f="sec:s31"/u,
  );
});

// The paper's title set as the text's first heading is no section, and the
// abstract under it is not set in 概览 (reading-experience 3.2); 脉络 sets
// the abstract's heading as before, never the title.
it("sets no block for the paper's title heading and skips the abstract under it", () => {
  const listed = [
    ["s-abs", "ABSTRACT", "Three dyes are compared."],
    ["s1", "1. Introduction", "Why the dyes are compared."],
    ["s2", "2. Results", "C1 and C2 together work best."],
  ] as const;
  const trunk = [note(1, "s-abs", false), note(2, "s2", true)];
  const model = {
    ...folded,
    points: trunk,
    primary: trunk.filter((p) => p.primary),
    byNumber: new Map(trunk.map((p) => [p.number, p])),
    sections: listed.map(([id, title, statement]) => ({
      section_id: id,
      title,
      line: { section_id: id, title, statement, label: null },
      numbers: trunk.filter((p) => p.section_id === id).map((p) => p.number),
    })),
  } as unknown as LayersModel;
  const headings = [
    ["s-title", "Effect of electron donor groups on dyes", 1],
    ["s-abs", "ABSTRACT", 2],
    ["s1", "1. Introduction", 2],
    ["s2", "2. Results", 2],
  ] as const;
  const titled = {
    ...port,
    title: "Effect of electron donor groups on dyes.",
    headings: () =>
      headings.map(([section_id, title, level]) => ({
        section_id,
        title,
        level,
        role: null,
      })),
    section: (id: string) => ({
      start: 0,
      level: headings.find((h) => h[0] === id)?.[2] ?? 1,
      role: null,
      translation: null,
    }),
  } as unknown as LayersPort;
  const keys = (column: string) =>
    [...column.matchAll(/<h[23] class="rl-h" data-f="([^"]*)"/gu)].map(
      (m) => m[1],
    );
  const overview = overviewLeaf(
    model,
    titled,
    "original",
    () => null,
    true,
  ).column;
  expect(keys(overview)).toEqual(["sec:s1", "sec:s2"]);
  expect(overview).not.toContain("Three dyes are compared.");
  expect(overview).toContain("C1 and C2 together work best.");
  const outline = outlineLeaf(model, titled, "original").column;
  expect(keys(outline)).toEqual(["sec:s-abs", "sec:s1", "sec:s2"]);
});

it("writes the keywords under the title: only the authors', in the reading shown", () => {
  const kw = (m: LayersModel, mode: "original" | "translation" | "bilingual") =>
    /<div class="rl-kw[^"]*">.*?<\/div><\/div>/u.exec(
      overviewLeaf(m, foldedPort, mode, () => null).column,
    )?.[0];
  // One head for 概览 and 脉络: the same line under the title.
  expect(
    /<div class="rl-kw[^"]*">.*?<\/div><\/div>/u.exec(
      outlineLeaf(folded, foldedPort, "original").column,
    )?.[0],
  ).toBe(kw(folded, "original"));
  expect(kw(folded, "original")).toBe(
    '<div class="rl-kw"><span class="rl-kw-h">关键词</span><div class="rl-kw-l"><p><span class="rl-kw-w" lang="en">triazole salts</span><span class="rl-kw-w" lang="en">thermal stability</span></p></div></div>',
  );
  // 对照: the original's line, then the translation's.
  expect(kw(folded, "bilingual")).toContain(
    '<p class="rl-kw-tr"><span class="rl-kw-w" lang="zh-Hans">三唑盐</span><span class="rl-kw-w" lang="zh-Hans">热稳定性</span></p>',
  );
  const machine = withKeywords({
    ...folded.overview.keywords,
    source: "machine",
  });
  // The model's keywords are not the paper's: no line.
  expect(kw(machine, "bilingual")).toBe(undefined);
  expect(kw(machine, "original")).toBe(undefined);
  // None: no line.
  expect(kw(withKeywords({ source: null, items: [] }), "original")).toBe(
    undefined,
  );
});

// The layers name a figure by its caption's own lead (reading-experience 3.3:
// no bare “图” naming a part of the page).
it("takes a caption's lead, also after labels a parser ran into it", () => {
  expect(captionParts("Fig. 8. Nyquist (a) and Bode (b) plots.")).toEqual({
    lead: "Fig. 8",
    rest: "Nyquist (a) and Bode (b) plots.",
  });
  expect(captionParts("C1 C3Fig. 1. Molecular structures of dyes.")).toEqual({
    lead: "Fig. 1",
    rest: "Molecular structures of dyes.",
  });
  expect(captionParts("C1 C3图 1. 染料的分子结构。").lead).toBe("图 1");
  // A sentence that mentions a figure is not a lead.
  expect(captionParts("Molecular structures as in Fig. 2.").lead).toBeNull();
  expect(captionParts("In summary, see Fig. 2 for details.").lead).toBeNull();
});

it("names a figure as its caption writes it, in the reading shown", () => {
  // Nothing is rewritten: how a translation writes a label is its prompt's.
  expect(figureNameIn("Fig. 8", "图 8", "original")).toBe("Fig. 8");
  expect(figureNameIn("Fig. 8", "图 8", "translation")).toBe("图 8");
  expect(figureNameIn("Fig. 2", "Fig. 2", "bilingual")).toBe("Fig. 2");
  // A translation without a lead of its own: the original's.
  expect(figureNameIn("Table 1", null, "translation")).toBe("Table 1");
  expect(figureNameIn(null, null, "translation")).toBeNull();
  // Without the figure, a name by kind.
  expect(figureName(null, "table", "original")).toBe("表");
});

// A formula and the closing stop after it break as one: “…达 $5.49\%$。”
// never leaves the “。” alone at the start of a line.
it("keeps a formula with the closing punctuation after it", async () => {
  const { build } = await import("esbuild");
  const { chromium } = await import("playwright");
  const script = await build({
    stdin: {
      contents:
        'export { richHTML } from "./apps/web/src/reading/layers/model.ts";',
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "iife",
    globalName: "Layers",
    platform: "browser",
  });
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox"],
  });
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: script.outputFiles[0]!.text });
    const html = await page.evaluate(() => {
      const { richHTML } = (
        window as unknown as {
          Layers: { richHTML(text: string, terms?: string[]): string };
        }
      ).Layers;
      return [
        richHTML("C1 与 C2 共敏化效率达 $5.49\\%$。其后"),
        richHTML("效率 $5.49\\%$，与 $x$ 相同", ["效率"]),
      ];
    });
    expect(html[0]).toMatch(
      /^C1 与 C2 共敏化效率达 <span class="rl-nobr"><span class="katex">.*<\/span>。<\/span>其后$/u,
    );
    expect(html[1]).toMatch(
      /^<b class="rl-kt">效率<\/b> <span class="rl-nobr"><span class="katex">.*<\/span>，<\/span>与 <span class="katex">.*<\/span> 相同$/u,
    );
  } finally {
    await browser.close();
  }
}, 30_000);

it("reads a block's own words without the source control it carries", async () => {
  const { build } = await import("esbuild");
  const { chromium } = await import("playwright");
  const script = await build({
    entryPoints: ["apps/web/src/reading/block-text.ts"],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "BlockText",
    platform: "browser",
  });
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox"],
  });
  try {
    const page = await browser.newPage();
    await page.setContent(
      '<style>.reading-block-source{display:none}</style><main><section id="b"><button class="reading-block-source">对照 PDF 自带的文字</button><p>Fig. 8. Nyquist plots.</p></section></main>',
    );
    await page.addScriptTag({ content: script.outputFiles[0]!.text });
    const read = await page.evaluate(() => {
      const { blockSourceText } = (
        window as unknown as {
          BlockText: {
            blockSourceText(block: HTMLElement, rendered?: boolean): string;
          };
        }
      ).BlockText;
      const block = document.getElementById("b")!;
      const shown = document.createElement("style");
      const off = blockSourceText(block, false);
      // Sources shown: the control is on the page and in innerText.
      shown.textContent = ".reading-block-source{display:inline}";
      document.head.append(shown);
      return { off, shown: blockSourceText(block) };
    });
    expect(read).toEqual({
      off: "Fig. 8. Nyquist plots.",
      shown: "Fig. 8. Nyquist plots.",
    });
  } finally {
    await browser.close();
  }
}, 30_000);

// A quote is cut where it begins or ends inside a sentence (ADR 0074); a
// sentence's edge is space, punctuation and a citation, not more words.
it("finds where a quote begins or ends inside its sentence", () => {
  const text =
    "密度较大的盐放能更多。Densities range from 1.71 to 1.86. The measured values are on average 12 % below the computed ones.$^{3}$ “Networks decide.”";
  const at = (quote: string) => {
    const i = text.indexOf(quote);
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    const start = bytes(text.slice(0, i));
    return quoteCut(text, false, start, start + bytes(quote));
  };
  expect(at("on average 12 % below")).toEqual({ before: true, after: true });
  expect(at("on average 12 % below the computed ones")).toEqual({
    before: true,
    after: false,
  });
  expect(at("The measured values are")).toEqual({
    before: false,
    after: true,
  });
  expect(at("Densities range from 1.71 to 1.86")).toEqual({
    before: false,
    after: false,
  });
  expect(at("Networks decide")).toEqual({ before: false, after: false });
  expect(at("盐放能更多")).toEqual({ before: true, after: false });
  // A caption is one sentence whole.
  expect(quoteCut("Fig. 2. Curves. More.", true, 8, 14)).toEqual({
    before: true,
    after: true,
  });
});

// 卷末 (reading-experience 3.1): the level, the notes, the figures.
it("writes the 卷末's one line", () => {
  expect(colophonText({ level: "proofread", notes: 24, figures: 8 })).toBe(
    "全文 · 已校对 · 批语 24 条 · 图表 8 件",
  );
  expect(colophonText({ level: "draft", notes: null, figures: 0 })).toBe(
    "全文 · 未校对",
  );
});

// A numbered heading's level is its number's (“2.” as “1.”, “2.1” below),
// whatever level the structure reports, on 脉络 and 概览 alike.
it("sets numbered headings by their numbers on 脉络 and 概览", () => {
  const titles = [
    ["n1", "1. Salts", 1],
    ["n2", "2. Thermal behaviour", 2],
    ["n21", "2.1 Onset", 1],
  ] as const;
  const model = {
    ...folded,
    points: [],
    primary: [],
    byNumber: new Map(),
    sections: titles.map(([id, title]) => ({
      section_id: id,
      title,
      line: { section_id: id, title, statement: `Line ${id}.`, label: null },
      numbers: [],
    })),
  } as unknown as LayersModel;
  const levelled = {
    ...port,
    section: (id: string) => ({
      start: 0,
      level: titles.find((t) => t[0] === id)?.[2] ?? 1,
      role: null,
      translation: null,
    }),
  } as unknown as LayersPort;
  const tags = (column: string) =>
    [...column.matchAll(/<(h[23]) class="rl-h" data-f="sec:(\w+)"/gu)].map(
      (m) => `${m[2]}:${m[1]}`,
    );
  expect(tags(outlineLeaf(model, levelled, "original").column)).toEqual([
    "n1:h2",
    "n2:h2",
    "n21:h3",
  ]);
  expect(
    tags(overviewLeaf(model, levelled, "original", () => null).column),
  ).toEqual(["n1:h2", "n2:h2"]);
});
