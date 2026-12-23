import type {
  WritingCiteResult,
  WritingManuscript,
} from "@sciretriever/contracts";
import { describe, expect, it } from "vitest";
import { planCitation } from "../src/writing/citations.js";
import { countCitations, mainFile } from "../src/writing/latex.js";
import { mapLine } from "../src/writing/lines.js";
import { startWriting } from "./writing-fixture.js";

const key = (bibtex: string, bib = "") =>
  planCitation(bibtex, [{ path: "refs.bib", text: bib }])?.key ?? null;
const entry = (author: string, more = "") =>
  `@article{x, author = {${author}}, year = 2006, title = {On a New Thing}${more}}`;

describe("citation keys", () => {
  it.each([
    ["Young-Woo Son and Marvin L. Cohen", "Son2006"],
    ["Son, Young-Woo and Cohen, Marvin", "Son2006"],
    ['Schr{\\"o}dinger, Erwin', "Schrodinger2006"],
    ['Erwin Schr\\"{o}dinger', "Schrodinger2006"],
    ["Müller, Jörg", "Muller2006"],
    ["Paweł Łoś", "Los2006"],
    ['S{\\o}ren Kierkegaard and A {\\AA}ngstr{\\"o}m', "Kierkegaard2006"],
    ["O'Brien, Pat", "OBrien2006"],
    ["张三 and 李四", "Zhang2006"],
    ["欧阳锋", "Ouyang2006"],
    ["{IEEE Standards and Practice}", "IEEEStandardsandPractice2006"],
    // A surname the table does not have: the title stands in for it.
    ["𠮷田", "New2006"],
    ["", "New2006"],
  ])("%s → %s", (author, expected) => {
    expect(key(entry(author))).toBe(expected);
  });

  it("go on with letters when another paper has the key", () => {
    let bib = "";
    const keys = [];
    for (const doi of ["10.1/a", "10.1/b", "10.1/c"]) {
      const plan = planCitation(entry("Son, Y", `, doi = {${doi}}`), [
        { path: "refs.bib", text: bib },
      ])!;
      keys.push(plan.key);
      if ("text" in plan) bib += plan.text;
    }
    expect(keys).toEqual(["Son2006", "Son2006a", "Son2006b"]);
    // To BibTeX the case of a key makes no difference.
    expect(key(entry("Son, Y"), "@book{son2006, title={Other}}")).toBe(
      "Son2006a",
    );
  });

  it("know a paper by its DOI however it is written, else by title and year", () => {
    const bib =
      '% mine\n@string{j = "J"}\n@Article(old, doi = "https://doi.org/10.1103/PhysRevLett.97.216803", journal = j # { B}, title = {{Edge} states},)\n' +
      "@misc{plain, title = {{\\'E}tude of {G}raphene}, date = {2006-05}}";
    const same = (more: string) =>
      key(`@article{new, year = {2006}, ${more}}`, bib);
    expect(same("doi = {10.1103/physrevlett.97.216803}")).toBe("old");
    expect(same("doi = {doi:10.1103/PHYSREVLETT.97.216803}")).toBe("old");
    expect(
      same("doi = {http://dx.doi.org/10.1103/PhysRevLett.97.216803}"),
    ).toBe("old");
    expect(same("title = {Etude of graphene}")).toBe("plain");
    expect(same("title = {Etude of graphene}, doi = {10.1/other}")).toBe(
      "Etude2006",
    );
    expect(
      key("@article{new, title = {Etude of graphene}, year = 2007}", bib),
    ).toBe("Etude2007");
  });

  it("are not made for what BibTeX could not read", () => {
    for (const bad of [
      "",
      "not bibtex",
      "@article{a, title = {T}",
      "@article{a, title = {5 \\{ T}}",
      "@article{a, title = {T}} @article{b, title = {U}}",
      "@article{a, title = {T}} \\input{x}",
      "@comment{a}",
    ])
      expect(key(bad)).toBeNull();
  });
});

