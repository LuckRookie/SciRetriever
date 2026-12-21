import type { StatementSync } from "node:sqlite";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  defineCatalogAddition,
  manifestObject,
  nameCatalogInsertColumns,
  objectKey,
}: typeof import("./catalog-ddl.js") = await import(
  new URL("./catalog-ddl" + suffix, import.meta.url).href
);
const {
  active,
  changes,
  discoveryGroupFields,
  discoveryMemberFields,
  findDiscovery,
  keysForIntake,
  lit,
  refreshDiscoveryIntegrity,
  shown,
  sides,
  subtreeOwners,
  trigger,
  withdrawalFolders,
  withdrawalLiterature,
}: typeof import("./library-paging-schema.js") = await import(
  new URL("./library-paging-schema" + suffix, import.meta.url).href
);

const topic = "topic_discovery_causes";
const citation = "citation_discovery_causes";
type Side = "new" | "old";

const utcMs = (expr: string) =>
  `strftime('%Y-%m-%dT%H:%M:%fZ',julianday(${expr}))`;
const minUtcMs = (expr: string) =>
  `strftime('%Y-%m-%dT%H:%M:%fZ',min(julianday(${expr})))`;
const maxUtcMs = (expr: string) =>
  `strftime('%Y-%m-%dT%H:%M:%fZ',max(julianday(${expr})))`;

/** Admission time within a discovery run: earliest topic observation, else intake_at, else run start (all canonical UTC ms). */
export const discoveryMemberAddedAtSql = (runId: string, litId: string) =>
  `coalesce((SELECT ${minUtcMs("p.observed_at")} FROM ${topic} tc JOIN metadata_observations o ON o.observation_id=tc.metadata_observation_id JOIN provenances p ON p.provenance_id=o.provenance_id WHERE tc.discovery_run_id=${runId} AND tc.actual_literature_id=${litId}),(SELECT li.intake_at FROM literature_intake li WHERE li.literature_id=${litId}),(SELECT ${utcMs("dr.started_at")} FROM discovery_runs dr WHERE dr.discovery_run_id=${runId}))`;

/** Admission time within an intake batch: earliest item row, else linked discovery run, else intake_at, else batch creation (all canonical UTC ms). */
export const intakeMemberAddedAtSql = (batchId: string, litId: string) =>
  `coalesce((SELECT ${minUtcMs("ii.created_at")} FROM intake_items ii WHERE ii.batch_id=${batchId} AND ii.literature_id=${litId} AND ii.literature_id IS NOT NULL),(SELECT ${discoveryMemberAddedAtSql("b.discovery_run_id", litId)} FROM intake_batches b WHERE b.batch_id=${batchId} AND b.discovery_run_id IS NOT NULL),(SELECT li.intake_at FROM literature_intake li WHERE li.literature_id=${litId}),(SELECT ${utcMs("b.created_at")} FROM intake_batches b WHERE b.batch_id=${batchId}))`;

export function refreshFolderMembersAdded(owners: string) {
  return [
    "DELETE FROM library_ordered_members WHERE kind IN ('folder','folder-tree') AND literature_id IN (" +
      owners +
      ")",
    "INSERT INTO library_ordered_members(kind,scope_id,literature_id,added_at) " +
      "WITH RECURSIVE direct(literature_id,folder_id,added_at) AS (" +
      `SELECT m.literature_id,m.folder_id,${utcMs("m.added_at")} FROM (` +
      owners +
      ") keys CROSS JOIN folder_members m ON m.literature_id=keys.literature_id " +
      "JOIN folders f USING(folder_id) WHERE " +
      shown("m.literature_id") +
      " AND " +
      active("folder", "m.folder_id") +
      " AND " +
      active("folder-member", "json_array(m.folder_id,m.literature_id)") +
      "), ancestors(literature_id,folder_id,added_at) AS (" +
      "SELECT literature_id,folder_id,added_at FROM direct UNION " +
      "SELECT a.literature_id,p.folder_id,a.added_at FROM ancestors a JOIN folders f ON f.folder_id=a.folder_id JOIN folders p ON p.folder_id=f.parent_id) " +
      "SELECT 'folder',d.folder_id,d.literature_id,d.added_at FROM direct d UNION ALL " +
      `SELECT 'folder-tree',a.folder_id,a.literature_id,${maxUtcMs("a.added_at")} FROM ancestors a GROUP BY a.literature_id,a.folder_id`,
  ];
}

