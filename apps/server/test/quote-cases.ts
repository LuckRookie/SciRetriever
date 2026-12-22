/**
 * A quote and what the paper says, by what must be said of the quote. Only
 * "exact" lets a quote pass, so a doubtful case is never exact.
 */
interface QuoteGroup {
  readonly verdict: "exact" | "differs" | "none";
  readonly cases: readonly (readonly [quote: string, source: string])[];
}

export const QUOTE_CASES: Readonly<Record<string, QuoteGroup>> = {
  "another way of writing": {
    verdict: "exact",
    cases: [
      ["the grains were reconstructed", "the grains were recon-\nstructed"],
      ["the well-known grains", "the well-\nknown grains"],
      ["the grains were recon- structed", "the grains were recon-\nstructed"],
      [
        "the grains were reconstructed",
        "the grains were recon\u00AD\nstructed",
      ],
      ["the “long-term” run", 'the "long–term" run'],
      ["efficient flow", "eﬃcient ﬂow"],
      ["a **bold** word", "a bold word"],
      ["the electrode potential", "the e-\nlectrode potential"],
      ["dimers form\non top", "dimers form on  top"],
      ["5–10 nm wide", "5-10 nm wide"],
      ["the non\u200Bpolar film", "the nonpolar film"],
    ],
  },
  "a whole part of a sentence": {
    verdict: "exact",
    cases: [
      ["stable films on top", "We made stable films on top of it."],
      ["2.5 eV above the edge", "The level is 2.5 eV above the edge."],
      ["the film", "In the film, dots form."],
      ["(110) surface of TiO2", "On the (110) surface of TiO2, dots form."],
      ["heated to 300 K", "It was heated to 300 K."],
      ["2.5 eV above the edge", "It lies (2.5 eV above the edge)."],
      ["−2.5 eV above the edge", "It lies −2.5 eV above the edge."],
      ["催化剂很稳定", "结果表明，催化剂很稳定。"],
    ],
  },
  "a way of writing that is not on the list": {
    verdict: "differs",
    cases: [
      ["at 300 K in dry argon", "Heated at 300K in dry argon."],
      ["a yield of 50% was found", "a yield of 50 % was found"],
      ["at 25 °C for 12 h", "at $25^{\\circ}\\mathrm{C}$ for 12 h"],
      ["at 25 °C for 12 h", "at 25 º C for 12 h"],
      ["at 25 °C for 12 h", "at 25◦C for 12 h"],
      ["a rate of 10³ per second", "a rate of $10^{3}$ per second"],
      ["a rate of 10^-3 per second", "a rate of 10<sup>-3</sup> per second"],
      ["release of CO₂ gas", "release of $\\mathrm { C O } _ { 2 }$ gas"],
      ["the α phase, ±5 meV", "the $\\alpha$ phase, $\\pm 5$ meV"],
      ["with p < 0.05 for all", "with p<0.05 for all"],
      ["on n-GaAs(110) surfaces", "on *n*-GaAs(110) surfaces"],
      ["the space group P6₃/mmc", "the space group *P*6₃/*mmc*"],
      ["films of 5 ± 2 nm", "films of 5±2 nm"],
      ["films, wires and dots", "films , wires and dots"],
      ["see Fig. 3 for details", "see Fig.3 for details"],
      ["在300K下退火", "样品在 300 K 下退火。"],
      ["表面能最低", "表 面 能 最 低"],
      ["a gap of 1.37 nm", "a gap of $1.37\\,\\mathrm{nm}$"],
    ],
  },
  "the same signs, but not surely the same thing": {
    verdict: "differs",
    cases: [
      ["a symmetric dimer", "an odd asymmetric dimer"],
      ["an asymmetric dimer", "an a symmetric dimer"],
      ["found in organic salts", "found inorganic salts"],
      ["adsorbed OH groups", "adsorbed OH- groups"],
      ["adsorbed OH- groups", "adsorbed OH groups"],
      ["the Cl ions", "the Cl− ions"],
      ["the Cl ions", "the Cl⁻ ions"],
      ["layers of n GaAs", "layers of n- GaAs"],
      ["layers of n-GaAs", "layers of n- GaAs"],
      ["layers of n GaAs", "layers of n-\nGaAs"],
      ["106 cm-2", "10 6 cm-2"],
      ["106 cm-2", "10⁶ cm⁻²"],
      ["held for 12 h", "held for 1 2 h"],
      ["a gap of 5.2 eV", "a gap of 5. 2 eV"],
      ["10$^{-3}$ 5", "10$^{-35}$"],
      ["the sum of xⁿ terms", "the sum of xₙ terms"],
      ["the sum of xn terms", "the sum of xₙ terms"],
      ["the sum of xn terms", "the sum of xⁿ terms"],
      ["release of CO2 gas", "release of CO₂ gas"],
      ["held for 3 d", "the held for 3d"],
      ["the 1 T phase", "the 1T phase"],
      ["a cell of 1.234(5) nm", "a cell of 1.234 (5) nm"],
      ["a non-stable film", "a nonstable film"],
      ["un ionized gas", "unionized gas"],
      ["we recreate it", "we re-create it"],
      ["E − E0 is small", "E −E0 is small"],
      ["from 1, 000 runs", "from 1,000 runs"],
      ["the Na +ion", "the Na+ ion"],
    ],
  },
  "a sign or a word that differs": {
    verdict: "differs",
    cases: [
      ["\\frac{1}{23} of it", "$\\frac{12}{3}$ of it"],
      [
        "$\\frac{1}{23}$ of the mass is lost",
        "$\\frac{12}{3}$ of the mass is lost",
      ],
      ["a gap of 1.38 nm at 300 K", "a gap of 1.37 nm at 300 K"],
      ["a gap of 1.37 mm at 300 K", "a gap of 1.37 nm at 300 K"],
      ["a gap of 1.37 nm at 300 K", "a gap of 1.37 nm at 300 °C"],
      ["the film is stable in air", "the film is not stable in air"],
      ["the film is not stable in air", "the film is notable in air"],
      ["the film is unstable in air", "the film is stable in air"],
      ["the film is nonpolar in air", "the film is polar in air"],
      ["the inactive sites of the film", "the active sites of the film"],
      ["an achiral ligand in the film", "a chiral ligand in the film"],
      ["the Fe²⁺ sites in the film", "the Fe³⁺ sites in the film"],
      ["the Fe2+ sites in the film", "the Fe3+ sites in the film"],
      ["the ¹³C signal of the film", "the ¹⁴C signal of the film"],
      ["the space group P3̄m1 is found", "the space group P3m1 is found"],
      ["the (R)-isomer of the ligand", "the (S)-isomer of the ligand"],
      ["the D-form of the ligand", "the L-form of the ligand"],
      ["the cis isomer of the ligand", "the trans isomer of the ligand"],
      ["a density of 10 cm² at rest", "a density of 10 cm⁻² at rest"],
      ["a density of 10 cm2 at rest", "a density of 10 cm-2 at rest"],
      ["a range of 5-10 nm in width", "a range of 5-16 nm in width"],
      ["films of 5 ± 2 nm in width", "films of 5 + 2 nm in width"],
      ["more than > 5 nm in width", "more than < 5 nm in width"],
      ["the Pt film grows in air", "the pt film grows in air"],
      ["the σ orbital of the film", "the σ* orbital of the film"],
      ["CO on the bare film", "*CO on the bare film"],
      ["½ of the film is lost", "12 of the film is lost"],
      ["with 5 μm of oxide on top", "with 5 mm of oxide on top"],
      ["with 5 mW of power on top", "with 5 MW of power on top"],
      ["催化剂在空气中稳定", "催化剂在空气中不稳定"],
      ["反应的可逆过程很慢", "反应的不可逆过程很慢"],
      ["产物中有定形碳存在", "产物中无定形碳存在"],
      ["该过程的线性响应明显", "该过程的非线性响应明显"],
      ["温度为300K时的产率", "温度为350K时的产率"],
    ],
  },
  "a quote that ends inside a number, a word or a denial": {
    verdict: "differs",
    cases: [
      ["2.5 eV above the edge", "It lies −2.5 eV above the edge."],
      ["2.5 eV above the edge", "It lies $-2.5$ eV above the edge."],
      ["2.5 eV above the edge", "It lies − 2.5 eV above the edge."],
      ["2.5 eV above the edge", "It lies ±2.5 eV above the edge."],
      ["2.5 eV above the edge", "It lies 1.5–2.5 eV above the edge."],
      ["2.5 eV above the edge", "It lies > 2.5 eV above the edge."],
      ["5 eV above the edge", "It lies 2.5 eV above the edge."],
      ["−2.5 eV above the edge", "It lies 1.5−2.5 eV above the edge."],
      ["a density of 10", "a density of 10¹⁹ per cube"],
      ["a density of 10", "a density of $10^{19}$ per cube"],
      ["a density of 1.2", "a density of 1.2 × 10⁵ per cube"],
      ["a density of 5", "a density of 5.2 per cube"],
      ["a density of 5.2", "a density of 5.2 ± 0.3 per cube"],
      ["a density of 1.234", "a density of 1.234(5) per cube"],
      ["a share of 50", "a share of 50% per cube"],
      ["a share of 50", "a share of 50 % per cube"],
      ["a range from 5", "a range from 5–10 nm"],
      ["in units of cm", "in units of cm⁻¹ here"],
      ["it holds Na", "it holds Na⁺ ions"],
      ["it holds OH", "it holds OH⁻ ions"],
      ["it holds OH", "it holds OH- ions"],
      ["C signal of the film", "the ¹³C signal of the film"],
      ["symmetric dimers on top", "the asymmetric dimers on top"],
      ["organic salts are used", "inorganic salts are used"],
      ["stable films on top", "non-stable films on top"],
      ["stable films on top", "there are not stable films on top"],
      ["the film is reconstruct", "the film is reconstructed"],
      ["the film is recon", "the film is recon-\nstructed"],
      ["稳定的催化剂", "这是不稳定的催化剂"],
      ["定形碳的含量", "无定形碳的含量"],
      ["线性响应明显", "非线性响应明显"],
      ["饱和的溶液", "未饱和的溶液"],
      ["稳定的催化剂", "这是稳定的催化剂。"],
      ["2 of the oxide", "the CO₂ of the oxide"],
      ["author", "the author's film"],
      ["the film", "the film[12] is thin"],
    ],
  },
  "a quote that starts or ends at a word broken over two lines": {
    verdict: "differs",
    cases: [
      ["stable amorphous layer", "It is a non-\nstable amorphous layer."],
      ["stable above 900 K", "It is un-\nstable above 900 K."],
      ["symmetric dimers form", "Then a-\nsymmetric dimers form."],
      ["organic salts dissolve", "All in-\norganic salts dissolve."],
      ["structed at 420 C", "They were recon-\nstructed at 420 C."],
      ["They were recon-", "They were recon-\nstructed at 420 C."],
      ["They were recon", "They were recon-\nstructed at 420 C."],
      ["stable amorphous layer", "It is a non- stable amorphous layer."],
      ["GaAs layers grow", "Then n-\nGaAs layers grow."],
    ],
  },
  "a quote that stops at a formula, a spaced number or a denial": {
    verdict: "differs",
    cases: [
      ["5 nm of oxide", "It has $\\sim$ 5 nm of oxide."],
      ["5 nm of oxide", "It has $\\geq$ 5 nm of oxide."],
      ["5 nm of oxide", "It has $<$ 5 nm of oxide."],
      ["5 eV above it", "It lies $-$ 5 eV above it."],
      ["a gap of 2.5", "a gap of 2.5 $\\pm$ 0.1 eV"],
      ["a gap of 2.5", "a gap of 2.5 $\\times$ 10³ eV"],
      ["a density of 10", "a density of 10 $^{19}$ per cube"],
      ["a density of 10", "a density of 10 19 cm-3"],
      ["a total of 10", "a total of 10 000 atoms"],
      ["332 cm-1 is strong", "The band at 1 332 cm-1 is strong."],
      ["5 nm of oxide", "It has .5 nm of oxide."],
      ["dissolve in water", "They cannot dissolve in water."],
      ["dissolve in water", "They can't dissolve in water."],
      ["stable in air", "It isn’t stable in air."],
      ["stable in air", "It is *not* stable in air."],
      ["观察到重构", "实验没有 观察到重构。"],
    ],
  },
  "a denial that the quote leaves out": {
    verdict: "differs",
    cases: [
      [
        "is stable in air and not soluble",
        "The film is not stable in air and not soluble.",
      ],
      ["该结构稳定，也不溶于水", "该结构不稳定，也不溶于水。"],
    ],
  },
  "another sentence": {
    verdict: "none",
    cases: [
      [
        "the film dissolved in boiling acid within minutes",
        "The clean surface relaxes into dimers at 300 K.",
      ],
      ["催化剂在酸中很快溶解", "表面在低温下重构为二聚体结构"],
    ],
  },
};

