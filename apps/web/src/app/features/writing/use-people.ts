import { useEffect, useMemo, useRef } from "react";
import {
  WRITING_DOC,
  type WritingManuscript,
  type WritingPerson,
} from "@sciretriever/contracts";
import { useToast } from "../../components/index.js";
import { markIn } from "./marks.js";
import type { OtherCursor } from "./others.js";
import type { Present } from "./People.js";
import { mayNote, mayWrite, personColours } from "./persons.js";
import { useSession, type DocFile, type WritingSession } from "./session.js";
import type { SourceHandle } from "./SourcePane.js";

/** The people of a manuscript as its page shows them: who is here, where, in which colour. */
export function usePeople(
  session: WritingSession,
  about: WritingManuscript | null,
  files: readonly DocFile[],
  /** The one on screen. */
  file: DocFile | null,
  me: string,
) {
  const toast = useToast(),
    others = useSession(session, (state) => state.others),
    members = about?.members,
    fileId = file?.id;
  const colourOf = useMemo(() => personColours(members ?? []), [members]);
  const cursors = useMemo(
    () =>
      others.flatMap(
        ({ cursor, client_id, display_name, account_id }): OtherCursor[] =>
          cursor && cursor.file_id === fileId
            ? [
                {
                  ...cursor,
                  client_id,
                  name: display_name,
                  colour: colourOf(account_id),
                },
              ]
            : [],
      ),
    [others, colourOf, fileId],
  );
  /** Once each, however many pages a person has open; the one with a cursor tells where. */
  const present = useMemo(() => {
    const people = new Map<string, Present>();
    for (const { account_id, display_name, cursor } of others) {
      const at = files.find((one) => one.id === cursor?.file_id) ?? null;
      if (at || !people.has(account_id))
        people.set(account_id, { account_id, display_name, file: at });
    }
    // In one order, whoever came or came back last.
    const joined = (one: Present) =>
      members?.findIndex(({ account_id }) => account_id === one.account_id) ??
      0;
    return [...people.values()].sort((a, b) => joined(a) - joined(b));
  }, [others, files, members]);
  return {
    colourOf,
    present,
    cursors,
    nameOf: (person: WritingPerson) =>
      person.account_id === me ? "你" : person.display_name,
    readersOf: (id: string) =>
      present
        .filter((one) => one.file?.id === id)
        .map((one) => ({
          name: one.display_name,
          colour: colourOf(one.account_id),
        })),
    /** To where a person's cursor is. */
    goTo(
      person: Present,
      go: (file: string, how: (to: SourceHandle) => void) => void,
    ) {
      const cursor = others.find(
          (one) =>
            one.account_id === person.account_id &&
            one.cursor?.file_id === person.file?.id,
        )?.cursor,
        text = cursor && session.text(cursor.file_id);
      if (!text) return toast(`${person.display_name} 现在不在源码里`);
      go(cursor.file_id, (to) => to.bring(markIn(text, cursor.head) ?? 0));
    },
  };
}

/** Says so when what this person may do here changed while the page was open. */
export function useRoleChange(about: WritingManuscript | null) {
  const toast = useToast(),
    before = useRef<string | null>(null),
    now =
      about &&
      (mayWrite(about.role)
        ? "你现在可以编辑这份稿件"
        : mayNote(about.role)
          ? "你现在可以批注这份稿件，不能改正文"
          : "你现在只能看这份稿件");
  useEffect(() => {
    if (now === null) return;
    if (before.current !== null && before.current !== now)
      toast({ message: now, replace: "writing-role" });
    before.current = now;
  }, [now, toast]);
}

/** Says so when somebody else deletes the file on screen and another takes its place. */
export function useDeletedOnScreen(
  session: WritingSession,
  about: WritingManuscript | null,
  file: DocFile | null,
  me: string,
) {
  const toast = useToast(),
    before = useRef<DocFile | null>(null),
    id = file?.id;
  useEffect(() => {
    const last = before.current,
      by = last && session.files.get(last.id)?.get(WRITING_DOC.deletedBy);
    before.current = file;
    if (!last || !by || by === me) return;
    const who = about?.members.find((one) => one.account_id === by);
    toast(
      `${who?.display_name ?? "有人"} 删除了 ${last.path}，可在“删除的文件”里恢复`,
    );
    // Only as one file gives way to another.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
}