function refreshMembersAdded(
  kind: "intake" | "discovery",
  keys: string,
  match: string,
  timeSql: string,
) {
  return [
    `DELETE FROM library_ordered_members WHERE (kind,scope_id,literature_id) IN (
       SELECT '${kind}',scope_id,literature_id FROM (${keys}))`,
    `INSERT INTO library_ordered_members(kind,scope_id,literature_id,added_at)
       SELECT '${kind}',k.scope_id,k.literature_id,${timeSql} FROM (${keys}) k
       WHERE ${shown("k.literature_id")} AND (${match})
       ON CONFLICT(kind,scope_id,literature_id) DO UPDATE SET added_at=excluded.added_at`,
  ];
}

function insertVisibleMemberAdded(
  kind: "intake" | "discovery",
  scope: string,
  literature: string,
  timeSql: string,
  visible = shown(literature),
) {
  return `INSERT INTO library_ordered_members(kind,scope_id,literature_id,added_at)
    SELECT '${kind}',${scope},${literature},${timeSql}
    WHERE ${visible}
    ON CONFLICT(kind,scope_id,literature_id) DO UPDATE SET added_at=excluded.added_at
    WHERE added_at IS NOT excluded.added_at`;
}

export const refreshIntakeMembersAdded = (keys: string) =>
  refreshMembersAdded(
    "intake",
    keys,
    "EXISTS(SELECT 1 FROM intake_batch_members m WHERE m.batch_id=k.scope_id AND m.literature_id=k.literature_id)",
    intakeMemberAddedAtSql("k.scope_id", "k.literature_id"),
  );

export const refreshDiscoveryMembersAdded = (keys: string) =>
  refreshMembersAdded(
    "discovery",
    keys,
    `EXISTS(SELECT 1 FROM ${topic} c WHERE c.discovery_run_id=k.scope_id AND c.actual_literature_id=k.literature_id) OR EXISTS(SELECT 1 FROM ${citation} c WHERE c.discovery_run_id=k.scope_id AND c.actual_literature_id=k.literature_id AND ${shown("c.source_literature_id")} AND ${shown("c.target_literature_id")})`,
    discoveryMemberAddedAtSql("k.scope_id", "k.literature_id"),
  );

const namedTrigger = (
  name: string,
  action: string,
  body: readonly string[],
  when = "",
) => nameCatalogInsertColumns(trigger(name, action, body, "AFTER", when));

function causeAfterTriggers(table: typeof topic | typeof citation) {
  const staged = ` FROM library_discovery_replaced WHERE source='${table}'`;
  const clear = "DELETE" + staged;
  const visible = [
    shown("new.actual_literature_id"),
    ...(table === citation
      ? [shown("new.source_literature_id"), shown("new.target_literature_id")]
      : []),
  ].join(" AND ");
  return sides.map((event) => {
    const select = (row: Side, member: boolean) =>
      member
        ? `SELECT ${row}.discovery_run_id AS scope_id,${row}.actual_literature_id AS literature_id`
        : `SELECT ${row}.discovery_run_id AS discovery_run_id,${row}.meta_literature_id AS meta_literature_id`;
    const keys = (member: boolean) =>
      [
        ...(event !== "INSERT" ? [select("old", member)] : []),
        ...(event !== "DELETE" ? [select("new", member)] : []),
        `SELECT ${member ? discoveryMemberFields : discoveryGroupFields}${staged}`,
      ].join(" UNION ");
    return namedTrigger(
      `${table}_${event.toLowerCase()}`,
      `${event} ON ${table}`,
      [
        ...(event === "INSERT"
          ? [
              insertVisibleMemberAdded(
                "discovery",
                "new.discovery_run_id",
                "new.actual_literature_id",
                discoveryMemberAddedAtSql(
                  "new.discovery_run_id",
                  "new.actual_literature_id",
                ),
                visible,
              ),
              ...refreshDiscoveryMembersAdded(
                `SELECT ${discoveryMemberFields}${staged}`,
              ),
            ]
          : refreshDiscoveryMembersAdded(keys(true))),
        ...refreshDiscoveryIntegrity(keys(false)),
        clear,
      ],
    );
  });
}

const REPLACED_TABLE_AND_INDEXES = [
  "CREATE TABLE library_ordered_members(kind TEXT NOT NULL,scope_id TEXT NOT NULL,literature_id TEXT NOT NULL,added_at TEXT,PRIMARY KEY(kind,scope_id,literature_id)) STRICT, WITHOUT ROWID",
  "CREATE INDEX library_ordered_members_order ON library_ordered_members(kind,scope_id,added_at DESC,literature_id)",
  "CREATE INDEX library_ordered_members_literature ON library_ordered_members(literature_id,kind)",
] as const;

