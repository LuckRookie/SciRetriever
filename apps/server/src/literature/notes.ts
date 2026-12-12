import {
  ContractValidationError,
  decodeCursor,
  encodeCursor,
  normalizeNoteBody,
  normalizeNoteTitle,
  NOTES_EXPORT_FORMAT,
  notesMarkdown,
  parseAttachmentFileItem,
  parseAttachmentLinkItem,
  parseLiteratureId,
  parseLiteratureNote,
  parseLiteratureNoteSummary,
  parseNoteExportAllPage,
  parseNoteId,
  parseNoteOperation,
  parseUtcTimestamp,
  tagRecord,
  type AttachmentFileItem,
  type AttachmentLinkItem,
  type LiteratureDetail,
  type LiteratureNote,
  type LiteratureNoteSummary,
  type NoteExportAllPage,
  type NoteExportAllRequest,
  type NoteRevisionConflictDetails,
} from "@sciretriever/contracts";
import { activityContext } from "../logging/activity.js";
import type {
  NoteExportAllResume,
  NoteExportAllStoragePage,
} from "../storage/sqlite/attachments-engine.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";

export class NoteError extends Error {
  constructor(
    readonly code: string,
    readonly details?: NoteRevisionConflictDetails,
    options?: ErrorOptions,
  ) {
    super(code, options);
  }
}

type Detail = (id: string) => Promise<LiteratureDetail>;

