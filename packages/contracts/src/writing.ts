import {
  bool,
  discriminatedUnion,
  enumOf,
  int,
  lit,
  nullable,
  obj,
  optional,
  parseSchema,
  str,
  uuid,
  type Infer,
} from "./schema.js";

export * from "./writing-agent.js";

/**
 * Writing papers together (technical 11-writing.md). Everything here is
 * served by the writing process under `/api/writing/`; no library is open
 * behind it.
 */

/** Limits the process holds a manuscript to; an import over them is refused whole. */
export const WRITING_LIMITS = {
  files: 2000,
  text_bytes: 4 * 1024 * 1024,
  asset_bytes: 100 * 1024 * 1024,
  manuscript_bytes: 500 * 1024 * 1024,
} as const;

/** Files edited as text; every other file is kept as it came. */
export const WRITING_TEXT_EXTENSIONS = [
  "tex",
  "bib",
  "cls",
  "sty",
  "bst",
  "bbx",
  "cbx",
  "txt",
  "md",
] as const;

/**
 * owner: also shares and deletes, one per manuscript; editor: writes;
 * reviewer: comments and suggests, leaves the text alone; viewer: reads.
 */
export const WRITING_ROLES = ["owner", "editor", "reviewer", "viewer"] as const;
export type WritingRole = (typeof WRITING_ROLES)[number];

export const WRITING_ENGINES = ["pdflatex", "xelatex", "lualatex"] as const;
export type WritingEngine = (typeof WRITING_ENGINES)[number];

/**
 * A path inside a manuscript: `/` between names, no leading one, no `.` or
 * `..`, no name starting with a dot, no control character or backslash.
 * Returned in NFC; null when it is not one.
 */
export function writingPath(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > 512) return null;
  const path = value.normalize("NFC");
  if (/[\p{Cc}\p{Cf}\\]/u.test(path)) return null;
  const names = path.split("/");
  return names.length <= 16 &&
    names.every(
      (name) =>
        name !== "" &&
        !name.startsWith(".") &&
        name === name.trim() &&
        new TextEncoder().encode(name).length <= 200,
    )
    ? path
    : null;
}

const title = str({ min: 1, max: 500 });
const path = str({ min: 1, max: 512 });

const createSchema = obj({ title });
export type WritingCreateRequest = Infer<typeof createSchema>;
export const parseWritingCreate = (value: unknown): WritingCreateRequest =>
  parseSchema(createSchema, value);

const updateSchema = obj({
  title: optional(title),
  main_file: optional(uuid()),
  /** null: chosen from the manuscript itself. */
  engine: optional(nullable(enumOf(WRITING_ENGINES))),
  /** Whether the members' Agents may read it and write notes; the owner's to say, as the title is. */
  agents: optional(bool()),
});
export type WritingUpdateRequest = Infer<typeof updateSchema>;
export const parseWritingUpdate = (value: unknown): WritingUpdateRequest =>
  parseSchema(updateSchema, value);

/** Folders exist only as the paths of the files in them. */
const fileOperationSchema = discriminatedUnion("operation", [
  obj({ operation: lit("create"), path }),
  obj({ operation: lit("rename"), file_id: uuid(), path }),
  obj({ operation: lit("rename-folder"), from: path, to: path }),
  obj({ operation: lit("delete"), file_id: uuid() }),
  obj({ operation: lit("delete-folder"), path }),
  /** A deleted file comes back where it was, or at `path` when that is taken. */
  obj({ operation: lit("restore"), file_id: uuid(), path: optional(path) }),
]);
export type WritingFileOperation = Infer<typeof fileOperationSchema>;
export const parseWritingFileOperation = (
  value: unknown,
): WritingFileOperation => parseSchema(fileOperationSchema, value);

