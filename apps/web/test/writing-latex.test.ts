import { expect, it } from "vitest";
import {
  bibEntries,
  bibliographyFile,
  citingAt,
  headings,
  paperStart,
} from "../src/app/features/writing/latex.js";

const citing = (marked: string) => {
  const head = marked.indexOf("|"),
    text = marked.replace("|", "");
  return citingAt((from, to) => text.slice(from, to), head, text.length);
};

it("opens at the paper, past what sets LaTeX up", () => {
  const start = (text: string) => text.slice(paperStart(text)).split("\n")[0];
  const setup =
    "\\documentclass{article}\n\\usepackage{titlesec}\n\\titleformat{\\section}{}{}{0pt}{}\n% \\title{old}\n";
  expect(start(`${setup}\\title{Edges}\n\\begin{document}\n`)).toBe(
    "\\title{Edges}",
  );
  expect(start(`${setup}\\begin{document}\n\\section*{One}\nx`)).toBe(
    "\\section*{One}",
  );
  expect(start(`${setup}\\begin{document}\n\\input{body}\n`)).toBe(
    "\\begin{document}",
  );
  expect(start("Only words.")).toBe("Only words.");
});

it("finds the citation the cursor is in, and nothing outside one", () => {
  expect(citing("a \\citep[see][]{Son2006, edge st|ate}, b")).toMatchObject({
    words: "edge state",
    closed: true,
  });
  expect(citing("a \\cite{edge|\nthe next line, with a comma")).toMatchObject({
    words: "edge",
    closed: false,
  });
  expect(citing("a \\cite{Son2006} b|")).toBeNull();
  expect(citing("a \\ref{fig|}")).toBeNull();
});

it("reads the outline, without what is commented out", () => {
  expect(
    headings(
      "\\section{One \\emph{big} step}\n% \\section{Gone}\n\\subsection*[s]{Two}\n",
    ).map(({ title, level }) => [title, level]),
  ).toEqual([
    ["One big step", 0],
    ["Two", 1],
  ]);
  // As the sample of the American Physical Society has them.
  const sample =
    "\\verb+\\section{#1}+ sets\n\\begin{verbatim}\n\\section{}\n\\end{verbatim}\n\\section{\\label{sec:a}First:\\protect\\\\ The line}\n";
  expect(headings(sample)).toEqual([
    { title: "First: The line", level: 0, at: sample.lastIndexOf("\\section") },
  ]);
});

it("reads the references a manuscript has, by surname", () => {
  const [one, two] = bibEntries(
    `@article{Son2006, title={Energy {Gaps}}, author={Young-Woo Son and {de Boer}, Jan and {The ATLAS Group}}, year=2006, doi={https://doi.org/10.1/A}}\n@string{x = "y"}\n@book{B, title="A Book", author="H{\\'e}l{\\\`e}ne Feldner"}`,
  );
  expect(one).toMatchObject({
    key: "Son2006",
    title: "Energy Gaps",
    authors: ["Son", "de Boer", "The ATLAS Group"],
    year: "2006",
    doi: "10.1/a",
  });
  expect(two).toMatchObject({ key: "B", authors: ["Feldner"] });
  expect(bibliographyFile("% \\bibliography{no}\n\\bibliography{refs,b}")).toBe(
    "refs.bib",
  );
});
