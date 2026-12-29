import type { DatabaseSync } from "node:sqlite";
import type { RecordFacts, ShownRecord } from "../../literature/same-paper.js";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  onePerPaper,
  titleKey,
}: typeof import("../../literature/same-paper.js") = await import(
  new URL("../../literature/same-paper" + suffix, import.meta.url).href
);
const {
  historicalCollectionSql,
  storedLibraryState,
}: typeof import("./library-state.js") = await import(
  new URL("./library-state" + suffix, import.meta.url).href
);

const text = (value: unknown) => (value === null ? null : String(value));

/** What tells whether records are of the same paper. */
function factsOf(
  db: DatabaseSync,
  ids: readonly string[],
): readonly RecordFacts[] {
  const state = storedLibraryState(db),
    collected = `EXISTS(SELECT 1 FROM library_collected c WHERE c.literature_id=l.literature_id)${
      state.readPlan().collectionReady
        ? ""
        : ` OR ${historicalCollectionSql("l.literature_id")}`
    }`;
  return db
    .prepare(
      `SELECT l.literature_id,l.version_role,m.title,m.publication_year,m.volume,m.pages,m.publication_form,
         m.abstract IS NOT NULL AS abstract,(${collected}) AS collected,
         a.kind AS author_kind,a.display_name AS author_display_name,a.family_name AS author_family_name,
         (SELECT json_group_array(i.value) FROM literature_metadata_identifiers i
          WHERE i.literature_id=l.literature_id AND i.namespace='doi') AS dois
       FROM json_each(?) wanted
       CROSS JOIN literatures l ON l.literature_id=wanted.value
       CROSS JOIN literature_metadata m ON m.literature_id=l.literature_id
       LEFT JOIN literature_metadata_authors a ON a.literature_id=l.literature_id AND a.ordinal=0
       WHERE sr_query_continue()`,
    )
    .all(JSON.stringify(ids))
    .map((row) => {
      const literature_id = String(row.literature_id);
      return {
        literature_id,
        title: text(row.title) ?? "",
        year:
          row.publication_year === null ? null : Number(row.publication_year),
        author:
          row.author_kind === null
            ? null
            : (row as unknown as NonNullable<RecordFacts["author"]>),
        dois: JSON.parse(String(row.dois)) as string[],
        preprint: row.version_role === "preprint",
        volume: text(row.volume),
        pages: text(row.pages),
        form: text(row.publication_form),
        collected: row.collected === 1,
        level: state.get(literature_id)?.material_level ?? "none",
        abstract: row.abstract === 1,
      };
    });
}

/** Of 1,000 papers of the real library, up to 80 had another record. */
const ONE_READ = 1.1;
const LEAST_READ = 50;
/**
 * At least the first `limit` papers of a ranking, one record each, and how many
 * of the ranked records were read for them. Of all these the title is read, and
 * more only of those that share it.
 */
export function firstPapers(
  db: DatabaseSync,
  ranked: readonly { readonly id: string }[],
  limit: number,
): { readonly papers: readonly ShownRecord[]; readonly read: number } {
  const titles = db.prepare(
      `SELECT m.literature_id,m.title FROM json_each(?) wanted
       CROSS JOIN literature_metadata m ON m.literature_id=wanted.value`,
    ),
    keys = new Map<string, string[]>(),
    facts = new Map<string, RecordFacts>(),
    alone = (literature_id: string): ShownRecord => ({
      ...{ literature_id, place: literature_id, kind: "paper", others: [] },
    });
  let read = 0;
  for (let missing = Math.ceil(limit * ONE_READ); ; ) {
    const more = ranked.slice(read, read + missing).map(({ id }) => id);
    read += more.length;
    const met = new Set<string>();
    for (const { literature_id, title } of titles.all(JSON.stringify(more))) {
      const key = titleKey(text(title) ?? "");
      if (!key) continue;
      const same = keys.get(key) ?? [];
      keys.set(key, [...same, String(literature_id)]);
      if (same.length) met.add(key);
    }
    const wanted = [...met]
      .flatMap((key) => keys.get(key)!)
      .filter((id) => !facts.has(id));
    if (wanted.length)
      for (const record of factsOf(db, wanted))
        facts.set(record.literature_id, record);
    const shown = new Map<string, ShownRecord[]>();
    for (const record of onePerPaper(
      ranked.slice(0, read).flatMap(({ id }) => facts.get(id) ?? []),
    ))
      shown.set(record.place, [...(shown.get(record.place) ?? []), record]);
    const papers = ranked
      .slice(0, read)
      .flatMap(({ id }) => (facts.has(id) ? (shown.get(id) ?? []) : alone(id)));
    if (papers.length >= limit || read >= ranked.length)
      return { papers, read };
    missing = Math.max(limit - papers.length, LEAST_READ);
  }
}
