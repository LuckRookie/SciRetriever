import type {
  LiteratureDetail,
  LiteratureSearchItem,
} from "@sciretriever/contracts";

export type BibliographyFormat = "bibtex" | "biblatex" | "ris" | "csl-json";
export type BibliographySource =
  | {
      readonly literature: Pick<
        LiteratureDetail["literature"],
        "literature_id" | "metadata"
      >;
    }
  | Pick<LiteratureDetail, "literature">
  | LiteratureSearchItem;

function oneLine(value: string): string {
  return Array.from(value, (character) => {
    const code = character.codePointAt(0)!;
    return code < 32 || code === 127 ? " " : character;
  })
    .join("")
    .replace(/\s+/gu, " ")
    .trim();
}

function authorName(
  author: LiteratureDetail["literature"]["metadata"]["authors"][number],
): string {
  return oneLine(
    author.display_name ||
      [author.family_name, author.given_name].filter(Boolean).join(", "),
  );
}

function bibValue(value: string): string {
  return oneLine(value)
    .replaceAll("\\", "\\textbackslash{}")
    .replaceAll("{", "\\{")
    .replaceAll("}", "\\}")
    .replaceAll('"', '\\"');
}

function citationKey(detail: BibliographySource): string {
  const metadata = detail.literature.metadata;
  const author = metadata.authors[0];
  const stem = oneLine(
    author?.family_name ?? author?.display_name ?? "sciretriever",
  )
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9]+/gu, "")
    .slice(0, 32);
  const year = metadata.publication_year ?? "nd";
  return `${stem || "sciretriever"}${year}${detail.literature.literature_id.slice(-8)}`;
}

function cslJsonObject(detail: BibliographySource): Record<string, unknown> {
  const metadata = detail.literature.metadata;
  const identifiers = Object.fromEntries(
    metadata.identifiers.map((item) => [item.namespace, item.value]),
  );
  const primaryAuthor = metadata.authors.map((author) => {
    const family = author.family_name ?? null;
    const given = author.given_name ?? null;
    return author.kind === "organization"
      ? { literal: author.display_name }
      : {
          ...(given ? { given } : {}),
          ...(family ? { family } : {}),
          ...(!given && !family ? { literal: author.display_name } : {}),
        };
  });
  return {
    id: detail.literature.literature_id,
    type: metadata.publication_form
      ? (
          {
            "journal-article": "article-journal",
            "conference-paper": "paper-conference",
            "book-or-chapter": "book",
            thesis: "thesis",
            patent: "patent",
            "report-or-standard": "report",
            dataset: "dataset",
          } as const
        )[metadata.publication_form]
      : "article",
    ...(metadata.title ? { title: metadata.title } : {}),
    ...(primaryAuthor.length ? { author: primaryAuthor } : {}),
    ...(metadata.publication_year !== null
      ? { issued: { "date-parts": [[metadata.publication_year]] } }
      : {}),
    ...(metadata.venue ? { "container-title": metadata.venue } : {}),
    ...(metadata.publisher ? { publisher: metadata.publisher } : {}),
    ...(metadata.volume ? { volume: metadata.volume } : {}),
    ...(metadata.issue ? { issue: metadata.issue } : {}),
    ...(metadata.pages ? { page: metadata.pages } : {}),
    ...(identifiers.doi ? { DOI: identifiers.doi } : {}),
    ...(metadata.abstract ? { abstract: metadata.abstract } : {}),
    ...(metadata.keywords.length
      ? { keyword: metadata.keywords.join(", ") }
      : {}),
  };
}

