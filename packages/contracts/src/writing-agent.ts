import {
  arr,
  discriminatedUnion,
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
import type {
  WritingCompileStatus,
  WritingManuscript,
  WritingManuscriptSummary,
  WritingNote,
} from "./writing.js";

/**
 * What the writing process answers under `agent/` (technical 11 §3.6): to the
 * portal alone, which asks for one account's Agent. An Agent reads and writes
 * notes; it changes nothing else. A manuscript that is not open to Agents is
 * like none at all, but that they are counted.
 */

export const WRITING_AGENT_LIMITS = {
  /** Open notes by Agents on one manuscript. */
  open_notes: 100,
  /** Characters of what is selected, in `here`. */
  selected: 2_000,
} as const;

/** `GET agent/manuscripts`. */
export interface WritingAgentManuscripts {
  readonly manuscripts: readonly WritingManuscriptSummary[];
  /** How many more there are that are not open to Agents. */
  readonly not_open: number;
}

/** Characters of a text, as JavaScript counts them, and the line (from 1) of the first. */
export interface WritingAgentPlace {
  readonly from: number;
  readonly to: number;
  readonly line: number;
}

/** `GET agent/manuscripts/:id`: all of it at one moment. */
export interface WritingAgentManuscript {
  readonly manuscript: WritingManuscript;
  /** Of the `.tex`, `.bib`, `.txt` and `.md` files; the other texts are read one by one. */
  readonly texts: readonly {
    readonly file_id: string;
    readonly text: string;
  }[];
  /** Oldest first. */
  readonly notes: readonly WritingAgentNote[];
  readonly compile: WritingCompileStatus;
}
export interface WritingAgentNote extends WritingNote {
  /** Written by the Agent that asks, which may change it. */
  readonly mine: boolean;
  /**
   * What has become of its words, which may differ from `quote`; from and to
   * are one point, where they stood, when none is left. Null when the file is
   * deleted.
   */
  readonly place: WritingAgentPlace | null;
}

/** `GET agent/manuscripts/:id/files/:file_id`: a text file. */
export interface WritingAgentFile {
  readonly file_id: string;
  readonly path: string;
  readonly text: string;
}

/** `GET agent/here`: what the account has open in its pages, last used first. */
export interface WritingAgentHere {
  readonly manuscripts: readonly {
    readonly manuscript_id: string;
    readonly title: string;
    /** When a cursor in it last moved, or its page opened; null when no page said anything yet. */
    readonly last_used: string | null;
    /** One for each page that has a cursor in a text, last moved first. */
    readonly cursors: readonly WritingAgentCursor[];
  }[];
  /** How many more are open there that are not open to Agents. */
  readonly not_open: number;
  /** As `last_used`, of those. */
  readonly not_open_last_used: string | null;
}
export interface WritingAgentCursor extends WritingAgentPlace {
  readonly file_id: string;
  readonly path: string;
  /** Of its end; `line` when nothing is selected. */
  readonly last_line: number;
  /** The first characters of what is selected; empty when nothing is. */
  readonly selected: string;
}

const text = str({ max: 10_000 });
const replacement = nullable(str({ max: 100_000 }));
/**
 * Papers that the replacement cites: `placeholder` stands there where a key
 * goes, `\cite{paper:12}`, and the process puts the key in its place.
 */
const cites = optional(
  arr(
    obj({
      placeholder: str({ min: 1, max: 200, pattern: /^[^\s{},%#\\]+$/u }),
      /** One BibTeX entry, as the library exports it. */
      bibtex: str({ min: 1, max: 100_000 }),
    }),
    { max: 20 },
  ),
);
/**
 * `POST agent/manuscripts/:id/notes`, answered with the `WritingNote`. `at`
 * is where the quote begins in the text as it was read. Where other words
 * stand there now, the quote is taken where it is, if that is one place.
 */
const agentNoteSchema = obj({
  file_id: uuid(),
  quote: str({ min: 1, max: 100_000 }),
  at: int({ min: 0 }),
  text,
  replacement,
  cites,
});
export type WritingAgentNoteRequest = Infer<typeof agentNoteSchema>;
export const parseWritingAgentNote = (
  value: unknown,
): WritingAgentNoteRequest => parseSchema(agentNoteSchema, value);

/**
 * `POST agent/manuscripts/:id/notes/:note_id`, answered with the
 * `WritingNote`; `DELETE` answers `{}`. An Agent changes and deletes only
 * what it wrote itself.
 */
const agentNoteOperationSchema = discriminatedUnion("operation", [
  obj({ operation: lit("reply"), text: str({ min: 1, max: 10_000 }) }),
  obj({ operation: lit("edit"), text, replacement, cites }),
]);
export type WritingAgentNoteOperation = Infer<typeof agentNoteOperationSchema>;
export const parseWritingAgentNoteOperation = (
  value: unknown,
): WritingAgentNoteOperation => parseSchema(agentNoteOperationSchema, value);
