import type { Page } from "playwright";
import { pagesOf } from "./stored-translation.js";

/**
 * A paper with reading layers (technical 04 §10.7, ADR 0073: one note for
 * every paragraph, one line for every section; layers file version 4) on
 * served replies, the way `stored-translation.ts` serves a stored
 * translation: `describe` says the layers' state, `document-layers` gives the
 * overview and the notes with their evidence, and `document-translation` the
 * paper's translation. Evidence is found in the version's own text (which the
 * reader reads through `document-slice`), so its UTF-8 ranges are the
 * version's. The paper is synthetic: no real paper's text is in the
 * repository.
 */
const P = (s: string) => s.replace(/\s+/gu, " ").trim();
const PARAGRAPHS = {
  a1: P(
    `Nitrogen-rich salts store energy in many N–N and C–N bonds, and their thermal behaviour decides whether they can be handled at all. Earlier reports measured only the onset temperature. In this work we record the whole decomposition curve of six triazole salts and compare the heat released with the computed values. The salts were prepared in two steps from commercial precursors.`,
  ),
  a2: P(
    `The six salts share one anion and differ in the cation, which lets the cation's hydrogen bonding be compared directly. Crystal densities range from 1.71 to 1.86 g·cm⁻³. Denser salts are expected to release more energy per volume, but they are also more sensitive to impact. Whether density and stability can be raised together is the question this study asks.`,
  ),
  /** Too short for a note (technical 04 §10.2): set as it is. */
  b0: P(`All measurements were repeated three times.`),
  b1: P(
    `Thermogravimetric analysis showed a single sharp mass loss for four salts and two overlapping steps for the other two. The onset temperatures lie between 196 and 248 °C at a heating rate of 5 K·min⁻¹. The two salts with overlapping steps lose water first, which shows that their lattice holds solvent. After drying at 80 °C under vacuum the first step disappears.`,
  ),
  b2: P(
    `Differential scanning calorimetry gave decomposition enthalpies from 1.9 to 2.6 kJ·g⁻¹. The measured values are on average 12 % below the computed ones, and the gap grows with the cation's size. A larger cation therefore stores less of its computed energy in practice. Kissinger analysis gave $E_{\\mathrm{a}} = 138$ to $171\\,\\mathrm{kJ\\,mol^{-1}}$ at four heating rates.`,
  ),
  b3: P(
    `Impact sensitivities were measured with a drop hammer and range from 8 to more than 40 J. The two most stable salts both form a three-dimensional hydrogen-bond network. In these salts each cation donates four hydrogen bonds to neighbouring anions. Salts with layered networks are markedly more sensitive, although their densities are similar.`,
  ),
  c1: P(
    `Hydrogen-bond networks, not density alone, decide the stability of these salts. A three-dimensional network raises the onset temperature by about 40 °C and lowers the impact sensitivity fivefold. The computed enthalpies overestimate the energy released, so the measured values should be used in further design. Long-term ageing was not studied and remains open.`,
  ),
};
type Body = keyof typeof PARAGRAPHS;
const HEADINGS = [
  "1. Salts and their structures",
  "2. Thermal behaviour",
  "3. Conclusions",
] as const;
type Heading = (typeof HEADINGS)[number];
/** The paper in text order: each section's heading, then its paragraphs. */
const ORDER: readonly (readonly [Heading, readonly Body[]])[] = [
  [HEADINGS[0], ["a1", "a2"]],
  [HEADINGS[1], ["b0", "b1", "b2", "b3"]],
  [HEADINGS[2], ["c1"]],
];
/**
 * A table at the end of “2. Thermal behaviour” with its note right under it
 * (ADR 0074 §2): the layout lists the note with its table, so it is not a
 * paragraph of the text.
 */
export const LAYERS_TABLE =
  "| Salt | Onset / °C |\n| --- | --- |\n| 1 | 196 |\n| 6 | 248 |";
export const LAYERS_TABLE_NOTE =
  "Measured at 5 K·min⁻¹ after drying under vacuum.";
