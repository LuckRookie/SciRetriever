import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { MenuOption } from "../../components/index.js";
import { useToast } from "../../components/index.js";
import { download } from "../../data/download.js";
import {
  deleteManuscript,
  exportManuscript,
  restoreManuscript,
  updateManuscript,
  writingKeys,
} from "../../data/writing.js";
import { useShell } from "../../shell/context.js";
import { errorMessage } from "../../strings.js";
import { NameDialog } from "./NameDialog.js";

interface Named {
  readonly manuscript_id: string;
  readonly title: string;
}
/** 改名、导出、删除 of a manuscript, on the list and on its own page. */
export function useManuscriptActions() {
  const shell = useShell(),
    toast = useToast(),
    queries = useQueryClient();
  const [renaming, setRenaming] = useState<Named | null>(null);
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
  const remove = (one: Named) =>
    deleteManuscript(one.manuscript_id)
      .then(() => {
        if (shell.tabs.list.some((tab) => tab.id === one.manuscript_id))
          shell.tabs.close("one", one.manuscript_id);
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
  const items = (one: Named, owner: boolean): MenuOption[] => [
    ...(owner
      ? [{ id: "rename", label: "改名…", onAction: () => setRenaming(one) }]
      : []),
    { id: "export", label: "导出", onAction: () => void save(one) },
    ...(owner
      ? [
          {
            id: "delete",
            label: "删除",
            divider: true,
            onAction: () => void remove(one),
          },
        ]
      : []),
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
  ) : null;
  return { items, dialog, restore, save, rename: setRenaming };
}
