import { describe, expect, it } from "vitest";
import { chooseEngine } from "../src/writing/compile/engine.js";
import { readLogs } from "../src/writing/compile/log.js";
import { parseBoxes, parsePlace } from "../src/writing/compile/synctex.js";

// Lines as TeX Live 2023 writes them with -file-line-error and
// max_print_line=10000 (see writing/compile/index.ts).
const START = "(./main.tex\nLaTeX2e <2023-11-01> patch level 1\n";
const read = (
  log: string,
  files: Record<string, string | null> = { "main.tex": "" },
  bibliography = "",
  mainFile = "main.tex",
) =>
  readLogs(
    { log: START + log, bibliography },
    { mainFile, files: new Map(Object.entries(files)) },
  );
const places = (reading: ReturnType<typeof read>) =>
  reading.problems.map(({ file, line }) => [file, line]);

describe("the engine a manuscript asks for", () => {
  const choose = (files: Record<string, string>, main = "main.tex") =>
    chooseEngine(main, new Map(Object.entries(files)));

  it("follows `% !TEX program` in the first 20 lines only", () => {
    const main = "\\documentclass{ctexart}\n";
    expect(choose({ "main.tex": `% !TEX program = lualatex\n${main}` })).toBe(
      "lualatex",
    );
    expect(choose({ "main.tex": `%!TeX TS-program=pdfLaTeX\n${main}` })).toBe(
      "pdflatex",
    );
    expect(
      choose({ "main.tex": `${"\n".repeat(20)}% !TEX program = lualatex\n` }),
    ).toBe("pdflatex");
  });

  it("takes XeLaTeX for packages that need it, wherever they are loaded", () => {
    expect(choose({ "main.tex": "\\usepackage[a4paper]{geometry}" })).toBe(
      "pdflatex",
    );
    expect(choose({ "main.tex": "\\usepackage[x]{amsmath,\n ctex}" })).toBe(
      "xelatex",
    );
    expect(
      choose({ "main.tex": "\\input{pre}", "pre.tex": "\\usepackage{xeCJK}" }),
    ).toBe("xelatex");
    expect(
      choose(
        {
          "paper/main.tex": "\\documentclass{thesis}",
          "paper/thesis.cls": "\\LoadClass[a4paper]{ctexbook}",
        },
        "paper/main.tex",
      ),
    ).toBe("xelatex");
  });

  it("does not count what is commented out", () => {
    expect(
      choose({ "main.tex": "% \\usepackage{ctex}\n100\\% % {ctex}" }),
    ).toBe("pdflatex");
    expect(choose({ "main.tex": "100\\% \\usepackage{fontspec}" })).toBe(
      "xelatex",
    );
  });
});

