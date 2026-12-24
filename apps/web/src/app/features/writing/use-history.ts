import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { WritingRestoreRequest } from "@sciretriever/contracts";
import {
  historyQuery,
  nameVersion,
  restoreVersion,
  versionChangesQuery,
  writingKeys,
} from "../../data/writing.js";
import { countOf, historyEntries, mostChanged } from "./history.js";
import type { WritingSession } from "./session.js";

/** The history while it is open: its lines, the one looked at and what that changed. */
export function useHistory(session: WritingSession, open: boolean) {
  const { id } = session,
    queries = useQueryClient();
  // Never by itself: asking for it keeps a version.
  const list = useQuery({ ...historyQuery(id), enabled: false }),
    { refetch } = list;
  const read = useCallback(async () => {
    await session.whenSaved(3000);
    return (await refetch()).data ?? [];
  }, [session, refetch]);
  const [picked, pick] = useState<number | null>(null),
    [wanted, setFile] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    pick(null);
    setFile(null);
    void read();
  }, [open, read]);

  const versions = useMemo(() => list.data ?? [], [list.data]),
    entries = useMemo(() => historyEntries(versions), [versions]);
  const entry =
    entries.find(
      (one) => picked !== null && one.from < picked && picked <= one.to,
    ) ??
    entries[0] ??
    null;
  const changes = useQuery({
    ...versionChangesQuery(id, entry?.from ?? 0, entry?.to ?? 0),
    enabled: open && !!entry,
  });
  const files = useMemo(
    () =>
      mostChanged(
        (changes.data?.files ?? []).map((file) => ({
          ...file,
          ...countOf(file),
        })),
      ),
    [changes.data],
  );
  return {
    list,
    read,
    versions,
    entries,
    entry,
    changes,
    files,
    file: files.find((one) => one.file_id === wanted) ?? files[0] ?? null,
    pick: (version: number) => {
      pick(version);
      setFile(null);
    },
    setFile,
    /** Whether the manuscript is as this entry left it. */
    isNow: entry === entries[0],
    restore: async (version: number, request: WritingRestoreRequest) => {
      // What is looked at stays, though a newer version comes.
      if (entry) pick(entry.to);
      queries.setQueryData(
        writingKeys.manuscript(id),
        await restoreVersion(id, version, request),
      );
      await refetch();
    },
    name: async (version: number, name: string | null) => {
      await nameVersion(id, version, name);
      await refetch();
    },
  };
}
export type HistoryState = ReturnType<typeof useHistory>;
