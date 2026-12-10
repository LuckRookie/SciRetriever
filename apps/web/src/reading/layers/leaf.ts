import type {
  LayersReadBasis,
  LayersReadEvidence,
  LayersReadPoint,
  LayersReadUnitRef,
} from "@sciretriever/contracts";
import type { DocumentTextMode } from "../contract.js";
import {
  KIND_NAMES,
  RELATION_NAMES,
  alignedTranslation,
  captionHTML,
  captionParts,
  cutClass,
  escape,
  evidenceCut,
  WHOLE,
  type QuoteCut,
  figureName,
  headingHTML,
  langOf,
  numberHTML,
  paragraphNo,
  pointWords,
  reasonWords,
  richHTML,
  sectionLine,
  sentenceWords,
  words,
  type LayerFigure,
  type LayersModel,
  type LayersModelSection,
  type LayersPort,
} from "./model.js";
import { blockCopy } from "./notes.js";
import type { ReadLayersPoint } from "./read.js";

/**
 * The two leaves that are not the full text (reading-experience 3.2, 3.3):
 * 概览, what stands at the front of the book, and 脉络, the notes set as the
 * text with the author's sentences under them. Each returns the column and
 * what stands in the margin beside it; the view places the margin.
 *
 * A thing that is the same thing on two leaves carries the same `data-f`:
 * the change between layers moves it from its old place to its new one.
 */
export interface Leaf {
  readonly column: string;
  readonly side: string;
}

/** The paragraph number the full text shows beside a place. */
export function paragraphOf(
  port: LayersPort,
  start: number | null,
  fallback: number,
): number {
  const shown =
    start === null ? undefined : port.blockAt(start)?.dataset.paragraph;
  return shown ? Number(shown) : fallback;
}
/**
 * A note's relations: to another paragraph's note by its number (“承接 ¶41”),
 * to a figure by its name. `drawn` figures stand beside the note instead;
 * with `shown`, only the notes on the leaf are named (概览: the trunk).
 */
export const relationsHTML = (
  model: LayersModel,
  p: LayersReadPoint,
  port: LayersPort,
  mode: DocumentTextMode,
  drawn: ReadonlySet<string> = new Set(),
  shown?: ReadonlySet<number>,
) =>
  p.relations
    .map((r) => ({
      word: r.word,
      targets: r.targets.filter((t) =>
        t.kind === "point"
          ? !shown || shown.has(t.number)
          : !drawn.has(t.segment_id),
      ),
    }))
    .filter((r) => r.targets.length > 0)
    .map(
      (r) =>
        `<span>${RELATION_NAMES[r.word]} ${r.targets
          .map((t) =>
            t.kind === "point"
              ? `<a data-point="${t.number}">¶${paragraphNo(model, t.number, t.paragraph)}</a>`
              : `<a data-fig="${escape(t.segment_id)}">${escape(
                  figureName(port.figure(t.segment_id), t.block_kind, mode),
                )}</a>`,
          )
          .join("、")}</span>`,
    )
    .join("");
/** The title and the rule under it; `under` stands between them (概览: the keywords). */
export const titleHTML = (port: LayersPort, under = "") =>
  port.title || under
    ? (port.title
        ? `<h1 class="rl-title" data-f="title" lang="${langOf(port.title)}">${richHTML(port.title)}</h1>`
        : "") +
      under +
      `<div class="rl-title-end"></div>`
    : "";
export const rulesHTML = () =>
  `<div class="rl-rules" data-f="rules"><h3>凡例</h3><dl>` +
  `<dt class="rl-ink">宋体</dt><dd>作者原文</dd>` +
  `<dt>楷体</dt><dd>机器所写；批在页边时用朱色</dd>` +
  `<dt class="rl-zhu"><span class="rl-nm rl-ring">¶8</span></dt><dd>实心朱圈里的段号是全篇主干</dd>` +
  `<dt><b class="rl-kt">朱字</b></dt><dd>被批句子里的要紧字词</dd>` +
  `<dt class="rl-lan">蓝字</dt><dd>读者自己的批注</dd></dl></div>`;
/** 卷末: the full text's own (reading-experience 3.1). */
export const endHTML = (port: LayersPort) => port.colophon?.() ?? "";
/**
 * A note as a 纲 (ADR 0073): its paragraph's number in the left margin (in a
 * filled ring for a primary one), the note, and in 脉络 its reason after it
 * in the same paragraph; its 目 under it.
 */
