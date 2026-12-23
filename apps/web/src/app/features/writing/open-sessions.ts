import { useEffect, useRef, useState } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { writingKeys } from "../../data/writing.js";
import { tabClosed } from "../../shell/paper-tabs.js";
import { WritingSession, useSession, type DocFile } from "./session.js";

/** The manuscripts whose tabs are open; each ends when its tab closes. */
const sessions = new Map<string, WritingSession>();
tabClosed.add((id) => {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  // Nowhere but in this page: it stays until the server has it.
  void session.whenSafe().then(() => session.close());
});
export function sessionOf(
  id: string,
  account: string,
  queries: QueryClient,
): WritingSession {
  const kept = sessions.get(id);
  // One that is over may have been restored since: it is asked for again.
  if (kept && kept.snapshot().ended !== "gone") return kept;
  const refresh = () =>
    void queries.invalidateQueries({ queryKey: writingKeys.manuscript(id) });
  const session = new WritingSession(id, account, {
    connected: refresh,
    failed: refresh,
  });
  sessions.set(id, session);
  return session;
}

/** Starts over from the server's text, without what it refused. */
export async function dropSession(session: WritingSession) {
  await session.forget();
  sessions.delete(session.id);
  session.close();
}

/** The manuscript's files as the shared document has them, whoever changed them. */
export function useFiles(session: WritingSession, changed: () => void) {
  const ready = useSession(session, (state) => state.ready);
  const [files, setFiles] = useState<DocFile[]>(() => session.list());
  const latest = useRef(changed);
  latest.current = changed;
  useEffect(() => {
    setFiles(session.list());
    const read = (events: { target: unknown }[]) => {
      // Writing in a file is not a change of the list.
      if (
        !events.some(
          ({ target }) =>
            target === session.files ||
            [...session.files.values()].some((file) => file === target),
        )
      )
        return;
      setFiles(session.list());
      latest.current();
    };
    session.files.observeDeep(read);
    return () => session.files.unobserveDeep(read);
  }, [session, ready]);
  return files;
}