function byline(detail: LiteratureDetail): string {
  const m = detail.literature.metadata;
  const authors = m.authors.map((a) => a.display_name);
  const doi = m.identifiers.find((i) => i.namespace === "doi")?.value;
  return [
    authors.length > 3
      ? `${authors.slice(0, 3).join(", ")} 等`
      : authors.join(", ") || null,
    m.venue,
    m.publication_year === null ? null : String(m.publication_year),
    doi ? `doi:${doi}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Paper-attached Markdown notes (ADR 0080, user-organization spec 5.9).
 * Versioned with optimistic revision checks; never changes literature facts.
 */
export class NoteService {
  constructor(
    private readonly database: SqliteWorker,
    private readonly detail: Detail,
  ) {}

  async query(
    value: unknown,
    signal?: AbortSignal,
  ): Promise<
    | { readonly items: readonly LiteratureNoteSummary[] }
    | LiteratureNote
    | { readonly format: "markdown" | "json"; readonly content: string }
    | NoteExportAllPage
  > {
    const command = parseNoteOperation(value);
    if (command.operation === "list") {
      const listed = (await this.database.notes(
        {
          kind: "list",
          literature_id: command.request.literature_id,
          include_removed: command.request.include_removed === true,
        },
        signal,
      )) as { readonly items: readonly unknown[] };
      return { items: listed.items.map(parseLiteratureNoteSummary) };
    }
    if (command.operation === "read") {
      return parseLiteratureNote(
        await this.database.notes(
          { kind: "read", note_id: command.request.note_id },
          signal,
        ),
      );
    }
    if (command.operation === "export") {
      const raw = (await this.database.notes(
        { kind: "export", literature_id: command.request.literature_id },
        signal,
      )) as {
        readonly notes: readonly unknown[];
        readonly files: readonly unknown[];
        readonly links: readonly unknown[];
      };
      const notes = raw.notes.map(parseLiteratureNote);
      const files: AttachmentFileItem[] = raw.files.map(
        parseAttachmentFileItem,
      );
      const links: AttachmentLinkItem[] = raw.links.map(
        parseAttachmentLinkItem,
      );
      const detail = await this.detail(command.request.literature_id);
      if (command.request.format === "json") {
        const m = detail.literature.metadata;
        return {
          format: "json",
          content: JSON.stringify(
            {
              literature: {
                literature_id: detail.literature.literature_id,
                identifiers: m.identifiers.filter((i) =>
                  ["doi", "arxiv", "pmid", "pmcid"].includes(i.namespace),
                ),
                title: m.title,
                year: m.publication_year,
              },
              notes,
              attachments: { files, links },
            },
            null,
            2,
          ),
        };
      }
      return {
        format: "markdown",
        content: notesMarkdown(
          {
            title: detail.literature.metadata.title ?? "未命名文献",
            byline: byline(detail),
          },
          notes,
          { files, links },
        ),
      };
    }
    if (command.operation === "export-all") {
      return this.exportAllPage(command.request, signal);
    }
    throw new NoteError("note-read-operation-invalid");
  }

  private async exportAllPage(
    request: NoteExportAllRequest,
    signal?: AbortSignal,
  ): Promise<NoteExportAllPage> {
    let after: string | null = null;
    let resume: NoteExportAllResume | null = null;
    let exported_at = new Date().toISOString();
    if (request.cursor !== null) {
      const decoded = await decodeCursor(request.cursor, "notes-export");
      if (
        decoded &&
        typeof decoded === "object" &&
        !Array.isArray(decoded) &&
        Object.hasOwn(decoded, "note_id")
      ) {
        const r = tagRecord(decoded, [
          "after",
          "note_at",
          "note_id",
          "exported_at",
        ]);
        const literature_id = parseLiteratureId(r.after);
        resume = {
          literature_id,
          after_note_created_at: parseUtcTimestamp(r.note_at),
          after_note_id: parseNoteId(r.note_id),
        };
        after = literature_id;
        exported_at = parseUtcTimestamp(r.exported_at);
      } else {
        const r = tagRecord(decoded, ["after", "exported_at"]);
        after = parseLiteratureId(r.after);
        exported_at = parseUtcTimestamp(r.exported_at);
      }
    }
    const raw = (await this.database.notes(
      {
        kind: "export-all",
        after_literature_id: after,
        resume,
        limit: request.limit,
      },
      signal,
    )) as NoteExportAllStoragePage;
    const last = raw.items.at(-1);
    const next_cursor = raw.next_resume
      ? await encodeCursor("notes-export", {
          after: raw.next_resume.literature_id,
          note_at: raw.next_resume.after_note_created_at,
          note_id: raw.next_resume.after_note_id,
          exported_at,
        })
      : raw.more && last
        ? await encodeCursor("notes-export", {
            after: last.literature_id,
            exported_at,
          })
        : null;
    return parseNoteExportAllPage({
      format: NOTES_EXPORT_FORMAT,
      version: 1,
      exported_at,
      literatures: raw.items,
      next_cursor,
    });
  }

  async manage(value: unknown, signal?: AbortSignal): Promise<LiteratureNote> {
    const command = parseNoteOperation(value);
    if (
      command.operation === "list" ||
      command.operation === "read" ||
      command.operation === "export" ||
      command.operation === "export-all"
    )
      throw new NoteError("note-write-operation-invalid");
    const actor = activityContext().actor;
    const now = new Date().toISOString();
    if (command.operation === "create") {
      const titleCheck = normalizeNoteTitle(command.request.title);
      if (!titleCheck.ok) {
        if (titleCheck.reason === "note-too-long")
          throw new NoteError("note-too-long");
        throw new ContractValidationError();
      }
      const bodyCheck = normalizeNoteBody(command.request.body);
      if (!bodyCheck.ok) {
        if (bodyCheck.reason === "note-too-long")
          throw new NoteError("note-too-long");
        throw new ContractValidationError();
      }
      return parseLiteratureNote(
        await this.database.notes(
          {
            kind: "create",
            literature_id: command.request.literature_id,
            title: titleCheck.value,
            body: bodyCheck.value,
            actor,
            now,
            source_ref: null,
            source_sha256: null,
          },
          signal,
        ),
      );
    }
    if (command.operation === "update") {
      let title: string | null | undefined;
      if (command.request.title !== undefined) {
        const titleCheck = normalizeNoteTitle(command.request.title);
        if (!titleCheck.ok) {
          if (titleCheck.reason === "note-too-long")
            throw new NoteError("note-too-long");
          throw new ContractValidationError();
        }
        title = titleCheck.value;
      }
      let body: string | undefined;
      if (command.request.body !== undefined) {
        const bodyCheck = normalizeNoteBody(command.request.body);
        if (!bodyCheck.ok) {
          if (bodyCheck.reason === "note-too-long")
            throw new NoteError("note-too-long");
          throw new ContractValidationError();
        }
        body = bodyCheck.value;
      }
      return parseLiteratureNote(
        await this.database.notes(
          {
            kind: "update",
            note_id: command.request.note_id,
            expected_revision: command.request.expected_revision,
            ...(title === undefined ? {} : { title }),
            ...(body === undefined ? {} : { body }),
            actor,
            now,
          },
          signal,
        ),
      );
    }
    if (command.operation === "remove") {
      return parseLiteratureNote(
        await this.database.notes(
          { kind: "remove", note_id: command.request.note_id, now },
          signal,
        ),
      );
    }
    return parseLiteratureNote(
      await this.database.notes(
        { kind: "restore", note_id: command.request.note_id },
        signal,
      ),
    );
  }

  /** Intake-only read by source_ref (includes removed rows for re-import rules, spec 6.4.9). */
  async findBySourceRef(
    literature_id: string,
    source_ref: string,
    signal?: AbortSignal,
  ): Promise<LiteratureNote | null> {
    const found = await this.database.notes(
      {
        kind: "find-by-source-ref",
        literature_id: parseLiteratureId(literature_id),
        source_ref,
      },
      signal,
    );
    return found === null ? null : parseLiteratureNote(found);
  }

  /** Intake-only note creation sharing the exact same title/body validation (spec 5.9). */
  async createForIntake(
    input: {
      readonly literature_id: string;
      readonly title: string | null;
      readonly body: string;
      readonly source_ref: string | null;
      readonly source_sha256: string | null;
      readonly batch_id: string;
      readonly now?: string;
    },
    signal?: AbortSignal,
  ): Promise<LiteratureNote> {
    const titleCheck = normalizeNoteTitle(input.title);
    if (!titleCheck.ok) {
      if (titleCheck.reason === "note-too-long")
        throw new NoteError("note-too-long");
      throw new ContractValidationError();
    }
    const bodyCheck = normalizeNoteBody(input.body);
    if (!bodyCheck.ok) {
      if (bodyCheck.reason === "note-too-long")
        throw new NoteError("note-too-long");
      throw new ContractValidationError();
    }
    return parseLiteratureNote(
      await this.database.notes(
        {
          kind: "create",
          literature_id: parseLiteratureId(input.literature_id),
          title: titleCheck.value,
          body: bodyCheck.value,
          actor: `intake:${input.batch_id}`,
          now: input.now ?? new Date().toISOString(),
          source_ref: input.source_ref,
          source_sha256: input.source_sha256,
        },
        signal,
      ),
    );
  }

  /** Intake-only note body update sharing expected_revision CAS and body validation (spec 5.9). */
  async updateForIntake(
    input: {
      readonly note_id: string;
      readonly expected_revision: number;
      readonly body: string;
      readonly source_sha256: string;
      readonly batch_id: string;
      readonly now?: string;
    },
    signal?: AbortSignal,
  ): Promise<LiteratureNote> {
    const bodyCheck = normalizeNoteBody(input.body);
    if (!bodyCheck.ok) {
      if (bodyCheck.reason === "note-too-long")
        throw new NoteError("note-too-long");
      throw new ContractValidationError();
    }
    return parseLiteratureNote(
      await this.database.notes(
        {
          kind: "update",
          note_id: input.note_id,
          expected_revision: input.expected_revision,
          body: bodyCheck.value,
          source_sha256: input.source_sha256,
          actor: `intake:${input.batch_id}`,
          now: input.now ?? new Date().toISOString(),
        },
        signal,
      ),
    );
  }
}
