import { useState } from "react";
import { WRITING_DOC, type WritingNote } from "@sciretriever/contracts";
import { ErrorNotice, LocalTime, Menu } from "../../components/index.js";
import { errorMessage } from "../../strings.js";
import { Proposal, type Reader } from "./NoteCard.js";
import { OneNote, closing, openNote, useStandings } from "./NoteHere.js";
import type { Standing } from "./notes.js";
import { Avatar } from "./People.js";
import { useSession, type DocFile, type WritingSession } from "./session.js";
import { excerpt, proposedRuns } from "./word-changes.js";

const FILTERS = { open: "未处理", settled: "已处理", all: "全部" } as const;
type Filter = keyof typeof FILTERS;
const NONE: Record<Filter, string> = {
  open: "没有未处理的批注。",
  settled: "没有已处理的批注。",
  all: "",
};
const STATES = {
  accepted: "已采用",
  declined: "未采用",
  resolved: "已解决",
} as const;
/** As much of the words as a line may show, and how much of it before the first change. */
const LINE = 300,
  LEAD = 24;

/** What the notes' side of the page shows, and what chooses it. */
export function useNotesFilter() {
  const [filter, setFilter] = useState<Filter>("open");
  return {
    filter,
    menu: (
      <Menu
        label={FILTERS[filter]}
        variant="text"
        indicator
        className="writing-notes-filter"
        items={(Object.keys(FILTERS) as Filter[]).map((id) => ({
          id,
          label: FILTERS[id],
          checked: id === filter,
          onAction: () => setFilter(id),
        }))}
      />
    ),
  };
}

/** The notes by file and place, over the PDF (page specs “批注”). */
export function NotesList({
  session,
  files,
  filter,
  reader,
  mono,
  onGo,
}: {
  session: WritingSession;
  files: readonly DocFile[];
  filter: Filter;
  reader: Reader;
  mono: boolean;
  onGo: (id: string) => void;
}) {
  const notes = useSession(session, (state) => state.notes),
    { list, read, failure } = notes,
    standing = useStandings(session, list),
    open = openNote(notes);
  const shown = list.filter(
    ({ state }) =>
      filter === "all" || (state === "open") === (filter === "open"),
  );
  const groups = [...new Set(shown.map((note) => note.file_id))]
    .map((id) => ({
      id,
      here: files.some((file) => file.id === id),
      path: String(session.files.get(id)?.get(WRITING_DOC.path) ?? ""),
      notes: shown
        .filter((note) => note.file_id === id)
        .sort(
          (a, b) => standing.get(a.note_id)!.at - standing.get(b.note_id)!.at,
        ),
    }))
    .sort(
      (a, b) =>
        Number(!a.here) - Number(!b.here) || a.path.localeCompare(b.path),
    );
  return (
    <div className="writing-notes">
      {failure ? (
        <ErrorNotice
          message={errorMessage(failure)}
          onRetry={() => void session.notes.read()}
        />
      ) : null}
      {read && !shown.length ? (
        <p className="writing-note">
          {list.length
            ? NONE[filter]
            : `还没有批注。${reader.mayNote ? "选中一段字就能写。" : ""}`}
        </p>
      ) : null}
      {groups.map(({ id, here, path, notes: lines }) => (
        <section key={id}>
          <h3>
            {path}
            {here ? "" : "（已删除）"}
          </h3>
          <ul aria-label={path}>
            {lines.map((note) => (
              <li
                key={note.note_id}
                className="writing-notes-line"
                data-current={note === open || undefined}
              >
                {note === open && !here ? (
                  // Its file cannot be opened: the card stands here.
                  <div onKeyDown={closing(() => session.notes.open(null))}>
                    <OneNote
                      session={session}
                      note={note}
                      removed={false}
                      reader={reader}
                      path={path}
                      mono={mono}
                      onShut={() => session.notes.open(null)}
                    />
                  </div>
                ) : (
                  <button
                    type="button"
                    aria-current={note === open ? "true" : undefined}
                    onClick={() => onGo(note.note_id)}
                  >
                    <Line
                      note={note}
                      words={standing.get(note.note_id)!.words}
                      reader={reader}
                    />
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function Line({
  note,
  words,
  reader,
}: {
  note: WritingNote;
  words: Standing["words"];
  reader: Reader;
}) {
  const { by, at, state, text, quote, replies } = note,
    runs = proposedRuns(note);
  const said = [
    words === "gone" && state !== "accepted" ? "原文已删" : "",
    state === "open" ? "" : STATES[state],
    replies.length ? `${replies.length} 条回复` : "",
  ].filter(Boolean);
  return (
    <>
      <Avatar name={by.display_name} colour={reader.colourOf(by.account_id)} />
      <span className="writing-notes-by">
        <b>{reader.nameOf(by)}</b>
        <LocalTime value={at} />
        <small>{said.join(" · ")}</small>
      </span>
      <Proposal
        quote={quote.slice(0, LINE)}
        runs={runs && excerpt(runs, LEAD, LINE)}
        colour={reader.colourOf(by.account_id)}
      />
      {text ? <span className="writing-notes-text">{text}</span> : null}
    </>
  );
}
