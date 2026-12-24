type Saying = readonly [
  RegExp,
  (match: readonly string[], culprit: string | null) => string | null,
];

const HAN = /\p{Script=Han}/u;
const IMAGE = /\.(?:pdf|png|jpe?g|eps|svg)$/iu;

/** Where the commonest commands and environments that a preamble forgets come from. */
const PACKAGES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    siunitx: "\\SI \\si \\SIrange \\num \\qty \\unit \\ohm",
    graphicx: "\\includegraphics \\resizebox \\scalebox \\rotatebox",
    hyperref: "\\url \\href \\autoref",
    booktabs: "\\toprule \\midrule \\bottomrule \\cmidrule",
    amsmath:
      "\\text \\eqref \\dfrac \\tfrac \\binom \\boldsymbol \\DeclareMathOperator align gather multline split cases matrix pmatrix bmatrix",
    amssymb: "\\mathbb \\mathfrak \\lesssim \\gtrsim",
    mhchem: "\\ce",
    natbib: "\\citep \\citet",
    xcolor: "\\textcolor \\definecolor",
    cleveref: "\\cref \\Cref",
    multirow: "\\multirow",
    bm: "\\bm",
    tikz: "\\tikz tikzpicture",
    listings: "\\lstinline lstlisting",
    subcaption: "\\subcaption subfigure",
    tabularx: "tabularx",
    longtable: "longtable",
  }).flatMap(([name, all]) => all.split(" ").map((one) => [one, name])),
);
const whence = (name: string): string => {
  const found = PACKAGES.get(name.replace(/\*$/u, ""));
  return found
    ? `它通常来自宏包 ${found}：在导言区加 \\usepackage{${found}}；不是这个意思就检查拼写。`
    : "检查拼写；它来自某个宏包时，在导言区用 \\usepackage 载入。";
};

