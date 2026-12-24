import { randomUUID } from "node:crypto";
import { writingPath, type WritingNoteCite } from "@sciretriever/contracts";
import type * as Y from "yjs";
import { planCitation } from "./citations.js";
import {
  appendText,
  putFile,
  textTooLong,
  tooMuch,
  type FileContent,
  type ManuscriptFile,
} from "./document.js";
import { WritingError } from "./errors.js";
import { bibliographyPath, isBib } from "./latex.js";
import { pathTaken } from "./paths.js";

/** What citing some papers takes. */
export interface Citing {
  /** In the order they were given. */
  readonly papers: readonly (WritingNoteCite & {
    /** False when the manuscript has this paper already. */
    readonly added: boolean;
  })[];
  /** Writes those it does not have; null when it has them all. */
  readonly write: ((doc: Y.Doc) => void) | null;
}

/** Each of `entries` is one paper in BibTeX. */
export function planCitations(
  files: readonly ManuscriptFile[],
  main: Parameters<typeof bibliographyPath>[1],
  entries: readonly string[],
): Citing {
  const present = files.filter(isBib);
  const texts: string[] = [];
  const found = entries.map((bibtex) => {
    // Those before it count too, though they are in no file yet.
    const plan = planCitation(bibtex, [
      ...present,
      { path: "", text: texts.join("\n") },
    ]);
    if (!plan) throw new WritingError("writing-citation-invalid");
    if ("text" in plan) texts.push(plan.text);
    const { key, label } = plan;
    return {
      key,
      label,
      added: "text" in plan,
      bib_file: "path" in plan ? plan.path : "",
    };
  });
  if (!texts.length) return { papers: found, write: null };
  const path = writingPath(bibliographyPath(files, main));
  if (path === null) throw new WritingError("writing-path-invalid");
  return {
    papers: found.map((paper) => ({
      ...paper,
      bib_file: paper.bib_file || path,
    })),
    write: writeTo(files, path, texts.join("\n")),
  };
}

function writeTo(
  files: readonly ManuscriptFile[],
  path: string,
  text: string,
): (doc: Y.Doc) => void {
  const target = files.find((file) => file.path === path);
  if (!target) {
    if (pathTaken(new Set(files.map((file) => file.path)), path))
      throw new WritingError("writing-path-taken");
    const content: FileContent = { kind: "text", text };
    if (tooMuch([...files, content]))
      throw new WritingError("writing-too-large");
    return (doc) => putFile(doc, randomUUID(), path, content);
  }
  if (target.kind === "asset") throw new WritingError("writing-path-taken");
  const before = target.text.trim()
    ? target.text.endsWith("\n")
      ? "\n"
      : "\n\n"
    : "";
  if (textTooLong(target, before + text))
    throw new WritingError("writing-too-large");
  return (doc) => appendText(doc, target.file_id, before + text);
}
