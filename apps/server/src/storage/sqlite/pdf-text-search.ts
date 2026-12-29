import type { DatabaseSync } from "node:sqlite";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { fileOf, PDF_TEXT, partOf }: typeof import("./pdf-text-schema.js") =
  await import(new URL("./pdf-text-schema" + suffix, import.meta.url).href);
const {
  visibleLiteratureSql,
  visibleObjectSql,
}: typeof import("./intake-visibility.js") = await import(
  new URL("./intake-visibility" + suffix, import.meta.url).href
);

/** The PDF `la` of a paper, withdrawn or not, has no parsed text. */
export const unparsedSql = (la: string) =>
  `${la}.role IN ('primary-pdf','supplementary-pdf')
   AND NOT EXISTS(SELECT 1 FROM document_versions v JOIN document_defaults d ON d.document_version_id=v.document_version_id
     WHERE v.literature_id=${la}.literature_id AND v.source_asset_id=${la}.asset_id)`;

/** It is found by its own text. */
export const ownTextSql = (la: string) =>
  `${unparsedSql(la)}
   AND ${visibleObjectSql("literature-asset", `${la}.literature_asset_id`)}`;

export const PDF_TEXT_SCORE = `bm25(${PDF_TEXT})`;
/** Entries of the PDFs of given papers, as JSON. */
export const PAGES_OF_PAPERS = `+${PDF_TEXT}.rowid>>20 IN (
  SELECT t.file_id FROM json_each(?) w CROSS JOIN literature_assets a ON a.literature_id=w.value
  CROSS JOIN pdf_texts t ON t.asset_id=a.asset_id)`;

export interface PdfOfPaper {
  readonly literature_id: string;
  readonly asset_id: string;
  readonly asset_sha256: string;
  readonly supplementary: boolean;
}
/** The papers whose PDF each entry is of; none once it has a parsed text. */
export function papersOfEntries(db: DatabaseSync, entries: Iterable<number>) {
  const papers = new Map<number, PdfOfPaper[]>();
  for (const entry of entries) papers.set(fileOf(entry), []);
  for (const row of db
    .prepare(
      `SELECT t.file_id,la.literature_id,la.asset_id,a.sha256,la.role<>'primary-pdf' AS supplementary
       FROM json_each(?) w CROSS JOIN pdf_texts t ON t.file_id=w.value
       CROSS JOIN literature_assets la ON la.asset_id=t.asset_id
       CROSS JOIN assets a ON a.asset_id=t.asset_id WHERE ${ownTextSql("la")}`,
    )
    .all(JSON.stringify([...papers.keys()])))
    papers.get(Number(row.file_id))!.push({
      literature_id: String(row.literature_id),
      asset_id: String(row.asset_id),
      asset_sha256: String(row.sha256),
      supplementary: row.supplementary === 1,
    });
  return (entry: number): readonly PdfOfPaper[] => papers.get(fileOf(entry))!;
}

/** A page whose own text has all words asked for. */
export interface PdfPageFound extends PdfOfPaper {
  readonly page: number;
}
/** The pages of the library's PDFs that hold the words best, of its papers alone. */
export function bestPdfPages(
  db: DatabaseSync,
  { ftsQuery, limit }: { readonly ftsQuery: string; readonly limit: number },
): readonly PdfPageFound[] {
  if (!ftsQuery) return [];
  const entries = db
    .prepare(
      `SELECT ${PDF_TEXT}.rowid AS entry FROM ${PDF_TEXT} WHERE ${PDF_TEXT} MATCH ? AND sr_query_continue()
         AND EXISTS(SELECT 1 FROM pdf_texts t CROSS JOIN literature_assets la ON la.asset_id=t.asset_id
           CROSS JOIN library_collected c ON c.literature_id=la.literature_id
           WHERE t.file_id=${PDF_TEXT}.rowid>>20 AND ${ownTextSql("la")} AND ${visibleLiteratureSql("la.literature_id")})
       ORDER BY ${PDF_TEXT_SCORE},${PDF_TEXT}.rowid LIMIT ?`,
    )
    .all(ftsQuery, limit)
    .map((row) => Number(row.entry));
  const papers = papersOfEntries(db, entries);
  return entries.flatMap((entry) =>
    papers(entry).map((paper) => ({ ...paper, page: partOf(entry).page })),
  );
}
