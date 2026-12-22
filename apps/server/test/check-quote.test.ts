import { describe, expect, it } from "vitest";
import { compareQuote } from "../src/mcp/quote/compare.js";
import { QUOTE_CASES, WRONG_WORDS } from "./quote-cases.js";

const units = (...texts: readonly string[]) =>
  texts.map((text, i) => {
    const source = Buffer.from(text);
    return { source, page: i + 1, start: 0, end: source.length };
  });
const compare = (quote: string, ...texts: readonly string[]) =>
  compareQuote(quote, units(...texts));
/** Apart from the ends of lines and from marks of layout, which are not shown. */
const sourceHas = (source: string, sentence: string) => {
  const signs = (text: string) =>
    text.replace(/[\s\u00AD${}^]|<\/?sup>|\*\*/gu, "");
  return sentence.trim() !== "" && signs(source).includes(signs(sentence));
};
const TEXTS = [
  "The clean (100) surface of Fe₂O₃ relaxes at 300 K with a gap of −1.37 ± 0.05 eV and 12% loss.",
  "At $25^{\\circ}\\mathrm{C}$ the rate was $10^{-3}$ s⁻¹ for n-GaAs, not *p*-GaAs, in H$_2$O (pH 7.4).",
  "在 300 K 下，催化剂表面不发生重构，产率为 5.2%，非晶相消失。",
  "The ¹³C signal of the non-stable σ* state in P6₃/mmc is < 0.5 a.u. for OH⁻ and Na⁺ ions.",
];
const MEANS = /[\p{L}\p{N}+±<>*%−⁻⁺-]/u;
const PUT = [..."abcxyzABZ0123456789+-±<>*%αμ不无非未表²³₂⁻"];

