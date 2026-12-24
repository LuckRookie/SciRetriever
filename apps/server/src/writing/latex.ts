import { posix } from "node:path";
import { writingPath } from "@sciretriever/contracts";
import type { ManuscriptFile } from "./document.js";
import { bibEntries } from "./bibtex.js";

type TextFile = Extract<ManuscriptFile, { kind: "text" }>;

export const isTex = (file: ManuscriptFile): file is TextFile =>
  file.kind === "text" && /\.tex$/iu.test(file.path);
export const isBib = (file: ManuscriptFile): file is TextFile =>
  file.kind === "text" && /\.bib$/iu.test(file.path);

const withoutComments = (source: string): string =>
  source.replace(/(?<!\\)((?:\\\\)*)%.*$/gmu, "$1");

/** The file to compile: the chosen one, else the one that looks like it (technical 11 §2). */
export function mainFile(
  files: readonly ManuscriptFile[],
  chosen: string | null,
): TextFile | null {
  const tex = files.filter(isTex);
  const named = tex.find((file) => file.file_id === chosen);
  if (named) return named;
  const depth = (file: TextFile) => file.path.split("/").length;
  const other = (file: TextFile) =>
    posix.basename(file.path).toLowerCase() === "main.tex" ? 0 : 1;
  return (
    tex
      .filter((file) => {
        const source = withoutComments(file.text);
        return (
          /\\documentclass\b/u.test(source) &&
          /\\begin\s*\{document\}/u.test(source)
        );
      })
      .sort((a, b) => depth(a) - depth(b) || other(a) - other(b))[0] ?? null
  );
}

const CITE =
  /\\([A-Za-z]*[cC]ite[A-Za-z]*)\*?\s*(?:\[[^\]]*\]\s*){0,2}\{([^{}]*)\}/gu;
/** Commands with “cite” in the name whose argument is not a key. */
const NOT_CITING = /style|font|alias|command|package/iu;

/** `source` with other keys in its citations: `keyOf` says which, or null to keep one. */
export const withKeys = (
  source: string,
  keyOf: (key: string) => string | null,
): string =>
  source.replace(
    CITE,
    (all: string, _command: string, keys: string) =>
      `${all.slice(0, -keys.length - 1)}${keys
        .split(",")
        .map((key) => {
          const name = key.trim();
          return name ? key.replace(name, () => keyOf(name) ?? name) : key;
        })
        .join(",")}}`,
  );

/** Papers cited in the text, and keys that no bibliography has. */
export function countCitations(files: readonly ManuscriptFile[]): {
  readonly cited: number;
  readonly missing: number;
} {
  const cited = new Set<string>();
  const known = new Set<string>();
  for (const file of files) {
    if (isBib(file))
      for (const entry of bibEntries(file.text))
        known.add(entry.key.toLowerCase());
    if (!isTex(file)) continue;
    const source = withoutComments(file.text);
    for (const [, command, keys] of source.matchAll(CITE))
      if (!NOT_CITING.test(command!))
        for (const key of keys!.split(","))
          if (/^[^\s\\#]+$/u.test(key.trim()) && key.trim() !== "*")
            cited.add(key.trim());
    for (const [, key] of source.matchAll(
      /\\bibitem\s*(?:\[(?:[^[\]{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\]\s*)?\{([^{}]+)\}/gu,
    ))
      known.add(key!.trim().toLowerCase());
  }
  return {
    cited: cited.size,
    missing: [...cited].filter((key) => !known.has(key.toLowerCase())).length,
  };
}

/** Where a new entry goes: the first `.bib` the manuscript asks for, else `refs.bib`. */
export function bibliographyPath(
  files: readonly ManuscriptFile[],
  main: TextFile | null,
): string {
  const folder = main ? posix.dirname(main.path) : ".";
  for (const file of [...(main ? [main] : []), ...files.filter(isTex)]) {
    const name =
      /\\(?:bibliography|addbibresource\s*(?:\[[^\]]*\])?)\s*\{\s*([^{},]+)/u
        .exec(withoutComments(file.text))?.[1]
        ?.trim();
    if (!name || /[\\#]/u.test(name)) continue;
    const path = /\.bib$/iu.test(name) ? name : `${name}.bib`;
    const places = [posix.join(folder, path), posix.normalize(path)];
    const present = places.find((place) =>
      files.some((item) => isBib(item) && item.path === place),
    );
    if (present) return present;
    if (writingPath(places[0])) return places[0]!;
  }
  return posix.join(folder, "refs.bib");
}
