import {
  discriminatedUnion,
  enumOf,
  lit,
  nullable,
  obj,
  optional,
  parseSchema,
  str,
  uuid,
  type Infer,
} from "./schema.js";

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

export const WRITING_ROLES = ["owner", "editor", "viewer"] as const;
export type WritingRole = (typeof WRITING_ROLES)[number];

export const WRITING_ENGINES = ["pdflatex", "xelatex", "lualatex"] as const;
export type WritingEngine = (typeof WRITING_ENGINES)[number];

export const WRITING_TEMPLATES = ["blank", "article-en", "article-zh"] as const;
export type WritingTemplate = (typeof WRITING_TEMPLATES)[number];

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

const createSchema = obj({
  title,
  template: enumOf(WRITING_TEMPLATES),
});
export type WritingCreateRequest = Infer<typeof createSchema>;
export const parseWritingCreate = (value: unknown): WritingCreateRequest =>
  parseSchema(createSchema, value);

const updateSchema = obj({
  title: optional(title),
  main_file: optional(uuid()),
  /** null: chosen from the manuscript itself. */
  engine: optional(nullable(enumOf(WRITING_ENGINES))),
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
 * (Y.Text); for an asset, `sha256` and `bytes`. The process alone changes
 * `files`; pages change only the texts.
 */
export const WRITING_DOC = {
  files: "files",
  path: "path",
  kind: "kind",
  text: "text",
  sha256: "sha256",
  bytes: "bytes",
} as const;

/**
 * Message kinds on `…/sync` (WebSocket, binary, lib0 encoding, the kind
 * first as a varUint): the first two are y-protocols' own. Each side sends
 * its SyncStep1 on opening and answers the other's with a SyncStep2.
 */
export const WRITING_SYNC = {
  sync: 0,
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
} as const;

/** WebSocket close codes. */
export const WRITING_CLOSE = {
  /** The manuscript was deleted, or this account may no longer open it. */
  gone: 4404,
  /** The page sent what the document cannot take: reload it. */
  invalid: 4400,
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
] as const;
export type WritingErrorCode = (typeof WRITING_ERROR_CODES)[number];
