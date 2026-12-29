import type { LiteratureSearchItem } from "@sciretriever/contracts";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  firstAuthorFamily,
  isExplicitNonDuplicateTitles,
}: typeof import("./duplicate-scan-rules.js") = await import(
  new URL("./duplicate-scan-rules" + suffix, import.meta.url).href
);
const { normalizeRecognitionTitle }: typeof import("./import-clues.js") =
  await import(new URL("./import-clues" + suffix, import.meta.url).href);

/** What a record is of a paper; `unnumbered` has no DOI. */
export type RecordKind =
  | "paper"
  | "unnumbered"
  | "german"
  | "preprint"
  | "cheminform"
  | "supporting";

/** What is known of a record, to tell whether two are of the same paper. */
export interface RecordFacts {
  readonly literature_id: string;
  readonly title: string;
  readonly year: number | null;
  readonly author: Parameters<typeof firstAuthorFamily>[0] | null;
  readonly dois: readonly string[];
  readonly preprint: boolean;
  readonly volume: string | null;
  readonly pages: string | null;
  readonly form: string | null;
  readonly collected: boolean;
  readonly level: string;
  readonly abstract: boolean;
}
/** A record that is not listed, because another of the same paper is. */
export interface OtherRecord {
  readonly literature_id: string;
  readonly doi: string | null;
  readonly kind: RecordKind;
}
/** A record that is listed; its kind tells what the others are to it. */
export interface ShownRecord {
  readonly literature_id: string;
  /** The first record of the paper in the list, whose place this one takes. */
  readonly place: string;
  readonly kind: RecordKind;
  readonly others: readonly OtherRecord[];
}

const SUPPORTING = /^(10\.\d+\/.+)\.s\d{1,4}$/u;
const PREPRINT =
  /^10\.(?:26434|33774|2139\/ssrn|21203\/rs|48550|22541|20944\/preprints|31219|31227|64898|1101\/(?:\d{6}$|\d{4}\.))/u;
const VERSION = /[./-]v\d+$/u;
/** Chapters of reference works that are updated: a DOI for each version. */
const UPDATED = /^(10\.1007\/978-[\d-]+_\d+)-\d+$/u;
const GERMAN = /^10\.1002\/(?:ange\.|(?:\(sici\))?1521-3757)/u;
const ENGLISH = /^10\.1002\/(?:anie\.|(?:\(sici\))?1521-3773)/u;
const CHEMINFORM = /^10\.1002\/chin\./u;

/** Titles of many texts, not of one. */
const GENERIC =
  /^(?:supporting information|supplementary|front cover|back cover|inside (?:front|back) cover|cover (?:picture|feature|profile)|graphical abstract|table of contents|contents|issue information|editorial|instructions (?:for|to) authors|tetrahedron reports on|author index|subject index|index|list of|announcements?|news|books? (?:reviews?|received)|abstracts? of|proceedings|introduction to the (?:special|themed) issue)\b|\b(?:bulletin|newsletter|annual report|yearbook)\b/u;
const LEAST_WORDS = 4;
const LEAST_LENGTH = 25;
const LEAST_HAN = 10;
/** What a title must be to do without the author. */
const TELLING_WORDS = 8;

/** Titles are the same when only marks, spaces and letter case differ. */
export const titleKey = (title: string): string =>
  normalizeRecognitionTitle(title).replaceAll(" ", "");

interface Known extends RecordFacts {
  readonly norm: string;
  readonly words: number;
  readonly generic: boolean;
  readonly specific: boolean;
  readonly family: string | null;
  readonly kind: RecordKind;
  readonly english: boolean;
  /** DOIs without what tells supporting files, versions and languages apart. */
  readonly works: readonly string[];
  readonly first: string | null;
}