const citeSchema = obj({
  /** One BibTeX entry, as the library exports it. */
  bibtex: str({ min: 1, max: 100_000 }),
});
export type WritingCiteRequest = Infer<typeof citeSchema>;
export const parseWritingCite = (value: unknown): WritingCiteRequest =>
  parseSchema(citeSchema, value);

export interface WritingCiteResult {
  /** What goes inside `\cite{}`. */
  readonly key: string;
  /** False when the manuscript had this paper already. */
  readonly added: boolean;
  /** Its path. */
  readonly bib_file: string;
}

export interface WritingMember {
  readonly account_id: string;
  readonly display_name: string;
  readonly role: WritingRole;
}

/** `GET people`: the accounts in use, answered by the portal. */
export interface WritingPerson {
  readonly account_id: string;
  readonly display_name: string;
}
export interface WritingPeople {
  readonly people: readonly WritingPerson[];
}

/**
 * `PUT manuscripts/:id/members/:account_id` adds someone or changes what they
 * may do; `owner` hands the manuscript over, and who had it becomes an editor.
 */
const memberSchema = obj({ role: enumOf(WRITING_ROLES) });
export type WritingMemberRequest = Infer<typeof memberSchema>;
export const parseWritingMember = (value: unknown): WritingMemberRequest =>
  parseSchema(memberSchema, value);

/**
 * `GET accounts/:account_id/manuscripts`, for an administrator: what a
 * disabled account still owns, to hand over; nothing of what is in it. `PUT
 * accounts/:account_id/manuscripts/:id/owner/:to` hands one over and answers
 * what is left.
 */
export interface WritingOwnedManuscript {
  readonly manuscript_id: string;
  readonly title: string;
  readonly updated_at: string;
  /** All of them, the owner too, in the order they joined. */
  readonly members: readonly WritingMember[];
}
export interface WritingOwnedManuscripts {
  readonly manuscripts: readonly WritingOwnedManuscript[];
}

/**
 * A note on some words of a text, and what was said to it. With
 * `replacement` it also proposes other words for them, which stay out of the
 * text until someone who may write accepts them.
 */
export interface WritingNote {
  readonly note_id: string;
  readonly file_id: string;
  /** Yjs relative positions as JSON, the ends of what it is about. */
  readonly start: string;
  readonly end: string;
  /** Those words as they were. */
  readonly quote: string;
  /** May be empty when there is a replacement. */
  readonly text: string;
  readonly replacement: string | null;
  readonly by: WritingPerson;
  /** The name of the Agent of `by` that wrote it; null when they did themselves. */
  readonly agent: string | null;
  /** Papers that accepting it adds to the manuscript's bibliography, or that it has added. */
  readonly cites: readonly WritingNoteCite[];
  readonly at: string;
  readonly edited_at: string | null;
  readonly state: (typeof WRITING_NOTE_STATES)[number];
  readonly settled_by: WritingPerson | null;
  readonly settled_at: string | null;
  readonly replies: readonly {
    readonly reply_id: string;
    readonly by: WritingPerson;
    /** As the note's own. */
    readonly agent: string | null;
    readonly at: string;
    readonly text: string;
  }[];
}
export interface WritingNoteCite {
  /** In the replacement; another one if it is taken by the time of accepting. */
  readonly key: string;
  /** For people: “Son 2006”. */
  readonly label: string;
  /** Its path; made when it is not there. */
  readonly bib_file: string;
}
/** `accepted` and `declined` are for notes with a replacement, `resolved` for the others. */
export const WRITING_NOTE_STATES = [
  "open",
  "resolved",
  "accepted",
  "declined",
] as const;
/** `GET manuscripts/:id/notes`: all, oldest first. */
export interface WritingNotes {
  readonly notes: readonly WritingNote[];
}
const said = str({ min: 1, max: 10_000 });
const words = str({ max: 100_000 });
const place = str({ min: 1, max: 1_000 });
/** `POST manuscripts/:id/notes`; one of `text` and `replacement` at least. */
const noteSchema = obj({
  file_id: uuid(),
  start: place,
  end: place,
  quote: str({ min: 1, max: 100_000 }),
  text: str({ max: 10_000 }),
  replacement: nullable(words),
});
export type WritingNoteRequest = Infer<typeof noteSchema>;
export const parseWritingNote = (value: unknown): WritingNoteRequest =>
  parseSchema(noteSchema, value);