describe("the TeX log", () => {
  it("places errors in nested files with Chinese names and parentheses", () => {
    const { problems } = read(
      `(./章节/第一章.tex
./章节/第一章.tex:1: Undefined control sequence.
l.1 text $x \\foo
                $
The control sequence at the end of the top line
of your error message was never \\def'ed. (

) (./sub (one).tex
Overfull \\hbox (12.5pt too wide) in paragraph at lines 3--4
\\OT1/cmr/m/n/10 text ) ) (
 []

)
Overfull \\hbox (416.1119pt too wide) detected at line 8
 []

`,
      { "main.tex": "", "章节/第一章.tex": "", "sub (one).tex": "" },
    );
    expect(problems).toEqual([
      {
        severity: "error",
        file: "章节/第一章.tex",
        line: 1,
        message: expect.stringContaining("\\foo 没有定义") as string,
        original: "Undefined control sequence.\nl.1 text $x \\foo",
      },
      expect.objectContaining({ file: "sub (one).tex", line: 3 }),
      expect.objectContaining({
        severity: "warning",
        file: "main.tex",
        line: 8,
        message: "这里的内容超出版心右边 416.1 点。",
      }),
    ]);
  });

  it("takes a system package's error back to the line that loads it", () => {
    const reading = read(
      `(/usr/share/texlive/texmf-dist/tex/latex/geometry/geometry.sty
/usr/share/texlive/texmf-dist/tex/latex/geometry/geometry.sty:1005: Package keyval Error: nosuchopt undefined.

See the keyval package documentation for explanation.
Type  H <return>  for immediate help.

l.1005 \\ProcessOptionsKV[p]{Gm}

Try typing  <return>  to proceed.

)`,
      {
        "main.tex":
          "\\documentclass{article}\n\\usepackage[nosuchopt]{geometry}",
      },
    );
    expect(places(reading)).toEqual([["main.tex", 2]]);
    expect(
      places(read("/usr/share/x.sty:3: Package x Error: y.\n\nl.3 z\n\n")),
    ).toEqual([[null, null]]);
  });

  it("names the missing package's own line, without what follows from it", () => {
    const { problems } = read(
      `! LaTeX Error: File \`nosuch.sty' not found.

Type X to quit or <RETURN> to proceed,
or enter new name. (Default extension: sty)

Enter file name:
./main.tex:4: Emergency stop.
<read *>

l.4 \\begin
          {document}^^M
*** (cannot \\read from terminal in nonstop modes)

./main.tex:4:  ==> Fatal error occurred, no output PDF file produced!`,
      {
        "main.tex":
          "\\documentclass{article}\n% nosuch\n\\usepackage{nosuch}\n",
      },
    );
    expect(problems).toEqual([
      expect.objectContaining({
        file: "main.tex",
        line: 3,
        message: expect.stringContaining("找不到宏包 nosuch") as string,
      }),
    ]);
  });

  it("finds an argument left open to the end of the file", () => {
    const reading = read(
      `)
Runaway argument?
{abc \\par next par \\end {document}
! File ended while scanning use of \\textbf .
<inserted text>
                \\par
<*> ./main.tex

I suspect you have forgotten a \`}'

! Emergency stop.
<*> ./main.tex
`,
      {
        "main.tex": "\\begin{document}\n\\textbf{ok}\n\\textbf{abc\n\nnext par",
      },
    );
    expect(places(reading)).toEqual([["main.tex", 3]]);
    // Its second argument, over the end of the line.
    expect(
      places(
        read(
          `)
Runaway argument?
{2 outside This sample document demonstrates proper use of REV\\TeX \\ETC.
! File ended while scanning use of \\frac .
<inserted text>
                \\par
<*> ./main.tex

`,
          {
            "main.tex":
              "It is {2 outside of it.\n% {2 outside\nA \\frac{1}{2 outside\nThis sample document demonstrates\n",
          },
        ),
      ),
    ).toEqual([["main.tex", 3]]);
  });

  it("says each problem once, and undefined citations only without errors", () => {
    const warning =
        "LaTeX Warning: Citation `x' on page 1 undefined on input line 5.\n\n",
      error =
        "./main.tex:7: Missing $ inserted.\n<inserted text>\nl.7 a_\n\n\n";
    expect(read(warning + warning).problems).toEqual([
      expect.objectContaining({
        severity: "warning",
        file: "main.tex",
        line: 5,
        message: expect.stringContaining("引用键 x") as string,
      }),
    ]);
    expect(read(warning + error + error).problems).toEqual([
      expect.objectContaining({ severity: "error", line: 7 }),
    ]);
  });

  it("keeps package warnings whole and leaves out what a rerun settles", () => {
    const { problems } = read(
      `Package hyperref Warning: Token not allowed in a PDF string (Unicode):
(hyperref)                removing \`math shift' on input line 6.

Package rerunfilecheck Warning: File \`main.out' has changed.
(rerunfilecheck)                Rerun to get outlines right

LaTeX Warning: There were undefined references.

LaTeX Warning: Label \`a' multiply defined.

`,
      { "main.tex": "\\label{a}\ntext\n\\label{a}" },
    );
    expect(problems).toEqual([
      expect.objectContaining({
        line: 6,
        message: null,
        original:
          "Package hyperref Warning: Token not allowed in a PDF string (Unicode): removing `math shift' on input line 6.",
      }),
      expect.objectContaining({ file: "main.tex", line: 3 }),
    ]);
  });

  it("tells an error in a file that an earlier compile generated", () => {
    const log = `(./main.toc
./main.toc:1: Undefined control sequence.
l.1 \\contentsline {section}{A \\mine
                                     }{1}{}

)`;
    const reading = read(log, { "main.tex": "a\n\\tableofcontents" });
    expect(reading.generatedFileFailed).toBe(true);
    expect(places(reading)).toEqual([["main.tex", 2]]);
    expect(
      read(log, { "main.tex": "", "main.toc": null }).generatedFileFailed,
    ).toBe(false);
  });

  it("reads names from the main file's own folder", () => {
    const reading = read(
      "(../fig/a.tex\n../fig/a.tex:2: Missing $ inserted.\nl.2 a_\n\n)",
      { "paper/main.tex": "", "fig/a.tex": "" },
      "",
      "paper/main.tex",
    );
    expect(places(reading)).toEqual([["fig/a.tex", 2]]);
  });
});

