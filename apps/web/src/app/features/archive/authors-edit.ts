import type { LiteratureMetadata } from "@sciretriever/contracts";

/**
 * The authors as edited, one per line (2-B10). Each line keeps the author it
 * stood for: an unchanged name keeps its author whole, wherever the line
 * moved, each author used once, so two authors of one name stay two; a
 * changed name on a line that held an author renames that author, keeping
 * its kind, ORCID, affiliations and given and family names; a new line is a
 * new person.
 */
export function editedAuthors(
  lines: readonly string[],
  current: LiteratureMetadata["authors"],
): LiteratureMetadata["authors"] {
  const used = new Set<number>();
  const chosen: (number | null)[] = lines.map((name, i) => {
    if (current[i]?.display_name !== name) return null;
    used.add(i);
    return i;
  });
  // A line that moved: the first unused author of that name.
  lines.forEach((name, i) => {
    if (chosen[i] !== null) return;
    const found = current.findIndex(
      (author, j) => !used.has(j) && author.display_name === name,
    );
    if (found < 0) return;
    used.add(found);
    chosen[i] = found;
  });
  return lines.map((name, i) => {
    const kept = chosen[i];
    if (kept !== null && kept !== undefined) return current[kept]!;
    const author = current[i];
    if (author && !used.has(i)) {
      used.add(i);
      return { ...author, display_name: name };
    }
    return {
      kind: "person" as const,
      display_name: name,
      given_name: null,
      family_name: null,
      orcid: null,
      affiliations: [],
    };
  });
}
