import { ReadProblem } from "../agent-arguments.js";
import { clip, lines } from "../agent-tool.js";
import { compareQuote, type QuoteUnit } from "../quote/compare.js";
import { named, quoted, said } from "../read/voice.js";
import type { Draft, TextFile } from "./draft.js";

const LISTED = 20;
/** More text than this is not searched for what comes nearest. */
const COMPARED_BYTES = 3 * 1024 * 1024;

interface Hit {
  readonly file: TextFile;
  readonly quote: string;
  /** Characters into the text. */
  readonly at: number;
}

const lineAt = (text: string, at: number) =>
  text.slice(0, at).split("\n").length;

function hitsIn(files: readonly TextFile[], quote: string): readonly Hit[] {
  const hits: Hit[] = [];
  if (quote)
    for (const file of files)
      for (
        let at = file.text.indexOf(quote);
        at >= 0;
        at = file.text.indexOf(quote, at + 1)
      )
        hits.push({ file, quote, at });
  return hits;
}
/** Those on a line, their first one or another; a short quote may have many thousands elsewhere. */
function onLine(hits: readonly Hit[], line: number): readonly Hit[] {
  const height = hits[0]!.quote.split("\n").length,
    spans = new Map<TextFile, readonly [number, number]>();
  return hits.filter(({ file, at }) => {
    let span = spans.get(file);
    if (!span) {
      const starts = [...file.text.matchAll(/^/gmu)].map(({ index }) => index);
      span =
        line > starts.length
          ? [Infinity, Infinity]
          : [starts[Math.max(0, line - height)]!, starts[line] ?? Infinity];
      spans.set(file, span);
    }
    return at >= span[0] && at < span[1];
  });
}
const withLine = (hit: Hit) => ({
  ...hit,
  line: lineAt(hit.file.text, hit.at),
});

/** The one place in the manuscript that has these words, sign for sign. */
export function locate(
  draft: Draft,
  quote: string,
  file?: string,
  line?: number,
): Hit & { readonly line: number } {
  const path = file && draft.file(file).path,
    // A title may stand in a bibliography too; what is written is meant first.
    groups = path
      ? [draft.texts.filter((one) => one.path === path)]
      : [draft.tex, draft.texts.filter((one) => !draft.tex.includes(one))];
  if (path && !groups[0]!.length)
    throw new ReadProblem(
      "这种文件上不能写批注，只能写在 .tex、.bib、.txt 和 .md 里。",
    );
  for (const files of groups)
    for (const words of new Set([quote, quote.trim()])) {
      const hits = hitsIn(files, words);
      if (!hits.length) continue;
      if (hits.length === 1) return withLine(hits[0]!);
      const there = line ? onLine(hits, line) : [];
      if (there.length === 1) return withLine(there[0]!);
      throw new ReadProblem(
        `这段原文有 ${hits.length} 处${there.length ? `，第 ${line} 行就有 ${there.length} 处，把 quote 写长一点` : line ? `，第 ${line} 行没有` : ""}。写上 file 和 line 说明是哪一处${hits.length > LISTED ? `（只列前 ${LISTED} 处）` : ""}：`,
        hits
          .slice(0, LISTED)
          .map(withLine)
          .map((hit) =>
            lines([
              said(`- 第 ${hit.line} 行，在：`),
              named(hit.file.path),
              quoted(around(hit)),
            ]),
          )
          .join("\n"),
      );
    }
  throw nearest(groups.flat(), quote);
}

/** The line a hit begins in, or the part of it around the hit. */
function around({ file, at }: Hit): string {
  const start = file.text.lastIndexOf("\n", at - 1) + 1,
    end = file.text.indexOf("\n", at);
  return clip(
    file.text.slice(start, end < 0 ? undefined : end),
    240,
    at - start,
  );
}

/** Sentences, and lines where they end first, so that what is given back is no longer than needed. */
function unitsOf(text: string, bytes: Uint8Array): readonly QuoteUnit[] {
  const units: QuoteUnit[] = [];
  let [at, size] = [0, 0];
  for (const { 0: all, index } of text.matchAll(
    /[^\s](?:[^\n]*?(?:[.!?](?=\s)|[。！？])|[^\n]*)/gu,
  )) {
    size += Buffer.byteLength(text.slice(at, index));
    const start = size;
    size += Buffer.byteLength(all);
    at = index + all.length;
    units.push({ page: null, start, end: size, source: bytes });
  }
  return units;
}

function nearest(files: readonly TextFile[], quote: string): ReadProblem {
  let left = COMPARED_BYTES,
    best: { score: number; file: TextFile; at: number; text: string } | null =
      null;
  for (const file of files) {
    const bytes = Buffer.from(file.text);
    if ((left -= bytes.length) < 0) break;
    const near = compareQuote(quote, unitsOf(file.text, bytes));
    if (!near || near.score <= (best?.score ?? 0)) continue;
    const [start, end] = [near.units[0]!.start, near.units.at(-1)!.end];
    best = {
      ...{ score: near.score, file },
      at: bytes.subarray(0, start).toString().length,
      text: bytes.subarray(start, end).toString(),
    };
  }
  return best
    ? new ReadProblem(
        `稿件里没有一字不差的这段。最接近的在第 ${lineAt(best.file.text, best.at)} 行，照它原样写 quote（空格、换行、命令都算）：`,
        lines([named(best.file.path), quoted(clip(best.text, 3_000))]),
      )
    : new ReadProblem(
        "稿件里没有这段，也没有接近的。先用 manuscript 读那几行，从原文里照抄。",
      );
}