/** `POST manuscripts/:id/notes/:note_id`. */
const noteOperationSchema = discriminatedUnion("operation", [
  obj({ operation: lit("reply"), text: said }),
  /** Only who wrote it, and only while it is open. */
  obj({
    operation: lit("edit"),
    text: str({ max: 10_000 }),
    replacement: nullable(words),
  }),
  /** `open` takes it up again; what was accepted stays in the text. */
  obj({ operation: lit("settle"), state: enumOf(WRITING_NOTE_STATES) }),
]);
export type WritingNoteOperation = Infer<typeof noteOperationSchema>;
export const parseWritingNoteOperation = (
  value: unknown,
): WritingNoteOperation => parseSchema(noteOperationSchema, value);

/**
 * `POST manuscripts/:id/notes/withdraw`: deletes what one Agent wrote that is
 * open and that nobody answered; for whose Agent it is, and who may write.
 */
const withdrawSchema = obj({
  account_id: uuid(),
  agent: str({ min: 1, max: 1_000 }),
});
export type WritingWithdrawRequest = Infer<typeof withdrawSchema>;
export const parseWritingWithdraw = (value: unknown): WritingWithdrawRequest =>
  parseSchema(withdrawSchema, value);
export interface WritingWithdrawn {
  readonly withdrawn: number;
}

/** What changed from one version to the next, or over several. */
export interface WritingChange {
  readonly kind: "keep" | "insert" | "delete";
  readonly text: string;
  /** Whose insertion or deletion; null for `keep`, and where nobody knows. */
  readonly by: string | null;
}
export interface WritingFileChange {
  readonly file_id: string;
  readonly path: string;
  /** Where it was before, when it moved. */
  readonly path_before: string | null;
  readonly kind: "text" | "asset";
  readonly state: "added" | "changed" | "deleted";
  /** The whole text as a run of changes, in order; null for an asset. */
  readonly changes: readonly WritingChange[] | null;
}

/**
 * A moment of a manuscript that is kept. Versions are numbered from 1 and
 * never change, except for the name.
 */
export interface WritingVersion {
  readonly version: number;
  /** When the first and the last of what is new in it was written. */
  readonly from: string;
  readonly at: string;
  readonly name: string | null;
  readonly reason: "created" | "imported" | "written" | "restored";
  /** With `restored`: to which version, of one file or all, or one place taken back. */
  readonly restored: {
    readonly version: number;
    readonly file_id: string | null;
    readonly change: boolean;
  } | null;
  /** Who changed something since the version before it. */
  readonly by: readonly WritingPerson[];
  /**
   * The files that differ from the version before it; empty when only deleted
   * ones do, which others wrote in apart.
   */
  readonly files: readonly {
    readonly file_id: string;
    readonly path: string;
    readonly state: WritingFileChange["state"];
    /** Characters; 0 for an asset. */
    readonly inserted: number;
    readonly deleted: number;
  }[];
}
/** `GET manuscripts/:id/history`: newest first; the first is how it is now. */
export interface WritingHistory {
  readonly versions: readonly WritingVersion[];
}
/** `GET manuscripts/:id/history/changes?from=&to=`: `from` 0 is before the first. */
export interface WritingVersionChanges {
  readonly from: number;
  readonly to: number;
  readonly people: readonly WritingPerson[];
  /** Those that differ. */
  readonly files: readonly WritingFileChange[];
}

