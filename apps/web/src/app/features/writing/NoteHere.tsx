import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type * as Y from "yjs";
import { Button, useToast } from "../../components/index.js";
import { errorMessage } from "../../strings.js";
import type { Editor } from "./editor.js";
import { NoteCard, type Reader } from "./NoteCard.js";
import { CARD, type NoteEvents, type NoteMark } from "./note-marks.js";
import {
  NEW,
  changedSince,
  placeOf,
  placeOfNote,
  rangeOf,
  standings,
  type NotePlace,
  type NotesState,
  type Standing,
} from "./notes.js";
import { NoteWriter } from "./NoteWriter.js";
import { useSession, type DocFile, type WritingSession } from "./session.js";
import { proposedRuns } from "./word-changes.js";

/** Read again once writing pauses. */
const PAUSE_MS = 300;

/** Counts the pauses after something was written, by anyone. */
function usePauses({ doc }: WritingSession): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setCount((value) => value + 1), PAUSE_MS);
    };
    doc.on("update", changed);
    return () => {
      clearTimeout(timer);
      doc.off("update", changed);
    };
  }, [doc]);
  return count;
}
/** Where these notes stand in the text as it is written. */
export function useStandings(
  session: WritingSession,
  notes: NotesState["list"],
): Map<string, Standing> {
  const pauses = usePauses(session);
  return useMemo(
    () => standings(session, notes),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session, notes, pauses],
  );
}

/** The note whose card is open, one deleted meanwhile too. */
export const openNote = ({ list, open, removed }: NotesState) =>
  list.find((one) => one.note_id === open) ??
  (removed?.note_id === open ? removed : null);

/** Which notes this text shows: the open ones, and whichever has its card open. */
function marksIn(
  text: Y.Text,
  fileId: string,
  notes: NotesState,
  { colourOf, me }: Reader,
): NoteMark[] {
  const { list, open, removed, draft } = notes;
  const mark = (
    id: string,
    place: NotePlace,
    proposed: NoteMark["proposed"],
    account: string,
  ): NoteMark[] => {
    const range = place.file_id === fileId ? rangeOf(text, place) : null;
    return range
      ? [
          {
            id,
            from: range[0],
            to: range[1],
            quote: place.quote,
            proposed,
            colour: colourOf(account),
          },
        ]
      : [];
  };
  return [
    ...(removed ? [...list, removed] : list).flatMap((note) =>
      note.state === "open" || note.note_id === open
        ? mark(
            note.note_id,
            placeOfNote(note),
            note.state === "open" ? proposedRuns(note) : null,
            note.by.account_id,
          )
        : [],
    ),
    ...(draft ? mark(NEW, draft, null, me) : []),
  ];
}

/** The notes in the file on screen, and the open one's card under its line. */
export function NoteHere({
  session,
  file,
  text,
  editor,
  made,
  reader,
  mono,
}: {
  session: WritingSession;
  file: DocFile;
  text: Y.Text;
  editor: RefObject<Editor | null>;
  /** Tells one editor from the next. */
  made: readonly unknown[];
  reader: Reader;
  mono: boolean;
}): ReactNode {
  const notes = useSession(session, (state) => state.notes),
    { list, open, draft, removed } = notes,
    { colourOf, me, mayNote } = reader;
  const card = useRef<HTMLDivElement>(null);
  // Meanwhile the editor moves the marks with its text. Where words went and
  // came back, only the places themselves tell what is still theirs.
  const pauses = usePauses(session);
  useEffect(
    () =>
      editor.current?.notes({
        notes: marksIn(text, file.id, notes, reader),
        open,
        mayNote,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [list, open, draft, removed, colourOf, me, mayNote, pauses, ...made],
  );
  // Told above, the editor has made room for it; far away, only once it scrolled there.
  useEffect(() => {
    if (open === null) return;
    const show = () => {
      if (!card.current?.getClientRects().length) return false;
      if (open === NEW)
        card.current.querySelector("textarea")?.focus({ preventScroll: true });
      card.current.scrollIntoView({ block: "nearest" });
      return true;
    };
    if (show()) return;
    const timer = setTimeout(show, 100);
    return () => clearTimeout(timer);
  }, [open, file.id]);

  const note = openNote(notes);
  const shut = useCallback(() => {
    session.notes.open(null);
    editor.current?.view.focus();
  }, [session, editor]);
  const shown =
    open === NEW && draft?.file_id === file.id ? (
      <NewNote
        session={session}
        text={text}
        place={draft}
        colour={colourOf(me)}
        path={file.path}
        mono={mono}
        onSent={() => editor.current?.view.focus()}
      />
    ) : note?.file_id === file.id ? (
      <OneNote
        key={note.note_id}
        session={session}
        note={note}
        removed={note === removed}
        reader={reader}
        path={file.path}
        mono={mono}
        onShut={shut}
      />
    ) : null;
  return shown ? (
    <CardPlace place={card} editor={editor} onShut={shut}>
      {shown}
    </CardPlace>
  ) : null;
}

/** Escape in a card closes it. */
export const closing =
  (onShut: () => void) => (event: KeyboardEvent<HTMLElement>) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      // Its menu and its question are elsewhere on the page.
      !event.currentTarget.contains(event.target as Node)
    )
      return;
    event.preventDefault();
    onShut();
  };

