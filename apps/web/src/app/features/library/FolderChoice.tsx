import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { FolderNode } from "@sciretriever/contracts";
import {
  Button,
  Checkbox,
  Dialog,
  Select,
  TextField,
} from "../../components/index.js";
import type { ApiClient } from "../../data/api.js";
import { manageFolder } from "../../data/folders.js";
import type { FolderRef } from "../../data/intake-progress.js";
import { useApi } from "../../data/query.js";
import { useShell } from "../../shell/context.js";
import { errorMessage } from "../../strings.js";
import { folderPaths, useFolders } from "./Folders.js";

/**
 * “合成路径 › new”: a folder by its parents' names and its own; null when
 * the tree does not hold it (deleted, or not read yet).
 */
export function folderTrail(
  items: readonly FolderNode[],
  id: string,
): string | null {
  const byId = new Map(items.map((item) => [item.folder_id, item]));
  const names: string[] = [];
  for (
    let node = byId.get(id);
    node && names.length < items.length;
    node = node.parent_id ? byId.get(node.parent_id) : undefined
  )
    names.unshift(node.name);
  return names.length ? names.join(" › ") : null;
}

/** Where papers about to be added go: a folder, or null for none. */
export type Place = (FolderRef & { readonly name: string }) | null;
/** A folder by its id: its name, and its path for “进行中”. */
export function usePlace(id: string | null): Place {
  const items = useFolders().data?.items ?? [];
  if (!id) return null;
  return {
    id,
    name: items.find((item) => item.folder_id === id)?.name ?? "文件夹",
    label: folderPaths(items).find((path) => path.id === id)?.label ?? "文件夹",
  };
}

/** A new folder under `parent` (the top level when null), by its id. */
async function createFolder(
  api: ApiClient,
  parent: string | null,
  name: string,
): Promise<string> {
  const node = await manageFolder(api, {
    operation: "create",
    request: { parent_id: parent, name, position: null },
  });
  return "folder_id" in node ? node.folder_id : "";
}

/**
 * The choice “放入文件夹…” asks for: one folder of the tree, or a new one
 * under the chosen folder (at the top level when none is). `lead` is an
 * option before the folders that is not a folder (“只放进文献库”).
 */
function FolderFields({
  paths,
  chosen,
  onChosen,
  created,
  onCreated,
  lead,
}: {
  paths: readonly { id: string; label: string }[];
  chosen: string;
  onChosen: (value: string) => void;
  created: string;
  onCreated: (value: string) => void;
  lead?: { value: string; label: string };
}) {
  const inFolder = !!chosen && chosen !== lead?.value;
  return (
    <>
      <Select
        label="文件夹"
        value={chosen}
        onChange={onChosen}
        placeholder={paths.length ? "请选择" : "尚无文件夹"}
        options={[
          ...(lead ? [lead] : []),
          ...paths.map((path) => ({ value: path.id, label: path.label })),
        ]}
      />
      <TextField
        label={inFolder ? "或在其中新建子文件夹" : "或新建文件夹"}
        value={created}
        onChange={onCreated}
      />
    </>
  );
}

/**
 * Pick or create a folder, then put the given papers in it. Opened from a
 * folder (`from`), it moves them: they leave that folder unless the reader
 * keeps them there. A paper never leaves the library this way.
 */