describe("citing", () => {
  it("writes the entry where the manuscript keeps its bibliography", async () => {
    const writing = await startWriting();
    try {
      const ann = writing.account("Ann");
      const { manuscript_id: id, files } = await ann.create();
      const cite = async (bibtex: string) =>
        (await ann.call("POST", `manuscripts/${id}/cite`, { bibtex }))
          .json as WritingCiteResult;
      expect(await cite(entry("Son, Y"))).toEqual({
        key: "Son2006",
        added: true,
        bib_file: "refs.bib",
      });
      const page = await ann.open(id).ready("refs.bib");
      expect(page.text("refs.bib").toString()).toBe(
        entry("Son, Y").replace("{x,", "{Son2006,") + "\n",
      );
      expect(await cite(entry("Son, Y"))).toEqual({
        key: "Son2006",
        added: false,
        bib_file: "refs.bib",
      });

      const main = page.text("main.tex");
      main.insert(
        main.toString().indexOf("\\end"),
        "% \\bibliography{no}\n\\bibliography{lib/own,refs}\n",
      );
      await page.allSaved();
      expect(await cite("@misc{y, title={Second}}")).toEqual({
        key: "Second",
        added: true,
        bib_file: "lib/own.bib",
      });
      expect(await cite("@misc{y, title={Third}}")).toMatchObject({
        bib_file: "lib/own.bib",
      });
      await page.ready("lib/own.bib");
      await expect
        .poll(() => page.text("lib/own.bib").toString())
        .toBe("@misc{Second, title={Second}}\n\n@misc{Third, title={Third}}\n");
      const refused = await ann.call("POST", `manuscripts/${id}/cite`, {
        bibtex: "x",
      });
      expect(refused.json).toEqual({ code: "writing-citation-invalid" });
      const now = (await ann.call("GET", `manuscripts/${id}`))
        .json as WritingManuscript;
      expect(now.files).toHaveLength(files.length + 2);
    } finally {
      await writing.close();
    }
  });
});

const tex = (path: string, text: string) =>
  ({ file_id: path, path, kind: "text", text }) as const;
const whole = "\\documentclass{article}\n\\begin{document}\n";

it("finds the main file", () => {
  const files = [
    tex("a/main.tex", whole),
    tex("paper.tex", whole),
    tex("part.tex", "\\section{A}"),
    tex("off.tex", "% \\documentclass{a}\n\\begin{document}"),
  ];
  expect(mainFile(files, null)?.path).toBe("paper.tex");
  expect(
    mainFile([...files, tex("z/x.tex", whole), tex("main.tex", whole)], null)
      ?.path,
  ).toBe("main.tex");
  expect(mainFile(files, "part.tex")?.path).toBe("part.tex");
  expect(mainFile(files, "deleted")?.path).toBe("paper.tex");
  expect(mainFile(files.slice(2), null)).toBeNull();
});

it("counts papers cited, and keys that no bibliography has", () => {
  const files = [
    tex(
      "main.tex",
      "\\cite{a, b} \\citep[see][p. 3]{c} \\autocite*{a} \\nocite{*} % \\cite{no}\n\\citestyle{nature} 5\\% \\Citet{d}",
    ),
    tex("refs.bib", "@article{A, title={x}}\n@book(c, title={y})"),
    tex("part.tex", "\\bibitem[{Son et~al.(2006)Son}]{d}"),
  ];
  expect(countCitations(files)).toEqual({ cited: 4, missing: 1 });
});

it("follows a line through later edits", () => {
  const before = "a\nb\nc\nd\ne\nf\ng";
  const lines = (to: string) =>
    [1, 2, 3, 4, 5, 6, 7].map((line) => mapLine(before, to, line));
  expect(lines(before)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(lines("new\na\nb\nc\nd\ne\nf\ng")).toEqual([2, 3, 4, 5, 6, 7, 8]);
  expect(lines("a\nB\nc\nx\ny\nd\ne\nF\ng")).toEqual([1, 2, 3, 6, 7, 8, 9]);
  expect(lines("a\ng")).toEqual([1, 1, 1, 1, 1, 1, 2]);
  expect(mapLine(before, "", 5)).toBe(1);
});