const gangHTML = (
  model: LayersModel,
  p: LayersReadPoint,
  mode: DocumentTextMode,
  body: string,
  withReason = true,
) => {
  const w = pointWords(p, mode);
  const reason = withReason ? reasonWords(p, mode) : null;
  return (
    `<section class="rl-gang${p.primary ? " rl-main" : ""}" data-point="${p.number}">` +
    numberHTML(
      p,
      paragraphNo(model, p.number),
      "rl-gang-no",
      `no:${p.number}`,
    ) +
    `<p class="rl-gang-t" data-f="note:${p.number}" lang="${langOf(w.text)}">${richHTML(w.text, w.terms)}` +
    (reason
      ? `<span class="rl-reason" lang="${langOf(reason)}">${richHTML(reason)}</span>`
      : "") +
    `</p><div class="rl-mu">${body}</div></section>`
  );
};
/**
 * A sentence evidence as a 目: the author's words. Its paragraph's number
 * stands in the left margin when it is not the note's own; `gap` puts a
 * faint “…” before it (not the sentence after the one before). A quote
 * that begins or ends inside a sentence (ADR 0074) has the same faint “…”
 * there; so has its translated quote, while a whole paragraph's
 * translation standing in for one has none.
 */
function sentenceHTML(
  e: Extract<LayersReadEvidence | LayersReadBasis, { kind: "sentence" }>,
  key: string,
  terms: { original: readonly string[]; translation: readonly string[] },
  port: LayersPort,
  mode: DocumentTextMode,
  own: number | null = null,
  gap = false,
): string {
  const n = paragraphOf(port, e.start_utf8, e.paragraph);
  const cut = cutClass(evidenceCut(port, e));
  const span = (text: string, cls: string, words: readonly string[]) =>
    `<span${cls ? ` class="${cls}"` : ""} lang="${langOf(text)}">${richHTML(text, words)}</span>`;
  const original = span(e.text, cut, terms.original);
  const sentence =
    "translation" in e || "translated" in e
      ? (e as Extract<LayersReadEvidence, { kind: "sentence" }>)
      : null;
  const t =
    sentence && mode !== "original" ? sentenceWords(sentence, mode) : null;
  const trCut = sentence && alignedTranslation(sentence) ? cut : "";
  const body =
    t?.translated && mode === "translation"
      ? span(t.text, trCut, terms.translation)
      : t?.translated && mode === "bilingual"
        ? `${original}${span(t.text, `rl-mu-tr${trCut ? ` ${trCut}` : ""}`, terms.translation)}`
        : original;
  return (
    `<p class="rl-mu-s${gap ? " rl-gap" : ""}" data-ev="${key}" data-f="ev:${key}" ` +
    `data-start="${e.start_utf8}"${copyOf(port, e.start_utf8)}>${n === own ? "" : `<span class="rl-pn"><i>¶${n}</i></span>`}${body}</p>`
  );
}
/**
 * A copy of the author's words on 概览 or 脉络 says which block of the full
 * text it is from (reading-experience 3.3.6): its reader's marks are drawn
 * and made there, at the full text's place, and find looks in it.
 */
export function copyOf(port: LayersPort, start: number | null): string {
  const block = start === null ? undefined : port.blockAt(start);
  return block
    ? ` data-copy data-byte-start="${block.dataset.byteStart}" data-byte-end="${block.dataset.byteEnd}"`
    : "";
}
/** Whether a sentence evidence follows the one before it in its paragraph. */
const follows = (
  before: LayersReadEvidence | undefined,
  e: Extract<LayersReadEvidence, { kind: "sentence" }>,
) =>
  before?.kind === "sentence" &&
  before.unit_id === e.unit_id &&
  (e.sentences[0] ?? 0) === (before.sentences.at(-1) ?? -1) + 1;
/**
 * The “…” a sentence evidence shows at its ends in a reading: the
 * original's (ADR 0074), which a translated quote shares; none on a whole
 * paragraph's translation standing in for it.
 */
function shownCut(
  port: LayersPort,
  e: Extract<LayersReadEvidence, { kind: "sentence" }>,
  mode: DocumentTextMode,
): QuoteCut {
  const translatedOnly =
    mode === "translation" && sentenceWords(e, mode).translated;
  return translatedOnly && !alignedTranslation(e)
    ? WHOLE
    : evidenceCut(port, e);
}
/**
 * Whether a faint “…” line stands between a sentence evidence and the one
 * before it: they do not follow one another, and neither shows a “…” at
 * the end that meets the other (one “…” between two places).
 */
const gapBefore = (
  port: LayersPort,
  before: LayersReadEvidence | undefined,
  e: Extract<LayersReadEvidence, { kind: "sentence" }>,
  mode: DocumentTextMode,
) =>
  !!before &&
  !follows(before, e) &&
  !shownCut(port, e, mode).before &&
  !(before.kind === "sentence" && shownCut(port, before, mode).after);