const NEW_INDEXES = [
  "CREATE INDEX intake_items_batch_literature ON intake_items(batch_id,literature_id,created_at) WHERE literature_id IS NOT NULL",
] as const;

const REPLACED_TRIGGERS = [
  ...changes("folder_members", lit, refreshFolderMembersAdded, {
    update: "folder_id,literature_id,added_at",
  }).map(nameCatalogInsertColumns),
  ...changes("folders", subtreeOwners, refreshFolderMembersAdded, {
    update: "folder_id,parent_id",
  }).map(nameCatalogInsertColumns),
  namedTrigger(
    "intake_batch_members_insert",
    "INSERT ON intake_batch_members",
    [
      insertVisibleMemberAdded(
        "intake",
        "new.batch_id",
        "new.literature_id",
        intakeMemberAddedAtSql("new.batch_id", "new.literature_id"),
      ),
    ],
  ),
  ...changes(
    "intake_batch_members",
    (s) =>
      `SELECT ${s}.batch_id AS scope_id,${s}.literature_id AS literature_id`,
    refreshIntakeMembersAdded,
    { update: "batch_id,literature_id", events: ["UPDATE", "DELETE"] },
  ).map(nameCatalogInsertColumns),
  // Keep citation/legacy/no-item batch and discovery fallbacks synchronized
  // with literature_intake without ever touching folder/folder-tree rows.
  ...changes(
    "literature_intake",
    lit,
    (owners) => [
      ...refreshIntakeMembersAdded(keysForIntake(owners)),
      ...refreshDiscoveryMembersAdded(
        findDiscovery(owners, discoveryMemberFields),
      ),
    ],
    {
      update: "literature_id,intake_at",
      when: (event) =>
        event === "UPDATE"
          ? "old.literature_id IS NOT new.literature_id OR old.intake_at IS NOT new.intake_at"
          : "",
    },
  ).map(nameCatalogInsertColumns),
  ...sides.map((event) => {
    const select = (query: (side: Side) => string) =>
      event === "INSERT"
        ? query("new")
        : event === "DELETE"
          ? query("old")
          : query("old") + " UNION " + query("new");
    const owners = select(withdrawalLiterature);
    return namedTrigger(
      `visibility_${event.toLowerCase()}`,
      `${event === "UPDATE" ? "UPDATE OF object_kind,object_id" : event} ON intake_withdrawn_objects`,
      [
        ...refreshFolderMembersAdded(
          `SELECT DISTINCT literature_id FROM (${select(withdrawalFolders)}) WHERE literature_id IS NOT NULL`,
        ),
        ...refreshIntakeMembersAdded(keysForIntake(owners)),
        ...refreshDiscoveryMembersAdded(
          findDiscovery(owners, discoveryMemberFields),
        ),
      ],
    );
  }),
  ...causeAfterTriggers(topic),
  ...causeAfterTriggers(citation),
  ...sides.map((event) => {
    const owners =
      event === "INSERT"
        ? lit("new")
        : event === "DELETE"
          ? lit("old")
          : lit("old") + " UNION " + lit("new");
    return namedTrigger(
      `trash_${event.toLowerCase()}`,
      `${event === "UPDATE" ? "UPDATE OF literature_id" : event} ON library_trash`,
      [
        ...refreshFolderMembersAdded(owners),
        ...refreshIntakeMembersAdded(keysForIntake(owners)),
        ...refreshDiscoveryMembersAdded(
          findDiscovery(owners, discoveryMemberFields),
        ),
      ],
      event === "UPDATE"
        ? " WHEN old.literature_id IS NOT new.literature_id"
        : "",
    );
  }),
] as const;

const NEW_TRIGGERS = [
  ...changes(
    "intake_items",
    (s) =>
      `SELECT ${s}.batch_id AS scope_id,${s}.literature_id AS literature_id WHERE ${s}.literature_id IS NOT NULL`,
    refreshIntakeMembersAdded,
    {
      update: "batch_id,literature_id,created_at",
      when: (event) =>
        event === "INSERT"
          ? "new.literature_id IS NOT NULL"
          : event === "DELETE"
            ? "old.literature_id IS NOT NULL"
            : "old.literature_id IS NOT NULL OR new.literature_id IS NOT NULL",
    },
  ).map(nameCatalogInsertColumns),
] as const;