function encodeSingleRecordText(
  detail: BibliographySource,
  format: Exclude<BibliographyFormat, "csl-json">,
): string {
  const metadata = detail.literature.metadata;
  if (format === "bibtex" || format === "biblatex") {
    const fields: [string, string | null][] = [
      ["title", metadata.title],
      [
        "author",
        metadata.authors.map(authorName).filter(Boolean).join(" and ") || null,
      ],
      ["year", metadata.publication_year?.toString() ?? null],
      ["journal", metadata.venue],
      ["publisher", metadata.publisher],
      ["volume", metadata.volume],
      ["number", metadata.issue],
      ["pages", metadata.pages],
      [
        "doi",
        metadata.identifiers.find((item) => item.namespace === "doi")?.value ??
          null,
      ],
      ["abstract", metadata.abstract],
      ["keywords", metadata.keywords.join(", ") || null],
    ];
    const body = fields
      .filter((entry): entry is [string, string] => entry[1] !== null)
      .map(([key, value]) => `  ${key} = {${bibValue(value)}},`)
      .join("\n");
    return `@${metadata.publication_form ? ({ "journal-article": "article", "conference-paper": "inproceedings", "book-or-chapter": "book", thesis: "phdthesis", patent: "misc", "report-or-standard": "techreport", dataset: "misc" } as const)[metadata.publication_form] : "misc"}{${citationKey(detail)},\n${body}\n}\n`;
  }
  if (format !== "ris") throw new Error("unsupported bibliography format");
  const risType = metadata.publication_form
    ? (
        {
          "journal-article": "JOUR",
          "conference-paper": "CPAPER",
          "book-or-chapter": "BOOK",
          thesis: "THES",
          patent: "PAT",
          "report-or-standard": "RPRT",
          dataset: "DATA",
        } as const
      )[metadata.publication_form]
    : "GEN";
  const lines = [`TY  - ${risType}`];
  const add = (tag: string, value: string | null | undefined) => {
    if (value && oneLine(value)) lines.push(`${tag}  - ${oneLine(value)}`);
  };
  add("TI", metadata.title);
  for (const author of metadata.authors) add("AU", authorName(author));
  add("PY", metadata.publication_year?.toString());
  add("JO", metadata.venue);
  add("PB", metadata.publisher);
  add("VL", metadata.volume);
  add("IS", metadata.issue);
  add("SP", metadata.pages);
  add(
    "DO",
    metadata.identifiers.find((item) => item.namespace === "doi")?.value,
  );
  add("AB", metadata.abstract);
  for (const keyword of metadata.keywords) add("KW", keyword);
  lines.push("ID  - " + detail.literature.literature_id, "ER  - ", "");
  return lines.join("\r\n");
}

const utf8Encoder = new TextEncoder();

export function exportBibliography(
  detail: BibliographySource,
  format: BibliographyFormat,
): Uint8Array {
  if (format === "csl-json")
    return utf8Encoder.encode(
      `${JSON.stringify(cslJsonObject(detail), null, 2)}\n`,
    );
  return utf8Encoder.encode(encodeSingleRecordText(detail, format));
}

export interface BibliographyStreamEncoder {
  encode(records: readonly BibliographySource[]): Uint8Array;
  finish(): Uint8Array;
}

/** Incrementally encodes pages of bibliography records, producing bytes
 * identical to `exportBibliographyBatch` without buffering the whole batch.
 * `count` records of the same file were written before, by another encoder. */
export function createBibliographyStreamEncoder(
  format: BibliographyFormat,
  count = 0,
): BibliographyStreamEncoder {
  if (!["bibtex", "biblatex", "ris", "csl-json"].includes(format))
    throw new Error("unsupported bibliography format");
  return {
    encode(records: readonly BibliographySource[]): Uint8Array {
      if (!records.length) return new Uint8Array(0);
      if (format === "csl-json") {
        const parts: string[] = [];
        for (const record of records) {
          parts.push(count === 0 ? "[\n" : ",\n");
          count += 1;
          parts.push(
            JSON.stringify(cslJsonObject(record), null, 2).replace(
              /^/gmu,
              "  ",
            ),
          );
        }
        return utf8Encoder.encode(parts.join(""));
      }
      const parts: string[] = [];
      for (const record of records) {
        count += 1;
        parts.push(encodeSingleRecordText(record, format));
      }
      return utf8Encoder.encode(parts.join(""));
    },
    finish(): Uint8Array {
      if (count === 0)
        throw new TypeError("bibliography export selection is empty");
      return format === "csl-json"
        ? utf8Encoder.encode("\n]\n")
        : new Uint8Array(0);
    },
  };
}

/** Encode one already-frozen selection without performing further catalog reads. */
export function exportBibliographyBatch(
  records: readonly BibliographySource[],
  format: BibliographyFormat,
): Uint8Array {
  if (!Array.isArray(records) || records.length === 0)
    throw new TypeError("bibliography export selection is empty");
  const stream = createBibliographyStreamEncoder(format);
  const body = stream.encode(records);
  const trailer = stream.finish();
  if (!trailer.byteLength) return body;
  const combined = new Uint8Array(body.byteLength + trailer.byteLength);
  combined.set(body, 0);
  combined.set(trailer, body.byteLength);
  return combined;
}