/** A figure a note stands on: a plate under the sentences; a table as its name and one line. */
function figureHTML(
  f: LayerFigure | null,
  segmentId: string,
  kind: string,
  caption: string | null,
  mode: DocumentTextMode,
  plate: boolean,
): string {
  const parts = captionParts(f?.caption(mode) ?? caption);
  const name = f
    ? figureName(f, kind, mode)
    : (parts.lead ?? figureName(null, kind, mode));
  const id = escape(segmentId);
  if (!plate || kind === "table")
    return `<p class="rl-mu-s rl-fig"><a data-fig="${id}">${escape(name)}</a><span>${richHTML(parts.rest)}</span></p>`;
  // The whole figure: every picture of its group side by side.
  const panels = f?.panels.length ? f.panels : [segmentId];
  const images = panels
    .map((panel) => {
      const p = escape(panel);
      return `<img alt="${escape(name)}" data-image="${p}" data-zoom="${p}"${
        panel === segmentId ? ` data-f="fig:${id}"` : ""
      }>`;
    })
    .join("");
  return (
    `<figure class="rl-plate" data-fig="${id}"><div class="rl-panels">${images}</div>` +
    `<p class="rl-cap">${captionHTML(name, parts.rest)}</p></figure>`
  );
}
/** The figures a note stands on and the ones it points to (“见 图 8”), in that order. */
function namedFigures(
  p: LayersReadPoint,
  ground: readonly {
    segment_id: string;
    block_kind: string;
    caption: string | null;
  }[],
): { id: string; kind: string; caption: string | null; pointed: boolean }[] {
  return [
    ...ground.map((g) => ({
      id: g.segment_id,
      kind: g.block_kind,
      caption: g.caption,
      pointed: false,
    })),
    ...p.relations.flatMap((r) =>
      r.targets.flatMap((t) =>
        t.kind === "point"
          ? []
          : [
              {
                id: t.segment_id,
                kind: t.block_kind,
                caption: null,
                pointed: true,
              },
            ],
      ),
    ),
  ];
}
/**
 * A figure as a small plate in the margin: its pictures side by side, its
 * name and caption under them (“图 8 …”).
 */
function marginPlateHTML(
  f: LayerFigure | null,
  n: { id: string; kind: string; caption: string | null },
  mode: DocumentTextMode,
  cls: string,
  attrs: string,
  lead: string,
): string {
  const parts = captionParts(f?.caption(mode) ?? n.caption);
  const name = f
    ? figureName(f, n.kind, mode)
    : (parts.lead ?? figureName(null, n.kind, mode));
  const id = escape(n.id);
  const images = (f?.panels.length ? f.panels : [n.id])
    .map((panel) => {
      const at = escape(panel);
      return `<img alt="${escape(name)}" data-image="${at}" data-zoom="${at}"${
        panel === n.id ? ` data-f="fig:${id}"` : ""
      }>`;
    })
    .join("");
  return (
    `<figure class="${cls}"${attrs} data-fig="${id}"><div class="rl-panels">${images}</div>` +
    `<figcaption>${lead}${captionHTML(name, parts.rest)}</figcaption></figure>`
  );
}
const termsOf = (p: LayersReadPoint) => ({
  original: p.key_terms,
  translation: p.translation?.key_terms ?? [],
});

/**
 * What 脉络 sets, in the full text's order (ADR 0073): a section's heading
 * with its line, a paragraph's note, or a paragraph without one, set as it
 * is.
 */
export type OutlineItem =
  | { readonly kind: "heading"; readonly section: LayersModelSection }
  | { readonly kind: "line"; readonly section: LayersModelSection }
  | { readonly kind: "note"; readonly number: number }
  | {
      readonly kind: "plain";
      readonly start: number;
      readonly paragraph: number;
      readonly html: string;
    };
/** A block's own element (the page may put a control before it). */
const own = (b: HTMLElement, tags: string) =>
  b.querySelector(`:scope > :is(${tags})`);
/** A block that is a paragraph of the author's text: a paragraph, a list, a caption. */
/**
 * A block 脉络 sets as it is when it has no note: a paragraph or a list.
 * Figures, tables, their captions and a table's notes are not set in the
 * column: a figure stands as a plate in the margin beside the note that
 * names it (3.3).
 */
const isParagraph = (b: HTMLElement) =>
  !b.matches(
    ".reading-article-info, .reading-footnote, .reading-figure-caption, .reading-figure-note, .reading-figure-cell",
  ) &&
  !b.querySelector("[data-resource], table") &&
  (b.dataset.paragraph !== undefined || !!own(b, "ul, ol"));