function known(record: RecordFacts): Known {
  const norm = normalizeRecognitionTitle(record.title),
    words = norm.split(" ").length,
    dois = record.dois.map((doi) => doi.toLowerCase()),
    family = record.author && firstAuthorFamily(record.author),
    is = (form: RegExp) => dois.some((doi) => form.test(doi)),
    kind = is(SUPPORTING)
      ? "supporting"
      : is(CHEMINFORM)
        ? "cheminform"
        : is(GERMAN)
          ? "german"
          : record.preprint || is(PREPRINT)
            ? "preprint"
            : dois.length
              ? "paper"
              : "unnumbered";
  return {
    ...{ ...record, dois, norm, words, kind },
    generic: GENERIC.test(norm),
    specific:
      (words >= LEAST_WORDS && norm.length >= LEAST_LENGTH) ||
      (norm.match(/\p{sc=Han}/gu)?.length ?? 0) >= LEAST_HAN,
    // Some sources give a number for the name.
    family: family && /\p{L}/u.test(family) ? family : null,
    english: is(ENGLISH),
    works: dois.map((doi) =>
      doi
        .replace(SUPPORTING, "$1")
        .replace(UPDATED, "$1")
        .replace(/^10\.1002\/ange\./u, "10.1002/anie.")
        .replace(PREPRINT.test(doi) ? VERSION : /$^/u, ""),
    ),
    first: /^\s*([a-z]*\d+[a-z]*)/iu.exec(record.pages ?? "")?.[1] ?? null,
  };
}

type Relation = "linked" | "same" | "unsure" | "different";

/** Whether both are in the same place of a journal; null when not known. */
function samePlace(a: Known, b: Known): boolean | null {
  const volume = a.volume && b.volume ? a.volume === b.volume : null,
    page = a.first && b.first ? a.first === b.first : null;
  if (volume === false || page === false) return false;
  return volume && page ? true : null;
}

/** Of two records with the same title. */
function relation(a: Known, b: Known): Relation {
  if (isExplicitNonDuplicateTitles(a.norm, b.norm)) return "different";
  if (a.works.some((work) => b.works.includes(work))) return "linked";
  const kinds = [a.kind, b.kind],
    either = (kind: RecordKind) => kinds.includes(kind),
    author = a.family && b.family ? a.family === b.family : null,
    years = a.year && b.year ? Math.abs(a.year - b.year) : null;
  // A supporting file names its paper; its year and authors tell little.
  if (either("supporting")) return "unsure";
  if (author === false || (years ?? 0) > (either("preprint") ? 3 : 1))
    return "different";
  if (a.generic || b.generic) return "unsure";
  const place = samePlace(a, b);
  // A short title may be of many texts, but not on the same pages.
  if (!a.specific || !b.specific)
    return place && isRange(a.pages) && isRange(b.pages) && !bothNumbered(a, b)
      ? "same"
      : "unsure";
  const asSure = author ? "same" : "unsure";
  if (either("cheminform"))
    return a.kind === b.kind
      ? "different"
      : either("preprint")
        ? "unsure"
        : asSure;
  if (a.form && b.form && a.form !== b.form && !place) return "unsure";
  if (either("preprint")) return asSure;
  if (either("german"))
    return a.english || b.english
      ? asSure
      : either("unnumbered")
        ? "unsure"
        : "different";
  if (place === false) return "different";
  if (bothNumbered(a, b))
    // Two DOIs are two papers, unless one text was registered twice.
    return author && a.pages === b.pages && isRange(a.pages)
      ? "same"
      : "different";
  if (place || author) return "same";
  return kinds.includes("paper") && a.words >= TELLING_WORDS
    ? "same"
    : "unsure";
}
const bothNumbered = (a: Known, b: Known) => !!a.dois.length && !!b.dois.length;
/** Not the number of an article, `1882-1882`, nor what many begin with. */
const isRange = (pages: string | null) => {
  const [, first, last] = /^\s*[a-z]*(\d+)\s*[-–]\s*[a-z]*(\d+)/iu.exec(
    pages ?? "",
  ) ?? [null, "1"];
  return first !== "1" && first !== last;
};

/** The surest first: what comes later must fit what is there. */
const ORDER: readonly RecordKind[] = [
  "paper",
  "german",
  "unnumbered",
  "preprint",
  "cheminform",
  "supporting",
];
const LEVELS = ["none", "original", "text", "proofread"];
/** The paper itself comes before what only stands for it. */
const STANDS_FOR: Record<RecordKind, number> = {
  ...{ paper: 0, unnumbered: 0, german: 1 },
  ...{ preprint: 2, cheminform: 3, supporting: 4 },
};
const byId = (a: RecordFacts, b: RecordFacts) =>
  a.literature_id < b.literature_id ? -1 : 1;
