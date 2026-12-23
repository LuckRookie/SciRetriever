import type { WritingTemplate } from "@sciretriever/contracts";

const SPECIAL: Readonly<Record<string, string>> = {
  "\\": "\\textbackslash{}",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
};
const latex = (text: string): string =>
  text
    .replace(/\s+/gu, " ")
    .replace(/[\\~^&%$#_{}]/gu, (c) => SPECIAL[c] ?? `\\${c}`);

const article = (input: {
  readonly documentClass: string;
  readonly title: string;
  readonly introduction: string;
  readonly methods: string;
  readonly results: string;
  readonly conclusion: string;
}) => `\\documentclass{${input.documentClass}}
\\usepackage{amsmath}
\\usepackage{graphicx}

\\title{${input.title}}
\\author{}
\\date{}

\\begin{document}
\\maketitle

\\begin{abstract}

\\end{abstract}

\\section{${input.introduction}}

\\section{${input.methods}}

\\section{${input.results}}

\\section{${input.conclusion}}

\\bibliographystyle{unsrt}
\\bibliography{refs}

\\end{document}
`;

/** The files a new manuscript starts with. */
export function templateFiles(
  template: WritingTemplate,
  title: string,
): readonly { readonly path: string; readonly text: string }[] {
  if (template === "blank")
    return [
      {
        path: "main.tex",
        text: "\\documentclass{article}\n\n\\begin{document}\n\n\\end{document}\n",
      },
    ];
  const text =
    template === "article-en"
      ? article({
          documentClass: "article",
          title: latex(title),
          introduction: "Introduction",
          methods: "Methods",
          results: "Results and discussion",
          conclusion: "Conclusion",
        })
      : article({
          documentClass: "ctexart",
          title: latex(title),
          introduction: "引言",
          methods: "方法",
          results: "结果与讨论",
          conclusion: "结论",
        });
  return [
    { path: "main.tex", text },
    { path: "refs.bib", text: "" },
  ];
}
