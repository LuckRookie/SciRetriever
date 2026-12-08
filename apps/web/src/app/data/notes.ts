import {
  parseLiteratureNote,
  type LiteratureNote,
} from "@sciretriever/contracts";
import type { ApiClient } from "./api.js";
import { archiveQuery, archiveWrite } from "./archive.js";

/**
 * A paper's notes (ADR 0080; user organization 5.9): read whole, created,
 * and changed with the revision they were read at — a newer one elsewhere
 * answers 409 `note-revision-conflict` with its revision and author.
 */
export async function readNote(
  api: ApiClient,
  noteId: string,
  signal?: AbortSignal,
): Promise<LiteratureNote> {
  return parseLiteratureNote(
    await archiveQuery(
      api,
      "notes",
      { operation: "read", request: { note_id: noteId } },
      signal,
    ),
  );
}
export async function createNote(
  api: ApiClient,
  literatureId: string,
  title: string | null,
  body: string,
): Promise<LiteratureNote> {
  return parseLiteratureNote(
    await archiveWrite(api, "notes", {
      operation: "create",
      request: { literature_id: literatureId, title, body },
    }),
  );
}
export async function updateNote(
  api: ApiClient,
  noteId: string,
  expectedRevision: number,
  title: string | null,
  body: string,
): Promise<LiteratureNote> {
  return parseLiteratureNote(
    await archiveWrite(api, "notes", {
      operation: "update",
      request: {
        note_id: noteId,
        expected_revision: expectedRevision,
        title,
        body,
      },
    }),
  );
}
