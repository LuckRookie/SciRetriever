import { useMemo, useState } from "react";
import type { WritingManuscript } from "@sciretriever/contracts";
import type { Persons } from "./HistoryList.js";
import { markIn } from "./marks.js";
import type { Reader } from "./NoteCard.js";
import { openNote } from "./NoteHere.js";
import { NEW, placeOfNote } from "./notes.js";
import { mayNote, mayWrite } from "./persons.js";
import { useSession, type WritingSession } from "./session.js";
import type { SourceHandle } from "./SourcePane.js";

/** Beside the source: 成稿 or 批注. */
type Beside = "pdf" | "notes";

/** The notes as the page has them: who reads them, how many wait, and the way to one. */
export function useNotes({
  session,
  about,
  ended,
  persons,
  goTo,
}: {
  session: WritingSession;
  about: WritingManuscript | null;
  /** Nothing can be sent any more. */
  ended: boolean;
  persons: Persons & { readonly me: string };
  goTo: (file: string, how: (to: SourceHandle) => void) => void;
}) {
  const [beside, setBeside] = useState<Beside>("pdf");
  const waiting = useSession(
    session,
    ({ notes }) => notes.list.filter(({ state }) => state === "open").length,
  );
  const { colourOf, nameOf, me } = persons,
    role = ended ? undefined : about?.role;
  const reader = useMemo(
    (): Reader => ({
      colourOf,
      nameOf,
      me,
      mayNote: !!role && mayNote(role),
      mayWrite: !!role && mayWrite(role),
    }),
    // The names are told anew with every note.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [colourOf, me, role],
  );
  return {
    beside,
    setBeside,
    waiting,
    reader,
    /** Opens a note's card, with the source at its words. */
    go(id: string) {
      session.notes.open(id);
      const { notes } = session.snapshot(),
        note = openNote(notes),
        place = id === NEW ? notes.draft : note && placeOfNote(note);
      if (!place || !session.list().some((file) => file.id === place.file_id))
        return;
      goTo(place.file_id, (to) => {
        const text = session.text(place.file_id);
        if (text) to.bring(markIn(text, place.start, false) ?? 0);
      });
    },
  };
}
export type Notes = ReturnType<typeof useNotes>;