it.each([
  ["Too many }'s.", "多了一个 }"],
  ["Extra }, or forgotten $.", "花括号不成对"],
  ["LaTeX Error: Environment nosuch undefined.", "环境 nosuch 没有定义"],
  ["LaTeX Error: Environment align* undefined.", "\\usepackage{amsmath}"],
  [
    "LaTeX Error: \\begin{center} on input line 3 ended by \\end{document}.",
    "第 3 行的 \\begin{center} 没有用 \\end{center} 结束",
  ],
  [
    "LaTeX Error: \\begin{document} ended by \\end{enumerate}.",
    "\\end{enumerate} 前面没有对应的",
  ],
  ["LaTeX Error: File `fig/a.png' not found.", "找不到图片 fig/a.png"],
  ["LaTeX Error: File `part.tex' not found.", "找不到文件 part.tex"],
  ["LaTeX Error: Missing \\begin{document}.", "\\begin{document} 之前"],
  ["LaTeX Error: Unicode character 中 (U+4E2D)", "改用 XeLaTeX"],
  ["Extra alignment tab has been changed to \\cr.", "列数超过了"],
  ["Misplaced alignment tab character &.", "写 \\&"],
  ["Double superscript.", "两个上标"],
  ["LaTeX Error: Command \\foo already defined.", "\\foo 已经有了"],
  ["LaTeX Error: Something's wrong--perhaps a missing \\item.", "缺 \\item"],
  ["LaTeX Error: Option clash for package xcolor.", "xcolor 被载入了两次"],
  ['Package fontspec Error: The font "Nope" cannot be found.', "没有字体 Nope"],
  ["LaTeX Error: Bad math environment delimiter.", null],
])("explains %s", (original, message) => {
  const [problem] = read(`./main.tex:3: ${original}\n\nl.3 x\n\n`).problems;
  expect(problem?.message ?? null).toEqual(
    message === null ? null : expect.stringContaining(message),
  );
});

it.each([
  ["\\si", "siunitx"],
  ["\\includegraphics", "graphicx"],
  ["\\ce", "mhchem"],
  ["\\mathbb", "amssymb"],
])("says where %s comes from", (command, name) => {
  const [problem] = read(
    `./main.tex:3: Undefined control sequence.\nl.3 x ${command}\n     {y}\n`,
  ).problems;
  expect(problem?.message).toContain(`命令 ${command} 没有定义`);
  expect(problem?.message).toContain(`\\usepackage{${name}}`);
});

it("warns of characters the font does not have", () => {
  const line =
    "Missing character: There is no 能 (U+80FD) in font [lmroman10-regular]:!\n";
  expect(read(line + line).problems).toEqual([
    expect.objectContaining({
      severity: "warning",
      message: expect.stringContaining("“能”不在所用的字体里") as string,
    }),
  ]);
});

describe("the bibliography log", () => {
  it("reads BibTeX's errors and not its warnings", () => {
    const { problems } = read(
      "",
      { "main.tex": "\\bibliographystyle{nostyle}", "refs.bib": "" },
      `I couldn't open style file nostyle.bst
---line 3 of file main.aux
 : \\bibstyle{nostyle
I'm skipping whatever remains of this command
I was expecting a \`,' or a \`}'---line 3 of file refs.bib
 :  author={X},
Repeated entry---line 6 of file refs.bib
Warning--empty author in a
I found no style file---while reading file main.aux
(There were 4 error messages)`,
    );
    expect(
      problems.map(({ file, line, message }) => [file, line, message]),
    ).toEqual([
      ["main.tex", 1, expect.stringContaining("书目样式 nostyle.bst")],
      ["refs.bib", 3, expect.stringContaining("字段之间要有逗号")],
      ["refs.bib", 6, expect.stringContaining("出现了两次")],
    ]);
  });

  it("reads Biber's errors", () => {
    const { problems } = read(
      "",
      { "main.tex": "", "refs.bib": "" },
      `[122] bibtex.pm:1519> INFO - Found BibTeX data source 'refs.bib'
[123] Utils.pm:399> ERROR - BibTeX subsystem: /tmp/biber_tmp_1YSG/8fe_1.utf8, line 1, syntax error: found "year", expected end of entry
[123] Biber.pm:136> INFO - ERRORS: 1`,
    );
    expect(problems).toEqual([
      {
        severity: "error",
        file: "refs.bib",
        line: 1,
        message: expect.stringContaining("字段之间要有逗号") as string,
        original: 'syntax error: found "year", expected end of entry',
      },
    ]);
  });
});

describe("SyncTeX's answers", () => {
  it("turns records into boxes from the page's top left, each once", () => {
    const record =
      "Page:2\nx:174.4\ny:134.7\nh:133.5\nv:134.5\nW:343.5\nH:7.5\nbefore:\noffset:-1\nmiddle:\nafter:\n";
    expect(
      parseBoxes(`SyncTeX result begin\nOutput:/s/out.pdf\n${record}${record}`),
    ).toEqual([{ page: 2, x: 133.5, y: 127, width: 343.5, height: 7.5 }]);
  });

  it("gives a place only inside the manuscript", () => {
    const answer = (input: string) =>
      parsePlace(`Output:/s/out.pdf\nInput:${input}\nLine:3\nColumn:-1\n`);
    expect(answer("/w/paper/../章节/第 一章.tex")).toEqual({
      file: "章节/第 一章.tex",
      line: 3,
    });
    expect(answer("/usr/share/texlive/a.sty")).toBeNull();
    expect(parsePlace("SyncTeX result end")).toBeNull();
  });
});
