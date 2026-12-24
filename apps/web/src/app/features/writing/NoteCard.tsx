import { useState, type ReactNode } from "react";
import type {
  WritingNote,
  WritingNoteOperation,
} from "@sciretriever/contracts";
import {
  Button,
  ConfirmDialog,
  LocalTime,
  Menu,
  useToast,
} from "../../components/index.js";
import { ApiError } from "../../data/api.js";
import { errorMessage } from "../../strings.js";
import type { Persons } from "./HistoryList.js";
import { NoteText, NoteWriter, useOffline } from "./NoteWriter.js";
import { asked, type Standing } from "./notes.js";
import { Avatar } from "./People.js";
import type { WritingSession } from "./session.js";
import { proposedRuns, seen, type WordRun } from "./word-changes.js";

/** Who reads the notes, and what that person may do about them. */
export interface Reader extends Persons {
  readonly me: string;
  readonly mayNote: boolean;
  readonly mayWrite: boolean;
}

/** The server's “something changed meanwhile”, which each caller says in its own words. */
export const changedSince = (error: unknown): boolean =>
  error instanceof ApiError && error.code === "writing-changed-since";
const noteFailure = (error: unknown, meanwhile: string): string =>
  changedSince(error) ? meanwhile : errorMessage(error);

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
  const open = state === "open",
    own = note.by.account_id === reader.me && open && reader.mayNote;
  return (
    <div
      className="writing-note-card"
      role="group"
      aria-label={`${note.by.display_name} 的批注`}
    >
      <Message
        by={note.by}
        at={note.at}
        text={note.text}
        edited={note.edited_at !== null}
        reader={reader}
        menu={
          own && !removed ? (
            <OwnMenu
              session={session}
              note={note}
              onEdit={() => {
                book.unsent.set(editKey, said);
                setEditing(true);
              }}
            />
          ) : null
        }
      >
        <Original
          note={note}
          words={words}
          colour={reader.colourOf(note.by.account_id)}
        />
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

function Message({
  by,
  at,
  text,
  edited = false,
  reader,
  menu,
  children,
}: Pick<WritingNote, "by" | "at" | "text"> & {
  edited?: boolean;
  reader: Reader;
  menu?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="writing-note-message">
      <Avatar name={by.display_name} colour={reader.colourOf(by.account_id)} />
      <header>
        <b>{reader.nameOf(by)}</b>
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

function OwnMenu({
  session,
  note,
  onEdit,
}: {
  session: WritingSession;
  note: WritingNote;
  onEdit: () => void;
}) {
  const [asking, setAsking] = useState(false),
    [busy, setBusy] = useState(false),
    [failure, setFailure] = useState<string | null>(null);
  const answered = note.replies.some(
    (reply) => reply.by.account_id !== note.by.account_id,
  );
  return (
    <>
      <Menu
        label="这条批注的操作"
        iconOnly
        items={[
          { id: "edit", label: "修改", onAction: onEdit },
          {
            id: "delete",
            label: "删除…",
            disabled: answered,
            ...(answered ? { description: "别人回复过，不能删除" } : {}),
            onAction: () => setAsking(true),
          },
        ]}
      />
      <ConfirmDialog
        title="删除这条批注"
        description="删除后不能恢复。"
        confirmLabel="删除"
        isOpen={asking}
        onOpenChange={setAsking}
        isPending={busy}
        {...(failure ? { errorMessage: failure } : {})}
        onConfirm={async () => {
          setBusy(true);
          // Told to every page, it takes this card with it.
          await session.notes.remove(note.note_id).catch((error: unknown) => {
            setFailure(
              noteFailure(error, "已经有人回复或处理过这条批注，不能删除。"),
            );
          });
          setBusy(false);
        }}
      />
    </>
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