/** The paper's text, as the test workspace is given it. */
export const LAYERS_TEXT = ORDER.flatMap(([heading, bodies]) => [
  `# ${heading}`,
  ...bodies.map((b) => PARAGRAPHS[b]),
  ...(heading === HEADINGS[1] ? [LAYERS_TABLE, LAYERS_TABLE_NOTE] : []),
]).join("\n\n");
/** The body paragraphs in text order. */
export const LAYERS_PARAGRAPHS: readonly string[] = ORDER.flatMap(
  ([, bodies]) => bodies.map((b) => PARAGRAPHS[b]),
);
const ZH: Record<string, string> = {
  [PARAGRAPHS.a1]:
    "富氮盐在大量 N–N 与 C–N 键中储存能量，它们的热行为决定了能否安全操作。此前的报道只测定了起始温度。本工作记录了六种三唑盐的完整分解曲线，并把放热量与计算值作了比较。这些盐由市售原料分两步制得。",
  [PARAGRAPHS.a2]:
    "六种盐的阴离子相同、阳离子不同，因此可以直接比较阳离子的氢键作用。晶体密度在 1.71 到 1.86 g·cm⁻³ 之间。密度较大的盐单位体积放出的能量预计更多，但对撞击也更敏感。密度与稳定性能否同时提高，正是本研究要回答的问题。",
  [PARAGRAPHS.b0]: "所有测量都重复了三次。",
  [PARAGRAPHS.b1]:
    "热重分析显示，四种盐只有一个陡峭的失重台阶，另外两种有两个相互重叠的台阶。在 5 K·min⁻¹ 的升温速率下，起始温度在 196 到 248 °C 之间。有重叠台阶的两种盐先失去水分，说明它们的晶格中含有溶剂。在 80 °C 下真空干燥后，第一个台阶消失。",
  [PARAGRAPHS.b2]:
    "差示扫描量热给出的分解焓在 1.9 到 2.6 kJ·g⁻¹ 之间。实测值平均比计算值低 12 %，且差距随阳离子增大而增大。因此阳离子越大，实际放出的能量越少于计算值。用四种升温速率作 Kissinger 分析，得到 $E_{\\mathrm{a}} = 138$ 到 $171\\,\\mathrm{kJ\\,mol^{-1}}$。",
  [PARAGRAPHS.b3]:
    "用落锤测定的撞击感度在 8 J 到 40 J 以上。最稳定的两种盐都形成三维氢键网络。在这些盐中，每个阳离子向相邻阴离子提供四个氢键。具有层状网络的盐明显更敏感，尽管它们的密度相近。",
  [PARAGRAPHS.c1]:
    "决定这些盐稳定性的是氢键网络，而不仅是密度。三维网络使起始温度升高约 40 °C，并使撞击感度降低为五分之一。计算焓高估了实际放出的能量，后续设计应采用实测值。长期老化没有研究，仍是未决问题。",
  [LAYERS_TABLE_NOTE]: "在 5 K·min⁻¹ 下、真空干燥后测定。",
  [HEADINGS[0]]: "1. 盐及其结构",
  [HEADINGS[1]]: "2. 热行为",
  [HEADINGS[2]]: "3. 结论",
};
/** Each section's line (节旨) and its label. */
export const LAYERS_SECTIONS: Record<
  Heading,
  { statement: string; zh: string; label: string; labelZh: string }
> = {
  [HEADINGS[0]]: {
    statement:
      "Six salts that differ only in the cation set up the question whether density and stability go together.",
    zh: "只在阳离子上不同的六种盐，提出了密度与稳定性能否兼得的问题。",
    label: "the question",
    labelZh: "问题",
  },
  [HEADINGS[1]]: {
    statement:
      "The measurements show that the hydrogen-bond network, not density, sets the stability, and that the computed enthalpies run high.",
    zh: "测量表明决定稳定性的是氢键网络而不是密度，且计算焓偏高。",
    label: "hydrogen-bond network",
    labelZh: "氢键网络",
  },
  [HEADINGS[2]]: {
    statement:
      "The paper concludes that networks decide stability and that measured enthalpies should replace computed ones.",
    zh: "全文的结论是网络决定稳定性，设计应以实测焓代替计算焓。",
    label: "networks decide",
    labelZh: "网络决定",
  },
};
type Kind =
  | "context"
  | "question"
  | "method"
  | "result"
  | "analysis"
  | "claim"
  | "limit";