/** A child of the editor's host shown in the slot under the line, whatever becomes of the line. */
function CardPlace({
  place,
  editor,
  onShut,
  children,
}: {
  place: RefObject<HTMLDivElement | null>;
  editor: RefObject<Editor | null>;
  onShut: () => void;
  children: ReactNode;
}) {
  useLayoutEffect(() => {
    // What stands below moves as the card grows.
    const observer = new ResizeObserver(() =>
      editor.current?.view.requestMeasure(),
    );
    observer.observe(place.current!);
    return () => observer.disconnect();
  }, [place, editor]);
  return (
    <div
      ref={place}
      slot={CARD}
      className="writing-note-place"
      // Pressed, the card has the focus and not the text around it.
      tabIndex={-1}
      onContextMenu={(event) => event.stopPropagation()}
      onKeyDown={closing(onShut)}
    >
      {children}
    </div>
  );
}

/** A note with how its words stand by now. */
export function OneNote(
  props: Omit<Parameters<typeof NoteCard>[0], "words">,
): ReactNode {
  const { session, note } = props;
  const one = useMemo(() => [note], [note]);
  return (
    <NoteCard
      {...props}
      words={useStandings(session, one).get(note.note_id)!.words}
    />
  );
}

/** 写批注. What stops it from being sent is said here, and what was written stays. */
function NewNote({
  session,
  text,
  place,
  colour,
  path,
  mono,
  onSent,
}: {
  session: WritingSession;
  text: Y.Text;
  place: NotePlace;
  colour: number;
  path: string;
  mono: boolean;
  onSent: () => void;
}) {
  const book = session.notes;
  const [failure, setFailure] = useState<string | null>(null),
    /** The server found other words there than these. */
    [stale, setStale] = useState(false);
  // What it found may come here only after its answer.
  usePauses(session);
  const range = stale ? rangeOf(text, place) : null,
    now = range && text.toString().slice(...range);
  return (
    <NoteWriter
      key={place.quote}
      session={session}
      path={path}
      mono={mono}
      quote={place.quote}
      colour={colour}
      said={book.unsent.get(NEW)!}
      action="发表"
      failure={
        !stale ? (
          failure
        ) : !now?.trim() ? (
          "这段字刚被删掉，没有发表。需要的话先复制出来，再选一段字写。"
        ) : (
          <>
            这段字刚被别人改过，没有发表。
            {now === place.quote ? null : (
              <>
                现在是：<q>{now}</q>
                <Button size="compact" onPress={() => book.requote(now)}>
                  换成现在的原文
                </Button>
              </>
            )}
          </>
        )
      }
      onChange={(said) => book.unsent.set(NEW, said)}
      onSend={async (said) => {
        setFailure(null);
        setStale(false);
        try {
          await book.post(said);
          onSent();
        } catch (error) {
          setStale(changedSince(error));
          setFailure(errorMessage(error));
        }
      }}
      onCancel={() => {
        book.discard();
        onSent();
      }}
    />
  );
}

/** What the editor does about the notes of the file it shows. */
export function useNoteEvents(
  { notes }: WritingSession,
  file: DocFile,
  text: Y.Text,
  goToNote: (id: string) => void,
): NoteEvents {
  const toast = useToast();
  // The editor keeps these for as long as it lives.
  const latest = useRef(goToNote);
  latest.current = goToNote;
  return {
    /** Begins one, unless another is still being written. */
    annotate(from, to) {
      if (notes.begin(placeOf(text, file.id, from, to))) return;
      toast("上一条批注还没有发表，先发表或取消它。");
      latest.current(NEW);
    },
    pressed: (id) => void notes.press(id),
    shut: () => notes.press(null),
  };
}
