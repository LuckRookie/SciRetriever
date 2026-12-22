import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button, Dialog, Select, useToast } from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { manageFolder } from "../../data/folders.js";
import { intakeRoute } from "../../data/imports.js";
import { uncollectLiteratures } from "../../data/library.js";
import { errorMessage } from "../../strings.js";
import { folderPaths, useFolders } from "../library/Folders.js";
import { OperationDialog } from "../library/OperationDialog.js";
import type { ReferenceAdded } from "./pdf-link-services.js";

interface Folder {
  readonly id: string;
  readonly label: string;
}
/**
 * The prompt after a reference was added from the PDF's preview
 * (reading-experience 3.5 “链接”, materials 6.4.15): “已加入《题名》” with
 * “撤回”, “放进《文件夹名》” (the folder of the paper being read; “放进文件夹…”
 * to choose among several) and “获取 PDF”.
 */
export function useReferenceAdded(readingFolders: readonly string[]): {
  added: (added: ReferenceAdded, undone: () => void) => void;
  dialogs: ReactNode;
} {
  const api = useApi(),
    toast = useToast(),
    queries = useQueryClient(),
    folders = useFolders();
  const paths = new Map(
    folderPaths(folders.data?.items ?? []).map((p) => [p.id, p.label]),
  );
  const mine: Folder[] = readingFolders.flatMap((id) => {
    const label = paths.get(id);
    return label ? [{ id, label }] : [];
  });
  const [acquire, setAcquire] = useState<string | null>(null),
    [choose, setChoose] = useState<{
      paper: string;
      title: string;
      folders: readonly Folder[];
    } | null>(null);
  const changed = (paper: string) => {
    void queries.invalidateQueries({ queryKey: ["literature", paper] });
    void queries.invalidateQueries({ queryKey: ["library"] });
    void queries.invalidateQueries({ queryKey: ["folders"] });
  };
  const put = async (paper: string, title: string, folder: Folder) => {
    try {
      await manageFolder(api, {
        operation: "add",
        request: { folder_id: folder.id, literature_ids: [paper] },
      });
      changed(paper);
      toast(`已将《${title}》放入「${folder.label}」`);
    } catch (error) {
      toast(`放入文件夹失败：${errorMessage(error)}`);
    }
  };
  const added = (added: ReferenceAdded, undone: () => void) => {
    const paper = added.literatureId,
      title = added.title ?? "该文献",
      batch = added.batchId;
    changed(paper);
    const withdraw = async () => {
      try {
        // `added` formed a batch of its own; `collected` was a candidate.
        if (added.outcome === "added" && batch)
          await api.call(intakeRoute(batch, "withdraw"), {});
        else await uncollectLiteratures(api, [paper]);
        changed(paper);
        undone();
        toast(`已撤回《${title}》`);
      } catch (error) {
        toast(`撤回失败：${errorMessage(error)}`);
      }
    };
    const into = [...mine];
    toast({
      message: `已加入《${title}》`,
      replace: "reference-added",
      actions: [
        { label: "撤回", onPress: () => void withdraw() },
        ...(into.length === 1
          ? [
              {
                label: `放入「${into[0]!.label}」`,
                onPress: () => void put(paper, title, into[0]!),
              },
            ]
          : into.length > 1
            ? [
                {
                  label: "放入文件夹…",
                  onPress: () => setChoose({ paper, title, folders: into }),
                },
              ]
            : []),
        { label: "获取 PDF", onPress: () => setAcquire(paper) },
      ],
    });
  };
  const dialogs = (
    <>
      {acquire ? (
        <OperationDialog
          kind="acquire"
          ids={[acquire]}
          onClose={() => setAcquire(null)}
        />
      ) : null}
      {choose ? (
        <ChooseFolder
          {...choose}
          onChoose={(folder) => void put(choose.paper, choose.title, folder)}
          onClose={() => setChoose(null)}
        />
      ) : null}
    </>
  );
  return { added, dialogs };
}

/** “放进文件夹…”: one of the folders the paper being read is in. */
function ChooseFolder({
  title,
  folders,
  onChoose,
  onClose,
}: {
  title: string;
  folders: readonly Folder[];
  onChoose: (folder: Folder) => Promise<void> | void;
  onClose: () => void;
}) {
  const [chosen, setChosen] = useState(folders[0]?.id ?? "");
  const put = useMutation({
    mutationFn: async () => {
      const folder = folders.find((f) => f.id === chosen);
      if (folder) await onChoose(folder);
    },
    onSettled: onClose,
  });
  return (
    <Dialog
      title="放入文件夹"
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      footer={
        <Button
          variant="primary"
          isPending={put.isPending}
          disabledReason={chosen ? undefined : "请选择一个文件夹。"}
          onPress={() => put.mutate()}
        >
          放入
        </Button>
      }
    >
      <p>将《{title}》放入本文献所在的文件夹。</p>
      <Select
        label="文件夹"
        value={chosen}
        onChange={setChosen}
        options={folders.map((f) => ({ value: f.id, label: f.label }))}
      />
    </Dialog>
  );
}