interface FixturePoint {
  /** The paragraph it annotates. */
  unit: Body;
  section: Heading;
  statement: string;
  zh: string;
  reason: string;
  reasonZh: string;
  label: string;
  labelZh: string;
  kind: Kind;
  primary?: boolean;
  terms: readonly (readonly [string, string])[];
  /**
   * Its quotes (ADR 0074: a sentence, or the part of one that carries the
   * point), with the numbers of the sentences they lie in (technical 04
   * §3.5). A primary note's basis is its first.
   */
  evidence: readonly { text: string; zh: string; n: number }[];
  relations?: readonly { word: string; points: readonly number[] }[];
}
/** One note for every paragraph long enough for one (all but `b0`). */
export const LAYERS_POINTS: readonly FixturePoint[] = [
  {
    unit: "a1",
    section: HEADINGS[0],
    statement:
      "Six triazole salts are compared over their whole decomposition curve, not only the onset temperature.",
    zh: "六种三唑盐按完整分解曲线比较，而不只看起始温度。",
    reason:
      "The onset alone says when a salt starts to break down, not how much heat it gives.",
    reasonZh: "只看起始温度，说不出一种盐放出多少热。",
    label: "decomposition curve",
    labelZh: "完整分解曲线",
    kind: "method",
    terms: [
      ["decomposition curve", "完整分解曲线"],
      ["onset temperature", "起始温度"],
    ],
    evidence: [
      {
        text: "Earlier reports measured only the onset temperature.",
        zh: "此前的报道只测定了起始温度。",
        n: 2,
      },
      {
        text: "In this work we record the whole decomposition curve of six triazole salts and compare the heat released with the computed values.",
        zh: "本工作记录了六种三唑盐的完整分解曲线，并把放热量与计算值作了比较。",
        n: 3,
      },
    ],
  },
  {
    unit: "a2",
    section: HEADINGS[0],
    statement:
      "The study asks whether density and stability can be raised together.",
    zh: "本研究要回答：密度与稳定性能否同时提高。",
    reason: "Denser salts release more energy but are also more sensitive.",
    reasonZh: "密度大的盐放能多，却也更敏感。",
    label: "density and stability",
    labelZh: "密度与稳定性",
    kind: "question",
    primary: true,
    terms: [
      ["density", "密度"],
      ["stability", "稳定性"],
    ],
    evidence: [
      {
        text: "Whether density and stability can be raised together is the question this study asks.",
        zh: "密度与稳定性能否同时提高，正是本研究要回答的问题。",
        n: 4,
      },
    ],
  },
  {
    unit: "b1",
    section: HEADINGS[1],
    statement:
      "Two salts hold solvent in their lattice and lose water before they decompose.",
    zh: "有两种盐的晶格含溶剂，分解之前先失水。",
    reason: "Their first step goes away once they are dried under vacuum.",
    reasonZh: "真空干燥后，它们的第一个台阶就消失了。",
    label: "solvent",
    labelZh: "晶格含溶剂",
    kind: "result",
    terms: [["solvent", "溶剂"]],
    evidence: [
      {
        text: "The two salts with overlapping steps lose water first, which shows that their lattice holds solvent.",
        zh: "有重叠台阶的两种盐先失去水分，说明它们的晶格中含有溶剂。",
        n: 3,
      },
    ],
  },
  {
    unit: "b2",
    section: HEADINGS[1],
    statement:
      "Measured enthalpies fall 12 % below the computed ones, more so for larger cations.",
    zh: "实测焓比计算值低 12 %，阳离子越大差得越多。",
    reason: "A larger cation stores less of its computed energy in practice.",
    reasonZh: "阳离子越大，实际储存的能量越少于计算值。",
    label: "below the computed",
    labelZh: "实测焓",
    kind: "result",
    primary: true,
    terms: [
      ["computed", "计算值"],
      ["cation", "阳离子"],
    ],
    evidence: [
      // Inside its sentence at both ends.
      {
        text: "on average 12 % below the computed ones",
        zh: "平均比计算值低 12 %",
        n: 2,
      },
      // Mostly formula: found by its TeX, not by KaTeX's glyphs.
      {
        text: "Kissinger analysis gave $E_{\\mathrm{a}} = 138$ to $171\\,\\mathrm{kJ\\,mol^{-1}}$ at four heating rates.",
        zh: "用四种升温速率作 Kissinger 分析，得到 $E_{\\mathrm{a}} = 138$ 到 $171\\,\\mathrm{kJ\\,mol^{-1}}$。",
        n: 4,
      },
    ],
    relations: [{ word: "based_on", points: [1] }],
  },
  {
    unit: "b3",
    section: HEADINGS[1],
    statement:
      "The two most stable salts both have a three-dimensional hydrogen-bond network.",
    zh: "最稳定的两种盐都有三维氢键网络。",
    reason:
      "Salts with layered networks are more sensitive although their densities are alike.",
    reasonZh: "层状网络的盐密度相近，却更敏感。",
    label: "hydrogen-bond network",
    labelZh: "三维氢键网络",
    kind: "result",
    primary: true,
    terms: [["hydrogen-bond network", "氢键网络"]],
    evidence: [
      // Inside its sentence at the start; the stop after it is not more words.
      {
        text: "both form a three-dimensional hydrogen-bond network",
        zh: "都形成三维氢键网络",
        n: 2,
      },
      {
        text: "Salts with layered networks are markedly more sensitive, although their densities are similar.",
        zh: "具有层状网络的盐明显更敏感，尽管它们的密度相近。",
        n: 4,
      },
    ],
    relations: [{ word: "follows", points: [3] }],
  },
  {
    unit: "c1",
    section: HEADINGS[2],
    statement:
      "Hydrogen-bond networks, not density alone, decide the stability of these salts.",
    zh: "决定这些盐稳定性的是氢键网络，而不仅是密度。",
    reason:
      "A three-dimensional network raises the onset by about 40 °C; long-term ageing is left open.",
    reasonZh: "三维网络使起始温度升高约 40 °C；长期老化仍未研究。",
    label: "Hydrogen-bond networks",
    labelZh: "氢键网络",
    kind: "claim",
    primary: true,
    terms: [
      ["Hydrogen-bond network", "氢键网络"],
      ["stability", "稳定性"],
    ],
    evidence: [
      {
        text: "Hydrogen-bond networks, not density alone, decide the stability of these salts.",
        zh: "决定这些盐稳定性的是氢键网络，而不仅是密度。",
        n: 1,
      },
      // Inside its sentence at the end.
      {
        text: "Long-term ageing was not studied",
        zh: "长期老化没有研究",
        n: 4,
      },
    ],
    relations: [
      { word: "sums_up", points: [4, 5] },
      { word: "explains", points: [2] },
    ],
  },
];
/** A note of a paper built by `paper`: its paragraph and section by their text. */
interface PaperPoint extends Omit<FixturePoint, "unit" | "section"> {
  paragraph: string;
  section: string;
}
/**
 * The paper `copies` times over, for a long paper (the reader's layers over
 * a hundred notes): each later copy's headings are numbered on and each of
 * its paragraphs ends in one more sentence that names the copy, so every
 * paragraph and heading is its own; the table, the summary, the limits, the
 * data and the advice are the first copy's.
 */
