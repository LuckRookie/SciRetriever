/**
 * reading-experience 3.5: a caption the parser gave a table's whole box is
 * placed where the text layer prints it, and that place stops at the
 * caption: a table header word that repeats a piece of it is not taken in.
 * Spans are the text layer of Table 1's page in the Owner's dye paper.
 */
import { describe, expect, it } from "vitest";
import {
  locatedRun,
  words,
} from "../src/app/features/reader/translation/fulltext-layer.js";

const SPANS = [
  "Table 1",
  "Optical and electrochemical parameters of the dyes.",
  "Dye",
  "λ",
  "abs [nm]",
  "a ",
  "(",
  "ε",
  "λ",
  "onset",
  "[nm]",
  "λ",
  "abs(TiO2)",
  "E",
  "0-",
  "HOMO",
  "LUMO",
];

describe("locatedRun", () => {
  it("stops a table caption before the header word that repeats it", () => {
    const target = words(
      "Table 1 Optical and electrochemical parameters of the dyes.",
    );
    expect(locatedRun(target, SPANS.map(words))).toEqual([0, 1]);
  });
  it("passes over short spans and the letters of inline math", () => {
    const target = words(
      "Fig. 2. Absorption spectra of C1 ($1 \\times 10^{-5}$ M), C2 ($0.4 \\times 10^{-5}$ M) and C1 + C2 dyes",
    );
    const spans = [
      "Fig. 2.",
      "Absorption spectra of C1 (1",
      "×",
      "10",
      "M), C2 (0.4",
      "×",
      "10",
      "5 ",
      "M) and C1",
      "+",
      "C2 dyes",
    ];
    expect(locatedRun(target, spans.map(words))).toEqual([0, 1, 4, 8, 10]);
  });
  it("finds nothing when the run holds too little of the block", () => {
    expect(
      locatedRun(words("A long paragraph about something else"), ["dye"]),
    ).toBeNull();
  });
});