/** A heading's own number (“2.1”), when it has one. */
const NUMBERED = /^\s*(\d+(?:\.\d+)*)\.?\s/u;
/** A section the layers do not list, as its heading alone: no line, no notes. */
const bareSection = (id: string, title: string): LayersModelSection => ({
  section_id: id,
  title,
  line: { section_id: id, title, statement: null, label: null },
  numbers: [],
});
/** A heading's words compared as the title is (NFKC, spaces, a final stop, case). */
const plainTitle = (text: string | null) =>
  (text ?? "")
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[.。:：]$/u, "")
    .toLowerCase();
/**
 * The document's headings in text order, the text's own: not the front
 * matter, nor the paper's title set as a heading.
 */
function docHeadings(port: LayersPort): Heading[] {
  const title = plainTitle(port.title);
  return (port.headings?.() ?? []).filter(
    (h) =>
      h.role !== "front-matter" && !(title && plainTitle(h.title) === title),
  );
}
const isAbstract = (h: { title: string | null; role: string | null }) =>
  h.role === "abstract" || ABSTRACT.test(h.title ?? "");
type Heading = NonNullable<
  ReturnType<NonNullable<LayersPort["headings"]>>
>[number];
/** Whether `b` is a section under `a`: by their numbers when both have one, else by level. */
function inside(a: Heading, b: Heading): boolean {
  const x = NUMBERED.exec(a.title ?? ""),
    y = NUMBERED.exec(b.title ?? "");
  return x && y ? y[1]!.startsWith(`${x[1]!}.`) : b.level > a.level;
}
/**
 * The document's headings the layers do not list though a section under
 * them is listed (reading-experience 3.3: the author's headings in their
 * order): a heading with no paragraph of its own above its subsections.
 */
function parentHeadings(model: LayersModel, port: LayersPort): Heading[] {
  const all = docHeadings(port);
  const listed = new Set(model.sections.map((s) => s.section_id));
  return all.filter((h, i) => {
    if (listed.has(h.section_id)) return false;
    for (const next of all.slice(i + 1)) {
      if (!inside(h, next)) return false;
      if (listed.has(next.section_id)) return true;
    }
    return false;
  });
}
/**
 * Walks the full text's blocks (reading-experience 3.3): each listed
 * section's heading, each note at its paragraph, and the paragraphs without
 * a note in the sections listed. A section the layers do not list (no note,
 * no line: the references, say) is left out with its paragraphs. Without
 * the blocks, the sections and their notes in order.
 */
export function outlineItems(
  model: LayersModel,
  port: LayersPort,
  mode: DocumentTextMode,
  startOf: (p: ReadLayersPoint) => number | null,
): OutlineItem[] {
  const blocks = port.blocks?.() ?? [];
  const items: { item: OutlineItem; section: string | null }[] = [];
  const untitled = model.sections.find((s) => s.title === null);
  if (untitled && sectionLine(untitled.line, mode))
    items.push({ item: { kind: "line", section: untitled }, section: null });
  if (!blocks.length) {
    // The headings the layers do not list stand before the first listed
    // section under them.
    const parents = parentHeadings(model, port);
    const all = docHeadings(port);
    const set = new Set<string>();
    for (const s of model.sections) {
      const at = all.findIndex((h) => h.section_id === s.section_id);
      for (const h of parents)
        if (
          !set.has(h.section_id) &&
          all.findIndex((x) => x.section_id === h.section_id) < at
        ) {
          set.add(h.section_id);
          items.push({
            item: {
              kind: "heading",
              section: bareSection(h.section_id, h.title ?? ""),
            },
            section: null,
          });
        }
      if (s.title !== null)
        items.push({ item: { kind: "heading", section: s }, section: null });
      for (const number of s.numbers)
        items.push({ item: { kind: "note", number }, section: null });
    }
    return items.map((x) => x.item);
  }
  const headings = new Map<HTMLElement, LayersModelSection>();
  for (const s of model.sections) {
    const info = s.section_id && s.title !== null && port.section(s.section_id);
    const block = info ? port.blockAt(info.start) : undefined;
    if (block) headings.set(block, s);
  }
  // A heading without a paragraph of its own (“3. Results and discussion”
  // before its 3.1) is not listed, but the sections under it are: it is
  // set, with no line under it.
  for (const h of parentHeadings(model, port)) {
    const info = port.section(h.section_id);
    const block = info ? port.blockAt(info.start) : undefined;
    if (block && !headings.has(block))
      headings.set(block, bareSection(h.section_id, h.title ?? ""));
  }
  const notes = new Map<HTMLElement, number[]>();
  const placed = new Set<number>();
  for (const p of model.points) {
    const start = startOf(p);
    const block = start === null ? undefined : port.blockAt(start);
    if (!block) continue;
    notes.set(block, [...(notes.get(block) ?? []), p.number]);
    placed.add(p.number);
  }
  // Before the first heading, the paragraphs outside the sections.
  let listed = !!untitled || !headings.size,
    current: string | null = null;
  for (const block of blocks) {
    const section = headings.get(block);
    if (section) {
      items.push({ item: { kind: "heading", section }, section: null });
      listed = true;
      current = section.section_id;
      continue;
    }
    const heading = own(block, "h1, h2, h3, h4, h5, h6");
    if (heading && !heading.matches(".reading-document-title")) {
      listed = false;
      current = null;
      continue;
    }
    const here = notes.get(block);
    if (here) {
      for (const number of here)
        items.push({ item: { kind: "note", number }, section: current });
      continue;
    }
    if (!listed || !isParagraph(block)) continue;
    const start = Number(block.dataset.byteStart);
    const copy = blockCopy(block, mode);
    items.push({
      item: {
        kind: "plain",
        start,
        paragraph: paragraphOf(port, start, 0),
        html: copy.innerHTML,
      },
      section: current,
    });
  }
  // A note whose paragraph was not found stands at the end of its section.
  for (const p of model.points) {
    if (placed.has(p.number)) continue;
    let at = items.length;
    for (let i = items.length - 1; i >= 0; i--)
      if (
        items[i]!.section === p.section_id ||
        (items[i]!.item.kind === "heading" &&
          (items[i]!.item as { section: LayersModelSection }).section
            .section_id === p.section_id)
      ) {
        at = i + 1;
        break;
      }
    items.splice(at, 0, {
      item: { kind: "note", number: p.number },
      section: p.section_id,
    });
  }
  return items.map((x) => x.item);
}

