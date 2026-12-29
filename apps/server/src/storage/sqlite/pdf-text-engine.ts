import type { DatabaseSync } from "node:sqlite";
import type { LibraryQuery } from "@sciretriever/contracts";
import type { UnreadPdfs } from "../../literature/query.js";
import type { PdfTextPart } from "./pdf-text-schema.js";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  entriesOfFile,
  entryOf,
  PDF_TEXT,
  PDF_TEXT_ADDITION,
  PDF_TEXT_PAGES,
  PDF_TEXT_RULE,
}: typeof import("./pdf-text-schema.js") = await import(
  new URL("./pdf-text-schema" + suffix, import.meta.url).href
);
const {
  catalogBackfillPending,
  runCatalogBackfillBatch,
}: typeof import("./catalog-backfill.js") = await import(
  new URL("./catalog-backfill" + suffix, import.meta.url).href
);
const {
  bestPdfPages,
  ownTextSql,
  unparsedSql,
}: typeof import("./pdf-text-search.js") = await import(
  new URL("./pdf-text-search" + suffix, import.meta.url).href
);
const { filterAmong }: typeof import("./library-page.js") = await import(
  new URL("./library-page" + suffix, import.meta.url).href
);
const { ftsIndexText }: typeof import("../../literature/unicode-casefold.js") =
  await import(
    new URL("../../literature/unicode-casefold" + suffix, import.meta.url).href
  );

/** Entries one write removes, and PDFs one write puts in the queue. */
const REMOVED = 64;
const QUEUED = 1_024;

export type PdfTextOutcome = "read" | "empty" | "locked" | "failed";
/** What to do next about the PDFs' own texts; null when nothing is left. */
export type PdfTextTask =
  | { readonly todo: "queue" }
  | {
      readonly todo: "read" | "remove" | "none";
      readonly position: number;
      readonly asset: { readonly asset_id: string; readonly sha256: string };
    };
export interface PdfTextEntry extends PdfTextPart {
  readonly text: string;
}
/** One short write; `true` when the same write has more to do. */
export type PdfTextWrite =
  | { readonly op: "queue" }
  | { readonly op: "remove"; readonly asset_id: string }
  | {
      readonly op: "write";
      readonly asset_id: string;
      readonly entries: readonly PdfTextEntry[];
    }
  /** Looked at: what came of it, or null when its text is not needed. */
  | {
      readonly op: "settle";
      readonly position: number;
      readonly asset_id: string;
      readonly result: {
        readonly outcome: PdfTextOutcome;
        readonly page_count: number | null;
      } | null;
    };

export type PdfTextAction =
  /** The first of the queue but those of `skip`, by asset. */
  | { readonly op: "next"; readonly skip: readonly string[] }
  | { readonly op: "unread"; readonly query: LibraryQuery }
  | {
      readonly op: "pages";
      readonly ftsQuery: string;
      readonly limit: number;
    }
  | PdfTextWrite;

/** Read by another rule, or left half read by a stop. */
const OUTDATED = `SELECT asset_id FROM pdf_texts t WHERE (rule<>? OR outcome='reading')
  AND NOT EXISTS(SELECT 1 FROM pdf_text_pending p WHERE p.asset_id=t.asset_id)`;

function nextPdfText(
  db: DatabaseSync,
  skip: readonly string[],
): PdfTextTask | null {
  if (catalogBackfillPending(db, PDF_TEXT_ADDITION)) return { todo: "queue" };
  // Those of a withdrawn batch are read as well: nothing would tell the queue
  // that it is restored, and search leaves them out itself.
  const next = db
    .prepare(
      `SELECT p.position,p.asset_id,a.sha256,a.media_type,t.outcome,t.rule,
              EXISTS(SELECT 1 FROM literature_assets la WHERE la.asset_id=p.asset_id AND ${unparsedSql("la")}) AS wanted
       FROM pdf_text_pending p LEFT JOIN assets a ON a.asset_id=p.asset_id
       LEFT JOIN pdf_texts t ON t.asset_id=p.asset_id
       WHERE p.asset_id NOT IN (SELECT value FROM json_each(?))
       ORDER BY p.position DESC LIMIT 1`,
    )
    .get(JSON.stringify(skip));
  if (!next)
    return db.prepare(`${OUTDATED} LIMIT 1`).get(PDF_TEXT_RULE)
      ? { todo: "queue" }
      : null;
  const wanted = next.wanted === 1 && next.media_type === "application/pdf",
    done = next.rule === PDF_TEXT_RULE && next.outcome !== "reading";
  return {
    todo: wanted ? (done ? "none" : "read") : next.outcome ? "remove" : "none",
    position: Number(next.position),
    asset: {
      asset_id: String(next.asset_id),
      sha256: String(next.sha256),
    },
  };
}

