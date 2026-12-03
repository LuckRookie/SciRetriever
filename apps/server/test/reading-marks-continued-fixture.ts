import type { DatabaseSync } from "node:sqlite";
import { READING_MARKS_CONTINUED_ADDITION } from "../src/storage/sqlite/schema.js";
import { withoutDocumentAlignments } from "./document-alignments-fixture.js";

/**
 * Turn a current catalog back into the layout before the
 * `reading-marks-continued` addition: peel off later additions first, drop both
 * `pdf_continued_json` columns and remove the addition registration.
 */
export function withoutReadingMarksContinued(db: DatabaseSync) {
  withoutDocumentAlignments(db);
  db.exec("ALTER TABLE reading_marks DROP COLUMN pdf_continued_json");
  db.exec("ALTER TABLE reading_mark_places DROP COLUMN pdf_continued_json");
  db.prepare("DELETE FROM catalog_schema_additions WHERE name=?").run(
    READING_MARKS_CONTINUED_ADDITION.name,
  );
}