function paper(copies: number) {
  const heading = (h: Heading, c: number) =>
    c === 0
      ? h
      : h.replace(/^(\d+)\./u, (_, n: string) => `${c * 3 + Number(n)}.`);
  const text = (b: Body, c: number) =>
    c === 0
      ? PARAGRAPHS[b]
      : `${PARAGRAPHS[b]} The same holds in series ${c + 1}.`;
  const zh: Record<string, string> = { ...ZH };
  const sections: Record<string, (typeof LAYERS_SECTIONS)[Heading]> = {};
  const order: [string, string[]][] = [];
  /** The text blocks the translation is read for, in text order: the paragraphs and the table's note. */
  const texts: string[] = [];
  const points: PaperPoint[] = [];
  for (let c = 0; c < copies; c++) {
    for (const [h, bodies] of ORDER) {
      const name = heading(h, c);
      if (c) zh[name] = heading(ZH[h]! as Heading, c);
      sections[name] = LAYERS_SECTIONS[h];
      const list = bodies.map((b) => text(b, c));
      order.push([name, list]);
      for (const [i, b] of bodies.entries())
        if (c) zh[list[i]!] = `${ZH[PARAGRAPHS[b]]}第 ${c + 1} 组同样如此。`;
      texts.push(...list);
      if (c === 0 && h === HEADINGS[1]) texts.push(LAYERS_TABLE_NOTE);
    }
    const offset = c * LAYERS_POINTS.length;
    for (const { unit, section, relations, ...p } of LAYERS_POINTS)
      points.push({
        ...p,
        paragraph: text(unit, c),
        section: heading(section, c),
        ...(relations
          ? {
              relations: relations.map((r) => ({
                word: r.word,
                points: r.points.map((n) => n + offset),
              })),
            }
          : {}),
      });
  }
  const full = order
    .flatMap(([name, list], i) => [
      `# ${name}`,
      ...list,
      ...(i === 1 ? [LAYERS_TABLE, LAYERS_TABLE_NOTE] : []),
    ])
    .join("\n\n");
  return {
    text: full,
    headings: order.map(([name]) => name),
    texts,
    zh,
    sections,
    points,
  };
}
/** A long paper's text: the paper `copies` times over (see `paper`). */
export const longLayersText = (copies: number) => paper(copies).text;
const SUMMARY = {
  text: "Six triazole salts with one anion are compared by thermal analysis and impact tests. Stability follows the hydrogen-bond network rather than density, and the computed enthalpies overestimate the heat released.",
  zh: "用热分析与撞击试验比较了阴离子相同的六种三唑盐。稳定性取决于氢键网络而不是密度，计算焓高估了实际放热。",
  terms: [["hydrogen-bond network", "氢键网络"]] as const,
  units: [PARAGRAPHS.a1, PARAGRAPHS.c1],
};
const LIMITS = [
  {
    text: "Only six salts with one anion were studied.",
    zh: "只研究了阴离子相同的六种盐。",
    units: [PARAGRAPHS.a2],
  },
  {
    text: "Long-term ageing was not measured.",
    zh: "没有测长期老化。",
    units: [PARAGRAPHS.c1],
  },
];
const ADVICE = {
  text: "Start with 2. Thermal behaviour for the measurements, then read 3. Conclusions.",
  zh: "先读 2. 热行为 里的测量结果，再读 3. 结论。",
  places: [
    { text: HEADINGS[1], zh: "2. 热行为", heading: HEADINGS[1] },
    { text: HEADINGS[2], zh: "3. 结论", heading: HEADINGS[2] },
  ],
};
/**
 * The overview's keywords (technical 04 §10.7): the authors'; and, as a
 * file written before 2026-11-30 may give, the model's, which the page
 * does not show (reading-experience 3.2).
 */
