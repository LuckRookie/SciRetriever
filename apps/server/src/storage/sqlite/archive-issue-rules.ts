import type { DatabaseSync } from "node:sqlite";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  visibleLiteratureSql,
  visibleObjectSql,
}: typeof import("./intake-visibility.js") = await import(
  new URL("./intake-visibility" + suffix, import.meta.url).href
);

/** The main PDF of a paper has a text to read, a draft or a proofread one. */
export const hasTextSql = (literature: string) =>
  `EXISTS(SELECT 1 FROM literature_assets la INDEXED BY one_primary_pdf_per_literature JOIN assets a ON a.asset_id=la.asset_id
    JOIN document_versions d ON d.literature_id=la.literature_id AND d.source_asset_id=a.asset_id AND d.source_sha256=a.sha256
    JOIN document_defaults dd ON dd.document_version_id=d.document_version_id
    WHERE la.literature_id=${literature} AND la.role='primary-pdf')`;
export const hasPdfSql = (literature: string) =>
  `EXISTS(SELECT 1 FROM literature_assets la INDEXED BY one_primary_pdf_per_literature WHERE la.literature_id=${literature}
    AND la.role='primary-pdf' AND ${visibleObjectSql("literature-asset", "la.literature_asset_id")})`;
/** A paper of the library, not one only in the pool or deleted. */
export const inLibrarySql = (literature: string) =>
  `(EXISTS(SELECT 1 FROM library_collected c WHERE c.literature_id=${literature}) AND ${visibleLiteratureSql(literature)})`;
/**
 * An open archive item because of which its paper cannot be read at all
 * (page specs “任务”): it is about the main PDF, and that has no text.
 */
export const stopsReadingSql = (issue: string) =>
  `(EXISTS(SELECT 1 FROM literature_assets own WHERE own.literature_id=${issue}.literature_id AND own.asset_id=${issue}.asset_id AND own.role='primary-pdf')
    AND ${inLibrarySql(`${issue}.literature_id`)} AND ${hasPdfSql(`${issue}.literature_id`)} AND NOT ${hasTextSql(`${issue}.literature_id`)})`;

/**
 * The archive items a list or a count goes through. archiveStates starts at
 * metadata and counts an issue once if its asset is still a PDF part. The
 * default path only visits unresolved issue keys.
 */
export function archiveIssueSource(options: {
  readonly include_resolved?: unknown;
  readonly scoped?: boolean;
  /** Leave out those because of which a paper cannot be read. */
  readonly readable_only?: unknown;
}) {
  const resolved = options.include_resolved === true;
  return `FROM archive_issues i${resolved ? "" : " INDEXED BY archive_issues_unresolved"}
    WHERE ${resolved ? "" : "i.resolution IS NULL AND "}${options.scoped ? "i.literature_id=? AND " : ""}
    EXISTS(SELECT 1 FROM literature_metadata m WHERE m.literature_id=i.literature_id)
    AND EXISTS(SELECT 1 FROM literature_assets la JOIN assets a ON a.asset_id=la.asset_id
      WHERE la.literature_id=i.literature_id AND la.asset_id=i.asset_id
        AND la.role IN ('primary-pdf','supplementary-pdf') AND a.media_type='application/pdf')${options.readable_only === true ? ` AND NOT ${stopsReadingSql("i")}` : ""}`;
}
/** At most `limit` are counted: a number beside a menu needs no more. */
export const countReadableIssues = (db: DatabaseSync, limit: number) =>
  Number(
    db
      .prepare(
        `SELECT count(*) AS n FROM (SELECT 1 ${archiveIssueSource({ readable_only: true })} LIMIT ?)`,
      )
      .get(limit)!.n,
  );