const STATEMENTS = [
  ...REPLACED_TABLE_AND_INDEXES,
  ...NEW_INDEXES,
  ...REPLACED_TRIGGERS,
  ...NEW_TRIGGERS,
] as const;

const REPLACES = [...REPLACED_TABLE_AND_INDEXES, ...REPLACED_TRIGGERS].map(
  (sql) => objectKey(manifestObject(sql)),
);

/**
 * Re-key `library_ordered_members` from `intake_at` to each workset's own
 * added time (folder_members.added_at / subtree max, batch admission time,
 * discovery admission time) and rebuild the projection in bounded slices.
 */
export const LIBRARY_ADDED_AT_ORDER_ADDITION = defineCatalogAddition(
  "library-added-at-order",
  STATEMENTS,
  ["library-ordered-members"],
  STATEMENTS,
  [],
  REPLACES,
  [],
);

const range = "WHERE rowid BETWEEN ? AND ?";
const BACKFILL_STAGES = [
  {
    table: "folder_members",
    writes: refreshFolderMembersAdded(
      `SELECT DISTINCT literature_id FROM folder_members ${range}`,
    ),
  },
  {
    table: "intake_batch_members",
    writes: refreshIntakeMembersAdded(
      `SELECT batch_id AS scope_id,literature_id FROM intake_batch_members ${range}`,
    ),
  },
  {
    table: topic,
    writes: refreshDiscoveryMembersAdded(
      `SELECT DISTINCT discovery_run_id AS scope_id,actual_literature_id AS literature_id FROM ${topic} ${range}`,
    ),
  },
  {
    table: citation,
    writes: refreshDiscoveryMembersAdded(
      `SELECT DISTINCT discovery_run_id AS scope_id,actual_literature_id AS literature_id FROM ${citation} ${range}`,
    ),
  },
] as const;

export interface AddedAtBackfillCursor {
  readonly stage: number;
  readonly after_rowid: string | null;
}

/** Rebuild `library_ordered_members` in bounded slices without re-scanning unrelated tables. */
function backfillAddedAtMembers(
  prepare: (sql: string) => StatementSync,
  limit: number,
  rawCursor: unknown,
): { readonly done: boolean; readonly cursor: AddedAtBackfillCursor } {
  const saved =
    rawCursor && typeof rawCursor === "object"
      ? (rawCursor as Partial<AddedAtBackfillCursor>)
      : null;
  let stage = Number.isInteger(saved?.stage) ? Number(saved!.stage) : 0;
  let previous: bigint | null =
    typeof saved?.after_rowid === "string" ? BigInt(saved.after_rowid) : null;
  let remaining = limit;
  while (stage < BACKFILL_STAGES.length && remaining > 0) {
    const input = BACKFILL_STAGES[stage]!;
    const select = prepare(
      `SELECT rowid AS position FROM ${input.table} ${previous === null ? "" : "WHERE rowid>?"} ORDER BY rowid LIMIT ?`,
    );
    select.setReadBigInts(true);
    const page =
      previous === null
        ? select.all(remaining)
        : select.all(previous, remaining);
    const first = page[0]?.position as bigint | undefined;
    const last = page.at(-1)?.position as bigint | undefined;
    if (first !== undefined && last !== undefined)
      for (const sql of input.writes) prepare(sql).run(first, last);
    if (page.length < remaining) {
      stage++;
      previous = null;
    } else previous = last!;
    remaining -= page.length;
  }
  return {
    done: stage >= BACKFILL_STAGES.length,
    cursor: {
      stage,
      after_rowid: previous === null ? null : String(previous),
    },
  };
}

export function runAddedAtBackfillStep(
  prepare: (sql: string) => StatementSync,
  cursor: unknown,
  defaultKeys: number,
  drainDirty: (keys: number) => number,
  visit: (step: (keys: number) => boolean) => void,
  moreAfter: boolean,
) {
  let repaired = 0;
  let state = { done: false, cursor };
  const step = (keys: number) => {
    repaired += drainDirty(keys);
    state = backfillAddedAtMembers(prepare, keys, state.cursor);
    return !state.done;
  };
  visit(step);
  void defaultKeys;
  return {
    done: state.done,
    cursor: state.cursor,
    value: { rebuilt: 0, repaired, more: !state.done || moreAfter },
  };
}