describe("what may be said of a quote", () => {
  it.each(Object.entries(QUOTE_CASES))("%s", (_group, { verdict, cases }) => {
    for (const [quote, source] of cases) {
      const found = compare(quote, source),
        name = `“${quote}” in “${source}”`;
      expect(found ? (found.exact ? "exact" : "differs") : "none", name).toBe(
        verdict,
      );
      // Whatever is found is shown as the paper has it.
      if (found) expect(sourceHas(source, found.sentence), name).toBe(true);
    }
  });

  it("says which words differ, or that the quote was cut", () => {
    const said = (quote: string, source: string) => {
      const { cut, same, added, missing } = compare(quote, source)!;
      return { cut, same, added, missing };
    };
    const none = { cut: false, same: false, added: [], missing: [] };
    expect(
      said("a gap of 1.38 nm at 300 K", "A clear gap of 1.37 nm at 300 K."),
    ).toMatchObject({ added: ["a", "1.38"], missing: ["clear", "1.37"] });
    // A word counts as often as it is there.
    expect(
      said(
        "is stable in air and not soluble",
        "The film is not stable in air and not soluble.",
      ),
    ).toEqual({ ...none, missing: ["not"] });
    expect(
      said("该结构稳定，也不溶于水", "该结构不稳定，也不溶于水。"),
    ).toEqual({ ...none, missing: ["不"] });
    for (const [quote, source] of [
      ["films, wires and dots", "films , wires and dots"],
      ["B is higher than A", "A is higher than B"],
    ] as const)
      expect(said(quote, source)).toEqual({ ...none, same: true });
    expect(said("stable films", "These are not stable films.").cut).toBe(true);
  });

  it("points at the wrong word, not at a heading with the same words", () => {
    for (const { quote, source, ...told } of WRONG_WORDS)
      expect(compare(quote, source), quote).toMatchObject(told);
    // Any word of a sentence, under any heading made of three of its words.
    const words =
      "Every measured surface of thin copper oxide films relaxes slowly under dry argon above room temperature".split(
        " ",
      );
    for (const [i, word] of words.entries())
      for (let k = 0; k < words.length; k++) {
        const heading = [0, 5, 9].map((n) => words[(k + n) % words.length]),
          quote = [...words.slice(0, i), "zebra", ...words.slice(i + 1)],
          found = compare(
            `${quote.join(" ")}.`,
            `${heading.join(" ")}\n\n${words.join(" ")}. Then more.`,
          );
        expect(found, `${word} under ${heading.join(" ")}`).toMatchObject({
          added: ["zebra"],
          sentence: `${words.join(" ")}.`,
        });
        expect(found!.missing).toContain(word);
      }
  });

  it("sees what is around a quote in the next paragraph and beyond a batch", () => {
    expect(
      compare("stable amorphous layer", "a non-", "stable amorphous layer"),
    ).toMatchObject({
      exact: false,
      cut: true,
      sentence: "a non- stable amorphous layer",
    });
    expect(
      compare("reconstructed at 420 C", "were recon-", "structed at 420 C"),
    ).toMatchObject({ exact: true });
    const all = units(
      "It was not",
      "stable in air.",
      "It grew by 5",
      "± 2 nm.",
    );
    for (const [quote, from, to, inner] of [
      ["stable in air", 0, 4, [0, 4]],
      ["stable in air", 1, 4, [1, 3]],
      ["It grew by 5", 0, 3, [0, 2]],
      ["It grew by 5", 0, 4, [0, 4]],
    ] as const)
      expect(compareQuote(quote, all.slice(from, to), inner)?.exact).toBe(
        false,
      );
    expect(compareQuote("in air", all, [0, 4])?.exact).toBe(true);
  });

  it("copes with letters that grow in lower case and with long rows of dots", () => {
    expect(
      compare(
        "a film from İstanbul here",
        `${"İ".repeat(12)} a film in İstanbul here`,
      )?.sentence,
    ).toContain("a film in İstanbul here");
    const began = performance.now();
    compare(
      "some words of a film",
      `${".".repeat(30_000)} some other words of a film`,
    );
    expect(performance.now() - began).toBeLessThan(1_000);
  });

  it("is never exact when a sign that means something was changed", () => {
    for (const text of TEXTS) {
      expect(compare(text, text)?.exact).toBe(true);
      const signs = [...text];
      // The ends are left alone: a quote may well begin a word later.
      for (let at = 2; at < signs.length - 2; at++)
        for (const [k, put] of PUT.entries()) {
          const old = signs[at]!,
            changed = [...signs.slice(0, at), put, ...signs.slice(at + 1)].join(
              "",
            );
          // A minus and a hyphen are one sign in many papers.
          if (MEANS.test(old) && old !== put && old + put !== "−-")
            expect(compare(changed, text)?.exact, changed).not.toBe(true);
          if (k % 7 !== at % 7) continue;
          const added = [...signs.slice(0, at), put, ...signs.slice(at)].join(
            "",
          );
          expect(compare(added, text)?.exact, added).not.toBe(true);
        }
    }
  });

  it("is never exact when a sign was lost, or a word cut", () => {
    const word = /[A-Za-z0-9⁰-₉²³¹]/u;
    for (const text of TEXTS)
      for (let at = 2; at < text.length - 2; at++) {
        if (!/[\\${}^*\s]/u.test(text[at]!) && MEANS.test(text[at]!)) {
          const lost = text.slice(0, at) + text.slice(at + 1);
          expect(compare(lost, text)?.exact, lost).not.toBe(true);
        }
        if (!word.test(text[at - 1]!) || !word.test(text[at]!)) continue;
        for (const part of [text.slice(at), text.slice(0, at)])
          expect(compare(part, text)?.exact, part).not.toBe(true);
      }
  });

  it("is never exact when it starts after a broken word or a denial", () => {
    for (const text of TEXTS.slice(0, 2).concat(TEXTS[3]!)) {
      // Before every word: the text ahead of it ends in what changes it.
      for (const { index } of text.matchAll(/(?<=\s)[A-Za-z(<−]/gu)) {
        const quote = text.slice(index),
          ahead = text.slice(0, index);
        for (const lead of [
          "not ",
          "cannot ",
          "isn't ",
          "*not* ",
          "non-\n",
          "$\\sim$ ",
        ])
          expect(
            compare(quote, ahead + lead + quote)?.exact,
            `${lead}|${quote}`,
          ).not.toBe(true);
      }
      // Within every word, broken there over two lines.
      for (const { index } of text.matchAll(/(?<=[a-z])(?=[a-z])/gu)) {
        const [head, tail] = [text.slice(0, index), text.slice(index)];
        for (const part of [head, `${head}-`, tail])
          expect(compare(part, `${head}-\n${tail}`)?.exact, part).not.toBe(
            true,
          );
      }
    }
  });
});
