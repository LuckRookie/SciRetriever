import type { WritingAgentNoteRequest } from "@sciretriever/contracts";
import type { Citing } from "./bibliography.js";
import { WritingError } from "./errors.js";
import { withKeys } from "./latex.js";
import type { StoredCites } from "./note-store.js";

type Asked = NonNullable<WritingAgentNoteRequest["cites"]>;

/**
 * A replacement with the keys of the papers it cites where the placeholders
 * stand. Each paper has one, inside a citation, or it would be written into
 * the bibliography for nothing.
 */
export function citing(
  template: string,
  asked: Asked,
  papers: Citing["papers"],
): { readonly replacement: string; readonly cites: StoredCites } {
  const left = new Map(
    asked.map(({ placeholder }, i) => [placeholder, papers[i]!.key]),
  );
  if (left.size < asked.length) throw new WritingError("writing-input-invalid");
  const keys = new Map(left);
  const replacement = withKeys(template, (name) => {
    left.delete(name);
    return keys.get(name) ?? null;
  });
  if (left.size) throw new WritingError("writing-input-invalid");
  return {
    replacement,
    cites: {
      template,
      papers: asked.map(({ placeholder, bibtex }, i) => ({
        placeholder,
        bibtex,
        ...papers[i]!,
      })),
    },
  };
}