/** Only what is certain from LaTeX's words: what is wrong, and what to change. */
const SAYINGS: readonly Saying[] = [
  [
    /^Undefined control sequence/u,
    (_, command) => command && `命令 ${command} 没有定义。${whence(command)}`,
  ],
  [
    /^Missing \$ inserted/u,
    () =>
      "这里缺 $，或数学符号写在了公式外面。检查附近的 $ 是否成对；正文里的下划线写成 \\_。",
  ],
  [/^Too many \}'s/u, () => "多了一个 }。删掉它，或补上前面缺的 {。"],
  [
    /^(?:Missing [{}] inserted|Extra \}, or forgotten)/u,
    () => "花括号不成对。检查这一行和前面几行的 { 与 }。",
  ],
  [
    /^File ended while scanning use of (\\\S+?) ?\./u,
    ([, command]) =>
      command!.includes("@")
        ? "有一个 { 直到文件结尾都没有关上。补上缺的 }。"
        : `${command} 后面的 { 直到文件结尾都没有关上。补上缺的 }。`,
  ],
  [
    /^Paragraph ended before (\\\S+?) ?was complete/u,
    ([, command]) =>
      `${command} 的内容里出现了空行。补上缺的 }，或删掉里面的空行。`,
  ],
  [
    /Environment (\S+) undefined/u,
    ([, name]) => `环境 ${name} 没有定义。${whence(name!)}`,
  ],
  [
    /\\begin\{(.+?)\}(?: on input line (\d+))? ended by \\end\{(.+?)\}/u,
    ([, begun, line, ended]) =>
      begun === "document"
        ? `\\end{${ended}} 前面没有对应的 \\begin{${ended}}。`
        : `${line ? `第 ${line} 行的 ` : ""}\\begin{${begun}} 没有用 \\end{${begun}} 结束，先遇到了 \\end{${ended}}。`,
  ],
  [
    /File `(.+?)' not found/u,
    ([, name]) =>
      name!.endsWith(".sty")
        ? `找不到宏包 ${name!.slice(0, -4)}：服务器上没有装，稿件里也没有。检查名字，或把 ${name} 传进稿件。`
        : name!.endsWith(".cls")
          ? `找不到文档类 ${name!.slice(0, -4)}：服务器上没有装，稿件里也没有。检查名字，或把 ${name} 传进稿件。`
          : IMAGE.test(name!) || !/\.\w+$/u.test(name!)
            ? `找不到图片 ${name}。检查文件名与文件夹，大小写也要一致。`
            : `找不到文件 ${name}。检查文件名与文件夹，大小写也要一致。`,
  ],
  [
    /Missing \\begin\{document\}/u,
    () =>
      "\\begin{document} 之前出现了正文文字。把文字移到它后面，或检查这一行的命令是否写错。",
  ],
  [
    /Label `(.+)' multiply defined/u,
    ([, name]) => `标签 ${name} 用了不止一次。给其中一处换个名字。`,
  ],
  [
    /Unicode character (.+?) \(U\+/u,
    ([, character]) =>
      HAN.test(character!)
        ? `pdfLaTeX 排不出中文“${character}”。编译引擎改用 XeLaTeX，并在导言区加 \\usepackage{ctex}。`
        : `pdfLaTeX 排不出字符“${character}”。改用对应的 LaTeX 命令，或把编译引擎换成 XeLaTeX。`,
  ],
  [
    /^Missing character: There is no (.) /u,
    ([, character]) =>
      HAN.test(character!)
        ? `“${character}”不在所用的字体里，PDF 上没有显示。公式里的中文写进 \\text{}，正文里的中文要载入 ctex。`
        : `“${character}”不在所用的字体里，PDF 上没有显示。`,
  ],
  [
    /^Extra alignment tab has been changed/u,
    () =>
      "这一行的列数超过了表格或矩阵定义的列数。减少 &，或在列格式里加一列；也可能是上一行少了 \\\\。",
  ],
  [
    /^Misplaced alignment tab character &/u,
    () => "& 只能用在表格和对齐公式里。正文里要写 \\&。",
  ],
  [
    /^Double (super|sub)script/u,
    ([, kind]) =>
      `同一个符号连着写了两个${kind === "super" ? "上标" : "下标"}。用 { } 分清层次，如 ${kind === "super" ? "{x^a}^b" : "{x_a}_b"}。`,
  ],
  [
    /Command (\\\S+) already defined/u,
    ([, command]) =>
      `命令 ${command} 已经有了。换个名字，或用 \\renewcommand 改掉原来的。`,
  ],
  [
    /perhaps a missing \\item/u,
    () => "列表里的文字前面缺 \\item，或列表是空的。",
  ],
  [
    /Option clash for package (\S+?)\.?$/u,
    ([, name]) =>
      `宏包 ${name} 被载入了两次，选项不同。只留一次，把选项合在一起。`,
  ],
  [
    /The font "(.+?)" cannot be found/u,
    ([, name]) =>
      `服务器上没有字体 ${name}。换一个已安装的字体，或把字体文件传进稿件。`,
  ],
  [
    /^(?:I was expecting |syntax error: )/u,
    () =>
      "这条书目写得不对。检查这一行和上一行：字段之间要有逗号，括号与引号要成对。",
  ],
  [
    /^Repeated entry/u,
    () => "这个引用键在书目里出现了两次。删掉或改名其中一条。",
  ],
  [
    /^(?:I couldn't open database file|Cannot find) '?(.+?)'?!?$/u,
    ([, name]) => `找不到书目文件 ${name}。检查文件名与文件夹。`,
  ],
  [
    /^I couldn't open style file (.+)$/u,
    ([, name]) => `找不到书目样式 ${name}。检查 \\bibliographystyle 里的名字。`,
  ],
  [
    /Warning: Citation [`'](.+?)' .*undefined/u,
    ([, key]) => `书目里没有引用键 ${key}。检查拼写，或把这篇加进 .bib。`,
  ],
  [
    /Warning: Reference `(.+?)' .*undefined/u,
    ([, name]) => `没有标签 ${name}。检查 \\ref 与 \\label 里的名字是否一致。`,
  ],
  [
    /^Overfull \\hbox \(([\d.]+)pt too wide\)/u,
    ([, width]) => `这里的内容超出版心右边 ${Number(width).toFixed(1)} 点。`,
  ],
];

/** One sentence in Chinese on LaTeX's message; null when there is none. */
export function explain(
  message: string,
  culprit: string | null,
): string | null {
  const plain = message.replace(
    /^(?:LaTeX|Package \S+|Class \S+) Error: /u,
    "",
  );
  for (const [pattern, say] of SAYINGS) {
    const match = pattern.exec(plain);
    if (match) return say(match, culprit);
  }
  return null;
}
