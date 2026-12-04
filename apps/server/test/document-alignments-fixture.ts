import type { DatabaseSync } from "node:sqlite";
import { DOCUMENT_ALIGNMENTS_ADDITION } from "../src/storage/sqlite/schema.js";
import { withoutWebKeyIntake } from "./web-key-intake-fixture.js";

/**
 * Turn a current catalog back into the layout before the `document-alignments`
 * addition: roll back `web-key-intake`, drop `alignment_sha256` and
 * `alignment_state` from `document_translations`, and remove the addition
 * registration.
 */
export function withoutDocumentAlignments(db: DatabaseSync) {
  withoutWebKeyIntake(db);
  db.exec("ALTER TABLE document_translations DROP COLUMN alignment_sha256");
  db.exec("ALTER TABLE document_translations DROP COLUMN alignment_state");
  db.prepare("DELETE FROM catalog_schema_additions WHERE name=?").run(
    DOCUMENT_ALIGNMENTS_ADDITION.name,
  );
}
