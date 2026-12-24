import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { WritingManuscriptSummary } from "@sciretriever/contracts";
import type { MenuOption } from "../../components/index.js";
import { ConfirmDialog, useToast } from "../../components/index.js";
import { download } from "../../data/download.js";
import {
  deleteManuscript,
  exportManuscript,
  leaveManuscript,
  restoreManuscript,
  updateManuscript,
  writingKeys,
} from "../../data/writing.js";
import { useApi } from "../../data/query.js";
import { useShell } from "../../shell/context.js";
import { errorMessage } from "../../strings.js";
import { NameDialog } from "./NameDialog.js";
import { accountOf } from "./persons.js";

interface Named {
  readonly manuscript_id: string;
  readonly title: string;
}
/** 改名、导出、删除 of a manuscript, on the list and on its own page. */
export function useManuscriptActions() {
  const shell = useShell(),
    toast = useToast(),
    queries = useQueryClient();
  const me = accountOf(useApi().actor);
  const [renaming, setRenaming] = useState<Named | null>(null),
    [leaving, setLeaving] = useState<Named | null>(null);
  const changed = () =>
    void queries.invalidateQueries({ queryKey: writingKeys.all });
  const failed = (what: string) => (error: unknown) =>
    toast(`${what}：${errorMessage(error)}`);
  const restore = (id: string) =>
    restoreManuscript(id)
      .then(({ title }) => toast(`已恢复《${title}》`))
      .catch(failed("恢复失败"))
      .finally(changed);
  const save = (one: Named) =>
    exportManuscript(one.manuscript_id)
      .then((zip) =>
        download(
          zip,
          `${one.title.replace(/[\\/:*?"<>|]+/gu, " ").trim()}.zip`,
        ),
      )
      .catch(failed("导出失败"));
  const shut = (one: Named) => {
    if (shell.tabs.list.some((tab) => tab.id === one.manuscript_id))
      shell.tabs.close("one", one.manuscript_id);
  };
  const remove = (one: Named) =>
    deleteManuscript(one.manuscript_id)
      .then(() => {
        shut(one);
        toast({
          message: `已删除《${one.title}》，可在“最近删除”里恢复`,
          replace: "writing-trash",
          action: {
            label: "撤销",
            onPress: () => void restore(one.manuscript_id),
          },
        });
      })
      .catch(failed("删除失败"))
      .finally(changed);
  /** 退出这份稿件, for all but the owner. */
  const leave = (one: Named): MenuOption => ({
    id: "leave",
    label: "退出这份稿件…",
    divider: true,
    onAction: () => setLeaving(one),
  });
  const items = (one: WritingManuscriptSummary): MenuOption[] => [
    ...(one.role === "owner"
      ? [{ id: "rename", label: "改名…", onAction: () => setRenaming(one) }]
      : []),
    { id: "export", label: "导出", onAction: () => void save(one) },
    ...(one.role === "owner"
      ? [
          {
            id: "delete",
            label: "删除",
            divider: true,
            onAction: () => void remove(one),
          },
        ]
      : [leave(one)]),
  ];
  const dialog: ReactNode = renaming ? (
    <NameDialog
      title="稿件改名"
      label="题名"
      value={renaming.title}
      action="改名"
      onSubmit={(title) =>
        updateManuscript(renaming.manuscript_id, { title }).then(changed)
      }
      onClose={() => setRenaming(null)}
    />
  ) : leaving ? (
    <ConfirmDialog
      title="退出这份稿件"
      description={
        <p>
          退出后你不能再打开《{leaving.title}
          》，要由拥有者重新加你。你写过的字留在稿件里。
        </p>
      }
      isOpen
      onOpenChange={() => setLeaving(null)}
      confirmLabel="退出"
      onConfirm={() =>
        leaveManuscript(leaving.manuscript_id, me)
          .then(() => {
            shut(leaving);
            toast(`已退出《${leaving.title}》`);
          })
          .catch(failed("没有退出"))
          .finally(() => {
            setLeaving(null);
            changed();
          })
      }
    />
  ) : null;
  return { items, dialog, restore, save, leave, rename: setRenaming };
}
