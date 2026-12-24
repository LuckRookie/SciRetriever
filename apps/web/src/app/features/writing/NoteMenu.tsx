import { useState } from "react";
import type { WritingNote } from "@sciretriever/contracts";
import {
  ConfirmDialog,
  Menu,
  useToast,
  type MenuOption,
} from "../../components/index.js";
import type { Reader } from "./NoteCard.js";
import { noteFailure, withdrawable } from "./notes.js";
import { useSession, type WritingSession } from "./session.js";

/** “⋯” of a note: what its writer may do about it, and what is done about an Agent's (page specs “Agent 写的”). */
export function NoteMenu({
  session,
  note,
  reader,
  onEdit,
}: {
  session: WritingSession;
  note: WritingNote;
  reader: Reader;
  onEdit: () => void;
}) {
  const { note_id: id, by, agent, state, replies } = note,
    toast = useToast();
  const [asking, setAsking] = useState<"one" | "all" | null>(null),
    [busy, setBusy] = useState(false),
    [failure, setFailure] = useState<string | null>(null);
  const count = useSession(
    session,
    ({ notes }) => withdrawable(notes.list, note).length,
  );
  // An Agent's notes are its person's to take back, not to put other words in.
  const mine = by.account_id === reader.me && reader.mayNote,
    answered = replies.some((reply) => reply.by.account_id !== by.account_id),
    remove = agent === null ? "删除" : "收回";
  const ask = (about: "one" | "all") => () => {
    setFailure(null);
    setAsking(about);
  };
  const items: MenuOption[] = [
    ...(mine && state === "open"
      ? [
          ...(agent === null
            ? [{ id: "edit", label: "修改", onAction: onEdit }]
            : []),
          {
            id: "delete",
            label: `${remove}…`,
            disabled: answered,
            ...(answered ? { description: `别人回复过，不能${remove}` } : {}),
            onAction: ask("one"),
          },
        ]
      : []),
    ...(count && (mine || reader.mayWrite)
      ? [
          {
            id: "withdraw",
            label: `收回这个 Agent 没处理的批注（${count}）…`,
            onAction: ask("all"),
          },
        ]
      : []),
  ];
  if (!items.length) return null;
  // Told to every page, either takes this card with it.
  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setFailure(null);
    try {
      await work();
      setAsking(null);
    } catch (error) {
      setFailure(
        noteFailure(error, `已经有人回复或处理过这条批注，不能${remove}。`),
      );
    }
    setBusy(false);
  };
  const dialog = {
    onOpenChange: () => setAsking(null),
    isPending: busy,
    ...(failure ? { errorMessage: failure } : {}),
  };
  return (
    <>
      <Menu label="这条批注的操作" iconOnly items={items} />
      <ConfirmDialog
        title={`${remove}这条批注`}
        description={`${remove}后不能恢复。`}
        confirmLabel={remove}
        isOpen={asking === "one"}
        {...dialog}
        onConfirm={() => act(() => session.notes.remove(id))}
      />
      <ConfirmDialog
        title={`收回${reader.nameOf(by)}的 ${agent ?? ""} 没处理的 ${count} 条批注`}
        description="收回后不能恢复。有人回复过的会留下，处理过的也不动。"
        confirmLabel="收回"
        isOpen={asking === "all"}
        {...dialog}
        onConfirm={() =>
          act(async () => {
            const withdrawn = await session.notes.withdraw({
              account_id: by.account_id,
              agent: agent!,
            });
            toast(
              withdrawn ? `已收回 ${withdrawn} 条批注` : "没有可以收回的批注了",
            );
          })
        }
      />
    </>
  );
}