/**
 * 脉络 (ADR 0073): the full text pressed one step. The author's headings,
 * each with its section's line; every paragraph as its note (a 纲, with its
 * reason) and the sentences it stands on as its 目; a paragraph without a
 * note as it is. A note's figures stand in the margin beside it, in place of
 * their names among its relations (“见 图 8”); a sheet without a margin
 * sets them under the sentences. Each figure once, beside the first note
 * that names it.
 */
/** A section's line (节旨) under its heading; `line` in place of its own (概览 joins its subsections'). */
function sectionLineHTML(
  s: LayersModelSection,
  mode: DocumentTextMode,
  line: string | null = sectionLine(s.line, mode),
): string {
  return line
    ? `<p class="rl-sline" data-f="sline:${escape(s.section_id ?? "")}" lang="${langOf(line)}">${richHTML(line)}</p>`
    : "";
}
/** A section's heading as the author wrote it, in the reading shown (脉络, 概览). */
function sectionHeadingHTML(
  s: LayersModelSection,
  port: LayersPort,
  mode: DocumentTextMode,
  top = 1,
): string {
  const info = s.section_id ? port.section(s.section_id) : null;
  const title = (mode !== "original" && info?.translation) || s.title || "";
  // A numbered heading's level is its number's (“2.” and “3.” alike, “2.1”
  // below them), whatever level the structure reports; else the level.
  const n = NUMBERED.exec(s.title ?? title);
  const tag = n
    ? n[1]!.includes(".")
      ? "h3"
      : "h2"
    : (info?.level ?? top) <= top
      ? "h2"
      : "h3";
  return `<${tag} class="rl-h" data-f="sec:${escape(s.section_id ?? "")}" data-beside="sec:${escape(s.section_id ?? "")}" data-part="${escape(title)}" lang="${langOf(title)}">${headingHTML(title)}</${tag}>`;
}
/**
 * A note set as the text (脉络, and 概览 for the trunk): its 纲 with `body`
 * under it, and beside it in the margin its kind, its relations and the
 * figures it stands on (`ground`) or points to, each figure once on the
 * leaf (`figures`). On a sheet without a margin the figures stand under
 * `body`.
 */
function noteHTML(
  model: LayersModel,
  p: LayersReadPoint,
  port: LayersPort,
  mode: DocumentTextMode,
  inMargin: boolean,
  figures: Set<string>,
  body: string,
  ground: Parameters<typeof namedFigures>[1],
  shown?: ReadonlySet<number>,
): { column: string; side: string } {
  let plates = "";
  const drawn = new Set<string>();
  for (const n of namedFigures(p, ground)) {
    if (figures.has(n.id)) continue;
    const f = port.figure(n.id);
    if (inMargin && n.kind !== "table") {
      plates += marginPlateHTML(f, n, mode, "rl-mplate", "", "");
      drawn.add(n.id);
    } else if (!n.pointed || !inMargin)
      // A table the note stands on keeps its line under the sentences;
      // one it only points to stays a name among its relations.
      body += figureHTML(f, n.id, n.kind, n.caption, mode, true);
    else continue;
    figures.add(n.id);
  }
  const rel = relationsHTML(model, p, port, mode, drawn, shown);
  return {
    column: gangHTML(model, p, mode, body),
    side:
      `<aside class="rl-pi rl-rel" data-point="${p.number}"><div class="rl-pi-h">` +
      (p.kind
        ? `<span class="rl-pi-kind" data-f="kind:${p.number}">${KIND_NAMES[p.kind]}</span>`
        : "") +
      `</div>${rel ? `<p class="rl-pi-x" data-f="rel:${p.number}">${rel}</p>` : ""}${plates}</aside>`,
  };
}

