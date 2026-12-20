import { expect, it } from "vitest";
import type { LiteratureMetadata } from "@sciretriever/contracts";
import { editedAuthors } from "../src/app/features/archive/authors-edit.js";

type Author = LiteratureMetadata["authors"][number];
const person = (display_name: string, more: Partial<Author> = {}): Author => ({
  kind: "person",
  display_name,
  given_name: null,
  family_name: null,
  orcid: null,
  affiliations: [],
  ...more,
});

/**
 * 2-B10: editing the authors, one per line, keeps each line's author: its
 * ORCID, affiliations, name parts and kind stay when only the name changes,
 * and two authors of one name stay two.
 */
it("keeps each line's author when the authors are edited", () => {
  const curie = person("M. Curie", {
    given_name: "Marie",
    family_name: "Curie",
    orcid: "0000-0002-1825-0097",
    affiliations: [{ name: "Sorbonne", ror: null }],
  });
  const consortium: Author = {
    ...person("Sample Consortium"),
    kind: "organization",
  };
  const [li1, li2] = [
    person("Wei Li", { orcid: "0000-0001-0000-0001" }),
    person("Wei Li", { orcid: "0000-0001-0000-0002" }),
  ];
  const current = [curie, li1, li2, consortium];

  // A name changed in place: the rest of that author stays.
  expect(
    editedAuthors(
      ["Marie Curie", "Wei Li", "Wei Li", "Sample Consortium Group"],
      current,
    ),
  ).toEqual([
    { ...curie, display_name: "Marie Curie" },
    li1,
    li2,
    { ...consortium, display_name: "Sample Consortium Group" },
  ]);
  // Two authors of one name stay two, each with its own ORCID.
  expect(
    editedAuthors(
      ["M. Curie", "Wei Li", "Wei Li", "Sample Consortium"],
      current,
    ),
  ).toEqual(current);
  // A line removed or moved: the others keep their own authors.
  expect(
    editedAuthors(["Sample Consortium", "Wei Li", "M. Curie"], current),
  ).toEqual([consortium, li1, curie]);
  // A new line is a new person.
  expect(editedAuthors(["M. Curie", "A. Newcomer"], [curie])).toEqual([
    curie,
    person("A. Newcomer"),
  ]);
});
