import { posix } from "node:path";
import { WRITING_ENGINES, type WritingEngine } from "@sciretriever/contracts";

const XELATEX_PACKAGES = new Set(["ctex", "xeCJK", "fontspec", "unicode-math"]);
const CTEX_CLASS = /^ctex(?:art|rep|book|beamer)$/u;
const LOADS =
  /\\(usepackage|RequirePackage(?:WithOptions)?|documentclass|LoadClass(?:WithOptions)?|input|include)\s*(?:\[[^\]]*\]\s*)?\{([^{}]*)\}/gu;

/** Without comments; an escaped `\%` stays. */
const withoutComments = (text: string) =>
  text.replace(/((?:^|[^\\])(?:\\\\)*)%.*$/gmu, "$1");

/**
 * The engine a manuscript asks for: `% !TEX program` in the first 20 lines of
 * the main file, else XeLaTeX when the main file, or a file of the manuscript
 * it loads, uses a package that needs it.
 */
export function chooseEngine(
  mainFile: string,
  texts: ReadonlyMap<string, string>,
): WritingEngine {
  const main = texts.get(mainFile) ?? "";
  for (const line of main.split("\n", 20)) {
    const asked = /^\s*%\s*!\s*TEX\s+(?:TS-)?program\s*=\s*([\w-]+)/iu
      .exec(line)?.[1]
      ?.toLowerCase();
    const engine = WRITING_ENGINES.find((name) => name === asked);
    if (engine) return engine;
  }
  const directory = posix.dirname(mainFile),
    seen = new Set<string>(),
    queue = [mainFile];
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    if (seen.has(path)) continue;
    seen.add(path);
    for (const [, how, names] of withoutComments(
      texts.get(path) ?? "",
    ).matchAll(LOADS)) {
      const extension = /class/iu.test(how!)
        ? ".cls"
        : /package/iu.test(how!)
          ? ".sty"
          : ".tex";
      for (const name of names!.split(",").map((part) => part.trim())) {
        if (extension === ".sty" && XELATEX_PACKAGES.has(name))
          return "xelatex";
        if (extension === ".cls" && CTEX_CLASS.test(name)) return "xelatex";
        const file = posix.join(directory, name);
        for (const found of [file, file + extension])
          if (texts.has(found)) queue.push(found);
      }
    }
  }
  return "pdflatex";
}