export function MoveToFolderDialog({
  ids,
  from,
  onClose,
}: {
  ids: readonly string[];
  from?: { id: string; label: string } | null;
  onClose: () => void;
}) {
  const api = useApi(),
    shell = useShell(),
    queries = useQueryClient();
  const folders = useFolders();
  const paths = folderPaths(folders.data?.items ?? []);
  const [chosen, setChosen] = useState("");
  const [created, setCreated] = useState("");
  const [keep, setKeep] = useState(false);
  const same = !!from && chosen === from.id && !created.trim();
  const move = useMutation({
    mutationFn: async () => {
      const id = created.trim()
        ? await createFolder(api, chosen || null, created.trim())
        : chosen;
      const result = await manageFolder(api, {
        operation: "add",
        request: { folder_id: id, literature_ids: ids },
      });
      const leaves = !!from && !keep && id !== from.id;
      if (leaves)
        await manageFolder(api, {
          operation: "remove",
          request: { folder_id: from.id, literature_ids: ids },
        });
      return {
        name:
          created.trim() ||
          paths.find((path) => path.id === id)?.label ||
          "文件夹",
        changed: "changed" in result ? result.changed : 0,
        leaves,
      };
    },
    // Even a failure may have changed one of the two folders.
    onSettled: () => {
      void queries.invalidateQueries({ queryKey: ["folders"] });
      void queries.invalidateQueries({ queryKey: ["library"] });
    },
    onSuccess: ({ name, changed, leaves }) => {
      if (leaves) shell.setSelected(new Set());
      shell.notify(
        leaves
          ? `已移动 ${ids.length.toLocaleString()} 篇文献到「${name}」`
          : `已放入「${name}」：新增 ${changed.toLocaleString()} 篇`,
      );
      onClose();
    },
  });
  return (
    <Dialog
      title={from ? "移动到文件夹" : "放入文件夹"}
      isOpen
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
      footer={
        <Button
          variant="primary"
          isPending={move.isPending}
          disabledReason={
            same
              ? "所选文献已在此文件夹中。"
              : chosen || created.trim()
                ? undefined
                : "请选择或新建一个文件夹。"
          }
          onPress={() => move.mutate()}
        >
          {from && !keep ? "移动" : "放入"}
        </Button>
      }
    >
      <p>
        {from
          ? `将已选的 ${ids.length.toLocaleString()} 篇文献从「${from.label}」移动到另一个文件夹。`
          : `将已选的 ${ids.length.toLocaleString()} 篇文献放入文件夹。它们仍在文献库中。`}
      </p>
      <FolderFields
        paths={paths}
        chosen={chosen}
        onChosen={setChosen}
        created={created}
        onCreated={setCreated}
      />
      {from ? (
        <Checkbox isSelected={keep} onChange={setKeep}>
          同时保留在「{from.label}」里
        </Checkbox>
      ) : null}
      {move.isError ? (
        <p className="ui-error-text" role="alert">
          {errorMessage(move.error)}
        </p>
      ) : null}
    </Dialog>
  );
}

/** The choice that is no folder; folder ids are UUIDs, so never this. */
const NONE = "none";
/**
 * Where papers about to be added go (page specs “文献库的小球”, “添加文献 ·
 * 指定文献”): the same choice as “放入文件夹…”, with `none` (“只放进文献库”,
 * “不放入文件夹”) first. Nothing is put anywhere here; a folder typed in is
 * made at once, and `onChoose` gets its id, or null for `none`.
 */
export function ChooseFolderDialog({
  current,
  none,
  onChoose,
  onClose,
}: {
  current: string | null;
  none: string;
  onChoose: (folder: string | null) => void;
  onClose: () => void;
}) {
  const api = useApi(),
    queries = useQueryClient();
  const folders = useFolders();
  const paths = folderPaths(folders.data?.items ?? []);
  const [chosen, setChosen] = useState(current ?? NONE);
  const [created, setCreated] = useState("");
  const parent = chosen === NONE ? null : chosen;
  const choose = useMutation({
    mutationFn: async () => {
      if (!created.trim()) return parent;
      const id = await createFolder(api, parent, created.trim());
      // Named on the page that asked as soon as it is chosen.
      await queries.invalidateQueries({ queryKey: ["folders"] });
      return id;
    },
    onSuccess: (folder) => {
      onChoose(folder);
      onClose();
    },
  });
  return (
    <Dialog
      title="放入文件夹"
      isOpen
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
      footer={
        <Button
          variant="primary"
          isPending={choose.isPending}
          onPress={() => choose.mutate()}
        >
          {created.trim() ? "新建并选定" : parent ? "选定此文件夹" : none}
        </Button>
      }
    >
      <p>认出的文献放入所选的文件夹，它们也都在文献库中。</p>
      <FolderFields
        paths={paths}
        chosen={chosen}
        onChosen={setChosen}
        created={created}
        onCreated={setCreated}
        lead={{ value: NONE, label: none }}
      />
      {choose.isError ? (
        <p className="ui-error-text" role="alert">
          {errorMessage(choose.error)}
        </p>
      ) : null}
    </Dialog>
  );
}
