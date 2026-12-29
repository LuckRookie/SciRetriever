import type { DatabaseSync } from "node:sqlite";
import type {
  DuplicateReason,
  LiteratureId,
  PossibleDuplicateCandidate,
} from "@sciretriever/contracts";
import type {
  DuplicateScanPaperRow,
  StoredDuplicatePair,
} from "./duplicates-engine.js";

const sibling = (name: string) =>
  import(
    new URL(
      `./${name}.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`,
      import.meta.url,
    ).href
  );
const { catalogBackfillPending }: typeof import("./catalog-backfill.js") =
  await sibling("catalog-backfill");
const {
  LITERATURE_VERSION_LINKS_ADDITION,
}: typeof import("./literature-version-links-schema.js") = await sibling(
  "literature-version-links-schema",
);

const {
  bandedTitleSimilarity,
  firstAuthorFamily,
  isExplicitNonDuplicateTitles,
}: typeof import("../../literature/duplicate-scan-rules.js") = await sibling(
  "../../literature/duplicate-scan-rules",
);
const {
  normalizeRecognitionTitle,
}: typeof import("../../literature/import-clues.js") = await sibling(
  "../../literature/import-clues",
);

/** True while `literature-version-links` background backfill has not finished yet. */
export function versionLinksBackfillPending(db: DatabaseSync): boolean {
  return catalogBackfillPending(db, LITERATURE_VERSION_LINKS_ADDITION);
}

export const VERSION_LINKS_DETAIL_FORWARD_SQL =
  "SELECT right_id AS other_id,similarity FROM literature_version_links WHERE left_id=?";

export const VERSION_LINKS_DETAIL_REVERSE_SQL =
  "SELECT left_id AS other_id,similarity FROM literature_version_links WHERE right_id=?";

export const VERSION_LINKS_PAGE_FIRST_SQL =
  "SELECT left_id,right_id,similarity FROM literature_version_links ORDER BY similarity DESC,left_id ASC,right_id ASC LIMIT ?";

export const VERSION_LINKS_PAGE_NEXT_SQL =
  "SELECT left_id,right_id,similarity FROM literature_version_links WHERE similarity<=? AND (similarity<? OR left_id>? OR (left_id=? AND right_id>?)) ORDER BY similarity DESC,left_id ASC,right_id ASC LIMIT ?";

export const VERSION_LINKS_BY_PK_SQL =
  "SELECT left_id,right_id,similarity FROM literature_version_links WHERE left_id=? AND right_id=?";

export function formatVersionLinkPairId(
  left: LiteratureId,
  right: LiteratureId,
): string {
  return `intake:${left}:${right}`;
}

export function parseVersionLinkPairId(
  pairId: string,
): readonly [LiteratureId, LiteratureId] | null {
  if (!pairId.startsWith("intake:")) return null;
  const rest = pairId.slice("intake:".length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep === rest.length - 1 || rest.indexOf(":", sep + 1) >= 0)
    return null;
  const left = rest.slice(0, sep) as LiteratureId;
  const right = rest.slice(sep + 1) as LiteratureId;
  return left < right ? [left, right] : null;
}

type PairPaper = Omit<DuplicateScanPaperRow, "title" | "has_stable_id"> & {
  readonly meta_literature_id: string;
  readonly title: string | null;
};

/** The visible ones among these papers, as their records are now. */
function visiblePapers(
  db: DatabaseSync,
  ids: readonly string[],
  visibleSql: (col: string) => string,
): Map<string, PairPaper> {
  if (!ids.length) return new Map();
  const rows = db
    .prepare(
      `SELECT l.literature_id,l.meta_literature_id,m.title,m.publication_year,
              a.kind AS author_kind,a.display_name AS author_display_name,
              a.family_name AS author_family_name
       FROM json_each(?) j
       JOIN literatures l ON l.literature_id=j.value
       LEFT JOIN literature_metadata m ON m.literature_id=l.literature_id
       LEFT JOIN literature_metadata_authors a
         ON a.literature_id=l.literature_id AND a.ordinal=0
       WHERE ${visibleSql("l.literature_id")}`,
    )
    .all(JSON.stringify([...new Set(ids)])) as unknown as PairPaper[];
  return new Map(rows.map((row) => [row.literature_id, row]));
}

/**
 * A stored pair as the two records stand now, or null when they no longer
 * look alike. It was stored with the titles of its day, often a PDF's own
 * title field (“标题”), and those are corrected later: a list must not claim
 * what the titles beside it contradict (technical 03 6.4.17). Identifiers are
 * not judged here: two that differ do not make the pair untrue.
 */
