import {
  WRITING_AGENT_LIMITS,
  parseWritingAgentNote,
  parseWritingAgentNoteOperation,
  type WritingAgentCursor,
  type WritingAgentFile,
  type WritingAgentHere,
  type WritingAgentManuscript,
  type WritingAgentManuscripts,
  type WritingAgentPlace,
} from "@sciretriever/contracts";
import type * as Y from "yjs";
import type { Compiling } from "./compiling.js";
import { readFiles, textIn, type ManuscriptFile } from "./document.js";
import { WritingError } from "./errors.js";
import type { Manuscripts } from "./manuscripts.js";
import type { Writer } from "./note-store.js";
import type { Notes } from "./notes.js";
import { indexOf, positionOf, rangeOf } from "./places.js";
import type { PageCursor } from "./presence.js";
import type { Rooms } from "./rooms.js";

/** The Agent of an account, by the name of its key. */
interface Agent extends Writer {
  readonly agent: string;
}

/** Read with the manuscript; the other texts are its styles. */
const READ_AT_ONCE = /\.(?:tex|bib|txt|md)$/iu;

/**
 * What an Agent can do for its account (technical 11 §3.6): read, and write
 * notes, in the manuscripts whose owner lets Agents in. Which those are, and
 * what the account may do in them, is looked up in every request.
 */
export class Agents {
  constructor(
    private readonly rooms: Rooms,
    private readonly manuscripts: Manuscripts,
    private readonly notes: Notes,
    private readonly compiling: Compiling,
  ) {}

  /** `path` is what follows `agent/`. */
  async answer(
    who: Agent,
    method: string,
    path: readonly string[],
    body: () => Promise<unknown>,
  ): Promise<unknown> {
    const [first, id, what, which, more] = path;
    const account = who.account_id;
    if (id === undefined)
      switch (`${method} ${first}`) {
        case "GET manuscripts":
          return this.list(account);
        case "GET here":
          return this.here(account);
      }
    else if (first === "manuscripts" && more === undefined) {
      this.open(account, id);
      switch (`${method} ${what ?? ""}${which === undefined ? "" : "/*"}`) {
        case "GET ":
          return this.read(who, id);
        case "GET files/*":
          return this.file(account, id, which!);
        case "POST notes": {
          const asked = await body();
          // It may have been closed to Agents while that came.
          this.open(account, id);
          return this.notes.addRead(who, id, parseWritingAgentNote(asked));
        }
        case "POST notes/*": {
          const asked = await body();
          this.open(account, id);
          return this.notes.change(
            who,
            id,
            which!,
            parseWritingAgentNoteOperation(asked),
          );
        }
        case "DELETE notes/*":
          this.notes.remove(who, id, which!);
          return {};
      }
    }
    throw new WritingError("writing-not-found");
  }

  /** One that is not open to Agents and none at all look the same. */
  private open(account: string, id: string): void {
    if (!this.manuscripts.forAgents(account, id))
      throw new WritingError("writing-not-found");
  }

  private async list(account: string): Promise<WritingAgentManuscripts> {
    const all = await this.manuscripts.list(account, false);
    const open = all.filter((one) => one.agents);
    return { manuscripts: open, not_open: all.length - open.length };
  }

  /** Nothing comes between its parts: they are of one moment, and on disk. */
  private read(who: Agent, id: string): WritingAgentManuscript {
    const account = who.account_id;
    return this.rooms.look(id, (doc) => {
      const files = textsOf(doc);
      const byId = new Map(files.map((file) => [file.file_id, file]));
      return {
        manuscript: this.manuscripts.read(account, id),
        texts: files
          .filter((file) => READ_AT_ONCE.test(file.path))
          .map(({ file_id, text }) => ({ file_id, text })),
        notes: this.notes.list(account, id).map((note) => {
          const file = byId.get(note.file_id);
          const [start, end] = [note.start, note.end].map((position) =>
            positionOf(JSON.parse(position)),
          );
          const range =
            file && start && end && rangeOf(doc, note.file_id, { start, end });
          return {
            ...note,
            mine: note.by.account_id === account && note.agent === who.agent,
            place:
              range && range[0] < range[1]
                ? placeIn(file.text, range[0], range[1])
                : null,
          };
        }),
        compile: this.compiling.status(id),
      };
    });
  }

  private file(account: string, id: string, fileId: string): WritingAgentFile {
    const file = this.manuscripts.readFile(account, id, fileId);
    if (file.kind !== "text") throw new WritingError("writing-not-found");
    return { file_id: file.file_id, path: file.path, text: file.text };
  }

  private here(account: string): WritingAgentHere {
    const usedAt = (cursors: readonly PageCursor[]) =>
      cursors[0] ? new Date(cursors[0].moved).toISOString() : null;
    const all = this.rooms.openBy(account);
    const closed = all.filter(
      ({ id }) => !this.manuscripts.forAgents(account, id),
    );
    return {
      manuscripts: all.flatMap(({ id, cursors }) => {
        const row = this.manuscripts.forAgents(account, id);
        return row
          ? {
              manuscript_id: id,
              title: row.title,
              last_used: usedAt(cursors),
              cursors: this.rooms.look(id, (doc) =>
                cursors.flatMap(({ cursor }) => cursorIn(doc, cursor) ?? []),
              ),
            }
          : [];
      }),
      not_open: closed.length,
      not_open_last_used: usedAt(closed[0]?.cursors ?? []),
    };
  }
}

const textsOf = (doc: Y.Doc) =>
  readFiles(doc).filter(
    (file): file is Extract<ManuscriptFile, { kind: "text" }> =>
      file.kind === "text",
  );

const lineAt = (text: string, index: number): number => {
  let line = 1;
  for (
    let at = text.indexOf("\n");
    at >= 0 && at < index;
    at = text.indexOf("\n", at + 1)
  )
    line++;
  return line;
};

const placeIn = (
  text: string,
  from: number,
  to: number,
): WritingAgentPlace => ({ from, to, line: lineAt(text, from) });

/** A cursor as a page said it, which nothing has checked, in the text as it is now. */
function cursorIn(doc: Y.Doc, said: unknown): WritingAgentCursor | null {
  if (typeof said !== "object" || said === null) return null;
  const { file_id, anchor, head } = said as Record<string, unknown>;
  const file = textsOf(doc).find((one) => one.file_id === file_id);
  const text = file && textIn(doc, file.file_id);
  if (!text) return null;
  const [one, other] = [anchor, head].map((position) => {
    const at = positionOf(position);
    return at && indexOf(doc, text, at);
  });
  if (typeof one !== "number" || typeof other !== "number") return null;
  const [from, to] = [Math.min(one, other), Math.max(one, other)];
  return {
    file_id: file.file_id,
    path: file.path,
    ...placeIn(file.text, from, to),
    last_line: lineAt(file.text, Math.max(from, to - 1)),
    selected: file.text.slice(from, to).slice(0, WRITING_AGENT_LIMITS.selected),
  };
}