/** `POST manuscripts/:id/history/:version`; null takes the name away. */
const versionNameSchema = obj({ name: nullable(str({ min: 1, max: 100 })) });
export type WritingVersionNameRequest = Infer<typeof versionNameSchema>;
export const parseWritingVersionName = (
  value: unknown,
): WritingVersionNameRequest => parseSchema(versionNameSchema, value);

/**
 * `POST manuscripts/:id/history/:version/restore`: puts the manuscript, or
 * one file of it, back to how it was. With `change`, takes back only that
 * place: the number of any insertion or deletion of it in the answer of
 * `changes` for `from` to this version.
 */
const restoreSchema = obj({
  file_id: optional(uuid()),
  change: optional(obj({ from: int({ min: 0 }), index: int({ min: 0 }) })),
});
export type WritingRestoreRequest = Infer<typeof restoreSchema>;
export const parseWritingRestore = (value: unknown): WritingRestoreRequest =>
  parseSchema(restoreSchema, value);

export interface WritingFile {
  readonly file_id: string;
  readonly path: string;
  readonly kind: "text" | "asset";
  /** An asset's content; null for text, which is read from the document. */
  readonly sha256: string | null;
  readonly bytes: number;
}

export interface WritingManuscriptSummary {
  readonly manuscript_id: string;
  readonly title: string;
  readonly role: WritingRole;
  /** In the order they joined, whoever owns it now: a colour goes by it. */
  readonly members: readonly WritingMember[];
  readonly created_at: string;
  readonly updated_at: string;
  /** The display name of who changed it last. */
  readonly updated_by: string | null;
  /** Of the last successful compile; null before the first. */
  readonly pages: number | null;
  /** Different papers cited in the text. */
  readonly cited: number;
  /** Keys cited that no `.bib` file has. */
  readonly missing_citations: number;
  /** Whether the members' Agents may read it and write notes. */
  readonly agents: boolean;
  readonly deleted_at: string | null;
}

/** `GET manuscripts`. */
export interface WritingManuscriptList {
  readonly manuscripts: readonly WritingManuscriptSummary[];
}

export interface WritingManuscript extends WritingManuscriptSummary {
  /** The file compiled: the one chosen, else the one found; a file id. */
  readonly main_file: string | null;
  /** The engine chosen; null leaves it to the manuscript. */
  readonly engine: WritingEngine | null;
  readonly files: readonly WritingFile[];
  /** Newest first; each can come back. */
  readonly deleted_files: readonly {
    readonly file_id: string;
    readonly path: string;
    readonly deleted_at: string;
    /** Display name. */
    readonly deleted_by: string | null;
  }[];
}

export interface WritingImportResult {
  readonly manuscript: WritingManuscript;
  /** Entries of the archive that were left out, and why. */
  readonly skipped: readonly {
    readonly path: string;
    readonly reason: "unsafe-path" | "hidden" | "link" | "build-product";
  }[];
}

export type WritingCompileState =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "timed-out";

export interface WritingProblem {
  readonly severity: "error" | "warning";
  /** Where it is in the manuscript; null when LaTeX does not say. */
  readonly file: string | null;
  readonly line: number | null;
  /** In plain Chinese; null when there is no saying for it yet. */
  readonly message: string | null;
  /** LaTeX's own words. */
  readonly original: string;
}

/** A PDF that can be opened: the last compile that made one. */
export interface WritingPdf {
  readonly compile_id: string;
  readonly at: string;
  readonly pages: number;
  readonly bytes: number;
}

export interface WritingCompile {
  readonly compile_id: string;
  readonly state: WritingCompileState;
  readonly engine: WritingEngine;
  readonly started_at: string;
  readonly finished_at: string | null;
  readonly problems: readonly WritingProblem[];
}

/** `GET …/compile`, and pushed to every open page when it changes. */
export interface WritingCompileStatus {
  readonly latest: WritingCompile | null;
  readonly pdf: WritingPdf | null;
}