function pairNow(
  left: PairPaper,
  right: PairPaper,
  reasons: readonly DuplicateReason[],
): Pick<StoredDuplicatePair, "similarity" | "reasons"> | null {
  if (!left.title || !right.title) return null;
  const a = normalizeRecognitionTitle(left.title),
    b = normalizeRecognitionTitle(right.title);
  if (isExplicitNonDuplicateTitles(a, b)) return null;
  const similarity = bandedTitleSimilarity(a, b);
  if (similarity === null) return null;
  const families = [firstAuthorFamily(left), firstAuthorFamily(right)],
    years = [left.publication_year, right.publication_year];
  const authorsKnown = families.every((family) => family !== null),
    yearsKnown = years.every((year) => year !== null);
  if (authorsKnown && families[0] !== families[1]) return null;
  if (yearsKnown && Math.abs(years[0]! - years[1]!) > 1) return null;
  return {
    similarity,
    reasons: reasons.filter(
      (reason) =>
        (reason !== "first-author" || authorsKnown) &&
        (reason !== "year" || yearsKnown),
    ),
  };
}

/**
 * Look up one `intake:<left>:<right>` suspected-duplicate pair by primary key
 * on `literature_version_links` for `duplicates_merge` validation.
 */
export function findVersionLinkPair(
  db: DatabaseSync,
  pairId: string,
): StoredDuplicatePair | null {
  const parsed = parseVersionLinkPairId(pairId);
  if (!parsed) return null;
  const [left, right] = parsed;
  const row = db.prepare(VERSION_LINKS_BY_PK_SQL).get(left, right) as
    | { left_id: string; right_id: string; similarity: number }
    | undefined;
  if (!row) return null;
  const metas = db
    .prepare(
      "SELECT literature_id,meta_literature_id FROM literatures WHERE literature_id IN (?,?)",
    )
    .all(left, right) as {
    literature_id: string;
    meta_literature_id: string;
  }[];
  if (metas.length < 2) return null;
  if (
    String(metas[0]!.meta_literature_id) ===
    String(metas[1]!.meta_literature_id)
  )
    return null;
  return {
    pair_id: pairId,
    literature_ids: [left, right],
    similarity: Number(row.similarity),
    reasons: ["title-similarity"],
  };
}

/**
 * Two-segment bounded pagination for `duplicates_query`:
 * 1. Segment 1: SQL-indexed keyset pagination over `literature_version_links`
 *    (`literature_version_links_order`, `similarity DESC, left_id ASC, right_id ASC`).
 * 2. Segment 2: `latestCompletedScan` pairs, skipping pairs already present in
 *    `literature_version_links` via O(1) primary-key lookup.
 */