export function outlineLeaf(
  model: LayersModel,
  port: LayersPort,
  mode: DocumentTextMode,
  inMargin = false,
  items: readonly OutlineItem[] = outlineItems(model, port, mode, () => null),
): Leaf {
  let column = titleHTML(port, keywordsHTML(model, mode)),
    side = rulesHTML();
  const figures = new Set<string>();
  for (const item of items) {
    if (item.kind === "line") {
      column += sectionLineHTML(item.section, mode);
      continue;
    }
    if (item.kind === "heading") {
      column +=
        sectionHeadingHTML(item.section, port, mode) +
        sectionLineHTML(item.section, mode);
      continue;
    }
    if (item.kind === "plain") {
      column +=
        `<div class="rl-plain" data-start="${item.start}">` +
        (item.paragraph
          ? `<span class="rl-pn"><i>¶${item.paragraph}</i></span>`
          : "") +
        `<div class="rl-plain-t"${copyOf(port, item.start)}>${item.html}</div></div>`;
      continue;
    }
    const p = model.byNumber.get(item.number);
    if (!p) continue;
    const own = paragraphNo(model, p.number);
    let body = "";
    p.evidence.forEach((e, i) => {
      if (e.kind === "sentence")
        body += sentenceHTML(
          e,
          `${p.number}:${i}`,
          termsOf(p),
          port,
          mode,
          own,
          gapBefore(port, p.evidence[i - 1], e, mode),
        );
    });
    const note = noteHTML(
      model,
      p,
      port,
      mode,
      inMargin,
      figures,
      body,
      p.evidence.flatMap((e) => (e.kind === "block" ? [e] : [])),
    );
    column += note.column;
    side += note.side;
  }
  return { column: column + endHTML(port), side };
}

/**
 * The keywords under the title (reading-experience 3.2, 3.3), one head for
 * 概览 and 脉络: a small “关键词”, then the words with a faint “·” between
 * them. Only the authors' (the machine restates the paper, never adds to
 * it): printed text, in the reading shown (in 对照 the original's line and
 * the translation's). Not links.
 */
export function keywordsHTML(
  model: LayersModel,
  mode: DocumentTextMode,
): string {
  const k = model.overview.keywords;
  if (k?.source !== "author" || !k.items.length) return "";
  const line = (texts: readonly string[], cls = "") =>
    `<p${cls ? ` class="${cls}"` : ""}>${texts
      .map(
        (t) =>
          `<span class="rl-kw-w" lang="${langOf(t)}">${richHTML(t)}</span>`,
      )
      .join("")}</p>`;
  const beside = k.translation ?? [];
  const translated = k.items.map((t, i) => beside[i] ?? t);
  const lines =
    mode === "original" || !beside.some((t) => t)
      ? line(k.items)
      : mode === "translation"
        ? line(translated)
        : line(k.items) + line(translated, "rl-kw-tr");
  return `<div class="rl-kw"><span class="rl-kw-h">关键词</span><div class="rl-kw-l">${lines}</div></div>`;
}

/** 概览's sections: each top-level one with the ones under it, whose headings fold away. */
interface Fold {
  /** The top-level section; without a line or a note of its own, its heading alone. */
  readonly head: LayersModelSection | null;
  /** The sections in it that the layers list (a line or a note), in text order. */
  readonly parts: readonly LayersModelSection[];
  /** Every section in it, listed or not: its trunk notes are theirs. */
  readonly ids: ReadonlySet<string | null>;
  /** The abstract: the 提要 already says it. */
  readonly skip: boolean;
}
const ABSTRACT = /^\s*(?:abstract|summary|摘\s*要)\s*[.。:：]?\s*$/iu;
/**
 * The sections in their top-level folds, by the document's headings (the
 * engine's, every titled section; else the ones the layers list): a
 * top-level heading without a paragraph of its own (“3. Results and
 * discussion” before its “3.1”) still begins its fold. A numbered heading
 * is under another when its number has more than one part (“2.1”); an
 * unnumbered one when its level is below the highest.
 */
