const {
  readableLiteratureSql,
  visibleLiteratureSql,
  visibleObjectSql,
  literatureWithdrawn,
}: typeof import("./intake-visibility.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./intake-visibility.ts"
      : "./intake-visibility.js",
    import.meta.url,
  ).href
);
import type { DatabaseSync } from "node:sqlite";
import {
  markTags,
  MARK_LOCATE_METHOD,
  parseAsset,
  parseLiteratureId,
  parseMarkTarget,
  type Asset,
  type MarkTarget,
  parseMarkOperation,
  parseReadingMark,
  sortMarks,
  type MarkDocumentAnchor,
  type MarkPdfAnchor,
  type ReadingMark,
} from "@sciretriever/contracts";
const { recordIntakeObject }: typeof import("./intake-objects.js") =
  await import(
    new URL(
      import.meta.url.endsWith(".ts")
        ? "./intake-objects.ts"
        : "./intake-objects.js",
      import.meta.url,
    ).href
  );

/** Deleted marks stay restorable for this long, then the next write removes them. */
const RETAIN_DELETED_MS = 30 * 86400000;

function fail(code: string): never {
  throw Object.assign(new Error(code), { code });
}
function present(db: DatabaseSync, row: Record<string, unknown>): ReadingMark {
  const note = String(row.note);
  return parseReadingMark({
    mark_id: row.mark_id,
    literature_id: row.literature_id,
    kind: row.kind,
    color: row.color,
    note,
    tags: markTags(note),
    quote: row.quote,
    quote_prefix: row.quote_prefix,
    quote_suffix: row.quote_suffix,
    pdf:
      row.pdf_sha256 === null
        ? null
        : {
            sha256: row.pdf_sha256,
            page: Number(row.pdf_page),
            rects: JSON.parse(String(row.pdf_rects_json)) as unknown,
            ...(row.pdf_continued_json === null
              ? {}
              : {
                  continued: JSON.parse(
                    String(row.pdf_continued_json),
                  ) as unknown,
                }),
          },
    document:
      row.document_version_id === null
        ? null
        : {
            document_version_id: row.document_version_id,
            start_utf8: Number(row.document_start_utf8),
            end_utf8: Number(row.document_end_utf8),
          },
    created_at: row.created_at,
    updated_at: row.updated_at,
    deleted_at: row.deleted_at,
    places: db
      .prepare(
        "SELECT mark_id,target_kind,target_id,pdf_page,pdf_rects_json,pdf_continued_json,document_start_utf8,document_end_utf8,similarity,method,located_at FROM reading_mark_places WHERE mark_id=? AND method=? ORDER BY target_kind,target_id",
      )
      .all(String(row.mark_id), MARK_LOCATE_METHOD)
      .map((place) => ({
        target:
          place.target_kind === "pdf"
            ? {
                pdf: {
                  sha256: place.target_id,
                  page: place.pdf_page,
                  rects: JSON.parse(String(place.pdf_rects_json)),
                  ...(place.pdf_continued_json === null
                    ? {}
                    : {
                        continued: JSON.parse(String(place.pdf_continued_json)),
                      }),
                },
              }
            : {
                document: {
                  document_version_id: place.target_id,
                  start_utf8: place.document_start_utf8,
                  end_utf8: place.document_end_utf8,
                },
              },
        similarity: place.similarity,
        method: place.method,
        located_at: place.located_at,
      })),
  });
}
function mark(db: DatabaseSync, id: string) {
  const row = db
    .prepare(
      "SELECT mark_id,literature_id,kind,color,note,quote,quote_prefix,quote_suffix,pdf_sha256,pdf_page,pdf_rects_json,pdf_continued_json,document_version_id,document_start_utf8,document_end_utf8,created_at,updated_at,deleted_at,actor FROM reading_marks WHERE mark_id=?",
    )
    .get(id);
  if (
    !row ||
    literatureWithdrawn(db, String(row.literature_id)) ||
    db
      .prepare(
        "SELECT 1 FROM intake_withdrawn_objects WHERE object_kind='mark' AND object_id=?",
      )
      .get(id)
  )
    fail("mark-not-found");
  return row;
}
/** An anchor must name this paper's own PDF (primary, supplementary, or active PDF attachment) or one of its own full-text versions. */
function checkPdf(db: DatabaseSync, literatureId: string, pdf: MarkPdfAnchor) {
  if (
    !db
      .prepare(
        `SELECT 1 FROM literature_assets la JOIN assets a USING(asset_id) WHERE la.literature_id=? AND a.sha256=? AND a.media_type='application/pdf'
         UNION ALL
         SELECT 1 FROM literature_attachments att JOIN assets a USING(asset_id) WHERE att.literature_id=? AND a.sha256=? AND att.media_type='application/pdf' AND att.removed_at IS NULL
         LIMIT 1`,
      )
      .get(literatureId, pdf.sha256, literatureId, pdf.sha256)
  )
    fail("mark-anchor-invalid");
}
function checkDocument(
  db: DatabaseSync,
  literatureId: string,
  document: MarkDocumentAnchor,
) {
  const row = db
    .prepare(
      "SELECT literature_id,markdown_byte_size FROM document_versions WHERE document_version_id=?",
    )
    .get(document.document_version_id);
  if (
    !row ||
    row.literature_id !== literatureId ||
    document.end_utf8 > Number(row.markdown_byte_size)
  )
    fail("mark-anchor-invalid");
}
/** Main PDF revisions share a part; each supplementary or PDF attachment is its own part. */
function part(
  db: DatabaseSync,
  literature: string,
  asset: string | null,
  markContext?: { readonly kind: unknown; readonly created_at: unknown },
): string {
  if (!asset) return "main";
  const row = db
    .prepare(
      "SELECT role FROM literature_assets WHERE literature_id=? AND asset_id=? ORDER BY CASE WHEN role='primary-pdf' THEN 0 ELSE 1 END LIMIT 1",
    )
    .get(literature, asset);
  if (row) return row.role === "primary-pdf" ? "main" : String(asset);
  const att = db
    .prepare(
      "SELECT added_at FROM literature_attachments WHERE literature_id=? AND asset_id=? LIMIT 1",
    )
    .get(literature, asset) as { added_at: string } | undefined;
  if (att) {
    // A highlight created on a former primary PDF before set-primary swapped it
    // down still belongs to the main part so it can relocate onto the new primary PDF.
    if (
      markContext?.kind === "highlight" &&
      typeof markContext.created_at === "string" &&
      markContext.created_at < String(att.added_at)
    )
      return "main";
    return `attachment:${asset}`;
  }
  return "main";
}
function placeTarget(
  db: DatabaseSync,
  old: Record<string, unknown>,
  target: MarkTarget,
): Asset | null {
  if (old.deleted_at !== null) fail("mark-deleted");
  const literature = String(old.literature_id);
  let origin: string | null = null;
  if (old.document_version_id !== null) {
    const source = db
      .prepare(
        "SELECT source_asset_id FROM document_versions WHERE document_version_id=? AND literature_id=?",
      )
      .get(String(old.document_version_id), literature);
    if (!source) fail("mark-anchor-invalid");
    origin = String(source.source_asset_id);
  } else if (old.pdf_sha256 !== null) {
    const source =
      db
        .prepare(
          "SELECT a.asset_id FROM assets a JOIN literature_assets la USING(asset_id) WHERE la.literature_id=? AND a.sha256=? ORDER BY CASE WHEN la.role='primary-pdf' THEN 0 ELSE 1 END LIMIT 1",
        )
        .get(literature, String(old.pdf_sha256)) ??
      db
        .prepare(
          "SELECT a.asset_id FROM assets a JOIN literature_attachments att USING(asset_id) WHERE att.literature_id=? AND a.sha256=? LIMIT 1",
        )
        .get(literature, String(old.pdf_sha256));
    origin = source ? String(source.asset_id) : null;
  }
  const sourcePart = part(db, literature, origin, {
    kind: old.kind,
    created_at: old.created_at,
  });
  if ("document" in target) {
    // Region captures carry no text to relocate, and retain their PDF only.
    if (old.kind === "region") fail("mark-anchor-invalid");
    checkDocument(db, literature, target.document);
    const version = db
      .prepare(
        "SELECT source_asset_id FROM document_versions WHERE document_version_id=?",
      )
      .get(target.document.document_version_id)!;
    const asset = String(version.source_asset_id);
    if (part(db, literature, asset) !== sourcePart) fail("mark-anchor-invalid");
    return null;
  }
  checkPdf(db, literature, target.pdf);
  if (
    old.kind === "region" &&
    (old.pdf_sha256 !== target.pdf.sha256 || target.pdf.continued !== undefined)
  )
    fail("mark-anchor-invalid");
  const asset =
    db
      .prepare(
        "SELECT a.asset_id,a.sha256,a.size_bytes,a.media_type,a.relative_path FROM assets a JOIN literature_assets la USING(asset_id) WHERE la.literature_id=? AND a.sha256=? AND a.media_type='application/pdf' ORDER BY CASE WHEN la.role='primary-pdf' THEN 0 ELSE 1 END LIMIT 1",
      )
      .get(literature, target.pdf.sha256) ??
    db
      .prepare(
        "SELECT a.asset_id,a.sha256,a.size_bytes,a.media_type,a.relative_path FROM assets a JOIN literature_attachments att USING(asset_id) WHERE att.literature_id=? AND a.sha256=? AND att.media_type='application/pdf' AND att.removed_at IS NULL LIMIT 1",
      )
      .get(literature, target.pdf.sha256)!;
  if (part(db, literature, String(asset.asset_id)) !== sourcePart)
    fail("mark-anchor-invalid");
  return parseAsset({
    asset_id: asset.asset_id,
    sha256: asset.sha256,
    size_bytes: asset.size_bytes,
    media_type: asset.media_type,
    path: asset.relative_path,
  });
}
export function runMarkStorage(db: DatabaseSync, value: unknown): unknown {
  const r = value as {
    operation: string;
    request: unknown;
    now?: string;
    actor?: string;
    mark_id?: string;
    intake_batch_id?: string;
    check_only?: boolean;
    page_count?: number;
  };
  if (r.operation === "check-anchor") {
    const req = r.request as { literature_id?: unknown; target?: unknown };
    const literatureId = parseLiteratureId(req?.literature_id);
    const target = parseMarkTarget(req?.target);
    db.exec("BEGIN");
    try {
      if (
        !db
          .prepare(
            `SELECT 1 FROM literatures WHERE literature_id=? AND ${visibleLiteratureSql("literature_id")}`,
          )
          .get(literatureId)
      )
        fail("literature-not-found");
      if ("pdf" in target) checkPdf(db, literatureId, target.pdf);
      else checkDocument(db, literatureId, target.document);
      db.exec("COMMIT");
      return { ok: true };
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }
  const op = parseMarkOperation({ operation: r.operation, request: r.request });
  const checking = op.operation === "place" && r.check_only === true;
  const write =
    op.operation !== "list" && op.operation !== "export" && !checking;
  db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    let result: unknown;
    if (checking && op.operation === "place") {
      result = placeTarget(db, mark(db, op.request.mark_id), op.request.target);
    } else if (op.operation === "list" || op.operation === "export") {
      if (
        !db
          .prepare(
            `SELECT 1 FROM literatures WHERE literature_id=? AND ${readableLiteratureSql("literature_id")}`,
          )
          .get(op.request.literature_id)
      )
        fail("literature-not-found");
      result = {
        items: sortMarks(
          db
            .prepare(
              `SELECT mark_id,literature_id,kind,color,note,quote,quote_prefix,quote_suffix,pdf_sha256,pdf_page,pdf_rects_json,pdf_continued_json,document_version_id,document_start_utf8,document_end_utf8,created_at,updated_at,deleted_at,actor FROM reading_marks WHERE literature_id=? AND deleted_at IS NULL AND ${visibleObjectSql("mark", "mark_id")} ORDER BY created_at,mark_id`,
            )
            .all(op.request.literature_id)
            .map((row) => present(db, row)),
        ),
      };
    } else {
      const now = r.now!;
      db.prepare(
        `DELETE FROM reading_marks WHERE deleted_at IS NOT NULL AND deleted_at<? AND ${visibleObjectSql("mark", "mark_id")} AND ${visibleLiteratureSql("literature_id")}`,
      ).run(new Date(Date.parse(now) - RETAIN_DELETED_MS).toISOString());
      if (op.operation === "create") {
        const q = op.request,
          id = q.mark_id ?? r.mark_id!;
        if (
          !db
            .prepare(
              `SELECT 1 FROM literatures WHERE literature_id=? AND ${visibleLiteratureSql("literature_id")}`,
            )
            .get(q.literature_id)
        )
          fail("literature-not-found");
        if (db.prepare("SELECT 1 FROM reading_marks WHERE mark_id=?").get(id))
          fail("mark-exists");
        if (q.pdf) checkPdf(db, q.literature_id, q.pdf);
        if (q.document) checkDocument(db, q.literature_id, q.document);
        db.prepare(
          "INSERT INTO reading_marks(mark_id,literature_id,kind,color,note,quote,quote_prefix,quote_suffix,pdf_sha256,pdf_page,pdf_rects_json,pdf_continued_json,document_version_id,document_start_utf8,document_end_utf8,created_at,updated_at,deleted_at,actor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)",
        ).run(
          id,
          q.literature_id,
          q.kind,
          q.color,
          q.note,
          q.quote,
          q.quote_prefix,
          q.quote_suffix,
          q.pdf?.sha256 ?? null,
          q.pdf?.page ?? null,
          q.pdf ? JSON.stringify(q.pdf.rects) : null,
          q.pdf?.continued ? JSON.stringify(q.pdf.continued) : null,
          q.document?.document_version_id ?? null,
          q.document?.start_utf8 ?? null,
          q.document?.end_utf8 ?? null,
          now,
          now,
          r.actor!,
        );
        recordIntakeObject(db, r.intake_batch_id, "mark", id);
        result = present(db, mark(db, id));
      } else {
        const old = mark(db, op.request.mark_id),
          literatureId = String(old.literature_id);
        if (op.operation === "place") {
          const q = op.request;
          placeTarget(db, old, q.target);
          const pdf = "pdf" in q.target ? q.target.pdf : null;
          const document = "document" in q.target ? q.target.document : null;
          const maxPage = pdf ? (pdf.continued?.page ?? pdf.page) : null;
          if (
            maxPage !== null &&
            (!Number.isSafeInteger(r.page_count) || r.page_count! < maxPage)
          )
            fail("mark-anchor-invalid");
          db.prepare(
            "INSERT INTO reading_mark_places(mark_id,target_kind,target_id,pdf_page,pdf_rects_json,pdf_continued_json,document_start_utf8,document_end_utf8,similarity,method,located_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(mark_id,target_kind,target_id) DO UPDATE SET pdf_page=excluded.pdf_page,pdf_rects_json=excluded.pdf_rects_json,pdf_continued_json=excluded.pdf_continued_json,document_start_utf8=excluded.document_start_utf8,document_end_utf8=excluded.document_end_utf8,similarity=excluded.similarity,method=excluded.method,located_at=excluded.located_at",
          ).run(
            q.mark_id,
            pdf ? "pdf" : "document",
            pdf?.sha256 ?? document!.document_version_id,
            pdf?.page ?? null,
            pdf ? JSON.stringify(pdf.rects) : null,
            pdf?.continued ? JSON.stringify(pdf.continued) : null,
            document?.start_utf8 ?? null,
            document?.end_utf8 ?? null,
            q.similarity,
            q.method,
            now,
          );
        } else if (op.operation === "update") {
          if (old.deleted_at !== null) fail("mark-deleted");
          const q = op.request;
          if (q.pdf) checkPdf(db, literatureId, q.pdf);
          if (q.document) checkDocument(db, literatureId, q.document);
          if (
            old.kind === "region" &&
            ((q.pdf === undefined && q.document) ||
              q.pdf?.continued !== undefined)
          )
            fail("mark-anchor-invalid");
          db.prepare(
            "UPDATE reading_marks SET color=?,note=?,pdf_sha256=?,pdf_page=?,pdf_rects_json=?,pdf_continued_json=?,document_version_id=?,document_start_utf8=?,document_end_utf8=?,updated_at=? WHERE mark_id=?",
          ).run(
            q.color ?? String(old.color),
            q.note ?? String(old.note),
            q.pdf ? q.pdf.sha256 : (old.pdf_sha256 as string | null),
            q.pdf ? q.pdf.page : (old.pdf_page as number | null),
            q.pdf
              ? JSON.stringify(q.pdf.rects)
              : (old.pdf_rects_json as string | null),
            q.pdf
              ? q.pdf.continued
                ? JSON.stringify(q.pdf.continued)
                : null
              : (old.pdf_continued_json as string | null),
            q.document
              ? q.document.document_version_id
              : (old.document_version_id as string | null),
            q.document
              ? q.document.start_utf8
              : (old.document_start_utf8 as number | null),
            q.document
              ? q.document.end_utf8
              : (old.document_end_utf8 as number | null),
            now,
            q.mark_id,
          );
        } else
          db.prepare(
            "UPDATE reading_marks SET deleted_at=?,updated_at=? WHERE mark_id=?",
          ).run(
            op.operation === "delete" ? now : null,
            now,
            op.request.mark_id,
          );
        result = present(db, mark(db, op.request.mark_id));
      }
    }
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