export function selectVisibleDuplicatePairsPage(
  db: DatabaseSync,
  scanPairs: readonly StoredDuplicatePair[],
  cursor: string | null,
  limit: number,
  visibleSql: (col: string) => string,
): {
  readonly pairs: readonly StoredDuplicatePair[];
  readonly hasMore: boolean;
} {
  const collected: StoredDuplicatePair[] = [];
  const chunkSize = Math.max(limit * 2, 100);
  const inVersionLinks = cursor === null || cursor.startsWith("intake:");

  if (inVersionLinks) {
    let after: { similarity: number; left: string; right: string } | null =
      null;
    if (cursor !== null) {
      const parsed = parseVersionLinkPairId(cursor);
      if (!parsed) return { pairs: [], hasMore: false };
      const existing = db
        .prepare(VERSION_LINKS_BY_PK_SQL)
        .get(parsed[0], parsed[1]) as { similarity: number } | undefined;
      if (!existing) return { pairs: [], hasMore: false };
      after = {
        similarity: Number(existing.similarity),
        left: parsed[0],
        right: parsed[1],
      };
    }
    const firstStmt = db.prepare(VERSION_LINKS_PAGE_FIRST_SQL);
    const nextStmt = db.prepare(VERSION_LINKS_PAGE_NEXT_SQL);
    while (collected.length <= limit) {
      const rows = (
        after === null
          ? firstStmt.all(chunkSize)
          : nextStmt.all(
              after.similarity,
              after.similarity,
              after.left,
              after.left,
              after.right,
              chunkSize,
            )
      ) as { left_id: string; right_id: string; similarity: number }[];
      if (!rows.length) break;
      const papers = visiblePapers(
        db,
        rows.flatMap((r) => [String(r.left_id), String(r.right_id)]),
        visibleSql,
      );
      for (const row of rows) {
        const left = String(row.left_id) as LiteratureId;
        const right = String(row.right_id) as LiteratureId;
        const leftPaper = papers.get(left);
        const rightPaper = papers.get(right);
        if (
          !leftPaper ||
          !rightPaper ||
          leftPaper.meta_literature_id === rightPaper.meta_literature_id
        )
          continue;
        const now = pairNow(leftPaper, rightPaper, ["title-similarity"]);
        if (!now) continue;
        collected.push({
          pair_id: formatVersionLinkPairId(left, right),
          literature_ids: [left, right],
          ...now,
        });
        if (collected.length > limit) break;
      }
      if (rows.length < chunkSize) break;
      const last = rows.at(-1)!;
      after = {
        similarity: Number(last.similarity),
        left: String(last.left_id),
        right: String(last.right_id),
      };
    }
  }

  if (collected.length <= limit && scanPairs.length) {
    let scanStart = 0;
    if (!inVersionLinks && cursor !== null) {
      const index = scanPairs.findIndex((p) => p.pair_id === cursor);
      if (index < 0) return { pairs: [], hasMore: false };
      scanStart = index + 1;
    }
    const hasLinkStmt = db.prepare(
      "SELECT 1 FROM literature_version_links WHERE left_id=? AND right_id=?",
    );
    for (
      let pos = scanStart;
      pos < scanPairs.length && collected.length <= limit;
      pos += chunkSize
    ) {
      const slice = scanPairs.slice(pos, pos + chunkSize);
      const papers = visiblePapers(
        db,
        slice.flatMap((p) => p.literature_ids),
        visibleSql,
      );
      for (const pair of slice) {
        const [a, b] = pair.literature_ids;
        const paperA = papers.get(a);
        const paperB = papers.get(b);
        if (!paperA || !paperB) continue;
        const [left, right] = a < b ? [a, b] : [b, a];
        // Only skip a scan pair when the link row was visible in Segment 1
        // (i.e. both sides are visible and belong to different MetaLiteratures).
        if (
          paperA.meta_literature_id !== paperB.meta_literature_id &&
          hasLinkStmt.get(left, right)
        )
          continue;
        const now = pairNow(paperA, paperB, pair.reasons);
        if (!now) continue;
        collected.push({ ...pair, ...now });
        if (collected.length > limit) break;
      }
    }
  }

  return {
    pairs: collected.slice(0, limit),
    hasMore: collected.length > limit,
  };
}

/**
 * Read live suspected-duplicate relations involving `literatureId` in both
 * directions using `literature_version_links` primary key (`left_id`) and
 * secondary covering index (`literature_version_links_right` on `right_id`).
 */
export function readLiteraturePossibleDuplicates(
  db: DatabaseSync,
  literatureId: string,
  metaLiteratureId: string,
  visibleSql: (col: string) => string,
): readonly PossibleDuplicateCandidate[] {
  const others = [
    VERSION_LINKS_DETAIL_FORWARD_SQL,
    VERSION_LINKS_DETAIL_REVERSE_SQL,
  ]
    .flatMap((sql) => db.prepare(sql).all(literatureId))
    .map((row) => String(row.other_id));
  if (!others.length) return [];
  // The paper itself may be in recently deleted and still be read by ID.
  const own = visiblePapers(db, [literatureId], () => "TRUE").get(literatureId);
  if (!own) return [];
  const papers = visiblePapers(db, others, visibleSql);
  return [...papers.values()]
    .flatMap((paper): PossibleDuplicateCandidate[] => {
      if (paper.meta_literature_id === metaLiteratureId) return [];
      const now = pairNow(own, paper, []);
      return now
        ? [
            {
              literature_id: paper.literature_id,
              title: paper.title,
              first_author: paper.author_display_name,
              publication_year: paper.publication_year,
              similarity: now.similarity,
            },
          ]
        : [];
    })
    .sort(
      (a, b) =>
        b.similarity - a.similarity ||
        (a.literature_id < b.literature_id
          ? -1
          : a.literature_id > b.literature_id
            ? 1
            : 0),
    );
}

/** Detail snapshot fields for suspected duplicates plus backfill-in-progress marker. */
export function readLiteraturePossibleDuplicatesFields(
  db: DatabaseSync,
  literatureId: string,
  metaLiteratureId: string,
  visibleSql: (col: string) => string,
): {
  readonly possible_duplicates: readonly PossibleDuplicateCandidate[];
  readonly possible_duplicates_updating?: true;
} {
  return {
    possible_duplicates: readLiteraturePossibleDuplicates(
      db,
      literatureId,
      metaLiteratureId,
      visibleSql,
    ),
    ...(versionLinksBackfillPending(db)
      ? { possible_duplicates_updating: true as const }
      : {}),
  };
}