function folds(model: LayersModel, port: LayersPort): Fold[] {
  const listed = new Map(
    model.sections.flatMap((s) =>
      s.section_id && s.title !== null ? [[s.section_id, s] as const] : [],
    ),
  );
  const doc = docHeadings(port);
  const headings = doc.length
    ? doc
    : [...listed.values()].map((s) => {
        const info = port.section(s.section_id!);
        return {
          section_id: s.section_id!,
          title: s.title,
          level: info?.level ?? null,
          role: info?.role ?? null,
        };
      });
  // The highest level of the text's own headings: the front matter (the
  // title set as a heading, say) folds nothing under it.
  const levels = headings.flatMap((h) => (h.level === null ? [] : [h.level]));
  const top = levels.length ? Math.min(...levels) : 1;
  const under = (h: (typeof headings)[number]) => {
    const n = NUMBERED.exec(h.title ?? "");
    return n ? n[1]!.includes(".") : (h.level ?? top) > top;
  };
  type Open = {
    head: LayersModelSection | null;
    parts: LayersModelSection[];
    ids: Set<string | null>;
    skip: boolean;
  };
  // Without headings, the whole text's one line.
  const out: Open[] = model.sections
    .filter((s) => s.title === null)
    .map((s) => ({
      head: null,
      parts: [s],
      ids: new Set([s.section_id]),
      skip: false,
    }));
  const placed = new Set<string>();
  let current: Open | null = null;
  for (const h of headings) {
    const s = listed.get(h.section_id);
    if (!current || !under(h) || isAbstract(h) || current.skip) {
      const title = s?.title ?? h.title ?? "";
      current = {
        head: s ?? bareSection(h.section_id, title),
        parts: [],
        ids: new Set(),
        skip: isAbstract({ title, role: h.role }),
      };
      out.push(current);
    }
    current.ids.add(h.section_id);
    if (s) {
      current.parts.push(s);
      placed.add(h.section_id);
    }
  }
  // A listed section the headings do not know stands as its own.
  for (const [id, s] of listed)
    if (!placed.has(id))
      out.push({ head: s, parts: [s], ids: new Set([id]), skip: false });
  return out;
}
/**
 * 概览's blocks: each section the layers list, by the top-level section
 * whose block shows it (its heading's id). The abstract's are not set.
 */
export function overviewHeads(
  model: LayersModel,
  port: LayersPort,
): Map<string | null, string> {
  const out = new Map<string | null, string>();
  for (const f of folds(model, port))
    if (!f.skip && f.head?.section_id)
      for (const id of f.ids) out.set(id, f.head.section_id);
  return out;
}
/** Lines joined into one paragraph: no space after a Chinese stop. */
const joinLines = (lines: readonly string[]) =>
  lines.reduce(
    (all, l) =>
      !all ? l : `${all}${/[。！？；」』”）]$/u.test(all) ? "" : " "}${l}`,
    "",
  );
/** A sentence's closing stop apart from its words, so the sources stand before it. */
const STOP = /[。．.!！?？;；]+$/u;
function beforeStop(text: string, sources: string, zh: boolean): string {
  const t = text.trimEnd();
  const stop = STOP.exec(t)?.[0] ?? "";
  return `${richHTML(t.slice(0, t.length - stop.length))}${sources}${
    stop ? escape(stop) : zh ? "。" : "."
  }`;
}

/**
 * 概览 (reading-experience 3.2): 脉络 folded to its trunk, with a head and a
 * tail, on the same page and in the same writing. The head: the title, the
 * keywords and the 提要. Then each top-level section: its heading as 脉络
 * sets it, one paragraph of its line and its subsections' lines in text
 * order, and its trunk notes as 脉络 sets them, each with only the first
 * line it rests on; their relations name only the other trunk notes. The
 * abstract is not set. The tail: the data and the limits, each one
 * paragraph with its sources (“¶13”), which open their paragraph under it.
 */
