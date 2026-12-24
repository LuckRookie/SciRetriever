import { useState, type ReactNode } from "react";
import type {
  WritingNote,
  WritingNoteOperation,
} from "@sciretriever/contracts";
import { Button, LocalTime, useToast } from "../../components/index.js";
import type { Persons } from "./HistoryList.js";
import { NoteMenu } from "./NoteMenu.js";
import { NoteText, NoteWriter, useOffline } from "./NoteWriter.js";
import { asked, noteFailure, type Standing } from "./notes.js";
import { Avatar } from "./People.js";
import type { WritingSession } from "./session.js";
import { proposedRuns, seen, type WordRun } from "./word-changes.js";

/** Who reads the notes, and what that person may do about them. */
export interface Reader extends Persons {
  readonly me: string;
  readonly mayNote: boolean;
  readonly mayWrite: boolean;
}

const SETTLED = {
  accepted: "采用了",
  declined: "没有采用",
  resolved: "标为已解决",
} as const;

/** One note and what was said to it, with what this person may do (page specs “批注”). */
export function NoteCard({
  session,
  note,
  words,
  removed,
  reader,
  path,
  mono,
  onShut,
}: {
  session: WritingSession;
  note: WritingNote;
  words: Standing["words"];
  /** Its writer deleted it while a reply was being written. */
  removed: boolean;
  reader: Reader;
  path: string;
  mono: boolean;
  onShut: () => void;
}) {
  const { note_id: id, quote, replacement, state } = note,
    book = session.notes,
    editKey = `edit:${id}`;
  const [editing, setEditing] = useState(() => book.unsent.has(editKey)),
    [failure, setFailure] = useState<string | null>(null);
  const said = { text: note.text, words: replacement ?? quote };
  const stopEditing = () => {
    book.unsent.delete(editKey);
    setFailure(null);
    setEditing(false);
  };
  if (editing)
    return (
      <NoteWriter
        session={session}
        path={path}
        mono={mono}
        quote={quote}
        colour={reader.colourOf(note.by.account_id)}
        said={book.unsent.get(editKey) ?? said}
        action="保存"
        failure={failure}
        onChange={(now) => book.unsent.set(editKey, now)}
        onSend={(now) =>
          book
            .change(id, { operation: "edit", ...asked(now, quote) })
            .then(stopEditing, (error: unknown) =>
              setFailure(noteFailure(error, "这条批注已经处理过，没有保存。")),
            )
        }
        onCancel={stopEditing}
      />
    );
  return (
    <div
      className="writing-note-card"
      role="group"
      aria-label={`${note.agent ?? note.by.display_name} 的批注`}
    >
      <Message
        by={note.by}
        agent={note.agent}
        at={note.at}
        text={note.text}
        edited={note.edited_at !== null}
        reader={reader}
        menu={
          removed ? null : (
            <NoteMenu
              session={session}
              note={note}
              reader={reader}
              onEdit={() => {
                book.unsent.set(editKey, said);
                setEditing(true);
              }}
            />
          )
        }
      >
        <Original
          note={note}
          words={words}
          colour={reader.colourOf(note.by.account_id)}
        />
        {state === "open" && words === "same" && note.cites.length ? (
          <ul className="writing-note-cites">
            {note.cites.map(({ key, label, bib_file }) => (
              <li key={key}>
                采用时把 {label} 写进 {bib_file}
              </li>
            ))}
          </ul>
        ) : null}
      </Message>
      {note.replies.map((reply) => (
        <Message key={reply.reply_id} {...reply} reader={reader} />
      ))}
      {state !== "open" && note.settled_by && note.settled_at ? (
        <p className="writing-note-settled">
          {reader.nameOf(note.settled_by)} {SETTLED[state]} ·{" "}
          <LocalTime value={note.settled_at} />
        </p>
      ) : null}
      {reader.mayNote ? (
        <Answer
          session={session}
          note={note}
          words={words}
          removed={removed}
          reader={reader}
          onShut={onShut}
        />
      ) : null}
    </div>
  );
}

/** Who wrote it: a person, or an Agent and whose it is. */
export function Signed({
  by,
  agent,
  reader,
}: Pick<WritingNote, "by" | "agent"> & { reader: Reader }) {
  const name = reader.nameOf(by);
  if (agent === null) return <b>{name}</b>;
  return (
    <>
      <b title={agent}>{agent}</b>
      <span className="writing-note-whose">{name}的 Agent</span>
    </>
  );
}
function Message({
  by,
  agent,
  at,
  text,
  edited = false,
  reader,
  menu,
  children,
}: Pick<WritingNote, "by" | "agent" | "at" | "text"> & {
  edited?: boolean;
  reader: Reader;
  menu?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="writing-note-message">
      <Avatar
        name={agent ?? by.display_name}
        colour={reader.colourOf(by.account_id)}
        agent={agent !== null}
      />
      <header>
        <Signed by={by} agent={agent} reader={reader} />
        <LocalTime value={at} />
        {edited ? <span>改过</span> : null}
        {menu}
      </header>
      {text ? <p>{text}</p> : null}
      {children}
    </div>
  );
}

