import type { DatabaseSync } from "node:sqlite";
import type {
  LiteratureId,
  PossibleDuplicateCandidate,
} from "@sciretriever/contracts";
import type { StoredDuplicatePair } from "./duplicates-engine.js";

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

function visibleMetaMap(
  db: DatabaseSync,
  ids: readonly string[],
  visibleSql: (col: string) => string,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!ids.length) return map;
  const rows = db
    .prepare(
      `SELECT l.literature_id,l.meta_literature_id
       FROM json_each(?) j
       JOIN literatures l ON l.literature_id=j.value
       WHERE ${visibleSql("l.literature_id")}`,
    )
    .all(JSON.stringify([...new Set(ids)])) as {
    literature_id: string;
    meta_literature_id: string;
  }[];
  for (const row of rows) {
    map.set(String(row.literature_id), String(row.meta_literature_id));
  }
  return map;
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
      const metaMap = visibleMetaMap(
        db,
        rows.flatMap((r) => [String(r.left_id), String(r.right_id)]),
        visibleSql,
      );
      for (const row of rows) {
        const left = String(row.left_id) as LiteratureId;
        const right = String(row.right_id) as LiteratureId;
        const leftMeta = metaMap.get(left);
        const rightMeta = metaMap.get(right);
        if (
          leftMeta !== undefined &&
          rightMeta !== undefined &&
          leftMeta !== rightMeta
        ) {
          collected.push({
            pair_id: formatVersionLinkPairId(left, right),
            literature_ids: [left, right],
            similarity: Number(row.similarity),
            reasons: ["title-similarity"],
          });
          if (collected.length > limit) break;
        }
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
      const metaMap = visibleMetaMap(
        db,
        slice.flatMap((p) => p.literature_ids),
        visibleSql,
      );
      for (const pair of slice) {
        const [a, b] = pair.literature_ids;
        const metaA = metaMap.get(a);
        const metaB = metaMap.get(b);
        if (metaA === undefined || metaB === undefined) continue;
        const [left, right] = a < b ? [a, b] : [b, a];
        // Only skip a scan pair when the link row was visible in Segment 1
        // (i.e. both sides are visible and belong to different MetaLiteratures).
        if (metaA !== metaB && hasLinkStmt.get(left, right)) continue;
        collected.push(pair);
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
  const best = new Map<string, number>();
  const record = (otherId: string, similarity: number) => {
    if (otherId === literatureId) return;
    const prev = best.get(otherId);
    if (prev === undefined || similarity > prev) best.set(otherId, similarity);
  };
  for (const row of db
    .prepare(VERSION_LINKS_DETAIL_FORWARD_SQL)
    .all(literatureId) as { other_id: string; similarity: number }[]) {
    record(String(row.other_id), Number(row.similarity));
  }
  for (const row of db
    .prepare(VERSION_LINKS_DETAIL_REVERSE_SQL)
    .all(literatureId) as { other_id: string; similarity: number }[]) {
    record(String(row.other_id), Number(row.similarity));
  }
  if (!best.size) return [];
  const ids = [...best.keys()];
  const rows = db
    .prepare(
      `SELECT l.literature_id,m.title,a.display_name AS first_author,m.publication_year
       FROM literatures l
       JOIN literature_metadata m ON m.literature_id=l.literature_id
       LEFT JOIN literature_metadata_authors a
         ON a.literature_id=l.literature_id AND a.ordinal=0
       WHERE l.literature_id IN (SELECT value FROM json_each(?))
         AND l.meta_literature_id<>?
         AND ${visibleSql("l.literature_id")}`,
    )
    .all(JSON.stringify(ids), metaLiteratureId) as {
    literature_id: string;
    title: string | null;
    first_author: string | null;
    publication_year: number | null;
  }[];
  return rows
    .map((r) => ({
      literature_id: String(r.literature_id) as LiteratureId,
      title: r.title === null ? null : String(r.title),
      first_author: r.first_author === null ? null : String(r.first_author),
      publication_year:
        r.publication_year === null ? null : Number(r.publication_year),
      similarity: best.get(String(r.literature_id))!,
    }))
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