export const LAYERS_KEYWORDS = {
  author: [
    ["triazole salts", "三唑盐"],
    ["thermal stability", "热稳定性"],
    ["hydrogen bonding", "氢键"],
  ],
  machine: [
    ["energetic salts", "含能盐"],
    ["decomposition enthalpy", "分解焓"],
    ["impact sensitivity", "撞击感度"],
  ],
} as const;
const DATA = [
  {
    quantity: "Onset temperature",
    zh: "起始温度",
    value: "196–248 °C",
    unit: PARAGRAPHS.b1,
  },
  {
    quantity: "Decomposition enthalpy",
    zh: "分解焓",
    value: "1.9–2.6 kJ·g⁻¹",
    unit: PARAGRAPHS.b2,
  },
  {
    quantity: "Impact sensitivity",
    zh: "撞击感度",
    value: "8 to >40 J",
    unit: PARAGRAPHS.b3,
  },
];

const utf8 = (s: string) => new TextEncoder().encode(s).length;
/** A served reply after the page has closed is not an error of the test. */
const safe =
  <A extends unknown[]>(handler: (...args: A) => Promise<unknown>) =>
  async (...args: A) => {
    try {
      await handler(...args);
    } catch (error) {
      if (!/disposed|closed|Target page/u.test(String(error))) throw error;
    }
  };
