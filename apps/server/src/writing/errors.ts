import type { WritingErrorCode } from "@sciretriever/contracts";

const STATUS: Record<WritingErrorCode, number> = {
  "writing-unavailable": 503,
  "writing-not-found": 404,
  "writing-forbidden": 403,
  "writing-input-invalid": 400,
  "writing-path-invalid": 400,
  "writing-path-taken": 409,
  "writing-too-large": 413,
  "writing-archive-invalid": 400,
  "writing-no-main-file": 409,
  "writing-main-file-needed": 400,
  "writing-compile-unavailable": 503,
  "writing-citation-invalid": 400,
  "writing-person-not-found": 404,
  "writing-owner-needed": 409,
  "writing-version-not-found": 404,
  "writing-changed-since": 409,
  "writing-note-not-found": 404,
  "writing-notes-full": 409,
};

/** What a request is refused with; the page reads the code. */
export class WritingError extends Error {
  constructor(
    readonly code: WritingErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "WritingError";
  }
  get status(): number {
    return STATUS[this.code];
  }
}