const bestFirst = (a: Known, b: Known) =>
  Number(b.collected) - Number(a.collected) ||
  LEVELS.indexOf(b.level) - LEVELS.indexOf(a.level) ||
  STANDS_FOR[a.kind] - STANDS_FOR[b.kind] ||
  Number(b.abstract) - Number(a.abstract) ||
  Number(b.dois.length > 0) - Number(a.dois.length > 0) ||
  byId(a, b);

/** Splits records with the same title by paper; what fits two stays alone. */
function papersOf(records: readonly Known[]): readonly (readonly Known[])[] {
  const papers: Known[][] = [],
    alone: Known[][] = [];
  for (const record of [...records].sort(
    (a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || byId(a, b),
  )) {
    const fits = papers
        .map((paper) => ({
          paper,
          relations: paper.map((other) => relation(record, other)),
        }))
        .filter(
          ({ relations: r }) => r.includes("same") || r.includes("linked"),
        ),
      linked = fits.filter(({ relations: r }) => r.includes("linked")),
      agreeing = fits.filter(({ relations: r }) => !r.includes("different")),
      [only, more] = linked.length ? linked : agreeing;
    if (only && !more) only.paper.push(record);
    else (fits.length ? alone : papers).push([record]);
  }
  return [...papers, ...alone];
}

/**
 * The records of a list, one for each paper, or each that is in the library;
 * `records` come in the order of the list. Two records are of the same paper
 * when their titles are the same, something else says so, and nothing speaks
 * against it (retrieval 4.13).
 */
export function onePerPaper(
  records: readonly RecordFacts[],
): readonly ShownRecord[] {
  const titles = new Map<string, RecordFacts[]>(),
    at = new Map(records.map((r, i) => [r.literature_id, i]));
  for (const record of records) {
    // Without a title nothing can be the same.
    const key = titleKey(record.title) || `\0${record.literature_id}`;
    const same = titles.get(key);
    if (same) same.push(record);
    else titles.set(key, [record]);
  }
  return [...titles.values()]
    .flatMap((same) =>
      same.length > 1 ? papersOf(same.map(known)) : [same.map(known)],
    )
    .flatMap((paper) => {
      const [best, ...rest] = [...paper].sort(bestFirst),
        first = Math.min(...paper.map((r) => at.get(r.literature_id)!)),
        listed = rest.filter((r) => r.collected);
      return [
        {
          ...{ record: best!, place: records[first]!.literature_id, at: first },
          others: rest.filter((r) => !r.collected),
        },
        ...listed.map((record) => ({
          ...{ record, place: record.literature_id, others: [] },
          at: at.get(record.literature_id)!,
        })),
      ];
    })
    .sort((a, b) => a.at - b.at)
    .map(({ record, place, others }) => ({
      ...{ literature_id: record.literature_id, place, kind: record.kind },
      others: others.map(({ literature_id, dois, kind }) => ({
        ...{ literature_id, kind, doi: dois[0] ?? null },
      })),
    }));
}

/** The same for the papers of one page, by what the page itself says of them. */
export const onePerPaperOf = (items: readonly LiteratureSearchItem[]) =>
  onePerPaper(
    items.map(({ literature: l, collected, material_level }) => {
      const { metadata: m, version_role, literature_id } = l,
        [author] = m.authors;
      return {
        literature_id,
        title: m.title ?? "",
        year: m.publication_year,
        author: author
          ? {
              author_kind: author.kind,
              author_display_name: author.display_name,
              author_family_name: author.family_name,
            }
          : null,
        dois: m.identifiers.flatMap(({ namespace, value }) =>
          namespace === "doi" ? value : [],
        ),
        preprint: version_role === "preprint",
        ...{ volume: m.volume, pages: m.pages, form: m.publication_form },
        ...{ collected: !!collected, level: material_level ?? "none" },
        abstract: !!m.abstract,
      };
    }),
  );