interface Segment {
  segment_id: string;
  kind: string;
  start_utf8: number;
  end_utf8: number;
}
interface Section {
  section_id: string;
  title: string | null;
  start_utf8: number;
}
const TRANSLATABLE = new Set([
  "heading",
  "text",
  "caption",
  "list",
  "footnote",
  "title",
]);
export interface LayersOptions {
  state?: "none" | "complete" | "stale" | "not-applicable";
  reason?: "long-document" | "too-short" | null;
  /** The layers have their translation part, and the text a translation. */
  translated?: boolean;
  /** Whose keywords the overview gives; without it, the read has no `keywords` field. */
  keywords?: keyof typeof LAYERS_KEYWORDS | "none";
  /** The paper this many times over, as `longLayersText` gives its text. */
  copies?: number;
}
export async function storedLayers(page: Page, options: LayersOptions = {}) {
  const fake = {
    state: options.state ?? "complete",
    reason: options.reason ?? null,
    translated: options.translated ?? true,
    keywords: options.keywords,
    doc: paper(options.copies ?? 1),
    /** The `text` of every `document-layers` request. */
    asked: [] as string[],
  };
  let reading: unknown = null;
  // What the reader itself reads: the version's segments, outline and text.
  const seen = {
    segments: new Map<string, Segment>(),
    sections: new Map<string, Section>(),
    slices: new Map<number, string>(),
  };
  const capture = (
    name: string,
    take: (result: Record<string, unknown>) => void,
  ) =>
    page.route(
      (url) => url.pathname === `/api/v1/query/${name}`,
      safe(async (route) => {
        const body = route.request().postDataJSON() as {
          request: Record<string, unknown>;
        };
        if (body.request.text && body.request.text !== "original")
          return route.fallback();
        const response = await route.fetch();
        const value = await response.json();
        if (value.result) take(value.result);
        await route.fulfill({ response, json: value });
      }),
    );
  await capture("document-segments", (r) => {
    for (const s of r.segments as Segment[]) seen.segments.set(s.segment_id, s);
  });
  await capture("document-outline", (r) => {
    for (const s of r.sections as Section[]) seen.sections.set(s.section_id, s);
  });
  await capture("document-slice", (r) => {
    const range = r.actual_range as { start_utf8: number } | null;
    if (range) seen.slices.set(range.start_utf8, r.text as string);
  });
  /** The version's text, segments and sections, once the reader has read them all. */
  const facts = async () => {
    for (let i = 0; i < 200; i++) {
      const segments = [...seen.segments.values()].sort(
        (a, b) => a.start_utf8 - b.start_utf8,
      );
      const total = segments.length
        ? Math.max(...segments.map((s) => s.end_utf8))
        : 0;
      let full = "",
        at = 0;
      for (;;) {
        const part = seen.slices.get(at);
        if (part === undefined) break;
        full += part;
        at += utf8(part);
      }
      if (total && at >= total && seen.sections.size)
        return { full, segments, sections: [...seen.sections.values()] };
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error("the reader did not read the whole text");
  };
  await page.route(
    (url) => url.pathname === "/api/v1/query/document-describe",
    safe(async (route) => {
      const response = await route.fetch();
      const value = await response.json();
      reading = value.result.document;
      if (fake.translated)
        value.result.translation = {
          target_language: "zh-Hans",
          state: "complete",
          units: 1,
          translated: 1,
        };
      value.result.layers = {
        state: fake.state,
        points: fake.state === "complete" ? fake.doc.points.length : 0,
        target_language:
          fake.translated && fake.state === "complete" ? "zh-Hans" : null,
        reason: fake.state === "not-applicable" ? fake.reason : null,
      };
      // The layout lists the table and its note (ADR 0074 §2): the table
      // is the version's table segment, the note the segment after it.
      const body = route.request().postDataJSON() as Record<string, unknown>;
      const listed = await route.fetch({
        url: route
          .request()
          .url()
          .replace("document-describe", "document-segments"),
        postData: JSON.stringify({
          ...body,
          request: {
            document_version_id: value.result.document.document_version_id,
            section_id: null,
            limit: 200,
            cursor: null,
          },
        }),
      });
      const segments = ((await listed.json()).result?.segments ??
        []) as Segment[];
      const at = segments.findIndex((s) => s.kind === "table");
      const table = segments[at],
        note = segments[at + 1];
      if (table && note) {
        const layout = value.result.layout ?? {
          schema_version: 1,
          article_info: [],
          figure_groups: [],
          footnotes: [],
        };
        const range = (s: Segment) => ({
          segment_id: s.segment_id,
          start_utf8: s.start_utf8,
          end_utf8: s.end_utf8,
        });
        layout.figure_groups = [
          ...layout.figure_groups,
          {
            group_id: "fixture-table",
            kind: "table",
            objects: [{ ...range(table), row: 0, column: 0 }],
            captions: [],
            notes: [range(note)],
            rows: [1],
          },
        ];
        value.result.layout = layout;
      }
      await route.fulfill({ response, json: value });
    }),
  );
  await page.route(
    (url) => url.pathname === "/api/v1/query/document-translation",
    safe(async (route) => {
      // Asked before the text is read: the units follow the paper's order.
      for (let i = 0; i < 200 && !seen.segments.size; i++)
        await new Promise((done) => setTimeout(done, 50));
      const paragraphs = fake.doc.texts;
      let heading = 0,
        text = 0;
      const list = [...seen.segments.values()]
        .sort((a, b) => a.start_utf8 - b.start_utf8)
        .filter((s) => TRANSLATABLE.has(s.kind))
        .map((s) => {
          const source =
            s.kind === "heading"
              ? fake.doc.headings[heading++]
              : s.kind === "text"
                ? paragraphs[text++]
                : undefined;
          return {
            unit_id: s.segment_id,
            segment_ids: [s.segment_id],
            translation:
              fake.translated && source ? (fake.doc.zh[source] ?? null) : null,
          };
        });
      await route.fulfill({
        json: {
          protocol_version: 1,
          result: {
            document: reading,
            machine_translation: true,
            target_language: "zh-Hans",
            state: fake.translated ? "complete" : "none",
            units: list,
            total: list.length,
            next_cursor: null,
          },
        },
      });
    }),
  );
  // The PDF's translated pages (ADR 0051, 0068): one block on the first page.
  const block = {
    leaf_id: "fixture-title",
    type: "title",
    role: "title",
    region: [80, 60, 920, 120],
    placement: "region",
    source: "Synthetic literature workbench",
    translation: "合成文献工作台",
  };
  await page.route(
    (url) => url.pathname === "/api/translation/fulltext",
    safe(async (route) => {
      const summary = {
        literature_id: new URL(route.request().url()).searchParams.get(
          "literature_id",
        ),
        target_language: "zh-Hans",
        page_count: 1,
        pages: [{ page_index: 0, blocks: 1, saved: true }],
        state: fake.translated ? "complete" : "none",
      };
      await route.fulfill({
        json: { summary, pages: await pagesOf(page, route, summary) },
      });
    }),
  );
  await page.route(
    (url) => url.pathname === "/api/translation/fulltext/page",
    safe(async (route) => {
      const request = route.request().postDataJSON() as {
        literature_id: string;
        page_index: number;
      };
      await route.fulfill({
        json: {
          page: {
            literature_id: request.literature_id,
            page_index: request.page_index,
            target_language: "zh-Hans",
            model: null,
            saved: true,
            blocks: [block],
            state: fake.translated ? "complete" : "none",
          },
        },
      });
    }),
  );
  await page.route(
    (url) => url.pathname === "/api/v1/query/document-layers",
    safe(async (route) => {
      const request = (
        route.request().postDataJSON() as {
          request: {
            part: string;
            text: "original" | "translation" | "bilingual";
            limit?: number;
            cursor?: string | null;
          };
        }
      ).request;
      fake.asked.push(request.text);
      if (fake.state !== "complete")
        return route.fulfill({
          status: 409,
          json: {
            error: {
              code: "layers-unavailable",
              details: { state: fake.state, reason: fake.reason },
            },
          },
        });
      if (request.text !== "original" && !fake.translated)
        return route.fulfill({
          status: 409,
          json: { error: { code: "translation-unavailable" } },
        });
      const f = await facts();
      const mode = request.text;
      const both = mode === "bilingual",
        tr = mode === "translation";
      /** Where words are in the text, at or after the words `within` (their paragraph). */
      const where = (text: string, within?: string) => {
        const index = f.full.indexOf(
          text,
          within === undefined ? 0 : f.full.indexOf(within),
        );
        if (index < 0) throw new Error(`not in the text: ${text.slice(0, 40)}`);
        const start = utf8(f.full.slice(0, index));
        return { start, end: start + utf8(text) };
      };
      const segmentAt = (offset: number) =>
        f.segments.filter((s) => s.start_utf8 <= offset).pop()!;
      const paragraph = (s: Segment) => f.segments.indexOf(s) + 1;
      const unit = (words: string) => {
        const s = segmentAt(where(words).start);
        return { unit_id: s.segment_id, paragraph: paragraph(s) };
      };
      const sectionOf = (title: string) =>
        f.sections.find(
          (s) => P(s.title ?? "").replace(/[.。]$/u, "") === P(title),
        ) ?? null;
      const terms = (
        pairs: readonly (readonly [string, string])[],
        zh: boolean,
      ) => pairs.map(([en, z]) => (zh ? z : en));
      /** The fields a translated reading adds to an item. */
      const inReading = <T>(translation: T) =>
        tr ? { translated: true } : both ? { translation } : {};
      const sentence = (
        e: { text: string; zh: string; n?: number },
        within?: string,
      ) => {
        const at = where(e.text, within);
        const s = segmentAt(at.start);
        return {
          kind: "sentence",
          unit_id: s.segment_id,
          segment_ids: [s.segment_id],
          start_utf8: at.start,
          end_utf8: at.end,
          paragraph: paragraph(s),
          sentences: [e.n ?? 1],
          text: e.text,
        };
      };
      /** A section's line (节旨) as the reading gives it. */
      const line = (heading: string) => {
        const section = sectionOf(heading);
        const l = fake.doc.sections[heading]!;
        return {
          section_id: section?.section_id ?? null,
          title: section?.title ?? null,
          statement: tr ? l.zh : l.statement,
          label: tr ? l.labelZh : l.label,
          ...inReading({ statement: l.zh, label: l.labelZh }),
        };
      };
      const head = (p: PaperPoint, i: number) => {
        const section = sectionOf(p.section);
        return {
          number: i + 1,
          ...unit(p.paragraph),
          statement: tr ? p.zh : p.statement,
          reason: tr ? p.reasonZh : p.reason,
          key_terms: terms(p.terms, tr),
          section_id: section?.section_id ?? null,
          section_title: section?.title ?? null,
          primary: !!p.primary,
          label: tr ? p.labelZh : p.label,
          kind: p.kind,
          relations: (p.relations ?? []).map((r) => ({
            word: r.word,
            targets: r.points.map((number) => ({
              kind: "point",
              number,
              paragraph: unit(fake.doc.points[number - 1]!.paragraph).paragraph,
            })),
          })),
          ...inReading({
            statement: p.zh,
            reason: p.reasonZh,
            key_terms: terms(p.terms, true),
            label: p.labelZh,
          }),
        };
      };
      const common = {
        document: reading,
        part: request.part,
        text: mode,
        state: "complete",
        machine_written: true,
        model: "fixture-model",
        prompt_version: "reading-layers-v3",
        format: "json",
        ...(mode === "original"
          ? {}
          : {
              machine_translation: true,
              target_language: "zh-Hans",
              untranslated: 0,
            }),
      };
      if (request.part === "overview") {
        // Every section in order, its line and all its notes.
        const sections = fake.doc.headings.map((heading) => ({
          ...line(heading),
          points: fake.doc.points.flatMap((p, i) =>
            p.section === heading ? [head(p, i)] : [],
          ),
        }));
        return route.fulfill({
          json: {
            protocol_version: 1,
            result: {
              ...common,
              title: "Thermal stability of six triazole salts",
              summary: {
                text: tr ? SUMMARY.zh : SUMMARY.text,
                key_terms: terms(SUMMARY.terms, tr),
                units: SUMMARY.units.map(unit),
                ...inReading({
                  text: SUMMARY.zh,
                  key_terms: terms(SUMMARY.terms, true),
                }),
              },
              primary: fake.doc.points.flatMap((p, i) => {
                if (!p.primary) return [];
                // The basis is the first evidence (technical 04 §10.2).
                return [
                  {
                    ...head(p, i),
                    basis: {
                      ...sentence(p.evidence[0]!, p.paragraph),
                      fallback: false,
                    },
                  },
                ];
              }),
              ...(fake.keywords === undefined
                ? {}
                : {
                    keywords:
                      fake.keywords === "none"
                        ? { source: null, items: [] }
                        : {
                            source: fake.keywords,
                            items: LAYERS_KEYWORDS[fake.keywords].map(
                              ([en, zh]) => (tr ? zh : en),
                            ),
                            // Bilingual: the translations beside the items, in order.
                            ...(tr
                              ? { translated: true }
                              : both
                                ? {
                                    translation: LAYERS_KEYWORDS[
                                      fake.keywords
                                    ].map(([, zh]) => zh),
                                  }
                                : {}),
                          },
                  }),
              data: DATA.map((row) => ({
                quantity: tr ? row.zh : row.quantity,
                value: row.value,
                source: { kind: "unit", ...unit(row.unit) },
                ...inReading({ quantity: row.zh }),
              })),
              limits: LIMITS.map((l) => ({
                text: tr ? l.zh : l.text,
                units: l.units.map(unit),
                ...inReading({ text: l.zh }),
              })),
              advice: {
                text: tr ? ADVICE.zh : ADVICE.text,
                not_given: null,
                key_terms: [],
                units: [],
                places: ADVICE.places.map((place) => {
                  const section = sectionOf(place.heading)!;
                  const s = segmentAt(section.start_utf8);
                  return {
                    text: tr ? place.zh : place.text,
                    target: {
                      kind: "section",
                      segment_id: s.segment_id,
                      section_id: section.section_id,
                      title: section.title,
                      paragraph: paragraph(s),
                    },
                  };
                }),
                ...inReading({
                  text: ADVICE.zh,
                  key_terms: [],
                  places: ADVICE.places.map((place) => place.zh),
                }),
              },
              sections,
            },
          },
        });
      }
      const limit = request.limit ?? 20;
      const from = request.cursor ? Number(request.cursor) : 0;
      const points = fake.doc.points.map((p, i) => ({
        ...head(p, i),
        evidence: p.evidence.map((e) => ({
          ...sentence(e, p.paragraph),
          ...(tr
            ? { text: e.zh, translated: true, aligned: true }
            : both
              ? { translation: { text: e.zh, aligned: true } }
              : {}),
        })),
      }));
      return route.fulfill({
        json: {
          protocol_version: 1,
          result: {
            ...common,
            points: points.slice(from, from + limit),
            sections: [
              ...new Set(
                fake.doc.points.slice(from, from + limit).map((p) => p.section),
              ),
            ].map(line),
            evidence: [],
            total: points.length,
            next_cursor:
              from + limit < points.length ? String(from + limit) : null,
          },
        },
      });
    }),
  );
  return fake;
}