/** The words a note is on, with those it would take out and put in. */
export function Proposal({
  quote,
  runs,
  colour,
}: {
  quote: string;
  /** Null for a note that proposes nothing. */
  runs: readonly WordRun[] | null;
  colour: number;
}) {
  return (
    <q data-person={colour}>
      {runs?.map(({ kind, text }, i) =>
        kind === "keep" ? (
          text
        ) : kind === "delete" ? (
          <del key={i}>{seen(text)}</del>
        ) : (
          <ins key={i}>{seen(text)}</ins>
        ),
      ) ?? quote}
    </q>
  );
}
/** The words as they were, where the text above does not show them any more. */
function Original({
  note,
  words,
  colour,
}: {
  note: WritingNote;
  words: Standing["words"];
  colour: number;
}) {
  const { quote, state, replacement } = note,
    gone = words === "gone" && state !== "accepted";
  if (!gone && (replacement === null || (state === "open" && words === "same")))
    return null;
  return (
    <div className="writing-note-original">
      {gone ? <span>原文已删</span> : null}
      <Proposal quote={quote} runs={proposedRuns(note)} colour={colour} />
    </div>
  );
}

/** A reply, or what is done about the note; not both at once, so that no reply is left behind. */
function Answer({
  session,
  note,
  words,
  removed,
  reader,
  onShut,
}: {
  session: WritingSession;
  note: WritingNote;
  words: Standing["words"];
  removed: boolean;
  reader: Reader;
  onShut: () => void;
}) {
  const { note_id: id, state, replacement } = note,
    book = session.notes,
    toast = useToast(),
    offline = useOffline(session);
  const [reply, setReply] = useState(() => book.unsent.get(id)?.text ?? ""),
    [failure, setFailure] = useState<string | null>(null);
  const write = (text: string) => {
    book.unsent.set(id, { text, words: "" });
    setReply(text);
  };
  const act = async (operation: WritingNoteOperation, done: () => void) => {
    setFailure(null);
    try {
      await book.change(id, operation);
      done();
    } catch (error) {
      setFailure(
        noteFailure(error, "原文或这条批注刚被别人改过，请看过再处理。"),
      );
    }
  };
  const settle = (to: WritingNote["state"], message?: string) => () =>
    act({ operation: "settle", state: to }, () => {
      if (to === "open") return;
      onShut();
      toast({
        message: message!,
        replace: "writing-note",
        ...(to === "accepted"
          ? {}
          : { action: { label: "撤销", onPress: () => void reopen() } }),
      });
    });
  const reopen = () =>
    book
      .change(id, { operation: "settle", state: "open" })
      .catch((error: unknown) =>
        toast(noteFailure(error, "这条批注刚被别人处理过。")),
      );
  const send = async () => {
    const text = reply.trim();
    if (text && !offline && !removed)
      await act({ operation: "reply", text }, () => write(""));
  };
  const maySettle = reader.mayWrite || note.by.account_id === reader.me;
  const button = (
    label: string,
    onPress: () => Promise<void>,
    main = false,
  ) => (
    <Button
      size="compact"
      variant={main ? "primary" : "secondary"}
      isDisabled={!!offline || removed}
      onPress={onPress}
    >
      {label}
    </Button>
  );
  const why = removed
    ? "这条批注刚被删除，回复发不出去；需要的话先复制出来。"
    : (offline ?? failure);
  return (
    <footer>
      {why ? (
        <div className="writing-note-failure" role="alert">
          {why}
        </div>
      ) : null}
      {state === "open" &&
      replacement !== null &&
      words === "changed" &&
      reader.mayWrite ? (
        <p>原文后来改过，请照着手动改</p>
      ) : null}
      <NoteText
        label="回复"
        placeholder="回复…"
        value={reply}
        onChange={write}
        onSend={() => void send()}
      />
      {reply.trim() ? (
        button("回复", send)
      ) : !maySettle ? null : state !== "open" ? (
        button("重新打开", settle("open"))
      ) : replacement === null ? (
        button("标为已解决", settle("resolved", "已标为已解决"))
      ) : (
        <>
          {button("不用", settle("declined", "没有采用"))}
          {reader.mayWrite && words === "same"
            ? button("采用", settle("accepted", "已采用"), true)
            : null}
        </>
      )}
    </footer>
  );
}