/** Puts the PDFs already there in the queue, then those to be read again. */
function queue(db: DatabaseSync): boolean {
  const all = runCatalogBackfillBatch(db, PDF_TEXT_ADDITION, {
    "pdf-text-pending": (cursor) => {
      const rows = db
        .prepare(
          "SELECT rowid AS at,asset_id FROM literature_assets WHERE role IN ('primary-pdf','supplementary-pdf') AND rowid>? ORDER BY rowid LIMIT ?",
        )
        .all(Number(cursor ?? 0), QUEUED);
      db.prepare(
        "INSERT OR IGNORE INTO pdf_text_pending(asset_id) SELECT value FROM json_each(?)",
      ).run(JSON.stringify(rows.map((row) => row.asset_id)));
      return {
        done: rows.length < QUEUED,
        cursor: Number(rows.at(-1)?.at ?? 0),
        value: true,
      };
    },
  });
  if (all) return true;
  const { changes } = db
    .prepare(
      `INSERT OR IGNORE INTO pdf_text_pending(asset_id) ${OUTDATED} LIMIT ?`,
    )
    .run(PDF_TEXT_RULE, QUEUED);
  return Number(changes) === QUEUED;
}

function remove(db: DatabaseSync, asset_id: string): boolean {
  const file = db
    .prepare("SELECT file_id FROM pdf_texts WHERE asset_id=?")
    .get(asset_id);
  if (!file) return false;
  const { changes } = db
    .prepare(
      `DELETE FROM ${PDF_TEXT} WHERE rowid IN (SELECT id FROM ${PDF_TEXT}_content WHERE id BETWEEN ? AND ? LIMIT ?)`,
    )
    .run(...entriesOfFile(Number(file.file_id)), REMOVED);
  if (Number(changes) === REMOVED) return true;
  db.prepare("DELETE FROM pdf_texts WHERE asset_id=?").run(asset_id);
  return false;
}

/**
 * Of the papers a query lets through, whose main PDF is not parsed: how many
 * cannot be found by its own text. Those found are most, so it starts from the
 * others.
 */
function unreadPdfs(db: DatabaseSync, query: LibraryQuery): UnreadPdfs {
  const rows = db
    .prepare(
      `SELECT la.literature_id AS id,u.waiting FROM (
         SELECT asset_id,0 AS waiting FROM pdf_texts WHERE outcome IN ('empty','locked','failed')
           AND NOT EXISTS(SELECT 1 FROM pdf_text_pending p WHERE p.asset_id=pdf_texts.asset_id)
         UNION ALL
         SELECT asset_id,1 FROM pdf_text_pending p
           WHERE NOT EXISTS(SELECT 1 FROM pdf_texts t WHERE t.asset_id=p.asset_id AND t.outcome='read')
       ) u CROSS JOIN literature_assets la ON la.asset_id=u.asset_id AND la.role='primary-pdf'
       WHERE ${ownTextSql("la")}`,
    )
    .all();
  const { from, where, args } = filterAmong(
    db,
    query,
    rows.map((row) => String(row.id)),
  );
  const kept = new Set(
    db
      .prepare(`SELECT l.literature_id AS id ${from} ${where}`)
      .all(...args)
      .map((row) => String(row.id)),
  );
  const waiting = rows.filter((row) => row.waiting && kept.has(String(row.id)));
  return { waiting: waiting.length, unreadable: kept.size - waiting.length };
}

/** The text of an entry as the index keeps it, made before the write begins. */
const foldPdfText = (write: PdfTextWrite): PdfTextWrite =>
  write.op === "write"
    ? {
        ...write,
        entries: write.entries.map((entry) => ({
          ...entry,
          text: ftsIndexText(entry.text),
        })),
      }
    : write;

export function runPdfText(
  db: DatabaseSync,
  action: PdfTextAction,
  transaction: <T>(work: () => T) => T,
) {
  switch (action.op) {
    case "next":
      return nextPdfText(db, action.skip);
    case "unread":
      return unreadPdfs(db, action.query);
    case "pages":
      return bestPdfPages(db, action);
    default: {
      const write = foldPdfText(action);
      return transaction(() => writePdfText(db, write));
    }
  }
}

/** Within a write transaction, on a write that `foldPdfText` prepared. */
function writePdfText(db: DatabaseSync, write: PdfTextWrite): boolean {
  switch (write.op) {
    case "queue":
      return queue(db);
    case "remove":
      return remove(db, write.asset_id);
    case "write": {
      const { file_id } = db
        .prepare(
          `INSERT INTO pdf_texts(asset_id,outcome,rule) VALUES(?,'reading',?)
           ON CONFLICT(asset_id) DO UPDATE SET outcome='reading',rule=excluded.rule RETURNING file_id`,
        )
        .get(write.asset_id, PDF_TEXT_RULE)!;
      const insert = db.prepare(
        `INSERT OR REPLACE INTO ${PDF_TEXT}(rowid,text) VALUES(?,?)`,
      );
      for (const entry of write.entries)
        if (entry.text && entry.page <= PDF_TEXT_PAGES)
          insert.run(entryOf(Number(file_id), entry), entry.text);
      return false;
    }
    case "settle": {
      const { asset_id, position, result } = write;
      if (result)
        db.prepare(
          `INSERT INTO pdf_texts(asset_id,outcome,rule,page_count) VALUES(?,?,?,?)
           ON CONFLICT(asset_id) DO UPDATE SET outcome=excluded.outcome,rule=excluded.rule,page_count=excluded.page_count`,
        ).run(asset_id, result.outcome, PDF_TEXT_RULE, result.page_count);
      db.prepare("DELETE FROM pdf_text_pending WHERE position=?").run(position);
      return false;
    }
  }
}