/** What the server can do here; without LaTeX writing works, compiling does not. */
export interface WritingStatus {
  readonly compile: {
    readonly available: boolean;
    readonly missing: readonly ("latexmk" | "bwrap" | "synctex")[];
    readonly engines: readonly WritingEngine[];
  };
}

/** A box on a page, in PDF points from the page's top left. */
export interface WritingPdfBox {
  readonly page: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
export interface WritingSourcePlace {
  readonly file_id: string;
  readonly line: number;
}
/** `GET …/place` and `GET …/source`. */
export interface WritingPdfPlace {
  readonly boxes: readonly WritingPdfBox[];
}
export interface WritingSourceAnswer {
  readonly place: WritingSourcePlace | null;
}

/**
 * The names in the shared document (one Yjs document per manuscript):
 * `files` maps a file id to a map with `path`, `kind` and, for text, `text`
 * (Y.Text); for an asset, `sha256` and `bytes`. A deleted file stays, with
 * `deleted` (an ISO time) and `deleted_by` (an account id), so that what was
 * written offline in it is not lost; it counts nowhere else. The process
 * alone changes `files`; pages change only the texts.
 */
export const WRITING_DOC = {
  files: "files",
  path: "path",
  kind: "kind",
  text: "text",
  sha256: "sha256",
  bytes: "bytes",
  deleted: "deleted",
  deletedBy: "deleted_by",
} as const;

/**
 * Message kinds on `…/sync` (WebSocket, binary, lib0 encoding, the kind
 * first as a varUint): the first two are y-protocols' own. Each side sends
 * its SyncStep1 on opening and answers the other's with a SyncStep2.
 */
export const WRITING_SYNC = {
  sync: 0,
  /**
   * Where each page's cursor is: `{ cursor: { file_id, anchor, head } | null }`,
   * the two as JSON relative positions, sent as y-protocols'
   * `encodeAwarenessUpdate` in a varUint8Array. A page may speak only for its own
   * client id; who that is comes from `present`, never from the page.
   */
  awareness: 1,
  /**
   * Server to page: varUint `n`, varUint8Array state vector. `n` counts the
   * changes received on this connection that are on disk: every SyncStep2
   * (an empty one too) and Update, from 0. The page has all it wrote on disk
   * when `n` is the number it sent; the state vector alone cannot tell,
   * since a deletion does not advance it.
   */
  saved: 2,
  /** Server to page: varString, a `WritingCompileStatus` as JSON. */
  compile: 3,
  /** Server to page: varString, `WritingPresence[]` as JSON: all who have it open now. */
  present: 4,
  /**
   * Server to page: varString, JSON `{ note_id, note: WritingNote | null }`:
   * a note as it is now, null when it was deleted. A page reads all of them
   * on every connection.
   */
  note: 5,
} as const;
export interface WritingPresence extends WritingPerson {
  /** The page's Yjs client id. */
  readonly client_id: number;
}

/** WebSocket close codes. */
export const WRITING_CLOSE = {
  /** The manuscript was deleted, or this account may no longer open it. */
  gone: 4404,
  /** The page sent what the document cannot take: reload it. */
  invalid: 4400,
  /** What this account may do changed: read the manuscript again, then reconnect. */
  role: 4409,
  /** The login is another account's than the page's (`?account=`). */
  account: 4403,
} as const;

export const WRITING_ERROR_CODES = [
  "writing-unavailable",
  "writing-not-found",
  "writing-forbidden",
  "writing-input-invalid",
  "writing-path-invalid",
  "writing-path-taken",
  "writing-too-large",
  "writing-archive-invalid",
  "writing-no-main-file",
  "writing-main-file-needed",
  "writing-compile-unavailable",
  "writing-citation-invalid",
  "writing-person-not-found",
  "writing-owner-needed",
  "writing-version-not-found",
  "writing-changed-since",
  "writing-note-not-found",
  "writing-notes-full",
] as const;
export type WritingErrorCode = (typeof WRITING_ERROR_CODES)[number];
