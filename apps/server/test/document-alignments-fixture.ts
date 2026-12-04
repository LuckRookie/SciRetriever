import type { DatabaseSync } from "node:sqlite";
import { DOCUMENT_ALIGNMENTS_ADDITION } from "../src/storage/sqlite/schema.js";
import { withoutOriginalTextBibliography } from "./original-text-bibliography-fixture.js";

/**
 * Turn a current catalog back into the layout before the `document-alignments`
 * addition: revert `original-text-bibliography`, drop `alignment_sha256` and
 * `alignment_state` from `document_translations`, and remove the addition
 * registration.
 */
export function withoutDocumentAlignments(db: DatabaseSync) {
  withoutOriginalTextBibliography(db);
  db.exec("ALTER TABLE document_translations DROP COLUMN alignment_sha256");
  db.exec("ALTER TABLE document_translations DROP COLUMN alignment_state");
  db.prepare("DELETE FROM catalog_schema_additions WHERE name=?").run(
    DOCUMENT_ALIGNMENTS_ADDITION.name,
  );
}
