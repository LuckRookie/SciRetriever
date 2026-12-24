import { useState } from "react";
import { WRITING_DOC, type WritingNote } from "@sciretriever/contracts";
import { ErrorNotice, LocalTime, Menu } from "../../components/index.js";
import { errorMessage } from "../../strings.js";
import { Proposal, Signed, type Reader } from "./NoteCard.js";
import { OneNote, closing, openNote, useStandings } from "./NoteHere.js";
import type { Standing } from "./notes.js";
import { Avatar } from "./People.js";
import { useSession, type DocFile, type WritingSession } from "./session.js";
import { excerpt, proposedRuns } from "./word-changes.js";

const FILTERS = { open: "未处理", settled: "已处理", all: "全部" } as const;
const WRITERS = {
  all: "所有人写的",
  people: "只看人写的",
  agents: "只看 Agent 写的",
} as const;
interface Filter {
  readonly state: keyof typeof FILTERS;
  readonly writers: keyof typeof WRITERS;
}
const NONE: Record<Filter["state"], string> = {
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
  const [filter, setFilter] = useState<Filter>({
      state: "open",
      writers: "all",
    }),
    { state, writers } = filter;
  return {
    filter,
    menu: (
      <Menu
        label={
          FILTERS[state] + (writers === "all" ? "" : ` · ${WRITERS[writers]}`)
        }
        variant="text"
        indicator
        className="writing-notes-filter"
        items={[
          ...(Object.keys(FILTERS) as Filter["state"][]).map((id) => ({
            id,
            label: FILTERS[id],
            checked: id === state,
            onAction: () => setFilter({ ...filter, state: id }),
          })),
          ...(Object.keys(WRITERS) as Filter["writers"][]).map((id) => ({
            id: `by-${id}`,
            label: WRITERS[id],
            checked: id === writers,
            divider: id === "all",
            onAction: () => setFilter({ ...filter, writers: id }),
          })),
        ]}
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
    ({ state, agent }) =>
      (filter.state === "all" ||
        (state === "open") === (filter.state === "open")) &&
      (filter.writers === "all" ||
        (agent === null) === (filter.writers === "people")),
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
            ? filter.writers === "all"
              ? NONE[filter.state]
              : "没有符合筛选的批注。"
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
  const { by, agent, at, state, text, quote, replies } = note,
    runs = proposedRuns(note);
  const said = [
    words === "gone" && state !== "accepted" ? "原文已删" : "",
    state === "open" ? "" : STATES[state],
    replies.length ? `${replies.length} 条回复` : "",
  ].filter(Boolean);
  return (
    <>
      <Avatar
        name={agent ?? by.display_name}
        colour={reader.colourOf(by.account_id)}
        agent={agent !== null}
      />
      <span className="writing-notes-by">
        <Signed by={by} agent={agent} reader={reader} />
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