/** A quote with a wrong word, and what the answer has to point at. */
export const WRONG_WORDS: readonly {
  readonly quote: string;
  readonly source: string;
  readonly added: readonly string[];
  readonly missing: readonly string[];
  readonly sentence: string;
}[] = [
  {
    // The heading has words of the sentence, so its pieces count twice.
    quote:
      "Evaluation in retrosynthesis is largely constrained by three realities.",
    source:
      "Pitfalls and Best Practice for Retrosynthesis Evaluation\n\nEvaluation in retrosynthesis is largely constrained by two realities. First, a route is long.",
    added: ["three"],
    missing: ["two"],
    sentence:
      "Evaluation in retrosynthesis is largely constrained by two realities.",
  },
  {
    // The next sentence begins with a small letter; it is still not meant.
    quote:
      "Evaluation in retrosynthesis is largely constrained by three realities.",
    source:
      "Retrosynthesis Evaluation\n\nEvaluation in retrosynthesis is largely constrained by two realities. pH is one.",
    added: ["three"],
    missing: ["two"],
    sentence:
      "Evaluation in retrosynthesis is largely constrained by two realities. pH is one.",
  },
  {
    quote: "Growth of the films stops at 700 K.",
    source: "## Growth of the films\nGrowth of the films stops at 600 K.",
    added: ["700"],
    missing: ["600"],
    sentence: "Growth of the films stops at 600 K.",
  },
  {
    quote: "催化剂在空气中不稳定。",
    source: "催化剂在空气中\n\n催化剂在空气中很稳定。",
    added: ["不"],
    missing: ["很"],
    sentence: "催化剂在空气中很稳定。",
  },
];