export function overviewLeaf(
  model: LayersModel,
  port: LayersPort,
  mode: DocumentTextMode,
  offsetOf: (segmentId: string) => number | null,
  inMargin = false,
): Leaf {
  const ov = model.overview;
  const labelled = (name: string, body: string) =>
    `<section class="rl-osec"><h3 class="rl-oh">${name}</h3>${body}</section>`;
  const rule = `<div class="rl-orule"></div>`;
  let column = titleHTML(port, keywordsHTML(model, mode)),
    side = rulesHTML();
  const summary = words(
    mode,
    ov.summary.text,
    ov.summary.key_terms,
    ov.summary.translation,
  );
  column += labelled(
    "提要",
    `<p class="rl-ti" lang="${langOf(summary.text)}">${richHTML(summary.text, summary.terms)}</p>`,
  );

  const trunk = [...model.primary].sort((a, b) => a.number - b.number);
  const shown = new Set(trunk.map((p) => p.number));
  const figures = new Set<string>();
  const set = new Set<number>();
  /** A trunk note as 脉络's 纲, with the first line it rests on (ADR 0074). */
  const trunkHTML = (p: (typeof trunk)[number]) => {
    set.add(p.number);
    const own = paragraphNo(model, p.number);
    const basis = p.basis;
    // In a translated reading the line is the translated quote: the same
    // evidence among the note's own carries it.
    const evidence = model.byNumber.get(p.number)?.evidence ?? [];
    const same =
      basis.kind === "sentence" && mode !== "original"
        ? evidence.findIndex(
            (e) =>
              e.kind === "sentence" &&
              e.start_utf8 === basis.start_utf8 &&
              e.end_utf8 === basis.end_utf8 &&
              ("translation" in e ? !!e.translation?.text : !!e.translated),
          )
        : -1;
    const sentence = evidence[same];
    const body =
      sentence?.kind === "sentence"
        ? sentenceHTML(
            sentence,
            `${p.number}:${same}`,
            termsOf(p),
            port,
            mode,
            own,
          )
        : basis.kind === "sentence"
          ? sentenceHTML(
              basis,
              `${p.number}:basis`,
              termsOf(p),
              port,
              "original",
              own,
            )
          : "";
    const note = noteHTML(
      model,
      p,
      port,
      mode,
      inMargin,
      figures,
      body,
      basis.kind === "block" ? [basis] : [],
      shown,
    );
    side += note.side;
    return note.column;
  };
  for (const f of folds(model, port)) {
    const main = trunk.filter((p) => f.ids.has(p.section_id));
    if (f.skip) {
      for (const p of main) set.add(p.number);
      continue;
    }
    const line = joinLines(
      f.parts.flatMap((s) => sectionLine(s.line, mode) ?? []),
    );
    if (!line && !main.length) continue;
    column +=
      (f.head ? sectionHeadingHTML(f.head, port, mode) : "") +
      sectionLineHTML(f.head ?? f.parts[0]!, mode, line || null) +
      main.map(trunkHTML).join("");
  }
  // A trunk note whose section is not listed stands at the end.
  for (const p of trunk) if (!set.has(p.number)) column += trunkHTML(p);

  // The tail: each source a small “¶n” that opens its paragraph here.
  const source = (start: number | null, name: string) =>
    `<a data-start="${start ?? ""}">${escape(name)}</a>`;
  const unitSource = (u: LayersReadUnitRef) => {
    const start = offsetOf(u.unit_id);
    return source(start, `¶${paragraphOf(port, start, u.paragraph)}`);
  };
  const sources = (links: readonly string[]) =>
    links.length ? `<span class="rl-src">${links.join(" ")}</span>` : "";
  const tail: string[] = [];
  if (ov.data.length) {
    const rows = ov.data.map((row) => {
      const quantity =
          (mode !== "original" && row.translation?.quantity) || row.quantity,
        value = (mode !== "original" && row.translation?.value) || row.value;
      const f =
        row.source.kind === "unit" ? null : port.figure(row.source.segment_id);
      const from =
        row.source.kind === "unit"
          ? unitSource(row.source)
          : source(
              f?.start ?? offsetOf(row.source.segment_id),
              figureName(f, row.source.block_kind, mode),
            );
      return {
        text: `${quantity} ${value}`,
        html: `${richHTML(quantity)} ${richHTML(value)}${sources([from])}`,
      };
    });
    const zh = langOf(rows.map((r) => r.text).join("")) === "zh-Hans";
    tail.push(
      labelled(
        "数据",
        `<p class="rl-ti" lang="${zh ? "zh-Hans" : "en"}">${rows
          .map((r) => r.html)
          .join(zh ? "；" : "; ")}${zh ? "。" : "."}</p>`,
      ),
    );
  }
  if (ov.limits.length) {
    const limits = ov.limits.map(
      (l) => (mode !== "original" && l.translation?.text) || l.text,
    );
    const zh = langOf(limits.join("")) === "zh-Hans";
    // What the authors write of their own limits; its kind in the margin,
    // as a note's.
    tail.push(
      labelled(
        "局限",
        `<p class="rl-ti rl-lim" data-beside="limits" lang="${zh ? "zh-Hans" : "en"}">${limits
          .map((text, i) =>
            beforeStop(text, sources(ov.limits[i]!.units.map(unitSource)), zh),
          )
          .join(zh ? "" : " ")}</p>`,
      ),
    );
    side += `<aside class="rl-pi rl-rel" data-beside="limits"><div class="rl-pi-h"><span class="rl-pi-kind">${KIND_NAMES.limit}</span></div></aside>`;
  }
  if (tail.length) column += rule + tail.join("");
  return { column: column + endHTML(port), side };
}
