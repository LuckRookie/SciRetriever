const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { defineCatalogAddition }: typeof import("./catalog-ddl.js") =
  await import(new URL("./catalog-ddl" + suffix, import.meta.url).href);
const { FTS_TEXT_RULE }: typeof import("../../literature/unicode-casefold.js") =
  await import(
    new URL("../../literature/unicode-casefold" + suffix, import.meta.url).href
  );

/**
 * The own text of PDFs without a parsed one, a page an entry, where search
 * looks for words (storage spec 4.4, retrieval spec 4.9). The text is kept
 * here alone, folded as in every index; `read` takes it from the PDF.
 */
export const PDF_TEXT = "pdf_text_fts";
/**
 * How texts are made: PDFs read by another rule are read again. Raise the
 * number when `pdfPageText` or `divideReferences` tells other texts.
 */
export const PDF_TEXT_RULE = `${FTS_TEXT_RULE}+pdf-1`;

/** Of the PDF `asset`, whose text may be needed again or no longer. */
const look = (asset: string) =>
  `INSERT INTO pdf_text_pending(asset_id) ${asset} ON CONFLICT(asset_id) DO UPDATE SET position=excluded.position;`;
const attached = (row: "new" | "old") =>
  look(
    `SELECT ${row}.asset_id WHERE ${row}.role IN ('primary-pdf','supplementary-pdf')`,
  );
const parsed = (row: "new" | "old") =>
  look(
    `SELECT source_asset_id FROM document_versions WHERE document_version_id=${row}.document_version_id`,
  );

export const PDF_TEXT_ADDITION = defineCatalogAddition(
  "pdf-page-text",
  [
    // `reading` while its pages are written; a stop in between starts it anew.
    "CREATE TABLE pdf_texts(file_id INTEGER PRIMARY KEY,asset_id TEXT NOT NULL UNIQUE,outcome TEXT NOT NULL CHECK(outcome IN ('reading','read','empty','locked','failed')),rule TEXT NOT NULL,page_count INTEGER) STRICT",
    "CREATE INDEX pdf_texts_unread ON pdf_texts(outcome) WHERE outcome<>'read'",
    `CREATE VIRTUAL TABLE ${PDF_TEXT} USING fts5(text,tokenize='unicode61')`,
    // The latest comes first, and one that changes meanwhile is looked at again.
    "CREATE TABLE pdf_text_pending(position INTEGER PRIMARY KEY,asset_id TEXT NOT NULL UNIQUE) STRICT",
    `CREATE TRIGGER pdf_text_asset_insert AFTER INSERT ON literature_assets BEGIN ${attached("new")} END`,
    `CREATE TRIGGER pdf_text_asset_update AFTER UPDATE ON literature_assets BEGIN ${attached("old")} ${attached("new")} END`,
    `CREATE TRIGGER pdf_text_asset_delete AFTER DELETE ON literature_assets BEGIN ${attached("old")} END`,
    `CREATE TRIGGER pdf_text_document_insert AFTER INSERT ON document_defaults BEGIN ${parsed("new")} END`,
    `CREATE TRIGGER pdf_text_document_delete AFTER DELETE ON document_defaults BEGIN ${parsed("old")} END`,
  ],
  ["pdf-text-pending"],
);

/**
 * An entry's rowid tells its PDF, its page and which part of the page it is, so
 * that nothing else is stored for each page: the reference list of a page is
 * an entry of its own, since words of both together find no passage.
 */
export interface PdfTextPart {
  readonly page: number;
  /** The page begins within the reference list. */
  readonly inside: boolean;
  readonly references: boolean;
}
const FILE_BITS = 20;
const PART_BITS = 2;
export const PDF_TEXT_PAGES = 2 ** (FILE_BITS - PART_BITS) - 1;
export const entryOf = (
  file: number,
  { page, inside, references }: PdfTextPart,
) =>
  (BigInt(file) << BigInt(FILE_BITS)) |
  BigInt(page * 2 ** PART_BITS + Number(inside) * 2 + Number(references));
/** All entries of a file lie between these two. */
export const entriesOfFile = (file: number) =>
  [
    BigInt(file) << BigInt(FILE_BITS),
    ((BigInt(file) + 1n) << BigInt(FILE_BITS)) - 1n,
  ] as const;
export const fileOf = (entry: number) => Math.floor(entry / 2 ** FILE_BITS);
export function partOf(entry: number): PdfTextPart {
  const part = entry % 2 ** FILE_BITS;
  return {
    page: Math.floor(part / 2 ** PART_BITS),
    inside: (part & 2) > 0,
    references: (part & 1) > 0,
  };
}
